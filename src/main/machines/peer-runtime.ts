/**
 * The live side of paired laptops on this desktop: one `MachineSupervisor`
 * over every `peer` machine, one loopback `PeerRelay` per machine, and the
 * pairing flow's dependencies. SSH and IAP machines stay with
 * `ConnectionManager`; `ipc/machines.ts` sends each machine to its owner.
 */
import { hostname, networkInterfaces } from 'node:os'
import type { DeviceIdentity, DevicePlatform } from '@shared/device-identity'
import { labsFlagOn } from '@shared/labs'
import { resolveAlwaysOn } from '@shared/project-anchor'
import type { MobilePairingStatus } from '@shared/types'
import type { ConnectionStatus } from './connection-status'
import { MachineSupervisor, type SupervisorStatusInfo } from './machine-supervisor'
import { PeerRelay } from './peer-relay'
import { PeerClient, observeFingerprint, probePeerRoute } from './peer-client'
import { deletePeerSession, loadPeerSession, peerKeychainReady, savePeerSession } from './peer-credentials'
import { resolveLocalAlwaysOn } from './always-on'
import type { LaptopPairingDeps } from './laptop-pairing'
import { getSetting } from '../db/database'
import { hubInstallId } from '../db/hubs'
import { listMachines } from '../db/machines'
import { listRoutes, markRouteOk, setRouteCooldown } from '../db/machine-routes'
import { appVersion } from '../runtime'
import { createMainLogger } from '../logger'

const log = createMainLogger('machines:peers')

export function multiDeviceRoutesOn(): boolean {
  try {
    return labsFlagOn('multi_device_routes', process.env, getSetting)
  } catch (err) {
    log.warn('could not read the multi_device_routes flag; it counts as off', err)
    return false
  }
}

function localPlatform(): DevicePlatform {
  return process.platform === 'darwin' ? 'macos' : process.platform === 'win32' ? 'windows' : 'linux'
}

/** The name another laptop shows for this one. */
export function localPeerLabel(): string {
  const name = hostname()
    .replace(/\.local$/i, '')
    .trim()
  return name.slice(0, 128) || 'Laptop'
}

export interface PeerRuntimeOptions {
  endpoint(): MobilePairingStatus
  enableEndpoint(): MobilePairingStatus
  onStatus(info: SupervisorStatusInfo): void
}

export class PeerRuntime {
  readonly supervisor: MachineSupervisor
  readonly pairingDeps: LaptopPairingDeps
  private readonly relays = new Map<string, PeerRelay>()

  constructor(private readonly opts: PeerRuntimeOptions) {
    this.supervisor = new MachineSupervisor({
      routes: (id) => listRoutes(id),
      token: (id) => loadPeerSession(id),
      alwaysOn: (id) => {
        const machine = listMachines().find((m) => m.id === id)
        return resolveAlwaysOn(machine?.alwaysOnOverride, machine?.reportedAlwaysOn, false)
      },
      probe: (route, token, timeoutMs) =>
        route.tlsFingerprint
          ? probePeerRoute(route.endpoint, route.tlsFingerprint, token, timeoutMs)
          : Promise.resolve({ ok: false, reason: 'unreachable', message: 'route has no certificate pin' }),
      ensureRelay: (id) => this.relay(id).start(),
      setRelayTarget: (id, route) => this.relays.get(id)?.setTarget(route),
      markOk: (id, now) => markRouteOk(id, now),
      setCooldown: (id, until) => setRouteCooldown(id, until),
      now: () => Date.now(),
      setTimer: (fn, ms) => {
        const timer = setTimeout(fn, ms)
        timer.unref?.()
        return () => clearTimeout(timer)
      },
      onStatus: (info) => opts.onStatus(info),
      onLog: (message) => log.info(message),
    })
    this.pairingDeps = {
      endpoint: () => opts.endpoint(),
      enableConnections: () => opts.enableEndpoint(),
      self: () => ({
        identity: this.identity(),
        label: localPeerLabel(),
        alwaysOn: resolveLocalAlwaysOn('desktop', getSetting),
      }),
      interfaces: () => networkInterfaces(),
      openPeer: (url, fingerprint, auth, timeoutMs) => PeerClient.open(url, fingerprint, auth, timeoutMs),
      observeFingerprint: (url) => observeFingerprint(url),
      keychainReady: () => peerKeychainReady(),
      saveToken: (id, token) => savePeerSession(id, token),
      loadToken: (id) => loadPeerSession(id),
      deleteToken: (id) => deletePeerSession(id),
      // A new relay port after a (re)pairing: the renderer keeps a transport
      // while its URL is unchanged, and a new URL makes it read the new token.
      connect: (id) => void this.forget(id).then(() => this.connect(id)),
      forget: (id) => this.forget(id),
    }
  }

  private identity(): DeviceIdentity {
    return { installId: hubInstallId(), name: localPeerLabel(), platform: localPlatform(), appVersion: appVersion() }
  }

  private relay(machineId: string): PeerRelay {
    let relay = this.relays.get(machineId)
    if (!relay) {
      relay = new PeerRelay({
        onUpstreamDropped: () => this.supervisor.onRelayDropped(machineId),
        // The relay already refused the socket; the probe reports it as terminal.
        onPinMismatch: () => this.supervisor.onRelayDropped(machineId),
        onLog: (message) => log.debug(message),
      })
      this.relays.set(machineId, relay)
    }
    return relay
  }

  isPeer(machineId: string): boolean {
    return listMachines().some((m) => m.id === machineId && m.transportKind === 'peer')
  }

  async connect(machineId: string): Promise<void> {
    if (!multiDeviceRoutesOn()) {
      this.opts.onStatus({
        machineId,
        status: 'error',
        url: null,
        reason: 'Turn on Pair another laptop in Settings > Labs to connect to paired laptops.',
      })
      return
    }
    await this.supervisor.connect(machineId)
  }

  disconnect(machineId: string): Promise<void> {
    return this.supervisor.disconnect(machineId)
  }

  /** Stop supervising and close the relay, for a removed pairing. */
  async forget(machineId: string): Promise<void> {
    await this.supervisor.remove(machineId)
    this.relays.get(machineId)?.close()
    this.relays.delete(machineId)
  }

  statusOf(machineId: string): ConnectionStatus {
    return this.supervisor.statusOf(machineId)
  }

  urlOf(machineId: string): string | null {
    return this.supervisor.urlOf(machineId)
  }

  /** The session the renderer presents through the relay. Desktop IPC only. */
  tokenOf(machineId: string): string | null {
    return this.supervisor.statusOf(machineId) === 'connected' ? loadPeerSession(machineId) : null
  }

  statuses(): Record<string, { status: ConnectionStatus; url: string | null; idePort: number | null }> {
    const out: Record<string, { status: ConnectionStatus; url: string | null; idePort: number | null }> = {}
    for (const machine of listMachines()) {
      if (machine.transportKind !== 'peer' || !this.supervisor.isSupervising(machine.id)) continue
      out[machine.id] = { status: this.statusOf(machine.id), url: this.urlOf(machine.id), idePort: null }
    }
    return out
  }

  /** Dial every paired laptop once at launch; a sleeping one shows Asleep quietly. */
  connectAllOnLaunch(): void {
    if (!multiDeviceRoutesOn()) return
    for (const machine of listMachines()) {
      if (machine.transportKind === 'peer') void this.supervisor.connect(machine.id)
    }
  }

  onResume(): Promise<void> {
    return this.supervisor.onResume()
  }

  async closeAll(): Promise<void> {
    await this.supervisor.disconnectAll()
    for (const relay of this.relays.values()) relay.close()
    this.relays.clear()
  }
}
