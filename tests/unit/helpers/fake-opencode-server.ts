import { createServer, type ServerResponse } from 'node:http'
import { EventEmitter } from 'node:events'
import type { AddressInfo } from 'node:net'
import type { ChildProcess } from 'node:child_process'
import type { OpencodeEvent } from '../../../src/main/provider/adapters/opencode/server/event-stream'
import { OpencodeServer } from '../../../src/main/provider/adapters/opencode/server/process'

export const SESSION = 'ses_1'

/** An in-process stand-in for `opencode serve`: answers the routes the chat uses and streams what a test pushes. */
export async function fakeOpencodeServer() {
  const calls: Array<{ method: string; path: string; body: unknown }> = []
  const streams = new Set<ServerResponse>()
  const logged: OpencodeEvent[] = []
  let seq = 0
  /** Per `METHOD path`: a status to answer with, or `hang`. */
  const faults = new Map<string, number | 'hang'>()
  const inbox: Array<{ id: string }> = []

  const http = createServer((req, res) => {
    let text = ''
    req.on('data', (chunk) => (text += chunk))
    req.on('end', () => {
      const path = (req.url ?? '').split('?')[0]
      const key = `${req.method} ${path}`
      const reply = (data: unknown) => res.end(JSON.stringify({ data }))
      if (path === '/api/event') {
        res.writeHead(200, { 'content-type': 'text/event-stream' })
        res.write('data: {"id":"evt_0","type":"server.connected","data":{}}\n\n')
        streams.add(res)
        res.on('close', () => streams.delete(res))
        return
      }
      if (path.endsWith('/log')) {
        const after = Number(new URL(req.url ?? '', 'http://x').searchParams.get('after') ?? 0)
        for (const event of logged)
          if ((event.durable?.seq ?? 0) > after) res.write(`data: ${JSON.stringify(event)}\n\n`)
        return res.end('data: {"type":"log.synced","aggregateID":"ses_1"}\n\n')
      }
      calls.push({ method: req.method ?? '', path, body: text ? JSON.parse(text) : undefined })
      const fault = faults.get(key)
      if (fault === 'hang') return
      if (fault) {
        res.statusCode = fault
        return res.end(JSON.stringify({ message: `fault ${fault}` }))
      }
      if (path === '/api/model')
        return reply([
          { id: 'big', providerID: 'acme', name: 'Big', variants: [{ id: 'high' }], limit: { context: 1000 } },
        ])
      if (key === 'GET /api/session/ses_1/inbox') return reply(inbox)
      if (key === 'POST /api/session') return reply({ id: SESSION })
      if (key === 'GET /api/session/ses_1') return reply({ id: SESSION })
      reply({})
    })
  })
  await new Promise<void>((listening) => http.listen(0, '127.0.0.1', listening))

  const child = Object.assign(new EventEmitter(), {
    signals: [] as string[],
    stdin: { end: () => exit() },
    kill: (signal: string) => {
      child.signals.push(signal)
      exit()
      return true
    },
  })
  let exit = () => {}
  const exited = new Promise<void>((done) => (exit = done))
  void exited.then(() => {
    child.emit('close')
    http.closeAllConnections()
    http.close()
  })
  const { port } = http.address() as AddressInfo
  const server = new OpencodeServer(child as unknown as ChildProcess, `http://127.0.0.1:${port}`, 'Basic x', exited)

  return {
    server,
    calls,
    faults,
    inbox,
    child,
    crash: () => exit(),
    dropStreams: () => streams.forEach((res) => res.destroy()),
    /** Logs a durable event, and streams it unless `silent`. */
    push(type: string, data: Record<string, unknown> = {}, opts: { live?: true; silent?: true } = {}) {
      const event: OpencodeEvent = {
        id: `evt_${type}`,
        type,
        created: Date.now(),
        data: { sessionID: SESSION, ...data },
        ...(opts.live ? {} : { durable: { aggregateID: SESSION, seq: ++seq } }),
      }
      if (!opts.live) logged.push(event)
      if (!opts.silent) streams.forEach((res) => res.write(`data: ${JSON.stringify(event)}\n\n`))
    },
  }
}

export type FakeOpencodeServer = Awaited<ReturnType<typeof fakeOpencodeServer>>
