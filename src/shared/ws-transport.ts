/**
 * Client Transport over a WebSocket (vs Electron IPC). Uses the global
 * WebSocket so it needs no dependency. Frames before 'open' queue; in-flight
 * invokes reject on close. An unexpected close re-dials the same URL with
 * capped exponential backoff (tunnel blips heal in place - subscriptions and
 * queued frames survive). Only a deliberate close(), a certificate mismatch or a server auth rejection
 * is terminal; a long outage keeps retrying at the cap.
 *
 * Three mobile-driven behaviours live here:
 *
 *  - **Resume.** On every open the transport sends `hello { since, epoch }` and
 *    the server replays the `evt` frames it missed. Live frames arriving before
 *    the replay are held back, so the listener still sees them in order.
 *  - **Heartbeat.** The server pings; silence past a threshold means a
 *    half-open socket (radio off, NAT rebind) and forces a re-dial instead of
 *    waiting for a 30s invoke timeout to notice.
 *  - **Classification.** A close is `transient` (retry forever) or `blocked`
 *    (a verdict - stop and wait for the user to change something), so a UI can
 *    say "token rejected" instead of spinning on "connecting".
 */
import { CLIENT_CAPABILITIES } from './client-capabilities'
import { encodeFrame, decodeFrame, type WsFrame } from './ws-protocol'
import type { MachineDescriptor } from './project-anchor'
import type { DeviceIdentity } from './device-identity'
import type { DeviceScope } from './device-auth'
import {
  BROWSER_APPROVAL_REQUIRED_CLOSE,
  BROWSER_REVOKED_CLOSE,
  type EcPublicKeyJwk,
  type PendingBrowserApprovalNotice,
} from './web-auth'
import { reconnectDelay } from './backoff'
import type { Transport } from './transport'
import { createLogger } from './logger'
import { AgentSecretChannels, carriesSecretArgs } from './ipc-channels'
import { CLEARTEXT_SECRET_REFUSAL, isCleartextOffDevice } from './transport-security'

const log = createLogger('ws-transport')

const DEFAULT_TIMEOUT_MS = 30_000
/** provider:* channels can run long (OpenCode cold boot, providerInstances TEST
 *  shelling out to a CLI) - give them a generous timeout instead of the default. */
const PROVIDER_TIMEOUT_MS = 200_000

/** Re-dial backoff: 500ms doubling to a 5s cap. Past the budget we keep going
 *  but start logging, so a long outage is visible without being terminal. */
const RECONNECT_BASE_MS = 500
const RECONNECT_CAP_MS = 5_000
const RECONNECT_BUDGET_MS = 60_000
/** Frames queued while disconnected (pre-open or mid-reconnect) beyond this
 *  bound are rejected/dropped instead of piling up unbounded. */
const MAX_QUEUED_FRAMES = 100

/** Two missed 15s pings plus slack: long enough that a brief radio stall does
 *  not churn the connection, short enough to beat an invoke timeout. */
const SILENCE_LIMIT_MS = 40_000
const WATCHDOG_INTERVAL_MS = 5_000
/** How often the client times its own ping for the connection indicator. */
const RTT_PING_INTERVAL_MS = 15_000
/** A pong older than this is a stale echo, not a round trip. */
const RTT_MAX_MS = 60_000

export interface WebAuthChallengeAnswer {
  ticket: string
  browserPublicKeyJwk: EcPublicKeyJwk
  challengeSig: string
  device?: DeviceIdentity
}

export type WebAuthProvider = (challenge: { nonce: string; machineId: string }) => Promise<WebAuthChallengeAnswer>

/** Credentials for the `auth` frame. `device` rides on every auth, the pair
 *  and each session reconnect, so it survives the session swap. */
export interface WsAuth {
  session?: string
  pairing?: string
  label?: string
  device?: DeviceIdentity
  /** Narrows the server token (the hub client asks for `['hub']`). */
  scopes?: DeviceScope[]
  /** Browser web-client ticket + challenge-response signer. */
  webAuthProvider?: WebAuthProvider
}

export interface WsReconnectOptions {
  baseMs?: number
  capMs?: number
  budgetMs?: number
}

/** WsHost's auth rejection close code - a server verdict, not a blip. */
const CLOSE_UNAUTHORIZED = 4001

export const CERTIFICATE_CHANGED_CLOSE = 4003

export interface TransportSocket {
  send(data: string): void
  close(): void
  addEventListener<K extends keyof WebSocketEventMap>(type: K, listener: (event: WebSocketEventMap[K]) => void): void
}

export type WsTransportState = 'connected' | 'reconnecting' | 'closed'

/**
 * Why the connection is not up.
 *
 *  - `transient` - network, timeout, tunnel blip. Retrying is the right answer
 *    and the user has nothing to fix.
 *  - `blocked` - the server made a decision (bad token). Retrying loops against
 *    a rejection forever; something has to change first.
 */
export type WsCloseReason = 'transient' | 'blocked'

export function classifyCloseCode(code: number | null, isWebAuth = false): WsCloseReason {
  if (
    code === CERTIFICATE_CHANGED_CLOSE ||
    code === BROWSER_APPROVAL_REQUIRED_CLOSE ||
    code === BROWSER_REVOKED_CLOSE
  ) {
    return 'blocked'
  }
  if (code === CLOSE_UNAUTHORIZED) {
    // On web-ticket transports, 4001 covers transient cases (uncached JWKS on first
    // connect, clock skew, expired 1h session); explicit revocation uses 4005.
    return isWebAuth ? 'transient' : 'blocked'
  }
  return 'transient'
}

interface PendingInvoke {
  resolve: (v: unknown) => void
  reject: (e: Error) => void
  timer: ReturnType<typeof setTimeout>
  /** True once the frame actually went over a socket - a socket close loses
   *  its response for good. Queued invokes stay pending across a re-dial. */
  sent: boolean
}

interface QueuedFrame {
  encoded: string
  /** Set for invoke frames so a flush can mark their pending entry as sent. */
  id?: number
}

function isSaveAnswer(answer: unknown): boolean {
  return typeof answer === 'object' && answer !== null && 'save' in answer
}

/** Drop trailing `undefined` args before serializing - JSON.stringify would
 *  otherwise turn them into `null`, diverging from Electron structured-clone
 *  (which drops them, so callee default params still apply). */
function stripTrailingUndefined(args: unknown[]): unknown[] {
  let end = args.length
  while (end > 0 && args[end - 1] === undefined) end--
  return args.slice(0, end)
}

export class WsTransport implements Transport {
  private ws!: TransportSocket
  private nextId = 1
  private readonly pending = new Map<number, PendingInvoke>()
  private readonly listeners = new Map<string, Set<(...args: unknown[]) => void>>()
  private readonly outbox: QueuedFrame[] = []
  private open = false
  /** Terminal: deliberate close() or auth rejection. Never unset. */
  private closed = false
  /** Set when the server closed us with 4001 - surfaced so UIs can say "bad token"
   *  instead of spinning on "connecting". */
  authRejected = false
  certificateChanged = false
  approvalRequired = false
  browserRevoked = false
  pendingApproval: PendingBrowserApprovalNotice | null = null
  /**
   * Why the last socket died, and how many re-dials since the last success.
   *
   * A client stuck on "connecting" is otherwise indistinguishable from one that
   * connects and is dropped every time - which is exactly the case that took a
   * long time to diagnose once already.
   */
  lastCloseCode: number | null = null
  lastCloseReason: WsCloseReason = 'transient'
  redialCount = 0
  /** Optional liveness observer - fired on open / unexpected close / terminal
   *  shutdown. Assign after construction; connection stores use this instead
   *  of probing. */
  onStateChange: ((state: WsTransportState) => void) | null = null
  /**
   * Fired when the server could not replay everything we missed, so our view is
   * known-incomplete. The owner re-seeds (re-fetches the open thread) instead
   * of stitching a transcript that is quietly missing turns.
   */
  onResumeGap: (() => void) | null = null

  /** Highest `evt` sequence applied. Sent as `since` on the next open. */
  private lastSeq = 0
  /** The server process our sequence belongs to; a change means start over. */
  private epoch: string | null = null
  private capabilities: ReadonlySet<string> | null = null
  private lastMachineDescriptor: MachineDescriptor | null = null
  /** Live frames that arrived before this connection's replay landed. Held so
   *  the listener never sees a newer event before an older one. */
  private resumeHold: Array<Extract<WsFrame, { k: 'evt' }>> | null = null
  private lastFrameAt = 0
  private lastRttPingAt = 0
  private lastRtt: number | null = null
  private receivedFrames = 0
  /** Set once the backend sends a `ping` or `ready`. Until then the liveness
   *  checks stay disarmed: an older backend's silence is normal, not fatal. */
  private peerSendsHeartbeat = false
  /** The socket already routed through onSocketDead. forceReconnect drives that
   *  path by hand, and the real 'close' event then arrives for the same socket. */
  private deadSocket: TransportSocket | null = null
  /** A fresh socket dialled beside the probed one on resume: whichever
   *  answers first wins (see raceFreshSocket). */
  private spare: TransportSocket | null = null
  /** Defaults true so a caller that never reports keeps always-retry. */
  private online = true
  /** When set, authenticate with an `auth` frame instead of a URL token. */
  private auth: WsAuth | null = null
  /** The minted session is transmitted exactly once, so the owner must persist
   *  it here or the device has to pair again. */
  onSessionIssued: ((session: string) => void) | null = null
  /** The scopes each accepted `authed` granted, on every (re)connect. */
  onAuthed: ((scopes: string[]) => void) | null = null
  /** Fired on each `ready`, once its capabilities are readable. */
  onBackendReady: (() => void) | null = null
  /** Fired on every frame received, for timing marks. */
  onFrame: (() => void) | null = null
  /** Fired when a machine requires first-time approval for this browser key. */
  onPendingApproval: ((notice: PendingBrowserApprovalNotice) => void) | null = null
  private readonly watchdog: ReturnType<typeof setInterval>
  private webRenewalTimer: ReturnType<typeof setTimeout> | null = null
  private webMachineId: string | null = null
  private webHelloSent = false

  private reconnecting = false
  private reconnectAttempt = 0
  private reconnectStartedAt = 0
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null
  private readonly reconnectBaseMs: number
  private readonly reconnectCapMs: number
  private readonly reconnectBudgetMs: number

  constructor(
    readonly url: string,
    private readonly timeoutMs = DEFAULT_TIMEOUT_MS,
    reconnect: WsReconnectOptions = {},
    auth: WsAuth | null = null,
    private readonly createSocket: (url: string) => TransportSocket = (url) => new WebSocket(url),
    private readonly clientCapabilities: readonly string[] = CLIENT_CAPABILITIES,
  ) {
    this.auth = auth
    this.reconnectBaseMs = reconnect.baseMs ?? RECONNECT_BASE_MS
    this.reconnectCapMs = reconnect.capMs ?? RECONNECT_CAP_MS
    this.reconnectBudgetMs = reconnect.budgetMs ?? RECONNECT_BUDGET_MS
    this.watchdog = setInterval(() => {
      this.checkSilence()
      this.pingForRtt()
    }, WATCHDOG_INTERVAL_MS)
    // Node keeps a bare interval alive; the renderer and RN ignore this.
    ;(this.watchdog as { unref?: () => void }).unref?.()
    this.dial()
  }

  /** True only while a socket is open. Callers deciding whether to SEND want
   *  this; `isAlive` answers whether the transport still exists. */
  isConnected(): boolean {
    return this.open && !this.closed
  }

  /** True until a deliberate close() or an auth rejection - a transport
   *  mid-reconnect is still alive (its subscriptions will survive). */
  isAlive(): boolean {
    return !this.closed
  }

  /** Last measured round trip of this client's own ping, null before the first. */
  rttMs(): number | null {
    return this.lastRtt
  }

  /** Only against a backend that heartbeats: an older one never answers a ping. */
  private pingForRtt(): void {
    if (this.closed || !this.open || !this.peerSendsHeartbeat) return
    const now = Date.now()
    if (now - this.lastRttPingAt < RTT_PING_INTERVAL_MS) return
    this.lastRttPingAt = now
    this.rawSend(encodeFrame({ k: 'ping', t: now }))
  }

  /** A half-open connection reports OPEN indefinitely, so elapsed silence is
   *  the only signal a client that cannot send protocol pings has. */
  private checkSilence(): void {
    if (this.closed || !this.open) return
    // Silence only means death if the peer would otherwise be talking. A
    // pre-heartbeat backend never pings, and arming this against one tears down
    // a healthy idle connection every 40s forever.
    if (!this.peerSendsHeartbeat) return
    if (Date.now() - this.lastFrameAt < SILENCE_LIMIT_MS) return
    log.warn('no frames for', `${SILENCE_LIMIT_MS}ms - treating socket as dead`, this.url)
    this.forceReconnect()
  }

  /** Tear down and re-dial now. For the watchdog, and for a foreground resume
   *  after long enough that the OS has probably killed the socket silently. */
  forceReconnect(): void {
    if (this.closed) return
    try {
      this.ws.close()
    } catch (err) {
      log.warn('forceReconnect on an already-dead socket', err)
    }
    // `close()` on a half-open socket can hang without firing 'close', so drive
    // the dead path directly. Its real 'close' may still arrive, hence the
    // guard in onSocketDead - otherwise redialCount counts double.
    this.onSocketDead(this.ws, null)
    // The socket is known dead, so the first re-dial skips the backoff.
    if (this.reconnectTimer) this.redialNow()
  }

  /**
   * Foreground return. JS timers do not run while the app is suspended, and
   * the OS may have killed the socket meanwhile, so never trust the state as
   * it was left: a live socket gets a probe while a fresh socket dials beside
   * it, and a transport waiting out a backoff or parked for an online report
   * that never came dials now. A dial already in flight is left to finish.
   */
  resume(timeoutMs = 3_000): void {
    if (this.closed) return
    if (this.open) {
      this.probe(timeoutMs)
      this.raceFreshSocket()
      return
    }
    if (!this.reconnecting) return
    if (this.reconnectTimer === null && this.online) return
    this.redialNow()
  }

  private redialNow(): void {
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer)
      this.reconnectTimer = null
    }
    if (this.ws !== this.deadSocket) {
      try {
        this.ws.close()
      } catch (err) {
        log.warn('closing a superseded socket on redial', err)
      }
    }
    this.reconnectAttempt = 0
    this.dial()
  }

  /** Round-trip a ping and reconnect if it goes unanswered. */
  probe(timeoutMs = 3_000): void {
    if (this.closed || !this.open) return
    // An older backend does not answer a ping, so acting on the silence would
    // reconnect on every foreground rather than only on a dead socket.
    if (!this.peerSendsHeartbeat) return
    const before = this.receivedFrames
    const socket = this.ws
    this.rawSend(encodeFrame({ k: 'ping', t: Date.now() }))
    setTimeout(() => {
      if (this.closed || !this.open || this.ws !== socket) return
      if (this.receivedFrames !== before) return
      log.warn('probe went unanswered, reconnecting', this.url)
      if (!this.spare) {
        this.forceReconnect()
        return
      }
      // A fresh socket is already dialing; it takes over when it opens, and
      // the backoff waits for it to fail (see raceFreshSocket).
      closeQuietly(socket)
      this.onSocketDead(socket, null)
      if (this.reconnectTimer) {
        clearTimeout(this.reconnectTimer)
        this.reconnectTimer = null
      }
    }, timeoutMs)
  }

  /**
   * A phone's socket can be half-open after a suspension and never answer the
   * probe. A frame on the old socket first drops the fresh one unused; the
   * fresh one opening first replaces the old, which saves the probe timeout.
   * An older backend that never answers a ping always reconnects here.
   */
  private raceFreshSocket(): void {
    if (this.spare) return
    const old = this.ws
    const before = this.receivedFrames
    const spare = this.createSocket(this.url)
    this.spare = spare
    spare.addEventListener('open', () => {
      if (this.spare !== spare) return
      this.spare = null
      if (this.closed || this.ws !== old || this.receivedFrames !== before) {
        closeQuietly(spare)
        return
      }
      log.info('fresh socket answered before the old one, replacing it', this.url)
      if (this.open) {
        closeQuietly(old)
        this.onSocketDead(old, null)
      }
      if (this.reconnectTimer) {
        clearTimeout(this.reconnectTimer)
        this.reconnectTimer = null
      }
      this.reconnectAttempt = 0
      this.attach(spare, true)
    })
    const lost = (): void => {
      if (this.spare !== spare) return
      this.spare = null
      // A probe timeout left the redial to this socket.
      if (!this.closed && !this.open && this.ws === old) this.scheduleRedial()
    }
    spare.addEventListener('close', lost)
    spare.addEventListener('error', lost)
  }

  private dropSpare(): void {
    const spare = this.spare
    if (!spare) return
    this.spare = null
    closeQuietly(spare)
  }

  private rawSend(encoded: string): void {
    try {
      this.ws.send(encoded)
    } catch (err) {
      log.warn('send on a dead socket', err)
    }
  }

  private dial(): void {
    this.attach(this.createSocket(this.url), false)
  }

  /** Make `sock` the current socket; `opened` when it is already open. */
  private attach(sock: TransportSocket, opened: boolean): void {
    this.ws = sock
    this.peerSendsHeartbeat = false
    // Every handler guards on `sock === this.ws` so a superseded socket's late
    // events (a slow close from an abandoned dial) can't corrupt current state.
    const onOpen = (): void => {
      if (sock !== this.ws || this.closed) return
      this.open = true
      this.lastFrameAt = Date.now()
      if (this.reconnecting) {
        log.info('reconnected', this.url)
        this.reconnecting = false
        this.reconnectAttempt = 0
      }
      this.redialCount = 0
      this.lastCloseCode = null
      // Hold live events until the replay lands, so a resumed client does not
      // see turn N+1 before the turn N it missed.
      this.resumeHold = []
      this.webHelloSent = false
      // Browser challenge-response auth waits for the server's `challenge` frame
      // before sending `auth` + `hello` and flushing queued invokes.
      if (this.auth?.webAuthProvider) {
        this.onStateChange?.('connected')
        return
      }
      // Before hello: the server refuses everything until this lands.
      if (this.auth) this.rawSend(encodeFrame({ k: 'auth', ...this.auth }))
      // Guarded: a throw here would skip onStateChange and the outbox flush
      // below, leaving the UI on "connecting" with this.open already true.
      this.sendHelloAndFlush(sock)
      this.onStateChange?.('connected')
    }
    if (opened) onOpen()
    else sock.addEventListener('open', onOpen)
    sock.addEventListener('message', (ev: MessageEvent) => {
      if (sock !== this.ws) return
      this.lastFrameAt = Date.now()
      const frame = decodeFrame(typeof ev.data === 'string' ? ev.data : String(ev.data))
      if (frame) {
        this.receivedFrames++
        this.dropSpare()
        this.onFrame?.()
        this.dispatch(frame)
      }
    })
    // 'close' and 'error' both funnel here. A refused connect fires only
    // 'error' on some WebSocket impls (Node 22's undici) - without this, the
    // first failed dial silently killed the whole re-dial chain. Spec-compliant
    // impls fire both for one failure, hence the settled guard.
    let settled = false
    const onDead = (ev?: CloseEvent): void => {
      if (settled) return
      settled = true
      this.onSocketDead(sock, typeof ev?.code === 'number' ? ev.code : null)
    }
    sock.addEventListener('close', onDead)
    sock.addEventListener('error', () => onDead())
  }

  private onSocketDead(sock: TransportSocket, code: number | null): void {
    if (sock !== this.ws || this.closed || sock === this.deadSocket) return
    this.deadSocket = sock
    this.open = false
    this.resumeHold = null
    // In-flight invokes are genuinely lost - their responses died with the
    // socket. Queued (unsent) ones stay pending and flush after the re-dial.
    for (const [id, entry] of this.pending) {
      if (!entry.sent) continue
      clearTimeout(entry.timer)
      entry.reject(new Error('WebSocket closed'))
      this.pending.delete(id)
    }
    this.lastCloseCode = code
    this.lastCloseReason = classifyCloseCode(code, Boolean(this.auth?.webAuthProvider))
    // Auth rejection, revocation, approval-pending and pin mismatch stop retries.
    if (this.lastCloseReason === 'blocked') {
      log.error('connection blocked, closing transport', { code })
      this.authRejected = code === CLOSE_UNAUTHORIZED
      this.certificateChanged = code === CERTIFICATE_CHANGED_CLOSE
      this.approvalRequired = code === BROWSER_APPROVAL_REQUIRED_CLOSE
      this.browserRevoked = code === BROWSER_REVOKED_CLOSE
      this.shutdown()
      this.onStateChange?.('closed')
      return
    }
    this.redialCount++
    this.scheduleRedial()
    this.onStateChange?.('reconnecting')
  }

  /**
   * With the radio off, re-dialling is a guaranteed failure on a timer that
   * also inflates the backoff, so the first attempt after signal returns is
   * delayed by up to the cap. Pausing makes that reconnect immediate.
   */
  setOnline(online: boolean): void {
    if (this.online === online || this.closed) return
    this.online = online
    if (!online) {
      if (this.reconnectTimer) {
        clearTimeout(this.reconnectTimer)
        this.reconnectTimer = null
      }
      return
    }
    // Only dial if we were actually waiting to. A live socket is left alone;
    // the watchdog owns deciding whether it survived.
    if (this.reconnecting && !this.open) {
      // Close the previous socket first. A dial in flight when the network
      // dropped is never reaped by our own handlers (they all bail on
      // `sock !== this.ws`), so it would linger until the server's auth grace.
      try {
        this.ws?.close()
      } catch (err) {
        log.warn('closing a superseded socket on reconnect', err)
      }
      this.reconnectAttempt = 0
      this.dial()
    }
  }

  private scheduleRedial(): void {
    if (this.reconnectTimer) return
    if (!this.reconnecting) {
      this.reconnecting = true
      this.reconnectStartedAt = Date.now()
      log.warn('socket closed unexpectedly, reconnecting', this.url)
    }
    // Never terminally give up on our own: the connection manager owns
    // liveness and close()s us on real disconnects. A self-shutdown here
    // wedged permanently - the manager can sit at 'connected' (tunnel up,
    // server crash-looping) so no status edge would ever replace a transport
    // that closed itself. Keep re-dialing at the cap; log past the budget so
    // a long outage is visible.
    if (Date.now() - this.reconnectStartedAt >= this.reconnectBudgetMs && this.reconnectAttempt % 10 === 0) {
      log.error(`still reconnecting after ${Math.round((Date.now() - this.reconnectStartedAt) / 1000)}s`, this.url)
    }
    // Offline: stay reconnecting but arm no timer; setOnline dials on signal.
    if (!this.online) return
    this.reconnectAttempt++
    // Jittered, so a fleet dropped by one event does not come back in lockstep.
    const delay = reconnectDelay(this.reconnectAttempt, {
      baseMs: this.reconnectBaseMs,
      capMs: this.reconnectCapMs,
      jitter: 0.25,
    })
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null
      if (this.closed) return
      this.dial()
    }, delay)
  }

  /** Terminal teardown: reject everything outstanding and stop re-dialing. */
  private shutdown(): void {
    this.closed = true
    this.open = false
    this.dropSpare()
    this.resumeHold = null
    clearInterval(this.watchdog)
    if (this.webRenewalTimer) {
      clearTimeout(this.webRenewalTimer)
      this.webRenewalTimer = null
    }
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer)
      this.reconnectTimer = null
    }
    for (const { reject, timer } of this.pending.values()) {
      clearTimeout(timer)
      reject(new Error('transport closed'))
    }
    this.pending.clear()
    this.outbox.length = 0
  }

  /** Queues (or sends) a frame. Returns false when the transport is closed or
   *  the disconnected-queue bound is hit - callers surface that as they fit. */
  private write(frame: Extract<WsFrame, { ch: string }>, id?: number): boolean {
    if (this.closed) {
      log.warn('dropping frame after close', frame.ch)
      return false
    }
    const encoded = encodeFrame(frame)
    if (this.open) {
      this.ws.send(encoded)
      if (id !== undefined) {
        const entry = this.pending.get(id)
        if (entry) entry.sent = true
      }
      return true
    }
    if (this.outbox.length >= MAX_QUEUED_FRAMES) {
      log.warn('disconnected-queue bound hit, dropping frame', frame.ch)
      return false
    }
    this.outbox.push({ encoded, id })
    return true
  }

  private dispatch(frame: WsFrame): void {
    if (frame.k === 'res') {
      const entry = this.pending.get(frame.id)
      if (!entry) return
      clearTimeout(entry.timer)
      this.pending.delete(frame.id)
      if (frame.ok) entry.resolve(frame.result)
      else entry.reject(new Error(frame.error))
      return
    }
    if (frame.k === 'ping') {
      this.peerSendsHeartbeat = true
      this.rawSend(encodeFrame({ k: 'pong', t: frame.t }))
      return
    }
    if (frame.k === 'pong') {
      const rtt = Date.now() - frame.t
      if (rtt >= 0 && rtt < RTT_MAX_MS) this.lastRtt = rtt
      return
    }
    if (frame.k === 'ready') {
      this.peerSendsHeartbeat = true
      this.onReady(frame)
      return
    }
    if (frame.k === 'challenge') {
      this.onChallenge(frame)
      return
    }
    if (frame.k === 'authed') {
      if (!frame.ok) {
        if (frame.pendingApproval) {
          this.pendingApproval = frame.pendingApproval
          this.onPendingApproval?.(frame.pendingApproval)
        }
        // A verdict, not a blip; the 4001/4004 close that follows is terminal.
        log.error('backend refused our credential', frame.error)
        return
      }
      if (frame.session) {
        // Swap in the session at once, so a reconnect before the owner has
        // persisted it still authenticates.
        this.auth = { session: frame.session, device: this.auth?.device }
        this.onSessionIssued?.(frame.session)
      }
      if (this.auth?.webAuthProvider && !this.webHelloSent) {
        this.webHelloSent = true
        this.sendHelloAndFlush(this.ws)
      }
      if (this.auth?.webAuthProvider && frame.sessionExpiresAt && frame.nextChallenge && this.webMachineId) {
        this.scheduleWebRenewal(frame.sessionExpiresAt, frame.nextChallenge, this.webMachineId)
      }
      this.onAuthed?.(frame.scopes)
      return
    }
    if (frame.k === 'evt') {
      // Live frames wait for the replay so ordering is preserved.
      if (this.resumeHold !== null && frame.seq !== undefined && frame.seq > this.lastSeq) {
        this.resumeHold.push(frame)
        return
      }
      this.applyEvent(frame)
    }
  }

  private sendHelloAndFlush(sock: TransportSocket): void {
    this.rawSend(
      encodeFrame({
        k: 'hello',
        since: this.lastSeq,
        epoch: this.epoch ?? undefined,
        capabilities: [...this.clientCapabilities],
      }),
    )
    for (const frame of this.outbox.splice(0)) {
      sock.send(frame.encoded)
      if (frame.id !== undefined) {
        const entry = this.pending.get(frame.id)
        if (entry) entry.sent = true
      }
    }
  }

  private onChallenge(frame: Extract<WsFrame, { k: 'challenge' }>): void {
    const provider = this.auth?.webAuthProvider
    if (!provider || this.closed) return
    this.webMachineId = frame.machineId
    const sock = this.ws
    void provider({ nonce: frame.nonce, machineId: frame.machineId })
      .then((ans) => {
        if (this.closed || sock !== this.ws) return
        this.rawSend(
          encodeFrame({
            k: 'auth',
            webTicket: ans.ticket,
            browserPublicKeyJwk: ans.browserPublicKeyJwk,
            challengeSig: ans.challengeSig,
            device: ans.device ?? this.auth?.device,
          }),
        )
      })
      .catch((err) => {
        log.warn('failed to fetch or sign web auth ticket', err)
      })
  }

  private scheduleWebRenewal(sessionExpiresAt: number, nextChallenge: string, machineId: string): void {
    if (this.webRenewalTimer) {
      clearTimeout(this.webRenewalTimer)
      this.webRenewalTimer = null
    }
    const provider = this.auth?.webAuthProvider
    if (!provider || this.closed) return
    // Renew 5 minutes before expiry (or halfway through shorter test sessions).
    const remainingMs = Math.max(0, sessionExpiresAt - Date.now())
    const leadMs = Math.min(5 * 60_000, Math.floor(remainingMs / 2))
    const delayMs = Math.max(1_000, remainingMs - leadMs)
    const sock = this.ws
    this.webRenewalTimer = setTimeout(() => {
      this.webRenewalTimer = null
      if (this.closed || !this.open || sock !== this.ws) return
      void provider({ nonce: nextChallenge, machineId })
        .then((ans) => {
          if (this.closed || !this.open || sock !== this.ws) return
          this.rawSend(
            encodeFrame({
              k: 'auth',
              webTicket: ans.ticket,
              browserPublicKeyJwk: ans.browserPublicKeyJwk,
              challengeSig: ans.challengeSig,
              device: ans.device ?? this.auth?.device,
            }),
          )
        })
        .catch((err) => {
          log.warn('in-place web ticket renewal failed', err)
        })
    }, delayMs)
    ;(this.webRenewalTimer as { unref?: () => void }).unref?.()
  }

  private onReady(frame: Extract<WsFrame, { k: 'ready' }>): void {
    this.capabilities = new Set(frame.capabilities ?? [])
    if (frame.machine) this.lastMachineDescriptor = frame.machine
    this.onBackendReady?.()
    const epochChanged = this.epoch !== null && this.epoch !== frame.epoch
    this.epoch = frame.epoch
    if (epochChanged || frame.gap) {
      // The backend restarted, or it had already evicted what we missed. Both
      // mean the local view is incomplete and only a re-seed fixes it.
      log.warn(epochChanged ? 'backend restarted, re-seeding' : 'replay gap, re-seeding', this.url)
      this.lastSeq = frame.seq
      this.resumeHold = null
      this.onResumeGap?.()
      return
    }
    // Sort rather than trust arrival order: the server broadcasts to a new
    // socket before it processes that socket's hello, so a live event can land
    // first and would otherwise advance lastSeq past the whole replay.
    const held = this.resumeHold ?? []
    this.resumeHold = null
    held.sort((a, b) => (a.seq ?? 0) - (b.seq ?? 0))
    for (const evt of held) this.applyEvent(evt)
    // Baseline even with no event yet, or the next hello cannot tell events
    // from before this socket from events missed after it.
    this.lastSeq = Math.max(this.lastSeq, frame.seq)
  }

  supportsCapability(capability: string): boolean | undefined {
    return this.capabilities?.has(capability)
  }

  machineDescriptor(): MachineDescriptor | null {
    return this.lastMachineDescriptor
  }

  private applyEvent(frame: Extract<WsFrame, { k: 'evt' }>): void {
    if (frame.seq !== undefined) {
      // A replay can overlap frames the previous socket already delivered.
      if (frame.seq <= this.lastSeq) return
      this.lastSeq = frame.seq
    }
    const set = this.listeners.get(frame.ch)
    if (set) for (const fn of set) fn(...frame.args)
  }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  invoke<T = any>(channel: string, ...args: unknown[]): Promise<T> {
    if (this.closed) return Promise.reject(new Error('transport closed'))
    // A secret is never held in the reconnect queue: it goes now or not at all.
    if (!this.open && carriesSecretArgs(channel))
      return Promise.reject(new Error('Not connected to that machine. Try again when it reconnects.'))
    // Anyone on the network path reads plain ws://, so a typed value never crosses it.
    if (channel === AgentSecretChannels.ANSWER && isSaveAnswer(args[2]) && isCleartextOffDevice(this.url))
      return Promise.reject(new Error(CLEARTEXT_SECRET_REFUSAL))
    const id = this.nextId++
    const timeoutMs = channel.startsWith('provider') ? PROVIDER_TIMEOUT_MS : this.timeoutMs
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id)
        // Purge a queued-but-unsent frame too: the re-dial flush would still
        // send it, making the remote execute a request the caller already saw
        // fail (double side effect for non-idempotent calls).
        const qi = this.outbox.findIndex((f) => f.id === id)
        if (qi >= 0) this.outbox.splice(qi, 1)
        reject(new Error(`invoke timed out: ${channel}`))
      }, timeoutMs)
      this.pending.set(id, { resolve: resolve as (v: unknown) => void, reject, timer, sent: false })
      if (!this.write({ k: 'req', id, ch: channel, args: stripTrailingUndefined(args) }, id)) {
        clearTimeout(timer)
        this.pending.delete(id)
        reject(new Error(this.closed ? 'transport closed' : `transport queue full: ${channel}`))
      }
    })
  }

  send(channel: string, ...args: unknown[]): void {
    this.write({ k: 'snd', ch: channel, args: stripTrailingUndefined(args) })
  }

  on<A extends unknown[] = unknown[]>(channel: string, handler: (...args: A) => void): () => void {
    let set = this.listeners.get(channel)
    if (!set) {
      set = new Set()
      this.listeners.set(channel, set)
    }
    const fn = handler as (...args: unknown[]) => void
    set.add(fn)
    return () => set!.delete(fn)
  }

  close(): void {
    if (this.closed) return
    this.shutdown()
    this.onStateChange?.('closed')
    try {
      this.ws.close()
    } catch (err) {
      log.warn('close() on an already-dead socket', err)
    }
  }
}

function closeQuietly(sock: TransportSocket): void {
  try {
    sock.close()
  } catch (err) {
    log.warn('closing a superseded socket', err)
  }
}
