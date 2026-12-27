/**
 * Server BackendHost over ws-protocol: the same registerX handlers that run
 * under ElectronIpcHost run here unchanged.
 *
 * Beyond dispatch it owns three things the phone case forced on us:
 *
 *  - a monotonic sequence on every replayable `evt`, plus a bounded buffer, so
 *    a client that was disconnected can ask for what it missed;
 *  - a per-process `epoch`, so a restarted server tells clients to start over
 *    rather than letting a stale high cursor swallow every new event;
 *  - an application-level heartbeat, because a mobile socket dies without a
 *    FIN and both ends otherwise stay "connected" until a request times out.
 */
import { timeBackendHandler } from './perf-handler'
import { clientAllowsEvent, eventCapability } from '@shared/client-capabilities'
import { lightEventArgs } from '@shared/live-event-previews'
import { readyCapabilities, takesLightEvents } from './flag-capabilities'
import { currentMachineDescriptor } from './machine-descriptor'
import { PROJECT_ANCHOR_CAPABILITY } from '@shared/project-anchor'
import { CHAT_MOVE_CAPABILITY } from '@shared/chat-move'
import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'
import { WebSocketServer, type ServerOptions, type WebSocket } from 'ws'
import type { IncomingMessage } from 'node:http'
import { encodeFrame, decodeFrame, isReplayableEventChannel, type WsFrame } from '@shared/ws-protocol'
import {
  isChannelAllowed,
  narrowTokenScopes,
  isFileMutationAllowed,
  isSettingsFrameAllowed,
  FULL_SCOPES,
  PHONE_SCOPES,
  type DeviceScope,
} from '@shared/device-auth'
import type { DeviceIdentity } from '@shared/device-identity'
import {
  BROWSER_APPROVAL_REQUIRED_CLOSE,
  BROWSER_REVOKED_CLOSE,
  WEB_SESSION_TTL_MS,
  isOriginAllowed,
  type EcPublicKeyJwk,
  type PendingBrowserApproval,
} from '@shared/web-auth'
import { EventReplayBuffer, resumeFrom } from '@shared/event-replay-buffer'
import { FilesChannels } from '@shared/ipc-channels'
import { createMainLogger as createLogger } from '../logger'
import type { BackendHost } from './host'
import { hashClientScope, withBackendRequestContext } from './request-context'

const log = createLogger('backend:ws-host')

/**
 * Largest single frame a client may send. `ws` defaults to 100 MB, which on a
 * listener bound to every interface lets one connection pin memory.
 *
 * Generous because the desktop composer has no total-turn bound: it caps one
 * image at 20 MB raw (~27 MB base64) and allows several. A frame past the cap
 * closes with 1009, which reads as a reconnect and a lost turn. Giving the
 * desktop a wire budget like the phone's 12 MB is the real fix.
 */
export const MAX_FRAME_BYTES = 64 * 1024 * 1024

/**
 * permessage-deflate for frames of 4 KiB or more, negotiated in the WebSocket
 * handshake: Chromium and OkHttp (Android, and the Expo app on Android) offer
 * it, a client that does not gets plain frames. A history window shrinks to
 * about a quarter. No context takeover: each message is compressed on its own,
 * so a socket holds no zlib window between messages and one message's bytes
 * never shape the next one's size. `maxPayload` bounds the inflated size.
 */
export function wsServerOptions(port: number, host: string): ServerOptions {
  return {
    port,
    host,
    maxPayload: MAX_FRAME_BYTES,
    perMessageDeflate: { threshold: 4 * 1024, serverNoContextTakeover: true, clientNoContextTakeover: true },
  }
}

/** Ping cadence. Short enough that a dead phone socket is noticed while the
 *  user is still looking at the screen, long enough to be free on a radio. */
export const HEARTBEAT_INTERVAL_MS = 15_000
/** Miss this many consecutive pings and the socket is presumed dead. */
const HEARTBEAT_MISS_LIMIT = 2

/** How often a connected device's lastSeenAt is written back, by default.
 *  Each write rewrites the whole session row, so it is not done per frame. */
export const LAST_SEEN_REFRESH_MS = 60_000

/** How long a client declaring in-band auth has to actually send it. */
const AUTH_GRACE_MS = 10_000

/** Constant-time token compare; length mismatch short-circuits (length leaks anyway). */
function tokenMatches(expected: string, presented: string | null): boolean {
  if (presented === null) return false
  const a = Buffer.from(expected)
  const b = Buffer.from(presented)
  return a.length === b.length && timingSafeEqual(a, b)
}

/** A device credential never carries `hub`, whatever its store says: only
 *  the server token narrows to it. */
function withoutHub(scopes: readonly DeviceScope[]): DeviceScope[] {
  return scopes.filter((s) => s !== 'hub')
}

interface ClientState {
  missedPings: number
  /** Session id this connection authenticated as, so a revoke can find it. */
  sessionId?: string
  /** null until authenticated. A legacy client presenting a URL token gets
   *  that token's scopes at once; an auth frame grants what its session carries. */
  scopes: readonly DeviceScope[] | null
  /** Missed pings are only acted on once a client has proved it answers them:
   *  a pre-heartbeat client never sends `pong`, and a phone updates over OTA
   *  independently of the desktop it pairs with, so that skew is routine. */
  sawPong: boolean
  /** Stable for device sessions and credential-sharing legacy clients. */
  clientScope: string
  /** The peer's address as the socket saw it, recorded on auth. */
  address?: string
  /** When this connection last refreshed its session's lastSeenAt. */
  touchedAt: number
  /** What this client said it reads, from its `hello`. Empty until it says
   *  so, and empty for every client that predates the field, which is what
   *  keeps a gated event away from a phone that cannot handle it. */
  capabilities: readonly string[]
  /** Long tool outputs go to this client as previews: it asked, and the Labs switch was on at its `hello`. */
  light: boolean
  /** Challenge nonce currently valid for web ticket auth or in-place re-auth. */
  webChallenge?: string
  /** Absolute epoch ms after which a web ticket session must have re-authenticated. */
  sessionExpiresAt?: number
}

/**
 * How the host resolves credentials. Injected rather than imported so the host
 * stays free of the database, which the loopback and test hosts have no need
 * of. The default refuses everything, so a host that was not given one simply
 * has no auth-frame path rather than a broken one.
 */
export interface DeviceAuthContext {
  device?: DeviceIdentity
  address?: string
}

export interface DeviceAuthPort {
  redeem: (
    pairing: string,
    label: string,
    context: DeviceAuthContext,
  ) => { ok: boolean; session?: string; scopes?: DeviceScope[]; error?: string }
  authenticate: (session: string, context: DeviceAuthContext) => { id: string; scopes: DeviceScope[] } | null
  /** Refresh a connected session's lastSeenAt. Called on traffic, at most
   *  once per `touchIntervalMs` per connection. */
  touch?: (sessionId: string) => void
  touchIntervalMs?: number
}

export interface WebTicketAuthInput {
  ticket: string
  browserPublicKeyJwk: EcPublicKeyJwk
  challenge: string
  challengeSig: string
  device?: DeviceIdentity
  address?: string
}

export type WebTicketAuthDecision =
  | { status: 'approved'; sessionId: string; scopes: DeviceScope[] }
  | { status: 'pending'; pending: PendingBrowserApproval }
  | { status: 'revoked'; error: string }
  | { status: 'rejected'; error: string }

export interface WebAuthOptions {
  machineId: string
  allowedOrigins: readonly string[]
  authenticateWebTicket: (input: WebTicketAuthInput) => WebTicketAuthDecision
  /** Non-renewable browser session TTL (defaults to WEB_SESSION_TTL_MS = 1 hour). */
  sessionTtlMs?: number
}

const NO_DEVICE_AUTH: DeviceAuthPort = {
  redeem: () => ({ ok: false, error: 'pairing is not enabled on this backend' }),
  authenticate: () => null,
}

export class WsHost implements BackendHost {
  private readonly handlers = new Map<string, (...args: unknown[]) => unknown>()
  private readonly listeners = new Map<string, Array<(...args: unknown[]) => void>>()
  private readonly clients = new Map<WebSocket, ClientState>()
  private readonly replay = new EventReplayBuffer()
  private readonly heartbeat: ReturnType<typeof setInterval>
  /** Identifies this process's sequence space. Regenerated on every start. */
  readonly epoch = randomUUID()
  private seq = 0

  /**
   * `token` gates connections when set: clients dial `?token=<token>`. Unset
   * preserves the loopback/SSH-tunnel trust model.
   *
   * `requireAuth` for any listener that is not loopback. Trusting every
   * connection is right for the ssh tunnel and in-process cases, and
   * catastrophic on 0.0.0.0 where it hands FULL_SCOPES to the whole LAN.
   */
  constructor(
    private readonly wss: WebSocketServer,
    private readonly token?: string,
    private readonly deviceAuth: DeviceAuthPort = NO_DEVICE_AUTH,
    requireAuth = false,
    /** What the legacy URL token grants. Loopback and the ssh tunnel are the
     *  same-user trust boundary as a PTY, so they get everything; a LAN-facing
     *  endpoint must not hand a static, unrevocable token a shell. */
    private readonly legacyTokenScopes: readonly DeviceScope[] = FULL_SCOPES,
    /** A second token that grants FULL_SCOPES, for a host whose `token` is a
     *  phone credential: the headless backend's desktop token. */
    private readonly fullScopeToken?: string,
    /** Dedicated browser-facing auth: strict Origin check, challenge-response,
     *  key-bound short-lived broker tickets, and 1-hour non-renewable sessions. */
    private readonly webAuth?: WebAuthOptions,
  ) {
    this.wss.on('connection', (socket, req: IncomingMessage) => {
      if (this.webAuth) {
        const origin = typeof req.headers.origin === 'string' ? req.headers.origin : undefined
        if (!isOriginAllowed(origin, this.webAuth.allowedOrigins)) {
          log.warn(`rejected web connection from disallowed origin: ${origin ?? '<missing>'}`)
          socket.close(4001, 'unauthorized')
          return
        }
      }
      // Legacy path: the shared token in the URL. Still accepted so an already
      // paired phone keeps working, but it cannot be revoked per device, which
      // is why the auth frame exists. Web-auth listeners NEVER accept URL tokens
      // or tokenless loopback trust.
      let legacyScopes: readonly DeviceScope[] | null = token || requireAuth || this.webAuth ? null : FULL_SCOPES
      let matchedToken: string | null = null
      if (token || requireAuth || this.webAuth) {
        let presented: string | null = null
        let url: URL | null = null
        try {
          url = new URL(req.url ?? '/', 'ws://localhost')
          presented = url.searchParams.get('token')
        } catch (err) {
          log.warn('unparseable upgrade url', err)
        }
        // `?auth=frame` declares in-band auth. Without it a missing token is
        // still an immediate rejection, so a client that intends nothing learns
        // that now instead of discovering every request is refused. The flag
        // carries no secret.
        const framed = url?.searchParams.get('auth') === 'frame'
        matchedToken = this.webAuth ? null : this.serverToken(presented)
        if (matchedToken) {
          legacyScopes = matchedToken === token ? legacyTokenScopes : FULL_SCOPES
        } else if (!framed) {
          log.warn(`rejected connection with ${presented === null ? 'missing' : 'bad'} token`)
          socket.close(4001, 'unauthorized')
          return
        }
      }
      const clientScope = matchedToken
        ? hashClientScope('legacy-ws-token', matchedToken)
        : hashClientScope('trusted-ws', 'local-trust-boundary')
      const webChallenge = this.webAuth ? randomBytes(32).toString('base64url') : undefined
      this.clients.set(socket, {
        missedPings: 0,
        sawPong: false,
        scopes: legacyScopes,
        clientScope,
        address: req.socket?.remoteAddress,
        touchedAt: 0,
        capabilities: [],
        light: false,
        webChallenge,
      })
      log.info(`client connected (${this.clients.size} total)`)
      if (this.webAuth && webChallenge) {
        this.reply(socket, { k: 'challenge', nonce: webChallenge, machineId: this.webAuth.machineId })
      }
      if (legacyScopes === null) {
        // Anything still unauthenticated past this is not a slow client.
        const deadline = setTimeout(() => {
          if (this.clients.get(socket)?.scopes) return
          log.warn('closing a connection that never authenticated')
          socket.close(4001, 'unauthorized')
        }, AUTH_GRACE_MS)
        deadline.unref?.()
        socket.on('close', () => clearTimeout(deadline))
      }
      socket.on('message', (data) => this.onMessage(socket, data.toString()))
      const connectedAt = Date.now()
      // The close code and age tell a phone's own close (1000), a socket the
      // phone OS destroyed while the app was frozen (1006, no heartbeat
      // warning) and a heartbeat termination apart.
      socket.on('close', (code: number) => {
        this.clients.delete(socket)
        log.info(
          `client disconnected (${this.clients.size} total, code ${code}, after ${Math.round((Date.now() - connectedAt) / 1000)}s)`,
        )
      })
      socket.on('error', (err) => log.warn(`socket error: ${err.message}`))
    })

    this.heartbeat = setInterval(() => this.sweep(), HEARTBEAT_INTERVAL_MS)
    // A bare interval keeps a headless Node server alive with nothing to do.
    this.heartbeat.unref?.()
  }

  /**
   * Ping every client and drop the ones that stopped answering. `terminate` and
   * not `close`: a half-open socket never completes a closing handshake, which
   * is the exact state this exists to clear.
   */
  private sweep(): void {
    const now = Date.now()
    const frame = encodeFrame({ k: 'ping', t: now })
    for (const [socket, state] of this.clients) {
      if (socket.readyState !== socket.OPEN) continue
      if (state.sessionExpiresAt !== undefined && now >= state.sessionExpiresAt) {
        log.info('web ticket session expired without re-authentication, closing socket')
        state.scopes = null
        this.clients.delete(socket)
        socket.close(4001, 'session expired')
        continue
      }
      if (state.sawPong && state.missedPings >= HEARTBEAT_MISS_LIMIT) {
        log.warn('client missed heartbeats, terminating socket')
        this.clients.delete(socket)
        socket.terminate()
        continue
      }
      state.missedPings++
      socket.send(frame)
    }
  }

  private async onMessage(socket: WebSocket, data: string): Promise<void> {
    const frame = decodeFrame(data)
    if (!frame) {
      log.warn('dropped unparseable frame')
      return
    }
    if (frame.k === 'auth') {
      this.onAuth(socket, frame)
      return
    }
    const state = this.clients.get(socket)
    if (state?.sessionExpiresAt !== undefined && Date.now() >= state.sessionExpiresAt) {
      state.scopes = null
      this.clients.delete(socket)
      socket.close(4001, 'session expired')
      return
    }
    if (state) this.touch(state)
    // Everything below acts on the user's machine, so it needs a credential.
    if ((frame.k === 'req' || frame.k === 'snd') && !state?.scopes) {
      if (frame.k === 'req') {
        this.reply(socket, { k: 'res', id: frame.id, ok: false, error: 'not authenticated' })
      }
      return
    }
    if ((frame.k === 'req' || frame.k === 'snd') && state?.scopes && !isChannelAllowed(state.scopes, frame.ch)) {
      log.warn(`denied ${frame.ch} - outside this device's scopes (${state.scopes.join(',')})`)
      if (frame.k === 'req') {
        this.reply(socket, { k: 'res', id: frame.id, ok: false, error: `not permitted: ${frame.ch}` })
      }
      return
    }
    // Arg-level, and next to the channel check rather than in the handler:
    // `settings:get` and `settings:set` are open to every device, but some keys
    // decide what a session is ALLOWED to do, or hold a device credential.
    if (
      (frame.k === 'req' || frame.k === 'snd') &&
      state?.scopes &&
      !isSettingsFrameAllowed(state.scopes, frame.ch, frame.args)
    ) {
      log.warn(`denied ${frame.ch} - protected settings key, outside this device's scopes`)
      if (frame.k === 'req') {
        this.reply(socket, { k: 'res', id: frame.id, ok: false, error: 'not permitted: protected setting' })
      }
      return
    }
    if (
      (frame.k === 'req' || frame.k === 'snd') &&
      state?.scopes &&
      (frame.ch === FilesChannels.WRITE_FILE || frame.ch === FilesChannels.DELETE_FILE) &&
      !isFileMutationAllowed(
        state.scopes,
        (frame.args as unknown[] | undefined)?.[0],
        (frame.args as unknown[] | undefined)?.[1],
      )
    ) {
      log.warn(`denied ${frame.ch} - command-bearing launch config requires terminal scope`)
      if (frame.k === 'req') {
        this.reply(socket, { k: 'res', id: frame.id, ok: false, error: 'not permitted: protected launch config' })
      }
      return
    }
    if (frame.k === 'req') {
      const handler = this.handlers.get(frame.ch)
      if (!handler) {
        this.reply(socket, { k: 'res', id: frame.id, ok: false, error: `no handler: ${frame.ch}` })
        return
      }
      try {
        const result = await withBackendRequestContext(
          {
            clientScope: state!.clientScope,
            transport: 'remote',
            deviceScopes: state!.scopes!,
            deviceSessionId: state!.sessionId,
            remoteHost: 'ws',
          },
          () => handler(...frame.args),
        )
        this.reply(socket, { k: 'res', id: frame.id, ok: true, result })
      } catch (err) {
        this.reply(socket, {
          k: 'res',
          id: frame.id,
          ok: false,
          error: err instanceof Error ? err.message : String(err),
        })
      }
    } else if (frame.k === 'snd') {
      const fns = this.listeners.get(frame.ch)
      if (fns)
        for (const fn of fns) {
          withBackendRequestContext(
            {
              clientScope: state!.clientScope,
              transport: 'remote',
              deviceScopes: state!.scopes!,
              deviceSessionId: state!.sessionId,
              remoteHost: 'ws',
            },
            () => fn(...frame.args),
          )
        }
    } else if (frame.k === 'hello') {
      this.onHello(socket, frame)
    } else if (frame.k === 'pong') {
      const state = this.clients.get(socket)
      if (state) {
        state.missedPings = 0
        state.sawPong = true
      }
    } else if (frame.k === 'ping') {
      this.reply(socket, { k: 'pong', t: frame.t })
    }
  }

  /** The server token `presented` matches, the full-scope one first. */
  private serverToken(presented: string | null | undefined): string | null {
    if (!presented) return null
    if (this.fullScopeToken && this.fullScopeToken !== this.token && tokenMatches(this.fullScopeToken, presented))
      return this.fullScopeToken
    return this.token && tokenMatches(this.token, presented) ? this.token : null
  }

  /**
   * Exchange a credential for scopes on this connection.
   *
   * A pairing code is redeemed once and answers with the minted session token,
   * which is the only moment that token is transmitted. A session token is
   * matched against the store and can have been revoked since last time.
   */
  private onAuth(socket: WebSocket, frame: Extract<WsFrame, { k: 'auth' }>): void {
    const state = this.clients.get(socket)
    if (!state) return
    if (this.webAuth) {
      this.onWebAuth(socket, state, frame)
      return
    }
    const context: DeviceAuthContext = { device: frame.device, address: state.address }
    if (frame.pairing) {
      const result = this.deviceAuth.redeem(frame.pairing, frame.label ?? 'device', context)
      if (!result.ok || !result.session) {
        this.reply(socket, { k: 'authed', ok: false, error: result.error ?? 'pairing failed' })
        return
      }
      state.scopes = withoutHub(result.scopes ?? PHONE_SCOPES)
      const authenticated = this.deviceAuth.authenticate(result.session, context)
      if (!authenticated) {
        state.scopes = null
        this.reply(socket, { k: 'authed', ok: false, error: 'paired session could not be authenticated' })
        return
      }
      state.sessionId = authenticated.id
      state.clientScope = hashClientScope('device-session', authenticated.id)
      state.touchedAt = Date.now()
      this.reply(socket, { k: 'authed', ok: true, session: result.session, scopes: [...state.scopes] })
      return
    }
    // The server token in a frame: how the desktop reaches a VM backend, so
    // the token never sits in a URL that gets logged.
    // `scopes` narrows it: the hub client asks for `['hub']` only, so a bug
    // in it cannot open a shell here. Without `scopes` nothing changes.
    const frameToken = this.serverToken(frame.session)
    if (frameToken) {
      const granted = frameToken === this.token ? this.legacyTokenScopes : FULL_SCOPES
      const scopes = frame.scopes ? narrowTokenScopes(frame.scopes, granted) : granted
      if (scopes.length === 0) {
        this.reply(socket, { k: 'authed', ok: false, error: 'none of the requested scopes is available' })
        socket.close(4001, 'unauthorized')
        return
      }
      state.scopes = scopes
      state.clientScope = hashClientScope('legacy-ws-token', frameToken)
      this.reply(socket, { k: 'authed', ok: true, scopes: [...state.scopes] })
      return
    }
    const session = frame.session ? this.deviceAuth.authenticate(frame.session, context) : null
    if (!session) {
      // Close, not just refuse: a revoked device should stop reconnecting
      // rather than sit in a retry loop against a decision that will not change.
      this.reply(socket, { k: 'authed', ok: false, error: 'session not recognised' })
      socket.close(4001, 'unauthorized')
      return
    }
    state.scopes = withoutHub(session.scopes)
    state.sessionId = session.id
    state.clientScope = hashClientScope('device-session', session.id)
    state.touchedAt = Date.now()
    this.reply(socket, { k: 'authed', ok: true, scopes: [...state.scopes] })
  }

  private onWebAuth(socket: WebSocket, state: ClientState, frame: Extract<WsFrame, { k: 'auth' }>): void {
    if (!this.webAuth) return
    if (!frame.webTicket || !frame.browserPublicKeyJwk || !frame.challengeSig || !state.webChallenge) {
      this.reply(socket, { k: 'authed', ok: false, error: 'web ticket authentication required' })
      socket.close(4001, 'unauthorized')
      return
    }
    const challenge = state.webChallenge
    // Single-use challenge: rotate immediately so a failed or repeated auth cannot reuse it.
    state.webChallenge = undefined
    const decision = this.webAuth.authenticateWebTicket({
      ticket: frame.webTicket,
      browserPublicKeyJwk: frame.browserPublicKeyJwk,
      challenge,
      challengeSig: frame.challengeSig,
      device: frame.device,
      address: state.address,
    })
    if (decision.status === 'pending') {
      this.reply(socket, {
        k: 'authed',
        ok: false,
        error: 'browser approval required on this machine',
        pendingApproval: {
          browserKeyId: decision.pending.browserKeyId,
          fingerprint: decision.pending.fingerprint,
          expiresAt: decision.pending.expiresAt,
        },
      })
      socket.close(BROWSER_APPROVAL_REQUIRED_CLOSE, 'approval required')
      return
    }
    if (decision.status === 'revoked') {
      this.reply(socket, { k: 'authed', ok: false, error: decision.error })
      socket.close(BROWSER_REVOKED_CLOSE, 'browser revoked')
      return
    }
    if (decision.status === 'rejected') {
      this.reply(socket, { k: 'authed', ok: false, error: decision.error })
      socket.close(4001, 'unauthorized')
      return
    }
    const now = Date.now()
    const nextChallenge = randomBytes(32).toString('base64url')
    const sessionExpiresAt = now + (this.webAuth.sessionTtlMs ?? WEB_SESSION_TTL_MS)
    // Web sessions NEVER receive admin, terminal, or hub regardless of store contents.
    const scopes = withoutHub(decision.scopes).filter((s) => s === 'chat' || s === 'pr-write')
    state.scopes = scopes.includes('chat') ? scopes : ['chat', ...scopes]
    state.sessionId = decision.sessionId
    state.clientScope = hashClientScope('device-session', decision.sessionId)
    state.touchedAt = now
    state.sessionExpiresAt = sessionExpiresAt
    state.webChallenge = nextChallenge
    this.reply(socket, {
      k: 'authed',
      ok: true,
      scopes: [...state.scopes],
      sessionExpiresAt,
      nextChallenge,
    })
  }

  /**
   * Keep a connected device's lastSeenAt current. Auth sets it, and the
   * heartbeat's pongs arrive every 15 s, so any traffic is a cheap clock; the
   * interval bounds the store writes.
   */
  private touch(state: ClientState): void {
    const { touch, touchIntervalMs = LAST_SEEN_REFRESH_MS } = this.deviceAuth
    if (!touch || !state.sessionId || !state.scopes) return
    const now = Date.now()
    if (now - state.touchedAt < touchIntervalMs) return
    state.touchedAt = now
    try {
      touch(state.sessionId)
    } catch (err) {
      log.warn('could not refresh a device session last-seen time', err)
    }
  }

  /** Device sessions with an authenticated socket open now. */
  onlineSessionIds(): Set<string> {
    const online = new Set<string>()
    for (const [socket, state] of this.clients) {
      if (state.sessionId && state.scopes && socket.readyState === socket.OPEN) online.add(state.sessionId)
    }
    return online
  }

  /**
   * Answer a resume request. A client from a previous process (or one asking
   * for a cursor we have already evicted) is told `gap` so it re-seeds rather
   * than assuming the replay was complete.
   */
  private onHello(socket: WebSocket, frame: Extract<WsFrame, { k: 'hello' }>): void {
    // Resume is a read of everything recently emitted, so it needs the same
    // credential AND the same scope filter a live emit applies. Without the
    // credential check an unauthenticated socket could learn the epoch from one
    // `ready` and be replayed the whole buffer with the next.
    const state = this.clients.get(socket)
    // Recorded before the credential check, and on every hello: the list is not
    // privileged, and a hello that arrives before the auth is answered would
    // otherwise leave the connection advertising nothing for its whole life.
    if (state) {
      state.capabilities = frame.capabilities ?? []
      state.light = takesLightEvents(state.capabilities)
    }
    if (!state?.scopes) {
      log.warn('refused a resume request from an unauthenticated client')
      return
    }
    const scopes = state.scopes
    const requested = frame.since ?? 0
    const result = resumeFrom(
      this.replay,
      this.epoch,
      frame,
      (channel, gate) => isChannelAllowed(scopes, channel) && clientAllowsEvent(state.capabilities, gate),
      state.light,
    )
    // Replay BEFORE the ready marker: the client releases held frames on ready,
    // so anything after it is applied out of order and then swallowed by the
    // duplicate guard. Nothing is sent on a gap - the client re-seeds anyway.
    if (!result.gap) {
      for (const encoded of result.frames) {
        if (socket.readyState === socket.OPEN) socket.send(encoded)
      }
    }
    const capabilities = readyCapabilities()
    // Moved-chat lists match rows by install id, so a move needs it too.
    const machine =
      capabilities.includes(PROJECT_ANCHOR_CAPABILITY) || capabilities.includes(CHAT_MOVE_CAPABILITY)
        ? currentMachineDescriptor()
        : null
    this.reply(socket, {
      k: 'ready',
      epoch: this.epoch,
      seq: this.seq,
      replayed: result.gap ? 0 : result.frames.length,
      gap: result.gap,
      capabilities,
      ...(machine ? { machine } : {}),
    })
    if (result.frames.length > 0 || result.gap) {
      log.info(
        `client resumed from ${requested}: ${result.gap ? 'gap, told to re-seed' : `replayed ${result.frames.length}`}`,
      )
    }
  }

  private reply(socket: WebSocket, frame: WsFrame): void {
    if (socket.readyState === socket.OPEN) socket.send(encodeFrame(frame))
  }

  handle<A extends unknown[] = unknown[]>(channel: string, fn: (...args: A) => unknown): void {
    this.handlers.set(channel, timeBackendHandler(channel, fn) as (...args: unknown[]) => unknown)
  }

  on<A extends unknown[] = unknown[]>(channel: string, fn: (...args: A) => void): void {
    const fns = this.listeners.get(channel) ?? []
    fns.push(fn as (...args: unknown[]) => void)
    this.listeners.set(channel, fns)
  }

  /** `on` appends because subsystems legitimately share a channel; a host
   *  re-registered wholesale needs the replacing shape instead. */
  replaceListener(channel: string, fn: (...args: unknown[]) => void): void {
    this.listeners.set(channel, [fn])
  }

  emit(channel: string, ...args: unknown[]): void {
    const replayable = isReplayableEventChannel(channel)
    // Only replayable channels consume sequence numbers. Terminal output would
    // otherwise advance the counter thousands of times a second and make every
    // resume look like a gap.
    const seq = replayable ? ++this.seq : undefined
    const encoded = encodeFrame({ k: 'evt', ch: channel, args, seq })
    // An event an older client cannot read is gated on what it advertised, so a
    // desktop update never sends a phone something it will mishandle.
    const gate = eventCapability(channel, args)
    const lightArgs = lightEventArgs(channel, args)
    const light = lightArgs ? encodeFrame({ k: 'evt', ch: channel, args: lightArgs, seq }) : undefined
    if (replayable && seq !== undefined) this.replay.push(seq, encoded, channel, gate, light)
    // Authenticated clients only. A socket that has not presented a credential
    // must not receive chat or terminal output during its auth grace window -
    // the mobile endpoint binds 0.0.0.0, so that window is open to the LAN.
    for (const [socket, state] of this.clients) {
      if (!state.scopes) continue
      if (!isChannelAllowed(state.scopes, channel)) continue
      if (!clientAllowsEvent(state.capabilities, gate)) continue
      if (socket.readyState === socket.OPEN) socket.send((state.light && light) || encoded)
    }
  }

  /** Cut off live connections for a revoked session. Scopes are cached per
   *  connection and the heartbeat keeps sockets alive, so a tombstone alone
   *  leaves the device working until it happens to reconnect. */
  disconnectSession(sessionId: string): number {
    let closed = 0
    const closeCode = this.webAuth ? BROWSER_REVOKED_CLOSE : 4001
    const closeReason = this.webAuth ? 'browser revoked' : 'unauthorized'
    for (const [socket, state] of this.clients) {
      if (state.sessionId !== sessionId) continue
      state.scopes = null
      this.clients.delete(socket)
      socket.close(closeCode, closeReason)
      closed++
    }
    if (closed > 0) log.info(`closed ${closed} connection(s) for a revoked device`)
    return closed
  }

  /** Give live connections of a session a new scope set, e.g. a removed
   *  `pr-write` grant, which must hold from the next frame on. */
  setSessionScopes(sessionId: string, scopes: readonly DeviceScope[]): number {
    let changed = 0
    for (const state of this.clients.values()) {
      if (state.sessionId !== sessionId || !state.scopes) continue
      state.scopes = withoutHub(scopes)
      changed++
    }
    return changed
  }

  /** Stop the heartbeat. Call when the host is torn down for good. */
  dispose(): void {
    clearInterval(this.heartbeat)
  }
}
