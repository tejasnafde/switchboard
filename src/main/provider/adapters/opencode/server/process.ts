/**
 * One private `opencode serve --stdio` process (2.x). It listens on 127.0.0.1
 * behind a random password and exits when our end of its stdin closes, so it
 * cannot outlive Switchboard. Never `--service`: that one is shared, with the
 * keys of whoever started it.
 */
import { randomBytes } from 'node:crypto'
import type { ChildProcess } from 'node:child_process'
import spawn from 'cross-spawn'
import { withTimeout } from '@shared/promise-timeout'
import { createMainLogger } from '../../../../logger'
import { LogLines } from '../../../../secrets/log-redaction'
import { markAgentSpawnEnv } from '../../../agent-spawn-env'
import { killAgent } from '../../../kill-agent'
import { opencodeServerAuth, readJsonEvents } from '../sse'

const log = createMainLogger('provider:opencode:server')

const START_TIMEOUT_MS = 60_000
const CLOSE_TIMEOUT_MS = 2_000
export const REQUEST_TIMEOUT_MS = 10_000

/** Ports `fetch` refuses (the Fetch standard's bad ports) that a system can hand out for port 0. */
export const FETCH_BLOCKED_PORTS = new Set([
  1719, 1720, 1723, 2049, 3659, 4045, 4190, 5060, 5061, 6000, 6566, 6665, 6666, 6667, 6668, 6669, 6679, 6697, 10080,
])

export class OpencodeApiError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message)
  }
}

export class OpencodeServer {
  private closed = false

  constructor(
    private readonly child: ChildProcess,
    private readonly url: string,
    private readonly authorization: string,
    /** Resolves when the process is gone, for whatever reason. */
    readonly exited: Promise<void>,
  ) {}

  /** True once we ended it, so its exit is no failure. */
  get closing(): boolean {
    return this.closed
  }

  /** The `data` of the reply, or the reply itself when it has none. */
  async request<T>(method: string, path: string, body?: unknown, timeoutMs = REQUEST_TIMEOUT_MS): Promise<T> {
    const reply = await this.reply<T | { data: T } | null>(method, path, body, timeoutMs)
    return (reply && typeof reply === 'object' && 'data' in reply ? reply.data : reply) as T
  }

  /** The whole reply: a list keeps its cursor beside `data`. */
  async reply<T>(method: string, path: string, body?: unknown, timeoutMs = REQUEST_TIMEOUT_MS): Promise<T> {
    const res = await fetch(this.url + path, {
      method,
      headers: { authorization: this.authorization, 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    })
    const text = await res.text()
    if (!res.ok) throw new OpencodeApiError(res.status, errorMessage(text) ?? `OpenCode answered HTTP ${res.status}`)
    return (text ? JSON.parse(text) : null) as T
  }

  /** Reads an event stream until it ends or `signal` stops it. `onChunk` runs for heartbeats too. */
  async stream(
    path: string,
    signal: AbortSignal,
    onEvent: (event: unknown) => void,
    onChunk: () => void = () => {},
  ): Promise<void> {
    const res = await fetch(this.url + path, { headers: { authorization: this.authorization }, signal })
    if (!res.ok || !res.body) throw new OpencodeApiError(res.status, `event stream: HTTP ${res.status}`)
    const body = res.body as unknown as AsyncIterable<Uint8Array>
    async function* watched(): AsyncIterable<Uint8Array> {
      for await (const chunk of body) {
        onChunk()
        yield chunk
      }
    }
    await readJsonEvents(watched(), onEvent)
  }

  /** Ends the process: it exits by itself once its stdin closes, or it is killed. */
  async close(): Promise<void> {
    this.closed = true
    this.child.stdin?.end()
    await withTimeout(this.exited, CLOSE_TIMEOUT_MS, 'OpenCode exit').catch(() => killAgent(this.child))
  }

  /** For a server that stopped answering. */
  kill(): void {
    this.closed = true
    killAgent(this.child)
  }
}

function errorMessage(text: string): string | null {
  try {
    const parsed = JSON.parse(text) as { message?: unknown; data?: { message?: unknown } }
    const message = parsed.message ?? parsed.data?.message
    return typeof message === 'string' && message ? message : null
  } catch {
    return null
  }
}

export async function startOpencodeServer(input: {
  bin: string
  cwd: string
  env: Record<string, string>
}): Promise<OpencodeServer> {
  const password = randomBytes(24).toString('base64url')
  const child = spawn(input.bin, ['serve', '--stdio', '--port', '0'], {
    cwd: input.cwd,
    stdio: ['pipe', 'pipe', 'pipe'],
    env: markAgentSpawnEnv({ ...input.env, OPENCODE_PASSWORD: password }),
  })
  const lines = new LogLines((text) => log.info(`opencode serve: ${text.slice(0, 500)}`))
  child.stderr?.on('data', (data: Buffer) => lines.push(data.toString()))
  child.stdin?.on('error', (err) => log.debug('opencode serve stdin closed', err))
  const exited = new Promise<void>((done) => {
    child.once('close', (code, signal) => {
      lines.end()
      log.info(`opencode serve exited: code=${code} signal=${signal}`)
      done()
    })
  })
  const url = new Promise<string>((done, fail) => {
    let out = ''
    child.stdout?.on('data', (data: Buffer) => {
      out += data.toString()
      const end = out.indexOf('\n')
      if (end < 0) return
      try {
        done((JSON.parse(out.slice(0, end)) as { url: string }).url)
      } catch {
        fail(new Error('OpenCode did not say where its server listens'))
      }
    })
    child.once('error', fail)
    void exited.then(() => fail(new Error('OpenCode exited while starting')))
  })
  try {
    const address = await withTimeout(url, START_TIMEOUT_MS, 'OpenCode start')
    log.info(`started opencode serve pid=${child.pid}`)
    const server = new OpencodeServer(child, address, opencodeServerAuth(password), exited)
    if (!FETCH_BLOCKED_PORTS.has(Number(new URL(address).port))) return server
    log.warn('opencode serve got a port that fetch refuses, starting it again', { address })
    await server.close()
  } catch (err) {
    killAgent(child)
    throw err
  }
  return startOpencodeServer(input)
}
