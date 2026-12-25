/** Long tool outputs reach a client that asks for previews cut to their start, live and on a resume. */
import { afterEach, describe, expect, it } from 'vitest'
import { WebSocket, WebSocketServer } from 'ws'
import { createServer, connect as tcpConnect, type AddressInfo } from 'node:net'
import { setFlagCapabilities } from '../../src/main/backend/flag-capabilities'
import { TcpHost } from '../../src/main/backend/tcp-host'
import { WsHost } from '../../src/main/backend/ws-host'
import { TOOL_OUTPUT_PREVIEW_CHARS } from '../../src/shared/history-tool-previews'
import { ProviderChannels } from '../../src/shared/ipc-channels'
import { LIVE_TOOL_PREVIEWS_CAPABILITY, lightEventArgs } from '../../src/shared/live-event-previews'
import { decodeFrame, encodeFrame } from '../../src/shared/ws-protocol'

const long = 'x'.repeat(50_000)
const done = (over: object = {}) => ({
  type: 'tool.completed',
  threadId: 't1',
  toolId: 'c1',
  toolName: 'Bash',
  output: long,
  ...over,
})
const light = (event: unknown) => lightEventArgs(ProviderChannels.EVENT, [event])

describe('lightEventArgs', () => {
  it('cuts a long tool output and marks it', () => {
    const [event] = light(done({ isError: true })) as [{ output: string; preview: boolean; isError: boolean }]
    expect(event.output).toBe(`${'x'.repeat(TOOL_OUTPUT_PREVIEW_CHARS)}…`)
    expect(event).toMatchObject({ preview: true, isError: true, toolId: 'c1' })
  })

  it.each([
    ['a short output', done({ output: 'ok' })],
    ['a subagent report', done({ toolName: 'Task' })],
    ['a failed subagent step', done({ isError: true, parentToolCallId: 'agent_1' })],
    ['a child chat result', done({ toolName: 'mcp__switchboard__start_children' })],
    ['a tool the backend cannot name', done({ toolName: undefined })],
    ['a message with images', { type: 'user.message', threadId: 't1', images: [{ url: long }] }],
  ])('leaves %s whole', (_name, event) => {
    expect(light(event)).toBeNull()
  })

  it('leaves other channels alone', () => {
    expect(lightEventArgs('terminal:output', [done()])).toBeNull()
  })
})

describe('hosts', () => {
  const cleanups: Array<() => void> = []
  afterEach(() => {
    setFlagCapabilities(() => [])
    for (const fn of cleanups.splice(0)) fn()
  })
  const flagOn = () => setFlagCapabilities(() => [LIVE_TOOL_PREVIEWS_CAPABILITY])

  async function boot(): Promise<{ host: WsHost; port: number }> {
    const wss = new WebSocketServer({ port: 0, host: '127.0.0.1' })
    cleanups.push(() => wss.close())
    const host = new WsHost(wss)
    await new Promise<void>((resolve) => wss.once('listening', () => resolve()))
    return { host, port: (wss.address() as AddressInfo).port }
  }

  type Event = { output?: string; preview?: boolean }
  async function dial(port: number, capabilities: string[], since?: number, epoch?: string) {
    const socket = new WebSocket(`ws://127.0.0.1:${port}/`)
    cleanups.push(() => socket.close())
    const events: Event[] = []
    let waiting: (() => void) | undefined
    const ready = await new Promise<{ seq: number; epoch: string }>((resolve, reject) => {
      socket.on('error', reject)
      socket.on('open', () => socket.send(encodeFrame({ k: 'hello', since, epoch, capabilities })))
      socket.on('message', (data) => {
        const frame = decodeFrame(String(data))
        if (frame?.k === 'evt') {
          events.push(frame.args[0] as Event)
          waiting?.()
        } else if (frame?.k === 'ready') resolve(frame)
      })
    })
    const next = async (): Promise<Event> => {
      if (events.length === 0) await new Promise<void>((resolve) => (waiting = resolve))
      return events.shift()!
    }
    return { ready, next }
  }

  it('sends the short copy only to the client that asked, live and on a resume', async () => {
    flagOn()
    const { host, port } = await boot()
    host.emit(ProviderChannels.EVENT, { type: 'status', threadId: 't1', status: 'running' })
    const phone = await dial(port, [LIVE_TOOL_PREVIEWS_CAPABILITY])
    const desktop = await dial(port, [])
    host.emit(ProviderChannels.EVENT, done())
    expect(await phone.next()).toMatchObject({ preview: true })
    expect((await desktop.next()).output).toBe(long)

    const { seq, epoch } = phone.ready
    expect(await (await dial(port, [LIVE_TOOL_PREVIEWS_CAPABILITY], seq, epoch)).next()).toMatchObject({
      preview: true,
    })
    expect((await (await dial(port, [], seq, epoch)).next()).output).toBe(long)
  })

  it('sends everything whole while the switch is off', async () => {
    const { host, port } = await boot()
    const phone = await dial(port, [LIVE_TOOL_PREVIEWS_CAPABILITY])
    host.emit(ProviderChannels.EVENT, done())
    expect((await phone.next()).output).toBe(long)
  })

  it('does the same through the IAP host', async () => {
    flagOn()
    const server = createServer()
    const host = new TcpHost(server)
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
    const socket = tcpConnect((server.address() as AddressInfo).port, '127.0.0.1')
    cleanups.push(() => {
      socket.destroy()
      host.dispose()
      server.close()
    })
    const event = await new Promise<Event>((resolve) => {
      let buffered = ''
      socket.on('data', (chunk) => {
        buffered += String(chunk)
        for (let end = buffered.indexOf('\n'); end >= 0; end = buffered.indexOf('\n')) {
          const frame = decodeFrame(buffered.slice(0, end))
          buffered = buffered.slice(end + 1)
          if (frame?.k === 'ready') host.emit(ProviderChannels.EVENT, done())
          if (frame?.k === 'evt') resolve(frame.args[0] as Event)
        }
      })
      socket.write(encodeFrame({ k: 'hello', capabilities: [LIVE_TOOL_PREVIEWS_CAPABILITY] }) + '\n')
    })
    expect(event).toMatchObject({ preview: true })
  })
})
