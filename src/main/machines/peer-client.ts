/**
 * The desktop's client side of a paired laptop: TLS pinned to the laptop's
 * certificate fingerprint, the auth frame, and a few requests.
 *
 * The pin is checked on the TLS socket before any credential is sent: the
 * HTTP upgrade carries no secret (`?auth=frame`), and the session or pairing
 * code goes out only in the first frame after the pin matched. A mismatch is
 * `PinMismatchError`, which callers treat as terminal (pair again), never as
 * a reason to try the next route.
 */
import { createHash, timingSafeEqual } from 'node:crypto'
import { connect as tlsConnect, type TLSSocket } from 'node:tls'
import WebSocket from 'ws'
import { decodeFrame, encodeFrame, type WsFrame } from '@shared/ws-protocol'
import type { DeviceIdentity } from '@shared/device-identity'
import type { ProbeOutcome } from './machine-supervisor'
import { createMainLogger } from '../logger'

const log = createMainLogger('machines:peer-client')

export class PinMismatchError extends Error {
  readonly code = 'pin_mismatch'
  constructor(readonly observed: string) {
    super('the laptop presented a different certificate than the one paired')
  }
}

export class PeerAuthError extends Error {
  readonly code = 'unauthorized'
}

export function certFingerprint(socket: TLSSocket): string | null {
  const cert = socket.getPeerCertificate(true)
  if (!cert || !cert.raw) return null
  return createHash('sha256').update(cert.raw).digest('hex')
}

function sameFingerprint(a: string, b: string): boolean {
  const x = Buffer.from(a, 'hex')
  const y = Buffer.from(b, 'hex')
  return x.length === 32 && x.length === y.length && timingSafeEqual(x, y)
}

export function hostPort(url: string): { host: string; port: number } {
  const parsed = new URL(url)
  return { host: parsed.hostname.replace(/^\[|\]$/g, ''), port: Number(parsed.port) }
}

/**
 * A TLS socket to `url` that is destroyed with `PinMismatchError` unless the
 * leaf certificate hashes to `fingerprint`. The CA chain is not checked: the
 * certificate is self-signed and the pin is the trust anchor.
 */
export function connectPinned(url: string, fingerprint: string): TLSSocket {
  const { host, port } = hostPort(url)
  const socket = tlsConnect({ host, port, rejectUnauthorized: false, servername: undefined })
  socket.once('secureConnect', () => {
    const observed = certFingerprint(socket)
    if (!observed || !sameFingerprint(observed, fingerprint)) socket.destroy(new PinMismatchError(observed ?? ''))
  })
  return socket
}

/** The fingerprint a machine at `url` presents, to show before a typed code is sent. */
export function observeFingerprint(url: string, timeoutMs = 5_000): Promise<string> {
  const { host, port } = hostPort(url)
  return new Promise((resolve, reject) => {
    const socket = tlsConnect({ host, port, rejectUnauthorized: false })
    const timer = setTimeout(() => {
      socket.destroy()
      reject(new Error(`no answer from ${host}:${port}`))
    }, timeoutMs)
    socket.once('secureConnect', () => {
      clearTimeout(timer)
      const fp = certFingerprint(socket)
      socket.end()
      if (fp) resolve(fp)
      else reject(new Error('the machine sent no certificate'))
    })
    socket.once('error', (err) => {
      clearTimeout(timer)
      reject(err)
    })
  })
}

export interface PeerAuth {
  session?: string
  pairing?: string
  label?: string
  device?: DeviceIdentity
}

/** An authenticated socket to a paired laptop, for the pairing calls and probes. */
export class PeerClient {
  private nextId = 1
  private readonly pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>()
  private pongWaiter: ((t: number) => void) | null = null

  private constructor(private readonly ws: WebSocket) {
    ws.on('message', (data) => this.onFrame(decodeFrame(data.toString())))
    ws.on('close', () => {
      for (const p of this.pending.values()) p.reject(new Error('connection closed'))
      this.pending.clear()
    })
  }

  /**
   * Open, check the pin, authenticate. Answers the client and what `authed`
   * said (a pairing answers its minted session here, the only time it travels).
   */
  static async open(
    url: string,
    fingerprint: string,
    auth: PeerAuth,
    timeoutMs: number,
  ): Promise<{ client: PeerClient; session?: string; scopes: string[] }> {
    return new Promise((resolve, reject) => {
      let pinError: PinMismatchError | null = null
      const ws = new WebSocket(`${url.replace(/\/$/, '')}/?auth=frame`, {
        handshakeTimeout: timeoutMs,
        createConnection: () => {
          const socket = connectPinned(url, fingerprint)
          socket.once('error', (err) => {
            if (err instanceof PinMismatchError) pinError = err
          })
          return socket
        },
      })
      let settled = false
      const timer = setTimeout(() => fail(new Error('no answer in time')), timeoutMs)
      const fail = (err: Error) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        ws.terminate()
        reject(pinError ?? err)
      }
      ws.once('error', (err) => fail(err))
      ws.once('close', (code) => fail(code === 4001 ? new PeerAuthError('refused') : new Error(`closed (${code})`)))
      ws.once('open', () => {
        ws.send(encodeFrame({ k: 'auth', ...auth } as WsFrame))
      })
      ws.once('message', (data) => {
        const frame = decodeFrame(data.toString())
        if (!frame || frame.k !== 'authed') return fail(new Error('unexpected first frame'))
        if (!frame.ok) return fail(new PeerAuthError(frame.error))
        settled = true
        clearTimeout(timer)
        ws.removeAllListeners('close')
        ws.removeAllListeners('error')
        // The close that follows reaches every pending request.
        ws.on('error', (err) => log.debug('peer socket error', err.message))
        resolve({ client: new PeerClient(ws), session: frame.session, scopes: frame.scopes })
      })
    })
  }

  invoke<T = unknown>(channel: string, args: unknown[] = [], timeoutMs = 10_000): Promise<T> {
    const id = this.nextId++
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id)
        reject(new Error(`${channel} timed out`))
      }, timeoutMs)
      this.pending.set(id, {
        resolve: (v) => {
          clearTimeout(timer)
          resolve(v as T)
        },
        reject: (e) => {
          clearTimeout(timer)
          reject(e)
        },
      })
      this.ws.send(encodeFrame({ k: 'req', id, ch: channel, args }))
    })
  }

  /** Round trip of one application ping, or null after `timeoutMs`. */
  ping(timeoutMs: number): Promise<number | null> {
    const sent = Date.now()
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.pongWaiter = null
        resolve(null)
      }, timeoutMs)
      this.pongWaiter = () => {
        clearTimeout(timer)
        this.pongWaiter = null
        resolve(Date.now() - sent)
      }
      this.ws.send(encodeFrame({ k: 'ping', t: sent }))
    })
  }

  close(): void {
    this.ws.close()
  }

  private onFrame(frame: WsFrame | null): void {
    if (!frame) return
    if (frame.k === 'res') {
      const waiter = this.pending.get(frame.id)
      if (!waiter) return
      this.pending.delete(frame.id)
      if (frame.ok) waiter.resolve(frame.result)
      else waiter.reject(new Error(frame.error))
    } else if (frame.k === 'pong') {
      this.pongWaiter?.(frame.t)
    } else if (frame.k === 'ping') {
      this.ws.send(encodeFrame({ k: 'pong', t: frame.t }))
    }
  }
}

/** One route, as the supervisor probes it: pin, auth with the stored session, ping. */
export async function probePeerRoute(
  url: string,
  fingerprint: string,
  session: string,
  timeoutMs: number,
): Promise<ProbeOutcome> {
  const started = Date.now()
  let client: PeerClient | null = null
  try {
    const opened = await PeerClient.open(url, fingerprint, { session }, timeoutMs)
    client = opened.client
    const left = Math.max(500, timeoutMs - (Date.now() - started))
    const rtt = await client.ping(left)
    return rtt === null ? { ok: false, reason: 'unreachable', message: 'no pong' } : { ok: true, rttMs: rtt }
  } catch (err) {
    if (err instanceof PinMismatchError) return { ok: false, reason: 'pin_mismatch', message: err.message }
    if (err instanceof PeerAuthError) return { ok: false, reason: 'unauthorized', message: err.message }
    return { ok: false, reason: 'unreachable', message: err instanceof Error ? err.message : String(err) }
  } finally {
    client?.close()
  }
}
