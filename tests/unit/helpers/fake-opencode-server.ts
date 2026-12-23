import { createServer, type ServerResponse } from 'node:http'
import { EventEmitter } from 'node:events'
import type { AddressInfo } from 'node:net'
import type { ChildProcess } from 'node:child_process'
import type { OpencodeEvent } from '../../../src/main/provider/adapters/opencode/server/event-stream'
import { FETCH_BLOCKED_PORTS, OpencodeServer } from '../../../src/main/provider/adapters/opencode/server/process'
import { writeGatePlugin } from '../../../src/main/provider/adapters/opencode/server/gate-config'
import { GATE_PLUGIN_ID, gatePluginDir } from '../../../src/main/provider/adapters/opencode/server/gate-plugin'

export const SESSION = 'ses_1'

/** An in-process stand-in for `opencode serve`: answers the routes the chat uses and streams what a test pushes. */
export async function fakeOpencodeServer() {
  writeGatePlugin()
  const calls: Array<{ method: string; path: string; body: unknown }> = []
  const streams = new Set<ServerResponse>()
  const logged: OpencodeEvent[] = []
  let seq = 0
  /** Per `METHOD path`: a status to answer with, or `hang`. */
  const faults = new Map<string, number | 'hang'>()
  const inbox: Array<{ id: string }> = []
  const agents = [
    { id: 'build', permissions: [{ action: '*', resource: '*', effect: 'allow' }] },
    { id: 'plan', permissions: [{ action: '*', resource: '*', effect: 'allow' }] },
    {
      id: 'explore',
      permissions: [
        { action: '*', resource: '*', effect: 'deny' },
        { action: 'read', resource: '*', effect: 'allow' },
      ],
    },
  ]
  /** By session id, besides the main one. */
  const sessions = new Map<string, { parentID?: string; agent?: string }>()
  const gate = { effect: 'ask', required: true }
  const mcp = [{ name: 'docs' }]
  const plugins: Array<Record<string, unknown>> = [
    { id: GATE_PLUGIN_ID, source: { type: 'local', path: gatePluginDir() }, state: { status: 'active' } },
  ]
  /** What OpenCode reads its config from. */
  const config: Array<{ type: 'directory' | 'document'; path?: string; info?: object }> = [{ type: 'document' }]
  const jobs: Array<Record<string, unknown>> = []
  let forms: Array<{ id: string }> = []
  let active = false
  let messages = 0
  let asks: Array<Record<string, unknown> & { id: string; sessionID: string }> = []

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
      if (path === '/api/agent') return reply(agents)
      if (path === '/api/command') return reply([{ name: 'review', description: 'Review changes' }])
      if (path === '/api/skill') return reply([{ id: 'pdf', name: 'PDF files', description: 'Read a PDF' }])
      if (path === '/api/form') return reply(forms)
      if (path === '/api/session/active') return reply(active ? { ses_1: {} } : {})
      const form = /\/form\/([^/]+)(\/reply)?$/.exec(path)
      if (form) {
        if (!forms.some((f) => f.id === form[1])) {
          res.statusCode = 404
          return res.end(JSON.stringify({ message: 'gone' }))
        }
        forms = forms.filter((f) => f.id !== form[1])
        return reply({})
      }
      if (path.endsWith('/prompt') || path.endsWith('/compact')) return reply({ id: `msg_${++messages}` })
      if (path === '/api/mcp') return reply(mcp)
      if (path === '/api/experimental/job') return reply(jobs)
      if (path === '/api/plugin') return reply(plugins)
      if (path === '/api/config') return reply(config)
      const added = /^\/api\/experimental\/mcp\/([^/]+)$/.exec(path)
      if (req.method === 'PUT' && added) mcp.push({ name: added[1] })
      if (path === '/api/permission/request') return reply(asks)
      if (key === 'POST /api/session/ses_1/permission') {
        if (gate.effect === 'ask')
          asks.push({
            ...JSON.parse(text),
            id: 'per_check',
            sessionID: SESSION,
            metadata: gate.required ? { required: true } : {},
          })
        return reply({ id: 'per_check', effect: gate.effect })
      }
      const replied = /\/permission\/([^/]+)\/reply$/.exec(path)
      if (replied) {
        if (!asks.some((ask) => ask.id === replied[1])) {
          res.statusCode = 404
          return res.end(JSON.stringify({ message: 'gone' }))
        }
        asks = asks.filter((ask) => ask.id !== replied[1])
        return reply({})
      }
      const other = /^\/api\/session\/([^/]+)$/.exec(path)
      if (req.method === 'GET' && other && sessions.has(other[1]))
        return reply({ id: other[1], ...sessions.get(other[1]) })
      if (req.method === 'GET' && other && other[1] !== SESSION) {
        res.statusCode = 404
        return res.end(JSON.stringify({ message: 'no session' }))
      }
      if (key === 'GET /api/session/ses_1/inbox') return reply(inbox)
      if (key === 'POST /api/session') faults.delete('GET /api/session/ses_1')
      if (key === 'POST /api/session') return reply({ id: SESSION, agent: 'build' })
      if (key === 'GET /api/session/ses_1') return reply({ id: SESSION, agent: 'build' })
      reply({})
    })
  })
  const listen = () => new Promise<void>((listening) => http.listen(0, '127.0.0.1', listening))
  await listen()
  while (FETCH_BLOCKED_PORTS.has((http.address() as AddressInfo).port)) {
    await new Promise((closed) => http.close(closed))
    await listen()
  }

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
    agents,
    mcp,
    plugins,
    jobs,
    config,
    sessions,
    gate,
    /** The answers sent, the start check's left out. */
    replies: () =>
      calls
        .filter((c) => c.path.endsWith('/reply') && !c.path.includes('per_check'))
        .map((c) => [c.path.split('/')[5], c.body]),
    /** An ask goes away on the server's side, as after a Stop there. */
    withdraw: (id: string) => (asks = asks.filter((ask) => ask.id !== id)),
    child,
    crash: () => exit(),
    dropStreams: () => streams.forEach((res) => res.destroy()),
    /** Whether OpenCode says that it works on the session. */
    setActive: (value: boolean) => (active = value),
    askForm(form: { id: string } & Record<string, unknown>) {
      forms.push(form)
      this.push('form.created', { form }, { live: true })
    },
    dropForm: (id: string) => (forms = forms.filter((form) => form.id !== id)),
    /** A tool call that asks. For a shell call it is our plugin that asks, unless `plugin` is false. */
    ask(input: {
      id?: string
      sessionID?: string
      action: string
      resources?: string[]
      tool?: string
      metadata?: object
      plugin?: false
      callId?: string
    }) {
      const { id = 'per_1', sessionID = SESSION, action, resources = ['*'], tool = action, metadata = {} } = input
      const callId = input.callId ?? `call_${id}`
      const call = { command: `${resources[0]} > out` }
      if (!input.callId) {
        this.push('session.tool.input.started', { sessionID, id: callId, name: tool })
        this.push('session.tool.called', { sessionID, id: callId, input: tool === 'shell' ? call : {} })
      }
      const ours = action === 'shell' && input.plugin !== false
      const ask = {
        id,
        sessionID,
        action,
        resources: ours ? [call.command] : resources,
        metadata: { ...(ours ? { switchboard: call } : {}), required: true, ...metadata },
        source: { type: 'tool', messageID: 'msg_a', id: callId },
      }
      asks.push(ask)
      this.push('permission.asked', ask, { live: true })
      return callId
    },
    /** Logs a durable event, and streams it unless `silent`. */
    push(type: string, data: Record<string, unknown> = {}, opts: { live?: true; silent?: true } = {}) {
      const event: OpencodeEvent = {
        id: `evt_${type}`,
        type,
        created: Date.now(),
        data: { sessionID: SESSION, assistantMessageID: 'msg_a', ...data },
        ...(opts.live ? {} : { durable: { aggregateID: String(data.sessionID ?? SESSION), seq: ++seq } }),
      }
      if (!opts.live) logged.push(event)
      if (!opts.silent) streams.forEach((res) => res.write(`data: ${JSON.stringify(event)}\n\n`))
    },
  }
}

export type FakeOpencodeServer = Awaited<ReturnType<typeof fakeOpencodeServer>>
