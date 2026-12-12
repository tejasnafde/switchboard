/**
 * Dedicated browser-facing WebSocket endpoint (`WebEndpoint`), fanned into
 * MultiHost beside ElectronIpcHost / MobileEndpoint (desktop) or WsHost (headless).
 *
 * Security invariants:
 * - Off by default behind Labs flag `labs.web_client` AND `webBroker.enabled === 'true'`.
 * - Binds strictly to `127.0.0.1` (default port 8769) to be fronted by `tailscale serve`
 *   (Tailscale HTTPS only in v1). Never binds `0.0.0.0`.
 * - Enforces HTTP `Origin` allowlist during WebSocket upgrade (`verifyClient`).
 * - Always requires `?auth=frame` and a short-lived broker-signed ES256 ticket bound
 *   to the browser's WebCrypto ECDSA P-256 key (`challengeSig`). Never trusts loopback.
 * - Enforces `WEB_SCOPES = ['chat']` (never admin, terminal, or hub).
 * - Requires per-machine browser key approval by default (`requireBrowserApproval: true`),
 *   emitting `web-access:pending-changed` so the desktop shows an approval card.
 */
import { WebSocketServer } from 'ws'
import { labsFlagOn } from '@shared/labs'
import { WebAccessChannels } from '@shared/ipc-channels'
import {
  DEFAULT_WEB_ALLOWED_ORIGINS,
  DEFAULT_WEB_ENDPOINT_PORT,
  isOriginAllowed,
  type EcPublicKeyJwk,
  type PendingBrowserApproval,
  type TailscaleHttpsStatus,
  type WebAccessRoute,
  type WebAccessStatus,
  type WebEnrollStartResult,
} from '@shared/web-auth'
import { getSetting, setSetting } from '../db/database'
import { createMainLogger } from '../logger'
import type { BackendHost } from './host'
import { WsHost, MAX_FRAME_BYTES } from './ws-host'
import { addRevocationListener, addScopeChangeListener, touchSession } from './device-sessions'
import { JtiReplayCache, verifyWebTicket } from './web-ticket'
import { createDefaultWebBrowserKeyStore, type WebBrowserKeyStore } from './web-browser-keys'
import {
  WEB_BROKER_ENROLLED_SETTING,
  WEB_BROKER_LAST_HEARTBEAT_SETTING,
  WEB_HEARTBEAT_INTERVAL_MS,
  configureTailscaleServe,
  detectTailscaleHttps,
  loadOrCreateDesktopDeviceKey,
  loadOrCreateHeadlessDeviceKey,
  readBrokerOrigin,
  readCachedBrokerJwks,
  readStoredTailscaleRoute,
  refreshBrokerJwks,
  sendBrokerHeartbeat,
  setBrokerOrigin,
  startBrokerEnrollment,
  unlinkFromBroker,
  type MachineSigningIdentity,
} from './web-broker-client'

const log = createMainLogger('backend:web-endpoint')

export const WEB_ENDPOINT_ENABLED_SETTING = 'webBroker.enabled'
export const WEB_ENDPOINT_PORT_SETTING = 'webBroker.port'
export const WEB_ALLOWED_ORIGINS_SETTING = 'webBroker.allowedOrigins'

export interface WebEndpointOptions {
  kind: 'desktop' | 'server'
  machineId: () => string
  machineLabel: () => string
  alwaysOn: () => boolean
  /** Emits an event to the desktop renderer (for pending browser approval cards). */
  emitToDesktop?: (channel: string, ...args: unknown[]) => void
}

function readAllowedOrigins(brokerOrigin: string): string[] {
  const set = new Set<string>([...DEFAULT_WEB_ALLOWED_ORIGINS, brokerOrigin])
  const raw = getSetting(WEB_ALLOWED_ORIGINS_SETTING)
  if (raw) {
    for (const entry of raw.split(',')) {
      const trimmed = entry.trim()
      if (!trimmed) continue
      try {
        set.add(new URL(trimmed).origin)
      } catch (err) {
        log.warn('ignoring invalid webBroker.allowedOrigins entry', err)
      }
    }
  }
  return [...set]
}

export class WebEndpoint implements BackendHost {
  private readonly handlerRegs: Array<[string, (...args: unknown[]) => unknown]> = []
  private readonly listenerRegs: Array<[string, (...args: unknown[]) => void]> = []
  private readonly replayCache = new JtiReplayCache()
  private readonly browserKeys: WebBrowserKeyStore
  private inner: WsHost | null = null
  private wss: WebSocketServer | null = null
  private unsubRevoke: (() => void) | null = null
  private unsubScopes: (() => void) | null = null
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null
  private activePort: number | null = null
  private listening = false
  private reason: string | null = 'not started'
  private cachedJwks: EcPublicKeyJwk[] = []

  constructor(private readonly opts: WebEndpointOptions) {
    this.browserKeys = createDefaultWebBrowserKeyStore((pending) => {
      this.opts.emitToDesktop?.(WebAccessChannels.PENDING_CHANGED, pending)
    })
  }

  handle<A extends unknown[] = unknown[]>(channel: string, fn: (...args: A) => unknown): void {
    const handler = fn as (...args: unknown[]) => unknown
    const idx = this.handlerRegs.findIndex(([ch]) => ch === channel)
    if (idx >= 0) this.handlerRegs.splice(idx, 1)
    this.handlerRegs.push([channel, handler])
    this.inner?.handle(channel, fn)
  }

  on<A extends unknown[] = unknown[]>(channel: string, fn: (...args: A) => void): void {
    const listener = fn as (...args: unknown[]) => void
    const idx = this.listenerRegs.findIndex(([ch]) => ch === channel)
    if (idx >= 0) this.listenerRegs.splice(idx, 1)
    this.listenerRegs.push([channel, listener])
    this.inner?.replaceListener(channel, listener)
  }

  emit(channel: string, ...args: unknown[]): void {
    this.inner?.emit(channel, ...args)
  }

  onlineSessionIds(): Set<string> {
    return this.inner?.onlineSessionIds() ?? new Set()
  }

  listPendingApprovals(): PendingBrowserApproval[] {
    return this.browserKeys.listPendingApprovals()
  }

  approveBrowser(browserKeyId: string): boolean {
    return this.browserKeys.approveBrowserKey(browserKeyId) !== null
  }

  denyBrowser(browserKeyId: string): boolean {
    return this.browserKeys.denyBrowserKey(browserKeyId)
  }

  setRequireApproval(required: boolean): void {
    this.browserKeys.setRequireApproval(required)
  }

  setEnabled(enabled: boolean): WebAccessStatus {
    setSetting(WEB_ENDPOINT_ENABLED_SETTING, String(enabled))
    return this.apply()
  }

  setBrokerOrigin(origin: string): WebAccessStatus {
    setBrokerOrigin(origin)
    return this.apply()
  }

  status(): WebAccessStatus {
    const flagOn = labsFlagOn('web_client', process.env, getSetting)
    const enabled = getSetting(WEB_ENDPOINT_ENABLED_SETTING) === 'true'
    const brokerOrigin = readBrokerOrigin()
    const lastRaw = getSetting(WEB_BROKER_LAST_HEARTBEAT_SETTING)
    const lastHeartbeatAt = lastRaw ? Number(lastRaw) || null : null
    return {
      flagOn,
      enabled,
      listening: this.listening,
      port: this.activePort,
      reason: this.reason,
      brokerOrigin,
      enrolled: getSetting(WEB_BROKER_ENROLLED_SETTING) === 'true',
      machineId: this.opts.machineId(),
      machineLabel: this.opts.machineLabel(),
      requireBrowserApproval: this.browserKeys.requireApproval(),
      tailscaleHttpsUrl: readStoredTailscaleRoute(),
      allowedOrigins: readAllowedOrigins(brokerOrigin),
      pendingApprovals: this.browserKeys.listPendingApprovals(),
      lastHeartbeatAt,
    }
  }

  private signingIdentity(): MachineSigningIdentity {
    const machineId = this.opts.machineId()
    const label = this.opts.machineLabel()
    return this.opts.kind === 'desktop'
      ? loadOrCreateDesktopDeviceKey(machineId, label)
      : loadOrCreateHeadlessDeviceKey(machineId)
  }

  async enrollStart(): Promise<WebEnrollStartResult> {
    const result = await startBrokerEnrollment({
      identity: this.signingIdentity(),
      label: this.opts.machineLabel(),
      kind: this.opts.kind,
      alwaysOn: this.opts.alwaysOn(),
    })
    this.cachedJwks = readCachedBrokerJwks()
    this.startHeartbeatLoop()
    void this.sendHeartbeatNow()
    return result
  }

  unlink(): WebAccessStatus {
    unlinkFromBroker()
    this.cachedJwks = []
    this.stopHeartbeatLoop()
    return this.status()
  }

  async tailscaleStatus(): Promise<TailscaleHttpsStatus> {
    const port = this.activePort ?? (Number(getSetting(WEB_ENDPOINT_PORT_SETTING)) || DEFAULT_WEB_ENDPOINT_PORT)
    return detectTailscaleHttps(port)
  }

  async tailscaleServe(): Promise<TailscaleHttpsStatus> {
    const port = this.activePort ?? (Number(getSetting(WEB_ENDPOINT_PORT_SETTING)) || DEFAULT_WEB_ENDPOINT_PORT)
    const result = await configureTailscaleServe(port)
    void this.sendHeartbeatNow()
    return result
  }

  async sendHeartbeatNow(): Promise<boolean> {
    if (!labsFlagOn('web_client', process.env, getSetting)) return false
    if (getSetting(WEB_BROKER_ENROLLED_SETTING) !== 'true') return false
    let route = readStoredTailscaleRoute()
    if (!route) {
      const ts = await detectTailscaleHttps(this.activePort ?? DEFAULT_WEB_ENDPOINT_PORT)
      if (ts.httpsUrl && ts.serveConfigured) route = ts.httpsUrl
    }
    const routes: WebAccessRoute[] = route ? [{ kind: 'tailscale-https', url: route }] : []
    try {
      const ok = await sendBrokerHeartbeat({
        identity: this.signingIdentity(),
        label: this.opts.machineLabel(),
        kind: this.opts.kind,
        alwaysOn: this.opts.alwaysOn(),
        routes,
      })
      if (this.cachedJwks.length === 0) {
        this.cachedJwks = await refreshBrokerJwks().catch(() => readCachedBrokerJwks())
      }
      return ok
    } catch (err) {
      log.warn('web broker heartbeat skipped', err)
      return false
    }
  }

  private startHeartbeatLoop(): void {
    if (this.heartbeatTimer) return
    this.heartbeatTimer = setInterval(() => {
      void this.sendHeartbeatNow()
    }, WEB_HEARTBEAT_INTERVAL_MS)
    this.heartbeatTimer.unref?.()
  }

  private stopHeartbeatLoop(): void {
    if (!this.heartbeatTimer) return
    clearInterval(this.heartbeatTimer)
    this.heartbeatTimer = null
  }

  /** Start or stop the loopback browser listener according to Labs flag and settings. */
  apply(): WebAccessStatus {
    const flagOn = labsFlagOn('web_client', process.env, getSetting)
    const enabled = getSetting(WEB_ENDPOINT_ENABLED_SETTING) === 'true'
    const desiredPort =
      Number(getSetting(WEB_ENDPOINT_PORT_SETTING) ?? DEFAULT_WEB_ENDPOINT_PORT) || DEFAULT_WEB_ENDPOINT_PORT

    if (!flagOn || !enabled) {
      this.close()
      this.reason = !flagOn ? 'labs.web_client is off' : 'not enabled'
      return this.status()
    }

    if (this.wss && this.listening && this.activePort === desiredPort) {
      return this.status()
    }

    this.close()
    this.cachedJwks = readCachedBrokerJwks()
    const brokerOrigin = readBrokerOrigin()
    const allowedOrigins = readAllowedOrigins(brokerOrigin)
    const machineId = this.opts.machineId()

    // Dedicated loopback listener fronted by `tailscale serve`. Never binds 0.0.0.0.
    const wss = new WebSocketServer({
      port: desiredPort,
      host: '127.0.0.1',
      maxPayload: MAX_FRAME_BYTES,
      perMessageDeflate: { threshold: 4 * 1024, serverNoContextTakeover: true, clientNoContextTakeover: true },
      verifyClient: (info: { origin: string }) => isOriginAllowed(info.origin, allowedOrigins),
    })

    const inner = new WsHost(
      wss,
      undefined,
      {
        redeem: () => ({ ok: false, error: 'pairing codes are not accepted on the web endpoint' }),
        authenticate: () => null,
        touch: (sessionId) => touchSession(sessionId),
      },
      true,
      undefined,
      undefined,
      {
        machineId,
        allowedOrigins,
        authenticateWebTicket: (input) => {
          const brokerKeys = this.cachedJwks.length > 0 ? this.cachedJwks : readCachedBrokerJwks()
          if (brokerKeys.length === 0) {
            void refreshBrokerJwks(brokerOrigin)
              .then((keys) => {
                this.cachedJwks = keys
              })
              .catch((err) => log.warn('background broker JWKS refresh failed', err))
            return { status: 'rejected', error: 'broker signing keys are not cached on this machine yet' }
          }
          const expectedEndpointOrigin = readStoredTailscaleRoute()
          if (!expectedEndpointOrigin) {
            return { status: 'rejected', error: 'machine Tailscale HTTPS route is not configured' }
          }
          const verified = verifyWebTicket({
            ticket: input.ticket,
            browserPublicKeyJwk: input.browserPublicKeyJwk,
            challenge: input.challenge,
            challengeSig: input.challengeSig,
            expectedMachineId: machineId,
            expectedEndpointOrigin,
            brokerKeys,
            replayCache: this.replayCache,
          })
          if (!verified.ok) return { status: 'rejected', error: verified.error }
          return this.browserKeys.authorizeBrowserKey({
            browserKeyId: verified.browserKeyId,
            device: input.device,
            address: input.address,
          })
        },
      },
    )

    for (const [ch, fn] of this.handlerRegs) inner.handle(ch, fn)
    for (const [ch, fn] of this.listenerRegs) inner.on(ch, fn)

    wss.on('listening', () => {
      log.info(`web endpoint listening on 127.0.0.1:${desiredPort}`)
      this.listening = true
      this.activePort = desiredPort
      this.reason = null
    })
    wss.on('error', (err: NodeJS.ErrnoException) => {
      log.error('web endpoint error', err)
      this.listening = false
      this.activePort = null
      this.reason = err.code === 'EADDRINUSE' ? `port ${desiredPort} is already in use` : err.message
      this.inner?.dispose()
      this.inner = null
      this.wss = null
    })

    this.unsubRevoke = addRevocationListener((sessionId) => inner.disconnectSession(sessionId))
    this.unsubScopes = addScopeChangeListener((sessionId, scopes) => inner.setSessionScopes(sessionId, scopes))

    this.wss = wss
    this.inner = inner
    this.listening = true
    this.activePort = desiredPort
    this.reason = null

    if (getSetting(WEB_BROKER_ENROLLED_SETTING) === 'true') {
      this.startHeartbeatLoop()
      void refreshBrokerJwks(brokerOrigin)
        .then((keys) => {
          this.cachedJwks = keys
        })
        .catch((err) => log.warn('broker JWKS refresh on startup failed', err))
      void this.sendHeartbeatNow()
    }

    return this.status()
  }

  close(): void {
    this.stopHeartbeatLoop()
    this.unsubRevoke?.()
    this.unsubRevoke = null
    this.unsubScopes?.()
    this.unsubScopes = null
    const wss = this.wss
    if (!wss) return
    this.wss = null
    this.inner?.dispose()
    this.inner = null
    this.listening = false
    this.activePort = null
    this.reason = 'stopped'
    try {
      for (const client of wss.clients) client.terminate()
      wss.close(() => log.info('web endpoint closed'))
    } catch (err) {
      log.warn('failed to close web endpoint', err)
    }
  }
}

/** Register admin-only Web Access IPC handlers on a BackendHost. */
export function registerWebAccessHandlers(host: BackendHost, endpoint: WebEndpoint): void {
  host.handle(WebAccessChannels.STATUS, () => endpoint.status())
  host.handle(WebAccessChannels.APPLY, () => endpoint.apply())
  host.handle(WebAccessChannels.SET_ENABLED, (enabled: unknown) => {
    if (typeof enabled !== 'boolean') throw new Error('enabled must be boolean')
    return endpoint.setEnabled(enabled)
  })
  host.handle(WebAccessChannels.SET_REQUIRE_APPROVAL, (required: unknown) => {
    if (typeof required !== 'boolean') throw new Error('required must be boolean')
    endpoint.setRequireApproval(required)
    return endpoint.status()
  })
  host.handle(WebAccessChannels.SET_BROKER_ORIGIN, (origin: unknown) => {
    if (typeof origin !== 'string') throw new Error('origin must be string')
    return endpoint.setBrokerOrigin(origin)
  })
  host.handle(WebAccessChannels.ENROLL_START, () => endpoint.enrollStart())
  host.handle(WebAccessChannels.UNLINK, () => endpoint.unlink())
  host.handle(WebAccessChannels.TAILSCALE_STATUS, () => endpoint.tailscaleStatus())
  host.handle(WebAccessChannels.TAILSCALE_SERVE, () => endpoint.tailscaleServe())
  host.handle(WebAccessChannels.PENDING_APPROVALS, () => endpoint.listPendingApprovals())
  host.handle(WebAccessChannels.APPROVE_BROWSER, (browserKeyId: unknown) => {
    if (typeof browserKeyId !== 'string' || !browserKeyId) throw new Error('browserKeyId required')
    return endpoint.approveBrowser(browserKeyId)
  })
  host.handle(WebAccessChannels.DENY_BROWSER, (browserKeyId: unknown) => {
    if (typeof browserKeyId !== 'string' || !browserKeyId) throw new Error('browserKeyId required')
    return endpoint.denyBrowser(browserKeyId)
  })
}
