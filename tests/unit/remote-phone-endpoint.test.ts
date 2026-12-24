/**
 * A remote machine's phone listener, end to end over real sockets: the
 * desktop mints a code over the tunnel, a phone redeems it over pinned TLS and
 * gets PHONE_SCOPES only, cleartext is refused, and a revoke closes the phone.
 */
import { createMigratedDb } from './helpers/test-db'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createServer, type AddressInfo } from 'node:net'
import type { TLSSocket } from 'node:tls'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { WebSocket, WebSocketServer } from 'ws'
import { until } from './helpers/wait'

vi.mock('../../src/main/logger', () => ({
  createMainLogger: () => ({ info: () => {}, warn: () => {}, error: () => {}, debug: () => {} }),
}))

const { RemotePhoneEndpoint, registerRemotePhoneHandlers } =
  await import('../../src/main/backend/remote-phone-endpoint')
const { loadOrCreateTlsIdentity } = await import('../../src/main/backend/tls')
const { createHeadlessWsHost } = await import('../../src/server/ws-credentials')
const { MultiHost } = await import('../../src/main/backend/multi-host')
const { wsServerOptions } = await import('../../src/main/backend/ws-host')
const { AppChannels } = await import('../../src/shared/ipc-channels')
const { getSetting } = await import('../../src/main/db/database')

type Identity = ReturnType<typeof loadOrCreateTlsIdentity>

const DESKTOP_TOKEN = 'desktop-token-for-tests'
/** Loopback named as an interface, chosen as the extra one, so the test can reach it. */
const IFACES = {
  testnet0: [{ address: '127.0.0.1', family: 'IPv4', internal: false, cidr: null, mac: '', netmask: '' }],
}

const IFACES_ROUTE = { iface: 'testnet0', address: '127.0.0.1', kind: 'lan' }

const cleanups: Array<() => void | Promise<void>> = []
afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) await fn()
})

function freePort(): Promise<number> {
  return new Promise((resolve) => {
    const srv = createServer().listen(0, '127.0.0.1', () => {
      const { port } = srv.address() as AddressInfo
      srv.close(() => resolve(port))
    })
  })
}

interface Client {
  ws: WebSocket
  closed: Promise<number>
  next: (k: string) => Promise<Record<string, unknown>>
  call: (ch: string, ...args: unknown[]) => Promise<{ ok: boolean; result?: unknown; error?: string }>
}

function open(url: string): Promise<Client> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url, { rejectUnauthorized: false })
    cleanups.push(() => ws.terminate())
    const frames: Array<Record<string, unknown>> = []
    const waiters: Array<() => void> = []
    let id = 0
    ws.on('message', (raw) => {
      frames.push(JSON.parse(String(raw)))
      for (const w of waiters.splice(0)) w()
    })
    const closed = new Promise<number>((done) => ws.on('close', (code) => done(code)))
    const next = async (k: string): Promise<Record<string, unknown>> => {
      for (;;) {
        const i = frames.findIndex((f) => f.k === k)
        if (i >= 0) return frames.splice(i, 1)[0]
        await new Promise<void>((done) => waiters.push(done))
      }
    }
    const call = async (ch: string, ...args: unknown[]) => {
      const reqId = ++id
      ws.send(JSON.stringify({ k: 'req', id: reqId, ch, args }))
      for (;;) {
        const res = await next('res')
        if (res.id === reqId) return res as { ok: boolean; result?: unknown; error?: string }
      }
    }
    ws.on('error', reject)
    ws.on('open', () => resolve({ ws, closed, next, call }))
  })
}

let identity: Identity
let endpoint: InstanceType<typeof RemotePhoneEndpoint>
let tunnelPort: number

beforeEach(async () => {
  createMigratedDb()
  const dir = mkdtempSync(join(tmpdir(), 'sb-remote-phone-test-'))
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
  identity = loadOrCreateTlsIdentity(dir)
  endpoint = new RemotePhoneEndpoint({ identity: () => identity, interfaces: () => IFACES })
  cleanups.push(() => endpoint.close())

  // The backend's loopback listener, which the desktop reaches over ssh -L.
  const wss = new WebSocketServer(wsServerOptions(0, '127.0.0.1'))
  cleanups.push(() => new Promise<void>((done) => wss.close(() => done())))
  const tunnelHost = createHeadlessWsHost(wss, { desktopToken: DESKTOP_TOKEN })
  cleanups.push(() => tunnelHost.dispose())
  const host = new MultiHost(tunnelHost, endpoint)
  host.handle('terminal:spawn', () => 'shell')
  host.handle('echo', (v: unknown) => v)
  registerRemotePhoneHandlers(host, endpoint, 'vm-host-name')
  await new Promise<void>((done) => wss.on('listening', () => done()))
  tunnelPort = (wss.address() as AddressInfo).port
})

async function desktop(): Promise<Client> {
  const client = await open(`ws://127.0.0.1:${tunnelPort}/?auth=frame`)
  client.ws.send(JSON.stringify({ k: 'auth', session: DESKTOP_TOKEN }))
  expect(await client.next('authed')).toMatchObject({ ok: true })
  return client
}

async function enable(client: Client): Promise<{ port: number }> {
  const port = await freePort()
  const res = await client.call(AppChannels.REMOTE_PHONE_CONFIGURE, { enabled: true, iface: 'testnet0', port })
  expect(res).toMatchObject({ ok: true })
  await until(async () => {
    const probe = await open(`wss://127.0.0.1:${port}/?auth=frame`)
    probe.ws.terminate()
  })
  return { port }
}

describe('remote phone endpoint', () => {
  it('is off until the desktop turns it on, and saves the choice on this machine', async () => {
    const client = await desktop()
    const status = await client.call(AppChannels.REMOTE_PHONE_STATUS)
    expect(status.result).toMatchObject({ config: { enabled: false }, listening: [] })
    const refused = await client.call(AppChannels.REMOTE_PHONE_PAIR, 'Build box')
    expect(refused.ok).toBe(false)

    await enable(client)
    expect(JSON.parse(getSetting('mobilePairing.remote') ?? '{}')).toMatchObject({ enabled: true })
    const on = await client.call(AppChannels.REMOTE_PHONE_STATUS)
    expect(on.result).toMatchObject({
      listening: [{ iface: 'testnet0', address: '127.0.0.1' }],
      fingerprint: identity.fingerprint,
    })
  })

  it('mints a code over the tunnel; the phone redeems it over pinned TLS with PHONE_SCOPES only', async () => {
    const client = await desktop()
    const { port } = await enable(client)
    const pairing = await client.call(AppChannels.REMOTE_PHONE_PAIR, 'Build box')
    expect(pairing.ok).toBe(true)
    const result = pairing.result as { url: string; code: string; fingerprint: string; label: string }
    expect(result.label).toBe('Build box')
    expect(result.fingerprint).toBe(identity.fingerprint)
    expect(result.url).toBe(`ws://127.0.0.1:${port}?pair=${result.code}&name=Build%20box&fp=${identity.fingerprint}`)

    const phone = await open(`wss://127.0.0.1:${port}/?auth=frame`)
    const peer = (phone.ws as unknown as { _socket: TLSSocket })._socket.getPeerX509Certificate()
    expect(peer?.fingerprint256.replace(/:/g, '').toLowerCase()).toBe(identity.fingerprint)
    phone.ws.send(JSON.stringify({ k: 'auth', pairing: result.code, label: 'Pixel' }))
    const authed = await phone.next('authed')
    expect(authed).toMatchObject({ ok: true, scopes: ['chat'] })
    expect(typeof authed.session).toBe('string')

    expect(await phone.call('echo', 'hi')).toMatchObject({ ok: true, result: 'hi' })
    expect((await phone.call('terminal:spawn')).ok).toBe(false)
    expect((await phone.call(AppChannels.REMOTE_PHONE_PAIR, 'x')).ok).toBe(false)
    expect((await phone.call(AppChannels.MOBILE_DEVICES)).ok).toBe(false)

    // The code is one-time.
    const second = await open(`wss://127.0.0.1:${port}/?auth=frame`)
    second.ws.send(JSON.stringify({ k: 'auth', pairing: result.code, label: 'Other' }))
    expect(await second.next('authed')).toMatchObject({ ok: false })
  })

  it('refuses plain ws:// and the URL token on the phone listener', async () => {
    const client = await desktop()
    const { port } = await enable(client)
    await expect(open(`ws://127.0.0.1:${port}/?auth=frame`)).rejects.toThrow()
    const tokenDial = await open(`wss://127.0.0.1:${port}/?token=${DESKTOP_TOKEN}`)
    expect(await tokenDial.closed).toBe(4001)
  })

  it('does not listen without a TLS certificate', async () => {
    endpoint.close()
    const bare = new RemotePhoneEndpoint({ identity: () => null, interfaces: () => IFACES })
    cleanups.push(() => bare.close())
    const status = bare.configure({ enabled: true, iface: null, port: await freePort() })
    expect(status.listening).toEqual([])
    expect(status.reason).toMatch(/TLS/)
    expect(() => bare.pair('x', undefined, 'host')).toThrow()
  })

  it('binds once the address appears and offers only a bound listener to phones', async () => {
    endpoint.close()
    let ifaces: Record<string, typeof IFACES.testnet0> = {}
    const later = new RemotePhoneEndpoint({ identity: () => identity, interfaces: () => ifaces, recheckMs: 10 })
    cleanups.push(() => later.close())
    const port = await freePort()
    const first = later.configure({ enabled: true, iface: 'testnet0', port })
    expect(first.listening).toEqual([])
    expect(first.reason).toMatch(/no address on testnet0/)

    ifaces = IFACES
    await until(() => expect(later.status().listening).toEqual([IFACES_ROUTE]))
    expect(later.status().reason).toBeNull()
    expect(later.pair('Box', undefined, 'host').address).toBe('127.0.0.1')
  })

  it('reports a port already in use instead of claiming to listen', async () => {
    const client = await desktop()
    const res = await client.call(AppChannels.REMOTE_PHONE_CONFIGURE, {
      enabled: true,
      iface: 'testnet0',
      port: tunnelPort,
    })
    expect(res.ok).toBe(true)
    await until(async () => {
      const status = (await client.call(AppChannels.REMOTE_PHONE_STATUS)).result as {
        listening: unknown[]
        reason: string
      }
      expect(status.listening).toEqual([])
      expect(status.reason).toMatch(/already in use/)
    })
    expect((await client.call(AppChannels.REMOTE_PHONE_PAIR, 'x')).ok).toBe(false)
  })

  it('lists the phone for the desktop and a revoke closes its socket', async () => {
    const client = await desktop()
    const { port } = await enable(client)
    const pairing = (await client.call(AppChannels.REMOTE_PHONE_PAIR, '')).result as { code: string; label: string }
    expect(pairing.label).toBe('vm-host-name')
    const phone = await open(`wss://127.0.0.1:${port}/?auth=frame`)
    phone.ws.send(JSON.stringify({ k: 'auth', pairing: pairing.code, label: 'Pixel' }))
    expect(await phone.next('authed')).toMatchObject({ ok: true })

    const devices = (await client.call(AppChannels.MOBILE_DEVICES)).result as Array<{
      id: string
      label: string
      online: boolean
      scopes: string[]
    }>
    expect(devices).toHaveLength(1)
    expect(devices[0]).toMatchObject({ label: 'Pixel', online: true, scopes: ['chat'] })

    expect(await client.call(AppChannels.MOBILE_DEVICE_REVOKE, devices[0].id)).toMatchObject({ ok: true, result: true })
    expect(await phone.closed).toBe(4001)
    expect((await client.call(AppChannels.MOBILE_DEVICES)).result).toEqual([])
  })
})
