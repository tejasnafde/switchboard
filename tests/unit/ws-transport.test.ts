/**
 * Loopback test for the remote boundary: a real WsHost (over a ws server) and
 * a real WsTransport (over the global WebSocket) talking the ws-protocol on an
 * ephemeral port. Proves invoke/send/emit round-trip end to end - the contract
 * a future server.js relies on - with no Electron in the loop.
 */
import { describe, it, expect, afterEach, vi } from 'vitest'
import { WebSocketServer, type AddressInfo } from 'ws'
import { WsHost } from '../../src/main/backend/ws-host'
import { WsTransport } from '../../src/shared/ws-transport'

let wss: WebSocketServer | null = null
let client: WsTransport | null = null

async function setup(port = 0): Promise<{ host: WsHost; url: string; port: number }> {
  const server = new WebSocketServer({ port })
  wss = server
  const host = new WsHost(server)
  await new Promise<void>((res, rej) => {
    server.on('listening', () => res())
    server.on('error', rej)
  })
  const actual = (server.address() as AddressInfo).port
  return { host, url: `ws://localhost:${actual}`, port: actual }
}

/** Hard-kill the current server (clients terminated, port released) - the
 *  client sees an unexpected close, as in a real tunnel drop. */
async function killServer(): Promise<void> {
  if (!wss) return
  for (const c of wss.clients) c.terminate()
  await new Promise<void>((res) => wss!.close(() => res()))
  wss = null
}

const tick = () => new Promise((r) => setTimeout(r, 30))

afterEach(async () => {
  client?.close()
  client = null
  await new Promise<void>((res) => (wss ? wss.close(() => res()) : res()))
  wss = null
})

describe('WsTransport ↔ WsHost loopback', () => {
  it('invoke round-trips args and result', async () => {
    const { host, url } = await setup()
    host.handle('echo', (x: number) => ({ got: x }))
    client = new WsTransport(url)
    expect(await client.invoke('echo', 42)).toEqual({ got: 42 })
  })

  it('invoke rejects when the handler throws', async () => {
    const { host, url } = await setup()
    host.handle('boom', () => {
      throw new Error('nope')
    })
    client = new WsTransport(url)
    await expect(client.invoke('boom')).rejects.toThrow('nope')
  })

  it('invoke rejects when no handler is registered', async () => {
    const { url } = await setup()
    client = new WsTransport(url)
    await expect(client.invoke('missing')).rejects.toThrow('no handler')
  })

  it('send (fire-and-forget) reaches a host listener', async () => {
    const { host, url } = await setup()
    const seen: number[] = []
    host.on('tick', (n: number) => seen.push(n))
    client = new WsTransport(url)
    client.send('tick', 7)
    // The send is queued until the socket opens; a round-trip guarantees it
    // flushed (FIFO) and the host processed it before we assert.
    await client.invoke('__ready__').catch(() => {})
    expect(seen).toEqual([7])
  })

  it('emit pushes an event to the client', async () => {
    const { host, url } = await setup()
    const seen: string[] = []
    client = new WsTransport(url)
    client.on('evt:x', (msg: string) => seen.push(msg))
    // wait for the client to actually connect before broadcasting
    await client.invoke('__ready__').catch(() => {})
    host.emit('evt:x', 'hi')
    await tick()
    expect(seen).toEqual(['hi'])
  })
})

describe('WsTransport re-dial (real server)', () => {
  // Small backoff so blips heal within test time; generous budget so a slow
  // CI restart never trips the give-up path in the healing tests.
  const fastReconnect = { baseMs: 30, capMs: 60, budgetMs: 10_000 }

  it('re-dials after a server restart on the same port; push subscriptions survive', async () => {
    const { host, url, port } = await setup()
    host.handle('echo', (x: number) => x)
    client = new WsTransport(url, 30_000, fastReconnect)
    const seen: string[] = []
    client.on('evt:x', (msg: string) => seen.push(msg))
    expect(await client.invoke('echo', 1)).toBe(1)
    host.emit('evt:x', 'before')
    await tick()

    await killServer()
    await tick() // let the client observe the close so the invoke below queues
    const again = await setup(port)
    again.host.handle('echo', (x: number) => x)

    // The invoke queues until the re-dial lands, then flushes - same transport
    // object, so the pre-drop subscription must keep receiving pushes.
    expect(await client.invoke('echo', 2)).toBe(2)
    again.host.emit('evt:x', 'after')
    await tick()
    expect(seen).toEqual(['before', 'after'])
    expect(client.isAlive()).toBe(true)
  })

  it('queues an invoke made while reconnecting and flushes it after the re-dial', async () => {
    const { host, url, port } = await setup()
    host.handle('echo', (x: number) => x)
    client = new WsTransport(url, 30_000, fastReconnect)
    expect(await client.invoke('echo', 1)).toBe(1)

    await killServer()
    await tick() // let the close event land so the invoke below queues instead of hitting a dead socket
    const queued = client.invoke('echo', 2)

    const again = await setup(port)
    again.host.handle('echo', (x: number) => x)
    expect(await queued).toBe(2)
  })

  it('a deliberate close() does not re-dial', async () => {
    const { host, url } = await setup()
    let connections = 0
    wss!.on('connection', () => connections++)
    host.handle('echo', (x: number) => x)
    client = new WsTransport(url, 30_000, { baseMs: 10, capMs: 20, budgetMs: 1_000 })
    expect(await client.invoke('echo', 1)).toBe(1)
    expect(connections).toBe(1)

    client.close()
    expect(client.isAlive()).toBe(false)
    await new Promise((r) => setTimeout(r, 80)) // several backoff periods
    expect(connections).toBe(1)
    await expect(client.invoke('echo', 2)).rejects.toThrow('transport closed')
  })

  it('keeps re-dialing past the budget (never self-terminates) and heals on a late restart', async () => {
    const { host, url, port } = await setup()
    host.handle('echo', (x: number) => x)
    client = new WsTransport(url, 30_000, { baseMs: 20, capMs: 40, budgetMs: 150 })
    expect(await client.invoke('echo', 1)).toBe(1)

    await killServer()
    await tick()
    // Well past the budget: still alive, still re-dialing. Only the connection
    // manager may terminally close a transport (a self-shutdown wedged
    // permanently when the manager stayed 'connected' through the outage).
    await new Promise((r) => setTimeout(r, 300))
    expect(client.isAlive()).toBe(true)

    const queued = client.invoke('echo', 2)
    const again = await setup(port)
    again.host.handle('echo', (x: number) => x)
    expect(await queued).toBe(2)
  })
})

/**
 * Fake-socket unit tests: a minimal stand-in for the browser WebSocket that
 * lets us fire 'open'/'close' and inspect exactly what was sent, without a
 * real server or waiting out real timeouts.
 */
class FakeSocket {
  static instances: FakeSocket[] = []
  private readonly listeners: Record<string, Array<(ev?: unknown) => void>> = {}
  readonly sent: string[] = []
  closed = false
  constructor(public url: string) {
    FakeSocket.instances.push(this)
  }
  addEventListener(ev: string, cb: (ev?: unknown) => void): void {
    ;(this.listeners[ev] ??= []).push(cb)
  }
  send(data: string): void {
    this.sent.push(data)
  }
  close(): void {
    this.closed = true
    this.fire('close')
  }
  fire(ev: string, arg?: unknown): void {
    for (const cb of this.listeners[ev] ?? []) cb(arg)
  }
}

describe('WsTransport (fake socket)', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
    vi.useRealTimers()
    FakeSocket.instances.length = 0
  })

  function makeOpenTransport(): { t: WsTransport; sock: FakeSocket } {
    vi.stubGlobal('WebSocket', FakeSocket)
    const t = new WsTransport('ws://fake')
    const sock = FakeSocket.instances.at(-1)!
    sock.fire('open')
    return { t, sock }
  }

  /** Frames the caller actually asked for. Every open also writes a `hello`
   *  (resume handshake) and a live socket answers pings, so positional
   *  assertions have to skip the protocol chatter. */
  function appFrames(sock: FakeSocket): Array<{ ch?: string; args?: unknown[] }> {
    return sock.sent
      .map((s) => JSON.parse(s) as { k: string; ch?: string; args?: unknown[] })
      .filter((f) => f.k === 'req' || f.k === 'snd')
  }

  it("re-arms the re-dial when a failed dial fires only 'error' (Node 22 undici never fires 'close' on a refused connect)", async () => {
    vi.useFakeTimers()
    vi.stubGlobal('WebSocket', FakeSocket)
    const t = new WsTransport('ws://fake', 30_000, { baseMs: 10, capMs: 20, budgetMs: 1_000 })
    const first = FakeSocket.instances.at(-1)!
    first.fire('open')
    first.fire('close') // server drops - re-dial chain starts

    await vi.advanceTimersByTimeAsync(15)
    const second = FakeSocket.instances.at(-1)!
    expect(second).not.toBe(first)
    second.fire('error') // refused connect: error WITHOUT close

    await vi.advanceTimersByTimeAsync(25)
    expect(FakeSocket.instances.at(-1)).not.toBe(second) // a third dial happened
    t.close()
    vi.useRealTimers()
  })

  it("does not double-schedule when an implementation fires BOTH 'error' and 'close' for one failed dial", async () => {
    vi.useFakeTimers()
    vi.stubGlobal('WebSocket', FakeSocket)
    const t = new WsTransport('ws://fake', 30_000, { baseMs: 10, capMs: 20, budgetMs: 1_000 })
    const first = FakeSocket.instances.at(-1)!
    first.fire('open')
    first.fire('close')

    await vi.advanceTimersByTimeAsync(15)
    const second = FakeSocket.instances.at(-1)!
    const countBefore = FakeSocket.instances.length
    second.fire('error')
    second.fire('close') // spec-compliant impls fire both

    await vi.advanceTimersByTimeAsync(50)
    // exactly ONE new dial chain, not two racing ones
    expect(FakeSocket.instances.length).toBe(countBefore + 1)
    t.close()
    vi.useRealTimers()
  })

  it('strips trailing undefined args before serializing (JSON would otherwise turn them into null)', () => {
    const { t, sock } = makeOpenTransport()
    t.send('files:write-file', 'repo', 'sub', 'content', undefined)
    expect(appFrames(sock)[0]?.args).toEqual(['repo', 'sub', 'content'])
  })

  it('only strips trailing undefined, leaving interior undefined as null like structured clone would not', () => {
    const { t, sock } = makeOpenTransport()
    t.send('ch', 'a', undefined, 'b')
    expect(appFrames(sock)[0]?.args).toEqual(['a', null, 'b'])
  })

  it('gives provider:* channels a longer timeout than the 30s default', async () => {
    vi.useFakeTimers()
    const { t } = makeOpenTransport()

    const rejected = vi.fn()
    t.invoke('provider:start-session').catch(rejected)
    await vi.advanceTimersByTimeAsync(30_000)
    expect(rejected).not.toHaveBeenCalled()

    await vi.advanceTimersByTimeAsync(170_001)
    expect(rejected).toHaveBeenCalled()
  })

  it('keeps the 30s default timeout for non-provider channels', async () => {
    vi.useFakeTimers()
    const { t } = makeOpenTransport()

    const rejected = vi.fn()
    t.invoke('files:read-file').catch(rejected)
    await vi.advanceTimersByTimeAsync(30_001)
    expect(rejected).toHaveBeenCalled()
  })

  it('rejects in-flight invokes on an unexpected close but queues new ones for the re-dial', async () => {
    vi.useFakeTimers()
    const { t, sock } = makeOpenTransport()
    const pending = t.invoke('ch')
    sock.fire('close')
    // The in-flight response died with the socket - genuinely lost.
    await expect(pending).rejects.toThrow('WebSocket closed')
    // A new invoke queues for the re-dial instead of rejecting.
    const rejected = vi.fn()
    void t.invoke('ch2').catch(rejected)
    await vi.advanceTimersByTimeAsync(0)
    expect(rejected).not.toHaveBeenCalled()
    t.close()
  })

  it('re-dials on the backoff schedule and flushes queued frames over the new socket', async () => {
    vi.useFakeTimers()
    const { t, sock } = makeOpenTransport()
    sock.fire('close')
    t.send('queued-ch', 1)
    void t.invoke('queued-invoke').catch(() => {})
    expect(FakeSocket.instances).toHaveLength(1) // no immediate dial

    // The ladder is jittered (+/-25%), so advance past the ceiling of the first
    // step rather than assuming an exact 500ms.
    await vi.advanceTimersByTimeAsync(700)
    expect(FakeSocket.instances).toHaveLength(2)
    const sock2 = FakeSocket.instances.at(-1)!
    sock2.fire('open')
    expect(appFrames(sock2).map((f) => f.ch)).toEqual(['queued-ch', 'queued-invoke'])
    t.close()
  })

  it('rejects invokes beyond the disconnected-queue bound instead of piling up unbounded', async () => {
    vi.useFakeTimers()
    const { t, sock } = makeOpenTransport()
    sock.fire('close')
    for (let i = 0; i < 100; i++) void t.invoke(`ch${i}`).catch(() => {})
    await expect(t.invoke('overflow')).rejects.toThrow('transport queue full')
    t.close()
  })

  it('a deliberate close() rejects new invokes and never re-dials', async () => {
    vi.useFakeTimers()
    const { t } = makeOpenTransport()
    t.close()
    expect(t.isAlive()).toBe(false)
    await expect(t.invoke('ch')).rejects.toThrow('transport closed')
    await vi.advanceTimersByTimeAsync(120_000)
    expect(FakeSocket.instances).toHaveLength(1)
  })

  // A phone updates over OTA while the desktop it pairs with updates by hand,
  // so a new client against a pre-heartbeat backend is a routine state. Acting
  // on that backend's silence tore the connection down every 40s, forever.
  it('does not tear down an idle socket to a backend that never pings', async () => {
    vi.useFakeTimers()
    const { t } = makeOpenTransport()
    await vi.advanceTimersByTimeAsync(120_000)
    expect(FakeSocket.instances).toHaveLength(1)
    t.close()
  })

  // The connection indicator shows the round trip; the client times its own
  // pings, since the server's ping carries the server's clock.
  it('measures the round trip of its own periodic ping', async () => {
    vi.useFakeTimers()
    const { t, sock } = makeOpenTransport()
    expect(t.rttMs()).toBeNull()
    sock.fire('message', { data: JSON.stringify({ k: 'ping', t: 1 }) })
    await vi.advanceTimersByTimeAsync(15_000)
    const ping = sock.sent.map((raw: string) => JSON.parse(raw)).find((f: { k: string }) => f.k === 'ping')
    expect(ping).toBeDefined()
    const now = vi.spyOn(Date, 'now').mockReturnValue(ping.t + 120)
    sock.fire('message', { data: JSON.stringify({ k: 'pong', t: ping.t }) })
    now.mockRestore()
    expect(t.rttMs()).toBe(120)
    t.close()
  })

  it('never pings a backend that does not heartbeat', async () => {
    vi.useFakeTimers()
    const { t, sock } = makeOpenTransport()
    await vi.advanceTimersByTimeAsync(60_000)
    expect(sock.sent.map((raw: string) => JSON.parse(raw)).some((f: { k: string }) => f.k === 'ping')).toBe(false)
    expect(t.rttMs()).toBeNull()
    t.close()
  })

  it('accepts a pong in the same millisecond as the probe', async () => {
    vi.useFakeTimers()
    const { t, sock } = makeOpenTransport()
    sock.fire('message', { data: JSON.stringify({ k: 'ping', t: 1 }) })
    const now = vi.spyOn(Date, 'now').mockReturnValue(1000)
    t.probe()
    sock.fire('message', { data: JSON.stringify({ k: 'pong', t: 1 }) })
    now.mockRestore()
    await vi.advanceTimersByTimeAsync(3_000)
    expect(FakeSocket.instances).toHaveLength(1)
    t.close()
  })

  it('does not let an old probe close a new socket or inherit heartbeat proof', async () => {
    vi.useFakeTimers()
    const { t, sock } = makeOpenTransport()
    sock.fire('message', { data: JSON.stringify({ k: 'ping', t: 1 }) })
    t.probe()
    t.forceReconnect()
    await vi.advanceTimersByTimeAsync(1_000)
    const next = FakeSocket.instances.at(-1)!
    next.fire('open')
    await vi.advanceTimersByTimeAsync(120_000)
    expect(FakeSocket.instances).toHaveLength(2)
    t.close()
  })

  describe('resume on foreground return', () => {
    const frames = (sock: FakeSocket): string[] => sock.sent.map((s) => (JSON.parse(s) as { k: string }).k)

    it('dials now instead of waiting out the backoff', async () => {
      vi.useFakeTimers()
      const { t, sock } = makeOpenTransport()
      sock.fire('close')
      expect(FakeSocket.instances).toHaveLength(1)

      t.resume()

      expect(FakeSocket.instances).toHaveLength(2)
      // The cancelled backoff cannot dial a third socket.
      await vi.advanceTimersByTimeAsync(60_000)
      expect(FakeSocket.instances).toHaveLength(2)
      t.close()
    })

    it('dials a transport parked offline when the online report never came', () => {
      vi.useFakeTimers()
      const { t, sock } = makeOpenTransport()
      t.setOnline(false)
      sock.fire('close')
      expect(FakeSocket.instances).toHaveLength(1)

      t.resume()

      expect(FakeSocket.instances).toHaveLength(2)
      t.close()
    })

    const ready = (sock: FakeSocket): void =>
      sock.fire('message', { data: JSON.stringify({ k: 'ready', epoch: 'e', seq: 4, replayed: 0, gap: false }) })

    it('races a fresh socket against the probe and the first to open replaces a silent one', async () => {
      vi.useFakeTimers()
      const { t, sock } = makeOpenTransport()
      ready(sock)

      t.resume()
      expect(frames(sock).at(-1)).toBe('ping')
      // The fresh socket dials at once, beside the probe.
      expect(FakeSocket.instances).toHaveLength(2)
      const spare = FakeSocket.instances.at(-1)!

      spare.fire('open')

      expect(sock.closed).toBe(true)
      expect(t.isConnected()).toBe(true)
      // It resumes from the last applied sequence and epoch.
      const hello = spare.sent
        .map((s) => JSON.parse(s) as { k: string; since?: number; epoch?: string })
        .find((f) => f.k === 'hello')
      expect(hello).toMatchObject({ since: 4, epoch: 'e' })
      // The old socket's late frames are ignored and no backoff dials a third.
      const events: unknown[] = []
      t.on('provider:event', (e) => events.push(e))
      sock.fire('message', { data: JSON.stringify({ k: 'evt', ch: 'provider:event', args: [{}], seq: 5 }) })
      expect(events).toEqual([])
      await vi.advanceTimersByTimeAsync(5_000)
      expect(FakeSocket.instances).toHaveLength(2)
      t.close()
    })

    it('keeps an answering socket and closes the fresh one unused', async () => {
      vi.useFakeTimers()
      const { t, sock } = makeOpenTransport()
      ready(sock)

      t.resume()
      const spare = FakeSocket.instances.at(-1)!
      sock.fire('message', { data: JSON.stringify({ k: 'pong', t: 1 }) })

      expect(spare.closed).toBe(true)
      // The loser opening late never authenticates or says hello.
      spare.fire('open')
      expect(spare.sent).toEqual([])
      expect(sock.closed).toBe(false)
      await vi.advanceTimersByTimeAsync(5_000)
      expect(FakeSocket.instances).toHaveLength(2)
      t.close()
    })

    it('waits for the fresh socket after an unanswered probe instead of dialing a third', async () => {
      vi.useFakeTimers()
      const { t, sock } = makeOpenTransport()
      ready(sock)

      t.resume()
      const spare = FakeSocket.instances.at(-1)!
      await vi.advanceTimersByTimeAsync(3_000)
      expect(sock.closed).toBe(true)
      expect(FakeSocket.instances).toHaveLength(2)

      // A slow fresh socket is not raced by the backoff.
      await vi.advanceTimersByTimeAsync(2_000)
      expect(FakeSocket.instances).toHaveLength(2)
      spare.fire('open')
      expect(frames(spare)).toContain('hello')
      await vi.advanceTimersByTimeAsync(5_000)
      expect(FakeSocket.instances).toHaveLength(2)
      t.close()
    })

    it('redials after a backoff when the fresh socket fails after an unanswered probe', async () => {
      vi.useFakeTimers()
      const { t, sock } = makeOpenTransport()
      ready(sock)

      t.resume()
      const spare = FakeSocket.instances.at(-1)!
      await vi.advanceTimersByTimeAsync(3_000)
      spare.fire('error')
      await vi.advanceTimersByTimeAsync(5_000)

      expect(FakeSocket.instances).toHaveLength(3)
      t.close()
    })

    it('redials at once when both the probe and the fresh socket fail', async () => {
      vi.useFakeTimers()
      const { t, sock } = makeOpenTransport()
      ready(sock)

      t.resume()
      FakeSocket.instances.at(-1)!.fire('error')
      await vi.advanceTimersByTimeAsync(3_000)

      expect(FakeSocket.instances).toHaveLength(3)
      t.close()
    })

    it('leaves a first dial that is still in flight alone', () => {
      vi.useFakeTimers()
      vi.stubGlobal('WebSocket', FakeSocket)
      const t = new WsTransport('ws://fake')

      t.resume()

      expect(FakeSocket.instances).toHaveLength(1)
      t.close()
    })
  })

  it('treats ready as heartbeat proof, so a dead socket to an older backend still redials', async () => {
    // Every backend that sends ready also answers pings; gating on heartbeat_v1
    // left a phone on an older desktop with no dead-socket recovery at all.
    vi.useFakeTimers()
    const { t, sock } = makeOpenTransport()
    sock.fire('message', { data: JSON.stringify({ k: 'ready', epoch: 'old', seq: 0, replayed: 0, gap: false }) })
    t.probe()
    await vi.advanceTimersByTimeAsync(120_000)
    expect(FakeSocket.instances.length).toBeGreaterThan(1)
    t.close()
  })

  it('arms the silence watchdog once the backend proves it speaks the heartbeat', async () => {
    vi.useFakeTimers()
    const { t, sock } = makeOpenTransport()
    sock.fire('message', { data: JSON.stringify({ k: 'ping', t: 1 }) })
    await vi.advanceTimersByTimeAsync(60_000)
    expect(FakeSocket.instances.length).toBeGreaterThan(1)
    t.close()
  })

  it('answers a ping with a pong so the backend does not presume it dead', () => {
    const { t, sock } = makeOpenTransport()
    sock.fire('message', { data: JSON.stringify({ k: 'ping', t: 7 }) })
    const pong = sock.sent.map((x) => JSON.parse(x)).find((f) => f.k === 'pong')
    expect(pong).toEqual({ k: 'pong', t: 7 })
    t.close()
  })

  it('drops send() after a deliberate close instead of queuing it into the outbox', () => {
    const { t, sock } = makeOpenTransport()
    t.close()
    const sentBefore = sock.sent.length
    t.send('ch')
    expect(sock.sent.length).toBe(sentBefore)
  })

  it('keeps capability support unknown until a ready frame proves presence or absence', () => {
    const { t, sock } = makeOpenTransport()
    expect(t.supportsCapability('worktree_creation_v1')).toBeUndefined()

    sock.fire('message', {
      data: JSON.stringify({ k: 'ready', epoch: 'old-backend', seq: 0, replayed: 0, gap: false }),
    })

    expect(t.supportsCapability('worktree_creation_v1')).toBe(false)
    t.close()
  })

  it('retains the last proven capability during reconnect and replaces it on the next ready frame', async () => {
    vi.useFakeTimers()
    const { t, sock } = makeOpenTransport()
    sock.fire('message', {
      data: JSON.stringify({
        k: 'ready',
        epoch: 'new-backend',
        seq: 0,
        replayed: 0,
        gap: false,
        capabilities: ['worktree_creation_v1'],
      }),
    })
    expect(t.supportsCapability('worktree_creation_v1')).toBe(true)

    sock.fire('close')
    expect(t.supportsCapability('worktree_creation_v1')).toBe(true)
    await vi.advanceTimersByTimeAsync(700)
    const next = FakeSocket.instances.at(-1)!
    next.fire('open')
    next.fire('message', {
      data: JSON.stringify({ k: 'ready', epoch: 'older-backend', seq: 0, replayed: 0, gap: false }),
    })

    expect(t.supportsCapability('worktree_creation_v1')).toBe(false)
    t.close()
  })
})

describe('auth rejection (4001)', () => {
  it('a 4001 close is terminal: no re-dial, authRejected set, state observer told', async () => {
    const server = new WebSocketServer({ port: 0 })
    wss = server
    // Token-gated host; the client dials without a token.
    new WsHost(server, 's3cret')
    await new Promise<void>((res) => server.on('listening', () => res()))
    const port = (server.address() as AddressInfo).port

    const states: string[] = []
    client = new WsTransport(`ws://localhost:${port}`, 500, { baseMs: 10, capMs: 20 })
    client.onStateChange = (s) => states.push(s)
    await tick()
    await tick()

    expect(client.authRejected).toBe(true)
    expect(client.isAlive()).toBe(false)
    expect(states).toContain('closed')
    // Terminal means invokes reject immediately instead of queueing forever.
    await expect(client.invoke('anything')).rejects.toThrow('transport closed')
  })

  it('a token-bearing dial against the same host connects', async () => {
    const server = new WebSocketServer({ port: 0 })
    wss = server
    const host = new WsHost(server, 's3cret')
    host.handle('ping', () => 'pong')
    await new Promise<void>((res) => server.on('listening', () => res()))
    const port = (server.address() as AddressInfo).port

    client = new WsTransport(`ws://localhost:${port}/?token=s3cret`)
    expect(await client.invoke('ping')).toBe('pong')
    expect(client.authRejected).toBe(false)
  })
})
