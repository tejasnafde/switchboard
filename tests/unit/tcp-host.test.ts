/**
 * TcpHost: newline-delimited JSON BackendHost, the target a phone reaches
 * through Google's IAP relay (which yields a raw TCP stream, not a WebSocket).
 * Covers the auth gate, invoke/send/emit round-trips, and the two framing
 * hazards that matter on a real socket: a frame split across TCP segments and
 * several frames arriving coalesced.
 */
import { describe, it, expect, afterEach, vi } from 'vitest'
import { until } from './helpers/wait'
import { createServer, connect, type Server, type Socket } from 'node:net'
import type { AddressInfo } from 'node:net'
import { TcpHost } from '../../src/main/backend/tcp-host'
import { currentBackendRequestContext } from '../../src/main/backend/request-context'
import { ProviderChannels, TerminalChannels } from '../../src/shared/ipc-channels'
import { BACKEND_CAPABILITIES, encodeFrame } from '../../src/shared/ws-protocol'
import type { DeviceScope } from '../../src/shared/device-auth'

// Every listener, host and socket (both ends) a test opened: several tests open two.
let servers: Server[] = []
let hosts: TcpHost[] = []
let socks: Socket[] = []
let closes: Promise<void>[] = []

/** Tracks a socket and its close event, listened for from the start so none is missed. */
function track(socket: Socket): void {
  socks.push(socket)
  closes.push(new Promise((res) => socket.once('close', () => res())))
}

// Close everything and wait for each socket's close event, so TcpHost's
// "client disconnected" line never logs after the file tears down (Ubuntu CI
// failed on that). A server's own close callback fires before its sockets' close events.
afterEach(async () => {
  for (const s of socks) s.destroy()
  for (const h of hosts) h.dispose()
  await Promise.all([...closes, ...servers.map((s) => new Promise<void>((res) => s.close(() => res())))])
  servers = []
  hosts = []
  socks = []
  closes = []
  const logs = [vi.spyOn(console, 'log'), vi.spyOn(console, 'warn'), vi.spyOn(console, 'debug')]
  // Every close event has fired; one more event-loop turn catches a line logged after them.
  await new Promise((res) => setImmediate(res))
  for (const spy of logs) {
    expect(spy).not.toHaveBeenCalled()
    spy.mockRestore()
  }
})

async function boot(token?: string, scopes?: readonly DeviceScope[]): Promise<{ host: TcpHost; port: number }> {
  const s = createServer()
  servers.push(s)
  s.on('connection', track)
  const host = new TcpHost(s, token, scopes)
  hosts.push(host)
  await new Promise<void>((res) => s.listen(0, '127.0.0.1', () => res()))
  return { host, port: (s.address() as AddressInfo).port }
}

/** Collects newline-delimited frames off the socket. */
function reader(socket: Socket): { lines: unknown[]; next: () => Promise<unknown> } {
  const lines: unknown[] = []
  const waiters: Array<(v: unknown) => void> = []
  let buf = ''
  socket.setEncoding('utf8')
  socket.on('data', (chunk: string) => {
    buf += chunk
    for (;;) {
      const nl = buf.indexOf('\n')
      if (nl < 0) break
      const line = buf.slice(0, nl)
      buf = buf.slice(nl + 1)
      if (!line.trim()) continue
      const parsed = JSON.parse(line)
      const w = waiters.shift()
      if (w) w(parsed)
      else lines.push(parsed)
    }
  })
  return {
    lines,
    next: () =>
      new Promise((res) => {
        const queued = lines.shift()
        if (queued !== undefined) res(queued)
        else waiters.push(res)
      }),
  }
}

async function dial(port: number): Promise<{ socket: Socket; r: ReturnType<typeof reader> }> {
  const socket = connect(port, '127.0.0.1')
  track(socket)
  await new Promise<void>((res) => socket.on('connect', () => res()))
  return { socket, r: reader(socket) }
}

describe('TcpHost auth gate', () => {
  it('rejects a client that does not authenticate first', async () => {
    const { host, port } = await boot('s3cret')
    let called = false
    host.handle('ping', () => {
      called = true
      return 'pong'
    })
    const { socket } = await dial(port)
    socket.write(JSON.stringify({ k: 'req', id: 1, ch: 'ping', args: [] }) + '\n')
    await new Promise<void>((res) => socket.on('close', () => res()))
    expect(called).toBe(false)
  })

  it('rejects a wrong token and accepts the right one', async () => {
    const { port } = await boot('s3cret')
    const { socket } = await dial(port)
    socket.write(JSON.stringify({ k: 'auth', token: 'nope' }) + '\n')
    await new Promise<void>((res) => socket.on('close', () => res()))

    const { host: h2, port: p2 } = await boot('s3cret')
    h2.handle('ping', () => 'pong')
    const { socket: s2, r } = await dial(p2)
    s2.write(JSON.stringify({ k: 'auth', token: 's3cret' }) + '\n')
    expect(await r.next()).toMatchObject({ ok: true, result: 'authed' })
    expect(await r.next()).toMatchObject({
      k: 'ready',
      capabilities: [...BACKEND_CAPABILITIES],
    })
  })

  it('a tokenless host needs no auth frame', async () => {
    const { host, port } = await boot()
    host.handle('ping', () => 'pong')
    const { socket, r } = await dial(port)
    socket.write(JSON.stringify({ k: 'req', id: 7, ch: 'ping', args: [] }) + '\n')
    expect(await r.next()).toMatchObject({ k: 'res', id: 7, ok: true, result: 'pong' })
  })
})

describe('TcpHost framing', () => {
  it('carries the phone scopes into handlers and rejects terminal-scoped channels', async () => {
    const { host, port } = await boot()
    let terminalCalled = false
    host.handle('scope', () => currentBackendRequestContext()?.deviceScopes)
    host.handle('terminal:create', () => {
      terminalCalled = true
      return 'created'
    })
    const { socket, r } = await dial(port)

    socket.write(JSON.stringify({ k: 'req', id: 1, ch: 'scope', args: [] }) + '\n')
    expect(await r.next()).toMatchObject({ id: 1, ok: true, result: ['chat'] })
    socket.write(JSON.stringify({ k: 'req', id: 2, ch: 'terminal:create', args: [] }) + '\n')
    expect(await r.next()).toMatchObject({ id: 2, ok: false, error: expect.stringMatching(/not permitted/) })
    expect(terminalCalled).toBe(false)
  })

  it('round-trips invoke with args and rejects handler errors', async () => {
    const { host, port } = await boot()
    host.handle('add', (a: unknown, b: unknown) => (a as number) + (b as number))
    host.handle('boom', () => {
      throw new Error('nope')
    })
    const { socket, r } = await dial(port)
    socket.write(JSON.stringify({ k: 'req', id: 1, ch: 'add', args: [2, 3] }) + '\n')
    expect(await r.next()).toMatchObject({ id: 1, ok: true, result: 5 })
    socket.write(JSON.stringify({ k: 'req', id: 2, ch: 'boom', args: [] }) + '\n')
    expect(await r.next()).toMatchObject({ id: 2, ok: false, error: 'nope' })
  })

  it('reassembles a frame split across TCP segments', async () => {
    const { host, port } = await boot()
    host.handle('echo', (v: unknown) => v)
    const { socket, r } = await dial(port)
    const line = JSON.stringify({ k: 'req', id: 9, ch: 'echo', args: ['hello'] }) + '\n'
    socket.write(line.slice(0, 12))
    socket.write(line.slice(12, 25))
    socket.write(line.slice(25))
    expect(await r.next()).toMatchObject({ id: 9, ok: true, result: 'hello' })
  })

  it('handles several frames coalesced into one segment', async () => {
    const { host, port } = await boot()
    host.handle('echo', (v: unknown) => v)
    const { socket, r } = await dial(port)
    socket.write(
      JSON.stringify({ k: 'req', id: 1, ch: 'echo', args: ['a'] }) +
        '\n' +
        JSON.stringify({ k: 'req', id: 2, ch: 'echo', args: ['b'] }) +
        '\n',
    )
    expect(await r.next()).toMatchObject({ id: 1, result: 'a' })
    expect(await r.next()).toMatchObject({ id: 2, result: 'b' })
  })

  it('a payload containing newlines survives (JSON escapes them)', async () => {
    const { host, port } = await boot()
    host.handle('echo', (v: unknown) => v)
    const { socket, r } = await dial(port)
    const multiline = 'line1\nline2\nline3'
    socket.write(JSON.stringify({ k: 'req', id: 3, ch: 'echo', args: [multiline] }) + '\n')
    expect(await r.next()).toMatchObject({ id: 3, result: multiline })
  })

  it('send reaches a listener and emit pushes to the client', async () => {
    const { host, port } = await boot()
    const got: unknown[] = []
    host.on('provider:client-event', (v: unknown) => got.push(v))
    const { socket, r } = await dial(port)
    socket.write(JSON.stringify({ k: 'snd', ch: 'provider:client-event', args: ['payload'] }) + '\n')
    await until(() => expect(got).toEqual(['payload']))

    host.emit('provider:event', { type: 'content', threadId: 't1' })
    expect(await r.next()).toMatchObject({ k: 'evt', ch: 'provider:event' })
  })

  it('emit never reaches an unauthenticated socket', async () => {
    const { host, port } = await boot('s3cret')
    const { socket, r } = await dial(port)
    host.emit('provider:event', { secret: true })
    // The stream is ordered: an event sent before the auth would arrive before its reply.
    socket.write(JSON.stringify({ k: 'auth', token: 's3cret' }) + '\n')
    expect(await r.next()).toMatchObject({ ok: true, result: 'authed' })
    expect(await r.next()).toMatchObject({ k: 'ready' })
  })

  it('filters outbound events through the authenticated device scopes', async () => {
    const { host, port } = await boot(undefined, ['chat'])
    host.handle('probe', () => 'ready')
    const { socket, r } = await dial(port)
    socket.write(JSON.stringify({ k: 'req', id: 1, ch: 'probe', args: [] }) + '\n')
    expect(await r.next()).toMatchObject({ k: 'res', id: 1, ok: true })

    host.emit(TerminalChannels.OUTPUT, 'terminal-1', 'secret output')
    // The stream is ordered: had the terminal output gone out, it would arrive first.
    host.emit('provider:event', { type: 'content', threadId: 'thread-1' })
    expect(await r.next()).toMatchObject({ k: 'evt', ch: 'provider:event' })
    expect(r.lines).toHaveLength(0)
  })
})

describe('TcpHost.dispose', () => {
  it('destroys every connected client, so a listener shutdown is not held open by an IAP-tunnelled phone', async () => {
    // A raw net.Server tracks no client set of its own (unlike WebSocketServer's
    // `.clients`) - without this, a phone that never sends a FIN would keep the
    // process that owns this listener alive through shutdown.
    const { host, port } = await boot()
    const { socket: a } = await dial(port)
    const { socket: b } = await dial(port)
    const aClosed = new Promise<void>((res) => a.on('close', () => res()))
    const bClosed = new Promise<void>((res) => b.on('close', () => res()))

    host.dispose()

    await Promise.all([aClosed, bClosed])
    expect(a.destroyed).toBe(true)
    expect(b.destroyed).toBe(true)
    // Real sockets on a real listener: the close handshake is at the mercy of
    // whatever else the suite is doing. This timed out at exactly 5019ms on
    // macOS CI against vitest's 5s default, which blocked a release.
  }, 20_000)
})

describe('TcpHost resume', () => {
  const hello = (since: number, epoch?: string): string => JSON.stringify({ k: 'hello', since, epoch }) + '\n'

  it('replays what a returning client missed, then sends ready', async () => {
    const { host, port } = await boot()
    const first = await dial(port)
    first.socket.write(hello(0))
    const ready = (await first.r.next()) as { epoch: string; capabilities: string[] }
    expect(ready.capabilities).toContain('event_replay_v1')
    host.emit('provider:event', { n: 1 })
    expect(await first.r.next()).toMatchObject({ seq: 1, args: [{ n: 1 }] })
    first.socket.destroy()

    host.emit('provider:event', { n: 2 })
    host.emit('provider:event', { n: 3 })
    const second = await dial(port)
    second.socket.write(hello(1, ready.epoch))
    expect(await second.r.next()).toMatchObject({ seq: 2, args: [{ n: 2 }] })
    expect(await second.r.next()).toMatchObject({ seq: 3, args: [{ n: 3 }] })
    expect(await second.r.next()).toMatchObject({ k: 'ready', seq: 3, replayed: 2, gap: false })
  })

  it('answers a cursor from another process with gap and no replay', async () => {
    const { host, port } = await boot()
    host.emit('provider:event', { n: 1 })
    const { socket, r } = await dial(port)
    socket.write(hello(5, 'previous-process'))
    expect(await r.next()).toMatchObject({ k: 'ready', gap: true, replayed: 0 })
  })

  it('answers a same-epoch cursor of 0 with gap once anything was emitted', async () => {
    const { host, port } = await boot()
    const first = await dial(port)
    first.socket.write(hello(0))
    const { epoch } = (await first.r.next()) as { epoch: string }
    host.emit('provider:event', { n: 1 })
    const second = await dial(port)
    second.socket.write(hello(0, epoch))
    expect(await second.r.next()).toMatchObject({ k: 'ready', gap: true, replayed: 0 })
  })

  it('terminal output takes no sequence number', async () => {
    const { host, port } = await boot(undefined, ['chat', 'terminal'])
    host.handle('probe', () => 'ready')
    const { socket, r } = await dial(port)
    // A round trip proves the host has registered the client before the emit.
    socket.write(JSON.stringify({ k: 'req', id: 1, ch: 'probe', args: [] }) + '\n')
    expect(await r.next()).toMatchObject({ k: 'res', id: 1, ok: true })
    host.emit(TerminalChannels.OUTPUT, 'x')
    expect(await r.next()).not.toHaveProperty('seq')
  })

  it('an auth line with resume: true waits for the hello instead of sending ready', async () => {
    const { host, port } = await boot('s3cret')
    const { socket, r } = await dial(port)
    socket.write(JSON.stringify({ k: 'auth', token: 's3cret', resume: true }) + '\n')
    expect(await r.next()).toMatchObject({ result: 'authed' })
    host.emit('provider:event', { n: 1 })
    expect(await r.next()).toMatchObject({ k: 'evt', seq: 1 })
    socket.write(hello(0))
    expect(await r.next()).toMatchObject({ k: 'ready', seq: 1 })
  })
})

it('answers a heartbeat probe after authenticating', async () => {
  const { port } = await boot('secret')
  const { socket, r } = await dial(port)
  socket.write(JSON.stringify({ k: 'auth', token: 'secret' }) + '\n')
  expect(await r.next()).toMatchObject({ k: 'res', id: 0, ok: true, result: 'authed' })
  const ready = (await r.next()) as { capabilities: string[] }
  expect(ready.capabilities).toContain('heartbeat_v1')
  socket.write(JSON.stringify({ k: 'ping', t: 7 }) + '\n')
  expect(await r.next()).toEqual({ k: 'pong', t: 7 })
})

/**
 * The same gate the WebSocket host applies, hand-written a second time here
 * because the tunnel is NDJSON: an event an older phone cannot read must not
 * reach it over IAP either, live or through a replay.
 */
describe('TcpHost client capability gate', () => {
  const hubChange = { type: 'hub.children-changed', threadId: 'parent-1' }
  const content = { type: 'content', threadId: 'parent-1', messageId: 'm1', text: 'hi' }
  const typeOf = (frame: unknown): string => String((frame as { args: [{ type?: unknown }] }).args[0].type)

  /**
   * Dials, says hello, and returns once the host has answered `ready`. A replay
   * is written BEFORE that marker, so its events are collected on the way.
   */
  async function hello(
    port: number,
    capabilities?: string[],
    since?: number,
    epoch?: string,
  ): Promise<{
    socket: Socket
    r: ReturnType<typeof reader>
    ready: { epoch: string; seq: number }
    replayed: string[]
  }> {
    const { socket, r } = await dial(port)
    socket.write(encodeFrame({ k: 'hello', since, epoch, capabilities }) + '\n')
    const replayed: string[] = []
    for (;;) {
      const frame = (await r.next()) as { k: string; epoch: string; seq: number }
      if (frame.k === 'ready') return { socket, r, ready: frame, replayed }
      expect(frame.k).toBe('evt')
      replayed.push(typeOf(frame))
    }
  }

  it('sends a gated event to a client that advertises it', async () => {
    const { host, port } = await boot()
    const { r } = await hello(port, ['hub_children_events_v1'])
    host.emit(ProviderChannels.EVENT, hubChange)
    host.emit(ProviderChannels.EVENT, content)
    expect(typeOf(await r.next())).toBe('hub.children-changed')
    expect(typeOf(await r.next())).toBe('content')
  })

  it('holds it from a client that advertises nothing, and sends everything else', async () => {
    const { host, port } = await boot()
    const { r } = await hello(port)
    host.emit(ProviderChannels.EVENT, hubChange)
    host.emit(ProviderChannels.EVENT, content)
    // The gated event is never written, so the next frame is the one after it.
    expect(typeOf(await r.next())).toBe('content')
  })

  it('applies the same gate to a replay, so a resume is not a way in', async () => {
    const { host, port } = await boot()
    // One event first: a cursor of 0 is ambiguous and answers `gap` instead.
    host.emit(ProviderChannels.EVENT, content)
    const first = await hello(port)
    const cursor = first.ready.seq
    first.socket.destroy()
    host.emit(ProviderChannels.EVENT, hubChange)
    host.emit(ProviderChannels.EVENT, content)

    const silent = await hello(port, undefined, cursor, first.ready.epoch)
    expect(silent.replayed).toEqual(['content'])

    const reader2 = await hello(port, ['hub_children_events_v1'], cursor, first.ready.epoch)
    expect(reader2.replayed).toEqual(['hub.children-changed', 'content'])
  })
})
