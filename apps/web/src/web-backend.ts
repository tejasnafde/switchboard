/**
 * The browser's stand-in for the desktop's local backend.
 *
 * The desktop renderer runs unchanged in the browser: its preload builds
 * `window.api` over a TransportRouter whose 'local' transport is Electron IPC.
 * Here that IPC lands in this module (through `electron-shim.ts`). Every
 * linked machine is a remote the renderer dials over WebSocket, exactly as it
 * dials an SSH machine on the desktop, so everything about chats goes to a
 * machine. This answers only what the desktop's own main process would:
 * the machine list (from the broker), connection status, and preferences kept
 * in this browser. Anything else rejects, because there is no computer behind
 * 'local' here.
 */
import type { Machine, MachineSnapshot } from '@shared/machines'
import { AnalyticsChannels, MachineChannels } from '@shared/ipc-channels'
import { SURFACE_EVENTS, isAnalyticsEventName } from '@shared/analytics-envelope'
import { webAnalytics } from './lib/analytics'
import { DEFAULT_SNOOZE_PRESETS } from '@shared/chat-snooze'
import type { BrokerMachine } from './lib/broker-client'

type Listener = (...args: unknown[]) => void

/** What the browser knows about its link to one machine, for the machine list. */
export type MachineLink =
  | { state: 'no-route' }
  | { state: 'connecting' }
  | { state: 'connected' }
  /** The machine has not approved this browser's key yet. */
  | { state: 'approval'; fingerprint: string }
  | { state: 'asleep' }
  | { state: 'revoked' }

const SETTING_PREFIX = 'sb-web-setting:'
const SNAPSHOT_KEY = 'sb-web-snapshots'

/** The machine's HTTPS route, or null when it published none. */
export function machineRoute(machine: BrokerMachine): string | null {
  return machine.routes.find((r) => r.kind === 'tailscale-https')?.url ?? null
}

/** `https://host.ts.net/` -> `wss://host.ts.net` (the preload appends `/?auth=frame`). */
export function socketBase(httpsUrl: string): string {
  const u = new URL(httpsUrl)
  return `${u.protocol === 'http:' ? 'ws:' : 'wss:'}//${u.host}`
}

/** A broker machine as the desktop's machine row. Its id is its install id. */
export function brokerMachineToMachine(m: BrokerMachine, sortOrder: number): Machine {
  const host = machineRoute(m)
  return {
    id: m.installId,
    name: m.label,
    sshAlias: null,
    sshHost: host ? new URL(host).host : '',
    sshUser: null,
    sshPort: 0,
    remoteUser: null,
    transportKind: 'peer',
    installId: m.installId,
    iapInstance: null,
    iapProject: null,
    iapZone: null,
    reportedAlwaysOn: m.alwaysOn,
    sortOrder,
    createdAt: m.enrolledAt,
    updatedAt: m.lastSeenAt,
  }
}

export class WebBackend {
  private machines: BrokerMachine[] = []
  private readonly listeners = new Map<string, Set<Listener>>()
  private readonly linkListeners = new Set<() => void>()
  links: Readonly<Record<string, MachineLink>> = {}

  constructor(private readonly storage: Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>) {}

  setMachines(machines: BrokerMachine[]): void {
    this.machines = machines
    const links: Record<string, MachineLink> = {}
    for (const m of machines) {
      links[m.installId] =
        this.links[m.installId] ?? (machineRoute(m) ? { state: 'connecting' } : { state: 'no-route' })
    }
    this.links = links
    for (const fn of this.linkListeners) fn()
  }

  machine(id: string): BrokerMachine | undefined {
    return this.machines.find((m) => m.installId === id)
  }

  setLink(id: string, link: MachineLink): void {
    if (!this.machine(id)) return
    const cur = this.links[id]
    if (cur && JSON.stringify(cur) === JSON.stringify(link)) return
    this.links = { ...this.links, [id]: link }
    for (const fn of this.linkListeners) fn()
    // The renderer's machine store reads these like the desktop's tunnel status.
    const base = this.socketUrl(id)
    if (link.state === 'connected') this.emit(MachineChannels.STATUS, id, 'connected', base)
    else if (link.state === 'approval')
      this.emit(
        MachineChannels.STATUS,
        id,
        'error',
        base,
        'Waiting for this browser to be approved on the machine',
        true,
      )
    else if (link.state === 'asleep') this.emit(MachineChannels.STATUS, id, 'error', base, 'Asleep or offline', true)
    else if (link.state === 'revoked')
      this.emit(MachineChannels.STATUS, id, 'error', base, 'This browser was removed', false)
  }

  /** Dial a machine again (the renderer replaces a closed socket on 'connected'). */
  redial(id: string): void {
    const url = this.socketUrl(id)
    if (url) this.emit(MachineChannels.STATUS, id, 'connected', url)
  }

  onLinks(fn: () => void): () => void {
    this.linkListeners.add(fn)
    return () => this.linkListeners.delete(fn)
  }

  private socketUrl(id: string): string | null {
    const m = this.machine(id)
    const route = m && machineRoute(m)
    return route ? socketBase(route) : null
  }

  on(channel: string, fn: Listener): () => void {
    const set = this.listeners.get(channel) ?? new Set()
    set.add(fn)
    this.listeners.set(channel, set)
    return () => set.delete(fn)
  }

  emit(channel: string, ...args: unknown[]): void {
    for (const fn of this.listeners.get(channel) ?? []) fn(...args)
  }

  async invoke(channel: string, ...args: unknown[]): Promise<unknown> {
    switch (channel) {
      case MachineChannels.LIST:
        return this.machines.map((m, i) => brokerMachineToMachine(m, i))
      case MachineChannels.GET_STATUSES: {
        // A machine with a route is dialled straight away: there is no tunnel
        // to open first. Its socket reports the real state through setLink.
        const out: Record<string, { status: string; url: string | null }> = {}
        for (const m of this.machines) {
          const url = this.socketUrl(m.installId)
          out[m.installId] = url ? { status: 'connected', url } : { status: 'offline', url: null }
        }
        return out
      }
      case MachineChannels.CONNECT: {
        const id = String(args[0])
        const url = this.socketUrl(id)
        if (!url) return { ok: false, error: 'This machine has no web address yet' }
        this.emit(MachineChannels.STATUS, id, 'connected', url)
        return { ok: true }
      }
      case MachineChannels.DISCONNECT:
        return { ok: true }
      case MachineChannels.UPDATE:
        return brokerMachineToMachineOrNull(this.machines, String(args[0]))
      case MachineChannels.REORDER:
        return { ok: true }
      case MachineChannels.SAVE_SNAPSHOT:
        this.saveSnapshot(String(args[0]), args[1] as MachineSnapshot)
        return { ok: true }
      case MachineChannels.GET_SNAPSHOTS:
        return this.readJson<Record<string, MachineSnapshot>>(SNAPSHOT_KEY) ?? {}
      case MachineChannels.LIST_SSH_HOSTS:
      case MachineChannels.LIST_ROUTES:
        return []
      case MachineChannels.HUB_REMOTE_ENABLED:
        return false
      case 'settings:get':
        return this.storage.getItem(SETTING_PREFIX + String(args[0]))
      case 'settings:set':
        this.storage.setItem(SETTING_PREFIX + String(args[0]), String(args[1]))
        return undefined
      case 'settings:remove':
        this.storage.removeItem(SETTING_PREFIX + String(args[0]))
        return undefined
      case 'settings:labs-state':
        return []
      case 'settings:project-overrides':
        return {}
      // The local machine has no projects, chats or accounts: every one is on a linked machine.
      case 'app:get-projects':
      case 'app:get-conversations':
      case 'app:get-archived-conversations':
      case 'app:workspace-list':
      case 'provider-instances:list':
      case 'provider:list-sessions':
      case 'bookmark:list':
        return []
      case 'app:get-machine-descriptor':
      // An older chat's desktop profile: the browser has none to forward.
      case 'provider-instances:resolve-oauth-dir':
        return null
      // The renderer's counts go out as the web surface; one the web surface does not send is dropped.
      case AnalyticsChannels.TRACK: {
        const [event, properties] = args
        if (!isAnalyticsEventName(event) || !SURFACE_EVENTS.web.includes(event)) return false
        webAnalytics.track(event, (properties ?? {}) as Record<string, unknown>)
        return true
      }
      case 'app:get-snooze-presets':
        return DEFAULT_SNOOZE_PRESETS
      default:
        throw new Error(`${channel} is not available in the browser`)
    }
  }

  private saveSnapshot(id: string, snapshot: MachineSnapshot): void {
    const all = this.readJson<Record<string, MachineSnapshot>>(SNAPSHOT_KEY) ?? {}
    all[id] = snapshot
    this.storage.setItem(SNAPSHOT_KEY, JSON.stringify(all))
  }

  private readJson<T>(key: string): T | null {
    const raw = this.storage.getItem(key)
    if (!raw) return null
    try {
      return JSON.parse(raw) as T
    } catch {
      // A damaged cache row is dropped; the next sync writes it again.
      return null
    }
  }
}

function brokerMachineToMachineOrNull(machines: BrokerMachine[], id: string): Machine | null {
  const i = machines.findIndex((m) => m.installId === id)
  return i < 0 ? null : brokerMachineToMachine(machines[i], i)
}
