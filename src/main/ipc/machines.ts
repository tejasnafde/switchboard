/**
 * Machines IPC: CRUD for the user's remote (SSH) hosts plus a read of
 * ~/.ssh/config to populate the "Add machine" picker. Machine management is a
 * local-app concern, so these always run against the local DB.
 */
import { trackAnalyticsEvent } from '../analytics'
import type { BackendHost } from '../backend/host'
import { readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { MachineChannels, PeerLinkChannels, PeerPairingChannels } from '@shared/ipc-channels'
import type { MobilePairingStatus } from '@shared/types'
import { PeerRuntime, multiDeviceRoutesOn } from '../machines/peer-runtime'
import {
  createLaptopPairingCard,
  describeLocalRoutes,
  enableConnectionsForPairing,
  declinePairRequest,
  finishPairing,
  finishRequestNote,
  finishRequestOnConnect,
  handlePairBack,
  handleUnpair,
  inspectAddress,
  joinLaptop,
  listOneWayPairs,
  pairingReadiness,
  pendingPairRequest,
  removePeerMachine,
  requestFinishPairing,
  requireLocalOrAdmin,
  withoutPeerFields,
  type JoinLaptopInput,
} from '../machines/laptop-pairing'
import { discoverLaptops } from '../machines/laptop-discovery'
import { observeFingerprint } from '../machines/peer-client'
import { setLaptopSessionSeenListener } from '../backend/device-sessions'
import { labsFlagOn } from '@shared/labs'
import { listRoutes } from '../db/machine-routes'
import type { DeviceScope } from '@shared/device-auth'
import { createMainLogger } from '../logger'
import {
  listMachines,
  createMachine,
  updateMachine,
  deleteMachine,
  reorderMachines,
  getMachineSnapshots,
  saveMachineSnapshot,
  type MachineInput,
} from '../db/machines'
import type { MachineSnapshot } from '@shared/machines'
import type { MoveTargetMachine } from '@shared/chat-move'
import { resolveAlwaysOn } from '@shared/project-anchor'
import { iapTransportForMachine, parseSshConfig, parseIapTargets } from '../machines/ssh-config'
import { ConnectionManager } from '../machines/connection-manager'
import {
  allocatePort,
  spawnTunnel,
  waitForHealth,
  REMOTE_PORT,
  REMOTE_COMMAND,
  WINDOWS_REMOTE_COMMAND,
  REMOTE_IDE_PORT,
} from '../machines/connect-deps'
import { makeProvision } from '../machines/provision-deps'
import { getSetting, listOpenRemoteHubChildren, setSetting } from '../db/database'
import { RemoteHubClients } from '../hub/remote-hub-clients'
import { reconnectOnLaunch } from '../hub/hub-launch-reconnect'
import { HUB_RECONNECT_ON_LAUNCH_SETTING, hubRemoteChildrenEnabled } from '@shared/hub'
import { createServer } from 'node:net'
import { ipcMain } from 'electron'

const log = createMainLogger('ipc:machines')

/** Per-machine persisted local forward for the remote code-server - the
 *  webview origin scopes extension state, so the port must survive restarts.
 *  Re-allocates (and re-persists) only when the stored port is taken. */
async function stableIdePort(machineId: string): Promise<number> {
  const key = `machines.idePort.${machineId}`
  const stored = Number(getSetting(key))
  if (Number.isInteger(stored) && stored > 1024 && stored < 65536 && (await portFree(stored))) {
    return stored
  }
  const fresh = await allocatePort()
  setSetting(key, String(fresh))
  return fresh
}

function portFree(port: number): Promise<boolean> {
  return new Promise((resolvePromise) => {
    const srv = createServer()
    srv.once('error', () => resolvePromise(false))
    srv.listen(port, '127.0.0.1', () => srv.close(() => resolvePromise(true)))
  })
}

// Hoisted to module scope: registerMachineHandlers runs again on macOS
// 'activate' (window reopened after all windows closed), and a fresh
// ConnectionManager per call would strand any live tunnels held by the old
// instance. `currentHost` is kept mutable so the singleton's onStatus always
// emits on whichever host is current.
let connections: ConnectionManager | null = null
let peers: PeerRuntime | null = null
let hubClients: RemoteHubClients | null = null
let currentHost: BackendHost | null = null
let endpointStatus: () => MobilePairingStatus = () => ({ listening: false, port: null, reason: 'not started' })
let endpointEnable: () => MobilePairingStatus = () => endpointStatus()
let endpointOnline: () => ReadonlySet<string> = () => new Set()

/**
 * The desktop's phone endpoint, which also serves paired laptops, and how to
 * turn it on from a pairing screen. Set once from main/index.ts.
 */
export function setLaptopEndpointStatus(
  read: () => MobilePairingStatus,
  enable?: () => MobilePairingStatus,
  online?: () => ReadonlySet<string>,
): void {
  endpointStatus = read
  if (enable) endpointEnable = enable
  if (online) endpointOnline = online
}

function requireRoutesFlag(): void {
  if (!multiDeviceRoutesOn()) throw new Error('Turn on Pair another laptop in Settings > Labs first.')
}

async function readSshConfig(): Promise<string> {
  return readFile(join(homedir(), '.ssh', 'config'), 'utf-8')
}

async function enrichIapTransport(machine: ReturnType<typeof listMachines>[number]) {
  try {
    const patch = iapTransportForMachine(machine, parseIapTargets(await readSshConfig()))
    if (!patch) return machine
    const updated = updateMachine(machine.id, patch, Date.now()) ?? machine
    log.info(
      `resolved ${machine.name} through gcloud IAP (${updated.iapProject}/${updated.iapZone}/${updated.iapInstance})`,
    )
    return updated
  } catch (err) {
    log.info(`could not inspect ssh config for IAP transport: ${err instanceof Error ? err.message : String(err)}`)
    return machine
  }
}

/** `hub_remote_children` for the desktop's hub client; a read failure counts as off. */
function hubRemoteOn(): boolean {
  try {
    return hubRemoteChildrenEnabled(process.env, getSetting)
  } catch (err) {
    log.warn('could not read the hub_remote_children flag; it counts as off', err)
    return false
  }
}

/**
 * Registers the machine channels and returns the desktop's hub client, made
 * once next to the `ConnectionManager` whose status drives it.
 */
export function registerMachineHandlers(host: BackendHost): RemoteHubClients {
  currentHost = host
  if (!connections) {
    connections = new ConnectionManager({
      allocatePort,
      allocateIdePort: stableIdePort,
      remoteIdePort: REMOTE_IDE_PORT,
      spawnTunnel,
      waitForHealth: (url, token) => waitForHealth(url, undefined, undefined, token),
      remotePort: REMOTE_PORT,
      remoteCommand: REMOTE_COMMAND,
      windowsRemoteCommand: WINDOWS_REMOTE_COMMAND,
      provision: makeProvision(REMOTE_PORT, (msg) => log.info(msg)),
      maxReconnects: 5,
      onLog: (msg) => log.error(msg),
      probeLive: async (url, token) => (await waitForHealth(url, 1, 3_000, () => token)).ok,
      onStatus: (machineId, status, url, reason, willRetry, idePort) => {
        log.info(
          `status ${machineId}: ${status}${url ? ` (${url})` : ''}${reason ? ` - ${reason}` : ''}${willRetry ? ' (will retry)' : ''}${idePort ? ` idePort=${idePort}` : ''}`,
        )
        currentHost?.emit(MachineChannels.STATUS, machineId, status, url, reason, willRetry, idePort)
        hubClients?.statusChanged(machineId, status)
      },
    })
  }
  peers ??= new PeerRuntime({
    endpoint: () => endpointStatus(),
    enableEndpoint: () => endpointEnable(),
    onStatus: (info) => {
      log.info(
        `peer status ${info.machineId}: ${info.status}${info.routeKind ? ` over ${info.routeKind}` : ''}${info.reason ? ` - ${info.reason}` : ''}`,
      )
      // Same event as an ssh machine. An asleep laptop is 'offline' with no
      // retry flag, so the renderer shows it quietly instead of as an error.
      currentHost?.emit(
        MachineChannels.STATUS,
        info.machineId,
        info.status,
        info.url,
        info.asleep ? undefined : info.reason,
        info.willRetry,
        null,
      )
    },
  })
  const mgr = connections
  const peer = peers
  hubClients ??= new RemoteHubClients({
    enabled: hubRemoteOn,
    machines: () =>
      listMachines().flatMap((m) => (m.transportKind === 'peer' ? [] : [{ ...m, transportKind: m.transportKind }])),
    statusOf: (id) => mgr.statusOf(id),
    urlOf: (id) => mgr.urlOf(id),
    tokenOf: (id) => mgr.tokenOf(id),
  })
  const hub = hubClients

  host.handle(MachineChannels.CONNECT, async (id: string) => {
    log.info(`connect requested: ${id}`)
    const saved = listMachines().find((m) => m.id === id)
    if (!saved) return { ok: false as const, error: 'unknown machine' }
    if (saved.transportKind === 'peer') {
      requireLocalOrAdmin()
      void peer.connect(id)
      return { ok: true as const }
    }
    const machine = await enrichIapTransport(saved)
    void mgr.connect(machine)
    return { ok: true as const }
  })

  host.handle(MachineChannels.LIST, () => listMachines())

  host.handle(MachineChannels.CREATE, async (input: MachineInput) => {
    const machine = await enrichIapTransport(createMachine(withoutPeerFields(input), Date.now()))
    trackAnalyticsEvent('machine_linked', { kind: machine.transportKind === 'gcloud-iap' ? 'iap' : 'ssh' })
    return machine
  })

  host.handle(MachineChannels.UPDATE, (id: string, patch: Partial<MachineInput>) => {
    if (peer.isPeer(id)) {
      requireLocalOrAdmin()
      // Only the name and the sleep override are the user's to edit.
      const { name, alwaysOnOverride } = patch
      return updateMachine(
        id,
        { ...(name !== undefined ? { name } : {}), ...(alwaysOnOverride !== undefined ? { alwaysOnOverride } : {}) },
        Date.now(),
      )
    }
    return updateMachine(id, withoutPeerFields(patch), Date.now())
  })

  host.handle(MachineChannels.DELETE, async (id: string) => {
    // A paired laptop is unpaired on both sides, not only forgotten here.
    if (peer.isPeer(id)) {
      requireLocalOrAdmin()
      await removePeerMachine(peer.pairingDeps, id)
      return { ok: true }
    }
    // Kill any live tunnel first, or it keeps auto-reconnecting a deleted machine.
    await mgr.disconnect(id)
    hub.remove(id)
    deleteMachine(id)
    return { ok: true }
  })

  host.handle(MachineChannels.REORDER, (ids: string[]) => {
    reorderMachines(ids, Date.now())
    return { ok: true }
  })

  host.handle(MachineChannels.GET_STATUSES, () => ({ ...mgr.statuses(), ...peer.statuses() }))

  host.handle(MachineChannels.LIST_ROUTES, (id: unknown) => (typeof id === 'string' ? listRoutes(id) : []))

  // Open to any session: addresses and a public fingerprint, no credential.
  host.handle(MachineChannels.DESCRIBE_ROUTES, () => {
    requireRoutesFlag()
    return describeLocalRoutes(peer.pairingDeps)
  })

  // Admin only for every device (the `peer-pairing:` prefix).
  host.handle(PeerPairingChannels.CREATE_CARD, (input: unknown) => {
    requireRoutesFlag()
    const value = (input ?? {}) as { scopes?: unknown; mutual?: unknown }
    return createLaptopPairingCard(peer.pairingDeps, {
      scopes: Array.isArray(value.scopes) ? (value.scopes as DeviceScope[]) : undefined,
      mutual: value.mutual !== false,
    })
  })
  host.handle(PeerPairingChannels.INSPECT, (address: unknown) => {
    requireRoutesFlag()
    if (typeof address !== 'string') throw new Error('invalid address')
    return inspectAddress(peer.pairingDeps, address)
  })
  host.handle(PeerPairingChannels.JOIN, (input: unknown) => {
    requireRoutesFlag()
    if (!input || typeof input !== 'object') throw new Error('invalid join request')
    return joinLaptop(peer.pairingDeps, input as JoinLaptopInput)
  })
  host.handle(PeerPairingChannels.REMOVE, async (id: unknown) => {
    if (typeof id !== 'string' || !peer.isPeer(id)) throw new Error('not a paired laptop')
    await removePeerMachine(peer.pairingDeps, id)
    return { ok: true as const }
  })
  host.handle(PeerPairingChannels.READINESS, () => pairingReadiness(peer.pairingDeps))
  host.handle(PeerPairingChannels.ENABLE_CONNECTIONS, () => {
    requireRoutesFlag()
    return enableConnectionsForPairing(peer.pairingDeps)
  })
  host.handle(PeerPairingChannels.ONE_WAY, () => (multiDeviceRoutesOn() ? listOneWayPairs(peer.pairingDeps) : []))
  host.handle(PeerPairingChannels.REQUEST_FINISH, (installId: unknown) => {
    requireRoutesFlag()
    if (typeof installId !== 'string') throw new Error('invalid install id')
    const online = endpointOnline()
    const { connected } = requestFinishPairing(peer.pairingDeps, installId, Date.now(), (id) => online.has(id))
    // Every socket gets it; only the laptop with that install id asks back.
    // One that is away gets it again when it connects (the listener below).
    currentHost?.emit(PeerLinkChannels.PAIR_REQUESTED, { installId })
    return { ok: true as const, connected }
  })
  host.handle(PeerPairingChannels.NOTE_REQUEST, (machineId: unknown, event: unknown) => {
    const machine =
      typeof machineId === 'string' && peer.isPeer(machineId) ? listMachines().find((m) => m.id === machineId) : null
    if (!machine || (event !== 'received' && event !== 'declined')) throw new Error('invalid note')
    log.info(finishRequestNote(machine.name, event))
    return { ok: true as const }
  })
  host.handle(PeerPairingChannels.FINISH, async (machineId: unknown, scopes: unknown) => {
    requireRoutesFlag()
    if (typeof machineId !== 'string') throw new Error('invalid machine id')
    return finishPairing(peer.pairingDeps, machineId, Array.isArray(scopes) ? (scopes as DeviceScope[]) : undefined)
  })
  host.handle(PeerPairingChannels.DISCOVER, async () => {
    requireRoutesFlag()
    if (!labsFlagOn('laptop_discovery', process.env, getSetting)) return []
    const status = endpointStatus()
    if (!status.port || !status.fingerprint) return []
    const paired = new Set(
      listMachines()
        .filter((m) => m.transportKind === 'peer')
        .flatMap((m) => listRoutes(m.id).flatMap((r) => (r.tlsFingerprint ? [r.tlsFingerprint] : []))),
    )
    return discoverLaptops({
      port: status.port,
      ownFingerprint: status.fingerprint,
      pairedFingerprints: paired,
      observeFingerprint: (url, timeoutMs) => observeFingerprint(url, timeoutMs),
    })
  })
  // A paired laptop connected: the side that cannot reach it rereads the
  // one-way list, and a finish request still pending goes to it again. This
  // runs inside the auth, before its socket holds scopes, so the push waits a
  // tick to reach that socket too.
  setLaptopSessionSeenListener((installId) => {
    if (!multiDeviceRoutesOn()) return
    if (listOneWayPairs(peer.pairingDeps).some((p) => p.installId === installId)) {
      currentHost?.emit(PeerPairingChannels.ONE_WAY_CHANGED)
    }
    const online = endpointOnline()
    if (finishRequestOnConnect(installId, Date.now(), (id) => online.has(id))) {
      setImmediate(() => currentHost?.emit(PeerLinkChannels.PAIR_REQUESTED, { installId }))
    }
  })

  // What the other laptop calls with its own session.
  host.handle(PeerLinkChannels.PAIR_BACK, (input: unknown) => {
    requireRoutesFlag()
    return handlePairBack(peer.pairingDeps, input)
  })
  host.handle(PeerLinkChannels.UNPAIR, () => handleUnpair(peer.pairingDeps))
  host.handle(PeerLinkChannels.PAIR_REQUEST, () =>
    multiDeviceRoutesOn() ? pendingPairRequest(peer.pairingDeps) : { requested: false as const },
  )
  host.handle(PeerLinkChannels.PAIR_DECLINE, () => declinePairRequest(peer.pairingDeps))

  host.handle(MachineChannels.HUB_REMOTE_ENABLED, () => hubRemoteOn())

  // ipcMain, not host.handle: the host also serves paired phones, and this
  // token opens a full-scope session on the machine.
  ipcMain.removeAllListeners(MachineChannels.BACKEND_TOKEN)
  ipcMain.on(MachineChannels.BACKEND_TOKEN, (event, id: string) => {
    event.returnValue = peer.isPeer(id) ? peer.tokenOf(id) : mgr.tokenOf(id)
  })

  host.handle(MachineChannels.GET_SNAPSHOTS, () => getMachineSnapshots())

  host.handle(MachineChannels.SAVE_SNAPSHOT, (id: string, snapshot: MachineSnapshot) => {
    saveMachineSnapshot(id, snapshot)
    return { ok: true as const }
  })

  host.handle(MachineChannels.DISCONNECT, async (id: string) => {
    if (peer.isPeer(id)) {
      requireLocalOrAdmin()
      await peer.disconnect(id)
      return { ok: true as const }
    }
    await mgr.disconnect(id)
    return { ok: true as const }
  })

  host.handle(MachineChannels.LIST_SSH_HOSTS, async () => {
    try {
      const text = await readSshConfig()
      return parseSshConfig(text)
    } catch (err) {
      // No ~/.ssh/config (or unreadable) is normal - the picker just shows none.
      log.info(`no ssh config: ${err instanceof Error ? err.message : String(err)}`)
      return []
    }
  })

  // Same file, different projection: the IAP ProxyCommand lines already carry
  // project and zone, which is everything a paired phone needs to add a VM
  // without anyone retyping it.
  host.handle(MachineChannels.LIST_IAP_TARGETS, async () => {
    try {
      const text = await readSshConfig()
      return parseIapTargets(text)
    } catch (err) {
      log.info(`no ssh config for IAP targets: ${err instanceof Error ? err.message : String(err)}`)
      return []
    }
  })

  return hub
}

/**
 * Once per launch, after the registry took the hub client: connect the saved
 * machines that hold open children of this desktop's hubs.
 */
export function reconnectHubMachinesOnLaunch(): Promise<void> {
  const mgr = connections
  if (!mgr) return Promise.resolve()
  return reconnectOnLaunch({
    flagOn: hubRemoteOn,
    setting: () => getSetting(HUB_RECONNECT_ON_LAUNCH_SETTING),
    openChildMachineIds: () => listOpenRemoteHubChildren().flatMap((c) => (c.machineId ? [c.machineId] : [])),
    // Paired laptops have their own launch dial (connectPairedLaptopsOnLaunch).
    savedMachineIds: () => listMachines().flatMap((m) => (m.transportKind === 'peer' ? [] : [m.id])),
    statusOf: (id) => mgr.statusOf(id),
    connect: async (id) => {
      const saved = listMachines().find((m) => m.id === id)
      if (saved) await mgr.connect(await enrichIapTransport(saved))
    },
  })
}

/** After a write of `labs.hub_remote_children` or `labs.hub_children`: off closes every hub client; on pulls and reconciles each connected machine. */
export function hubRemoteSettingChanged(): void {
  hubClients?.enabledChanged()
}

/**
 * Kill every live tunnel. Call from `before-quit` - without this, ssh
 * reparents to launchd on app exit. The remote backends run detached and
 * keep their sessions; the next connect reuses them.
 */
export async function stopAllMachineConnections(): Promise<void> {
  hubClients?.closeAll()
  await Promise.all([connections?.disconnectAll(), peers?.closeAll()])
}

/** Dial every paired laptop at launch (they show Asleep quietly when closed). */
export function connectPairedLaptopsOnLaunch(): void {
  peers?.connectAllOnLaunch()
}

/** The computer is going to sleep: remember which tunnels to bring back on wake. */
export function machinesOnSuspend(): void {
  connections?.noteSuspend()
}

/**
 * The computer woke (`powerMonitor` resume or unlock): probe each live tunnel
 * and laptop route before replacing it, redial tunnels that dropped while
 * asleep, and dial unreachable laptops now.
 */
export function machinesOnResume(): void {
  void connections?.checkAfterResume(listMachines().filter((m) => m.transportKind !== 'peer'))
  void peers?.onResume()
}

/**
 * The machines a chat on this desktop can move to (paired laptops and
 * connected SSH or IAP servers), for `chat-move/service.ts`.
 */
export function moveTargetMachines(): MoveTargetMachine[] {
  return listMachines().map((m) => {
    const status =
      m.transportKind === 'peer' ? (peers?.statusOf(m.id) ?? 'offline') : (connections?.statusOf(m.id) ?? 'offline')
    const connected = status === 'connected'
    const alwaysOn = resolveAlwaysOn(m.alwaysOnOverride, m.reportedAlwaysOn, m.transportKind !== 'peer')
    return {
      machineId: m.id,
      installId: m.installId ?? null,
      label: m.name,
      connected,
      asleep: !connected && !alwaysOn,
    }
  })
}

/**
 * Where main dials a connected machine and the session it presents: the
 * loopback relay and peer session of a paired laptop, or the tunnel and
 * server token of an SSH or IAP machine. Never sent to a client.
 */
export function machineDialInfo(machineId: string): { url: string; token: string } | null {
  const machine = listMachines().find((m) => m.id === machineId)
  if (!machine) return null
  if (machine.transportKind === 'peer') {
    const url = peers?.urlOf(machineId) ?? null
    const token = peers?.tokenOf(machineId) ?? null
    return url && token ? { url, token } : null
  }
  const url = connections?.urlOf(machineId) ?? null
  const token = connections?.tokenOf(machineId) ?? null
  return url && token ? { url, token } : null
}
