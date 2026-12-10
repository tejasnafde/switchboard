/**
 * A remote machine's own listener for phones (headless server only).
 *
 * The backend a desktop runs over SSH listens on loopback behind the tunnel.
 * This listener lets a phone reach the same handlers directly, so the phone
 * keeps working while the Mac sleeps. It binds the Tailscale address (and an
 * optional chosen interface), serves TLS only with the install's pinned
 * certificate, and accepts device sessions only, minted from one-time codes the
 * desktop asks for over the tunnel. A phone gets PHONE_SCOPES.
 *
 * Off by default; the desktop turns it on with `mobile-pairing:remote-configure`
 * and the choice is saved on this machine. Registrations are replayed onto each
 * listener started, so a config change serves at once.
 */
import { networkInterfaces } from 'node:os'
import { PHONE_SCOPES } from '@shared/device-auth'
import {
  REMOTE_PHONE_SETTING,
  checkRemotePhoneConfig,
  listPhoneInterfaces,
  pairNameLabel,
  parseRemotePhoneConfig,
  phoneBindAddresses,
  remotePhonePairingUrl,
  type PhoneInterface,
  type RemotePhoneConfig,
  type RemotePhonePairing,
  type RemotePhoneStatus,
} from '@shared/remote-phone'
import { AppChannels } from '@shared/ipc-channels'
import { getSetting, setSetting } from '../db/database'
import { createMainLogger } from '../logger'
import type { BackendHost } from './host'
import {
  authenticateSession,
  createPairingCode,
  listSessionViews,
  redeemPairingCode,
  revokeSession,
  setRevocationListener,
  setScopeChangeListener,
  touchSession,
} from './device-sessions'
import { DualWebSocketServer, type TlsIdentity } from './tls'
import { WsHost } from './ws-host'

const log = createMainLogger('backend:remote-phone')

export interface RemotePhoneEndpointDeps {
  /** The install's certificate, or null when it cannot be read or made. */
  identity: () => TlsIdentity | null
  interfaces?: () => ReturnType<typeof networkInterfaces>
  /** How often, while on, to rebind when the wanted addresses changed. */
  recheckMs?: number
}

/** Tailscale can come up after the server, and its address or the port can change or free up. */
const RECHECK_MS = 30_000

interface Listener {
  route: PhoneInterface
  wss: DualWebSocketServer
  host: WsHost
  /** True once the port is bound; until then it is not offered to phones. */
  bound: boolean
}

export class RemotePhoneEndpoint implements BackendHost {
  private readonly handlerRegs = new Map<string, (...args: unknown[]) => unknown>()
  private readonly listenerRegs = new Map<string, (...args: unknown[]) => void>()
  private listeners: Listener[] = []
  private reason: string | null = null
  private config: RemotePhoneConfig = parseRemotePhoneConfig(null)
  private recheck: ReturnType<typeof setInterval> | null = null

  constructor(private readonly deps: RemotePhoneEndpointDeps) {}

  handle<A extends unknown[] = unknown[]>(channel: string, fn: (...args: A) => unknown): void {
    const handler = fn as (...args: unknown[]) => unknown
    this.handlerRegs.set(channel, handler)
    for (const l of this.listeners) l.host.handle(channel, handler)
  }

  on<A extends unknown[] = unknown[]>(channel: string, fn: (...args: A) => void): void {
    const listener = fn as (...args: unknown[]) => void
    this.listenerRegs.set(channel, listener)
    for (const l of this.listeners) l.host.replaceListener(channel, listener)
  }

  emit(channel: string, ...args: unknown[]): void {
    for (const l of this.listeners) l.host.emit(channel, ...args)
  }

  onlineSessionIds(): Set<string> {
    const online = new Set<string>()
    for (const l of this.listeners) for (const id of l.host.onlineSessionIds()) online.add(id)
    return online
  }

  private available(): PhoneInterface[] {
    return listPhoneInterfaces((this.deps.interfaces ?? networkInterfaces)())
  }

  status(): RemotePhoneStatus {
    return {
      config: this.config,
      available: this.available(),
      listening: this.bound().map((l) => l.route),
      fingerprint: this.deps.identity()?.fingerprint ?? null,
      reason: this.reason,
    }
  }

  /** Save a config from the desktop and restart the listener with it. */
  configure(input: unknown): RemotePhoneStatus {
    const checked = checkRemotePhoneConfig(input)
    if (typeof checked === 'string') throw new Error(checked)
    setSetting(REMOTE_PHONE_SETTING, JSON.stringify(checked))
    return this.apply()
  }

  private bound(): Listener[] {
    return this.listeners.filter((l) => l.bound)
  }

  /** Start the listener from the saved config. Safe to call any time. */
  apply(): RemotePhoneStatus {
    this.close()
    this.config = parseRemotePhoneConfig(getSetting(REMOTE_PHONE_SETTING))
    this.reason = null
    if (!this.config.enabled) return this.status()
    this.recheck = setInterval(() => this.rebindIfChanged(), this.deps.recheckMs ?? RECHECK_MS)
    this.recheck.unref?.()
    // A revoke or a scope change must reach the sockets held open here.
    setRevocationListener((id) => {
      for (const l of this.listeners) l.host.disconnectSession(id)
    })
    setScopeChangeListener((id, scopes) => {
      for (const l of this.listeners) l.host.setSessionScopes(id, scopes)
    })
    const identity = this.deps.identity()
    // Never fall back to ws:// off loopback: no certificate, no listener.
    if (!identity) {
      this.reason = 'this machine has no TLS certificate'
      log.error('phone listener not started: no TLS certificate')
      return this.status()
    }
    this.rebindIfChanged()
    return this.status()
  }

  /** Bind what is wanted and missing, drop what is no longer wanted; a working listener stays up. */
  private rebindIfChanged(): void {
    const identity = this.deps.identity()
    if (!identity) return
    const wanted = phoneBindAddresses(this.available(), this.config)
    for (const l of this.listeners.filter((l) => !wanted.some((w) => w.address === l.route.address))) this.drop(l)
    if (wanted.length === 0) {
      this.reason = this.config.iface
        ? `no Tailscale address and no address on ${this.config.iface}`
        : 'no Tailscale address on this machine'
      return
    }
    const missing = wanted.filter((w) => !this.listeners.some((l) => l.route.address === w.address))
    if (missing.length === 0) return
    this.reason = null
    for (const route of missing) this.listeners.push(this.listen(route, identity))
  }

  private listen(route: PhoneInterface, identity: TlsIdentity): Listener {
    const { port } = this.config
    const wss = new DualWebSocketServer(port, route.address, identity, { tlsOnly: true })
    const host = new WsHost(
      wss,
      // No shared token: a `?token=` dial is closed with 4001.
      undefined,
      {
        redeem: (pairing, label, context) => redeemPairingCode(pairing, label, [...PHONE_SCOPES], context),
        authenticate: (session, context) => {
          const found = authenticateSession(session, context)
          return found ? { id: found.id, scopes: found.scopes } : null
        },
        touch: (sessionId) => touchSession(sessionId),
      },
      true,
    )
    for (const [ch, fn] of this.handlerRegs) host.handle(ch, fn)
    for (const [ch, fn] of this.listenerRegs) host.on(ch, fn)
    const listener: Listener = { route, wss, host, bound: false }
    wss.on('listening', () => {
      listener.bound = true
      log.info(`phone listener on ${route.address}:${port} (${route.kind})`)
    })
    wss.on('error', (err: NodeJS.ErrnoException) => {
      const reason = err.code === 'EADDRINUSE' ? `port ${port} is already in use on ${route.address}` : err.message
      // The recheck retries every 30 s; log a failure once, not on every retry.
      if (reason !== this.reason) log.error(`phone listener on ${route.address}:${port} failed`, err)
      this.reason = reason
      this.drop(listener)
    })
    return listener
  }

  private drop(listener: Listener): void {
    if (!this.listeners.includes(listener)) return
    this.listeners = this.listeners.filter((l) => l !== listener)
    listener.host.dispose()
    try {
      for (const client of listener.wss.clients) client.terminate()
      listener.wss.close()
    } catch (err) {
      log.warn('failed to close a phone listener', err)
    }
  }

  /**
   * Mint a one-time code and the QR payload for one of the bound addresses
   * (the first when `address` is not one of them). Refused while nothing
   * listens, so the desktop never shows a QR for a dead port.
   */
  pair(label: unknown, address: unknown, fallbackLabel: string): RemotePhonePairing {
    const fingerprint = this.deps.identity()?.fingerprint
    const bound = this.bound()
    const route = bound.find((l) => l.route.address === address)?.route ?? bound[0]?.route
    if (!route || !fingerprint) throw new Error(this.reason ?? 'phones are not turned on for this machine')
    const name = pairNameLabel(typeof label === 'string' ? label : '', fallbackLabel)
    const { code, expiresAt } = createPairingCode()
    log.info('minted a phone pairing code')
    return {
      url: remotePhonePairingUrl({ address: route.address, port: this.config.port, code, fingerprint, label: name }),
      code,
      expiresAt,
      address: route.address,
      fingerprint,
      label: name,
    }
  }

  close(): void {
    if (this.recheck) clearInterval(this.recheck)
    this.recheck = null
    setRevocationListener(null)
    setScopeChangeListener(null)
    for (const l of [...this.listeners]) this.drop(l)
  }
}

/**
 * The desktop's channels for this machine's phones. All are `mobile-pairing:`,
 * so they need `admin`: the desktop's tunnel token holds it, a phone does not.
 */
export function registerRemotePhoneHandlers(host: BackendHost, endpoint: RemotePhoneEndpoint, machineName: string) {
  host.handle(AppChannels.REMOTE_PHONE_STATUS, () => endpoint.status())
  host.handle(AppChannels.REMOTE_PHONE_CONFIGURE, (config: unknown) => endpoint.configure(config))
  host.handle(AppChannels.REMOTE_PHONE_PAIR, (label: unknown, address: unknown) =>
    endpoint.pair(label, address, machineName),
  )
  host.handle(AppChannels.MOBILE_DEVICES, () => listSessionViews(endpoint.onlineSessionIds()))
  host.handle(AppChannels.MOBILE_DEVICE_REVOKE, (id: unknown) => typeof id === 'string' && revokeSession(id))
}
