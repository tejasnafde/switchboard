/** The limit notice read from the server inside `opencode acp` 1.x. The statuses are what 1.19.6 sent live. */
import { createServer, type Server, type ServerResponse } from 'node:http'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { AcpCompactionNotice, AcpLimitNotice } from '../../src/main/provider/adapters/acp/launch-config'
import {
  compactionInV1Message,
  limitInV1Status,
  v1StatusServer,
  watchV1Status,
} from '../../src/main/provider/adapters/opencode/v1-status'
import { listenForFetch } from './helpers/listen-for-fetch'

const NOW = 1_797_945_681_000
const freeLimit = {
  type: 'retry',
  attempt: 1,
  message: 'Free usage exceeded, subscribe to Go',
  action: { reason: 'free_tier_limit', provider: 'mock', title: 'Free limit reached' },
  next: NOW + 5_400_000,
}

describe('limitInV1Status', () => {
  it('reads a far retry as a usage limit with its reset', () => {
    expect(limitInV1Status(freeLimit, NOW)).toEqual({
      message: 'Free usage exceeded, subscribe to Go',
      limit: { limitClass: 'usage_limit', resetAt: freeLimit.next },
    })
  })

  it.each([
    [
      'a short retry, which OpenCode waits out',
      { type: 'retry', attempt: 1, message: 'Too many requests', next: NOW + 4_000 },
    ],
    ['busy', { type: 'busy' }],
    ['idle', { type: 'idle' }],
    ['a retry with no time', { type: 'retry', message: 'x' }],
    ['nothing', undefined],
  ])('ignores %s', (_name, status) => {
    expect(limitInV1Status(status, NOW)).toBeNull()
  })
})

describe('compactionInV1Message', () => {
  const summary = { id: 'm1', sessionID: 's', role: 'assistant', summary: true, time: { created: 1 } }
  const notice = { sessionId: 's', messageId: 'm1' }

  it.each([
    ['the start', summary, notice],
    ['the end', { ...summary, time: { created: 1, completed: 2 } }, { ...notice, end: { result: 'success' } }],
    [
      'a failure',
      { ...summary, time: { created: 1, completed: 2 }, error: { name: 'APIError', data: { message: 'no credit' } } },
      { ...notice, end: { result: 'failed', error: 'no credit' } },
    ],
    ['an ordinary reply', { ...summary, summary: undefined }, null],
    ['a user message with its diff summary', { ...summary, role: 'user', summary: { diffs: [] } }, null],
    ['nothing', undefined, null],
  ])('reads %s', (_name, info, expected) => {
    expect(compactionInV1Message(info)).toEqual(expected)
  })
})

describe('v1StatusServer', () => {
  it('gives each spawn its own port and password, and keeps the password out of the arguments', async () => {
    const [a, b] = await Promise.all([v1StatusServer('/p'), v1StatusServer('/p')])
    const password = a.env!.OPENCODE_SERVER_PASSWORD
    expect(password.length).toBeGreaterThanOrEqual(32)
    expect(password).not.toBe(b.env!.OPENCODE_SERVER_PASSWORD)
    expect(a.args.join(' ')).toMatch(/^--port \d+ --hostname 127\.0\.0\.1$/)
    expect(a.args.join(' ')).not.toContain(password)
  })
})

describe('watchV1Status', () => {
  let server: Server | undefined
  let stop: (() => void) | undefined
  afterEach(() => {
    stop?.()
    server?.closeAllConnections()
    server?.close()
  })

  async function serve(onEvent: (res: ServerResponse, n: number) => void, status: object = {}) {
    let streams = 0
    const seen: string[] = []
    server = createServer((req, res) => {
      seen.push(req.url!)
      if (req.headers.authorization !== `Basic ${Buffer.from('opencode:pw').toString('base64')}`)
        return void res.writeHead(401).end()
      if (req.url!.startsWith('/session/status')) return void res.end(JSON.stringify(status))
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      res.flushHeaders()
      onEvent(res, ++streams)
    })
    const port = await listenForFetch(server)
    const notices: AcpLimitNotice[] = []
    const compactions: AcpCompactionNotice[] = []
    const base = `http://127.0.0.1:${port}`
    stop = watchV1Status(
      base,
      'pw',
      '/a folder',
      (n) => notices.push(n),
      (n) => compactions.push(n),
    )
    return { notices, compactions, seen }
  }
  const far = () => ({ ...freeLimit, next: Date.now() + 5_400_000 })
  const line = (status: object) =>
    `data: ${JSON.stringify({ type: 'session.status', properties: { sessionID: 's', status } })}\n\n`

  it('reports the limit from the stream, also when an event arrives in pieces', async () => {
    const { notices, seen } = await serve((res) => {
      const text = line({ type: 'busy' }) + line(far())
      res.write(text.slice(0, 100))
      setTimeout(() => res.write(text.slice(100)), 20)
    })
    await vi.waitFor(() => expect(notices).toHaveLength(1))
    expect(seen).toContain('/event?directory=%2Fa%20folder')
  })

  it('reports a compaction from the stream', async () => {
    const info = { id: 'm1', sessionID: 's', role: 'assistant', summary: true, time: { created: 1 } }
    const { compactions } = await serve((res) =>
      res.write(`data: ${JSON.stringify({ type: 'message.updated', properties: { sessionID: 's', info } })}\n\n`),
    )
    await vi.waitFor(() => expect(compactions).toEqual([{ sessionId: 's', messageId: 'm1' }]))
  })

  it('reads the current status when it connects, and connects again after the stream ends', async () => {
    const { notices } = await serve(
      (res, n) => {
        if (n === 1) res.end()
      },
      { s: far() },
    )
    await vi.waitFor(() => expect(notices).toHaveLength(2), 4_000)
  })

  it('reports nothing after it is stopped', async () => {
    let open: ServerResponse | undefined
    const { notices } = await serve((res) => (open = res))
    await vi.waitFor(() => expect(open).toBeDefined())
    stop!()
    open!.write(line(far()))
    await new Promise((resolve) => setTimeout(resolve, 50))
    expect(notices).toEqual([])
  })
})
