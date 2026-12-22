/**
 * The HTTP server inside `opencode acp` (1.x). ACP forwards no retry state: on
 * a free limit OpenCode sleeps until the reset, an hour or more, and the chat
 * shows a running turn. Its own event stream says so at once, with the reset
 * time (checked live on 1.19.6).
 */
import { randomBytes, randomInt } from 'node:crypto'
import { createServer } from 'node:net'
import { createMainLogger } from '../../../logger'
import type { AcpLimitNotice, AcpPreflight } from '../acp/launch-config'
import { opencodeServerAuth, readJsonEvents } from './sse'

const log = createMainLogger('provider:opencode:v1-status')

/** A retry this far away is a usage limit; OpenCode waits out a nearer one itself. */
export const LIMIT_WAIT_MS = 60_000
const RECONNECT_MS = 1_000
/** Below every system's range for outgoing connections, so nothing takes the port while OpenCode boots. */
const PORT_RANGE = [20_000, 32_000] as const
const PORT_TRIES = 20

/** The limit in a 1.x session status, or null. */
export function limitInV1Status(status: unknown, now: number): AcpLimitNotice | null {
  const s = status as { type?: unknown; message?: unknown; next?: unknown } | null | undefined
  if (s?.type !== 'retry' || typeof s.next !== 'number' || s.next - now < LIMIT_WAIT_MS) return null
  return {
    message: typeof s.message === 'string' && s.message ? s.message : 'Usage limit reached',
    limit: { limitClass: 'usage_limit', resetAt: s.next },
  }
}

function canListen(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const server = createServer()
    server.once('error', () => resolve(false))
    server.listen(port, '127.0.0.1', () => server.close(() => resolve(true)))
  })
}

async function freePort(): Promise<number | null> {
  for (let i = 0; i < PORT_TRIES; i++) {
    const port = randomInt(...PORT_RANGE)
    if (await canListen(port)) return port
  }
  return null
}

/** Args and env that give this spawn's server a known port and password, and the watcher that reads it. */
export async function v1StatusServer(
  cwd: string,
): Promise<Pick<AcpPreflight, 'env' | 'watchLimit'> & { args: string[] }> {
  const port = await freePort()
  if (port === null) {
    log.warn('no free port for the OpenCode status stream; this chat shows no limit notice')
    return { args: [] }
  }
  const password = randomBytes(24).toString('base64url')
  return {
    args: ['--port', String(port), '--hostname', '127.0.0.1'],
    env: { OPENCODE_SERVER_USERNAME: 'opencode', OPENCODE_SERVER_PASSWORD: password },
    watchLimit: (onLimit) => watchV1Status(`http://127.0.0.1:${port}`, password, cwd, onLimit),
  }
}

/** Follows the status of every session of this process, subagents included. Returns its stop. */
export function watchV1Status(
  base: string,
  password: string,
  cwd: string,
  onLimit: (notice: AcpLimitNotice) => void,
): () => void {
  const stop = new AbortController()
  const init = { headers: { authorization: opencodeServerAuth(password) }, signal: stop.signal }
  const query = `?directory=${encodeURIComponent(cwd)}`
  const check = (status: unknown): void => {
    const notice = limitInV1Status(status, Date.now())
    if (notice && !stop.signal.aborted) onLimit(notice)
  }
  const follow = async (): Promise<void> => {
    const stream = await fetch(`${base}/event${query}`, init)
    if (!stream.ok || !stream.body) throw new Error(`HTTP ${stream.status}`)
    // What was missed while no stream was open.
    const current = await fetch(`${base}/session/status${query}`, init)
    if (current.ok) for (const status of Object.values((await current.json()) as object)) check(status)
    await readJsonEvents(stream.body, (event) => {
      const e = event as { type?: unknown; properties?: { status?: unknown } }
      if (e.type === 'session.status') check(e.properties?.status)
    })
  }
  void (async () => {
    let warned = false
    while (!stop.signal.aborted) {
      try {
        await follow()
      } catch (err) {
        if (stop.signal.aborted) return
        if (!warned) log.warn(`OpenCode status stream failed, retrying: ${err instanceof Error ? err.message : err}`)
        warned = true
      }
      await new Promise((resolve) => setTimeout(resolve, RECONNECT_MS).unref())
    }
  })()
  return () => stop.abort()
}
