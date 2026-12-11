/**
 * Laptop to laptop over real sockets: a DualWebSocketServer + WsHost with the
 * real device session store stands in for laptop A's phone endpoint. Laptop B
 * pairs with the typed code over pinned TLS, probes the route, and reaches A
 * through the loopback relay the renderer dials. A different certificate is
 * refused before any credential is sent, and a revoke drops the relay at once.
 */
import { createMigratedDb } from './helpers/test-db'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { AddressInfo } from 'node:net'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { WebSocket } from 'ws'

vi.mock('../../src/main/logger', () => ({
  createMainLogger: () => ({ info: () => {}, warn: () => {}, error: () => {}, debug: () => {} }),
}))

const { DualWebSocketServer, loadOrCreateTlsIdentity } = await import('../../src/main/backend/tls')
const { WsHost } = await import('../../src/main/backend/ws-host')
const sessions = await import('../../src/main/backend/device-sessions')
const { PHONE_SCOPES } = await import('../../src/shared/device-auth')
const { PeerClient, probePeerRoute, observeFingerprint, PinMismatchError } =
  await import('../../src/main/machines/peer-client')
const { PeerRelay } = await import('../../src/main/machines/peer-relay')
const { decodeFrame, encodeFrame } = await import('../../src/shared/ws-protocol')

const cleanups: Array<() => void | Promise<void>> = []
afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) await fn()
})

beforeEach(() => {
  createMigratedDb()
})

const LAPTOP_B = { installId: 'hub-bbbbbbbb-2222', name: 'Laptop B', platform: 'macos' as const }

async function laptopA(): Promise<{ url: string; fingerprint: string; host: InstanceType<typeof WsHost> }> {
  const dir = mkdtempSync(join(tmpdir(), 'sb-peer-test-'))
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
  const identity = loadOrCreateTlsIdentity(dir)
  const wss = new DualWebSocketServer(0, '127.0.0.1', identity)
  await new Promise<void>((resolve) => wss.once('listening', () => resolve()))
  const host = new WsHost(
    wss,
    undefined,
    {
      redeem: (pairing, label, context) => sessions.redeemPairingCode(pairing, label, [...PHONE_SCOPES], context),
      authenticate: (session, context) => {
        const found = sessions.authenticateSession(session, context)
        return found ? { id: found.id, scopes: found.scopes } : null
      },
    },
    true,
  )
  host.handle('test:echo', (value: unknown) => ({ echoed: value }))
  sessions.setRevocationListener((id) => host.disconnectSession(id))
  cleanups.push(() => {
    sessions.setRevocationListener(null)
    host.dispose()
    wss.close()
  })
  const port = (wss.address() as AddressInfo).port
  return { url: `wss://127.0.0.1:${port}`, fingerprint: identity.fingerprint, host }
}

async function pairB(a: { url: string; fingerprint: string }): Promise<string> {
  const card = sessions.createPairingCode(Date.now(), { kind: 'laptop', scopes: ['move', 'terminal'], mutual: true })
  const opened = await PeerClient.open(
    a.url,
    a.fingerprint,
    { pairing: card.shortCode!, label: 'Laptop B', device: LAPTOP_B },
    5_000,
  )
  opened.client.close()
  expect(opened.scopes).toEqual(['chat', 'move', 'terminal'])
  return opened.session!
}

describe('pairing over pinned TLS', () => {
  it('shows the certificate it reached, then pairs with the typed code', async () => {
    const a = await laptopA()
    expect(await observeFingerprint(a.url)).toBe(a.fingerprint)
    const session = await pairB(a)
    expect(session.length).toBeGreaterThan(20)
    expect(sessions.listSessions()[0]).toMatchObject({ label: 'Laptop B', identity: LAPTOP_B })
  })

  it('refuses a different certificate before the code is sent', async () => {
    const a = await laptopA()
    const card = sessions.createPairingCode(Date.now(), { kind: 'laptop', scopes: [] })
    await expect(
      PeerClient.open(a.url, 'ab'.repeat(32), { pairing: card.code, label: 'x' }, 5_000),
    ).rejects.toBeInstanceOf(PinMismatchError)
    // The code was never presented, so it is still usable.
    expect(sessions.readPairingCode()?.usedAt).toBeUndefined()
    expect(sessions.readPairingCode()?.failedAttempts).toBeUndefined()
  })
})

describe('probePeerRoute', () => {
  it('answers ok, pin mismatch, unauthorized and unreachable', async () => {
    const a = await laptopA()
    const session = await pairB(a)
    expect(await probePeerRoute(a.url, a.fingerprint, session, 3_000)).toMatchObject({ ok: true })
    expect(await probePeerRoute(a.url, 'ab'.repeat(32), session, 3_000)).toMatchObject({
      ok: false,
      reason: 'pin_mismatch',
    })
    expect(await probePeerRoute(a.url, a.fingerprint, 'not-a-session', 3_000)).toMatchObject({
      ok: false,
      reason: 'unauthorized',
    })
    expect(await probePeerRoute('wss://127.0.0.1:1', a.fingerprint, session, 1_000)).toMatchObject({
      ok: false,
      reason: 'unreachable',
    })
  })
})

describe('PeerRelay', () => {
  it('carries the renderer transport to laptop A and drops it on revoke', async () => {
    const a = await laptopA()
    const session = await pairB(a)
    const dropped = vi.fn()
    const relay = new PeerRelay({ onUpstreamDropped: dropped, onPinMismatch: () => {} })
    cleanups.push(() => relay.close())
    const url = await relay.start()
    relay.setTarget({
      id: 'r1',
      machineId: 'm',
      kind: 'lan',
      priority: 10,
      endpoint: a.url,
      tlsFingerprint: a.fingerprint,
      lastOkAt: null,
      cooldownUntil: null,
    })

    const ws = new WebSocket(`${url}/?auth=frame`)
    const frames: unknown[] = []
    const closed = new Promise<number>((resolve) => ws.once('close', (code) => resolve(code)))
    await new Promise<void>((resolve, reject) => {
      ws.once('open', () => resolve())
      ws.once('error', reject)
    })
    const next = () => new Promise<unknown>((resolve) => ws.once('message', (d) => resolve(decodeFrame(d.toString()))))
    ws.send(encodeFrame({ k: 'auth', session }))
    frames.push(await next())
    ws.send(encodeFrame({ k: 'req', id: 1, ch: 'test:echo', args: ['hi'] }))
    frames.push(await next())
    expect(frames).toEqual([
      { k: 'authed', ok: true, session: undefined, scopes: ['chat', 'move', 'terminal'] },
      { k: 'res', id: 1, ok: true, result: { echoed: 'hi' } },
    ])

    sessions.revokeSessionsForInstall(LAPTOP_B.installId)
    expect(await closed).toBe(4001)
  })

  it('refuses a connection when no route is set', async () => {
    const relay = new PeerRelay({ onUpstreamDropped: () => {}, onPinMismatch: () => {} })
    cleanups.push(() => relay.close())
    const url = await relay.start()
    const ws = new WebSocket(`${url}/?auth=frame`)
    await expect(
      new Promise((resolve, reject) => {
        ws.once('open', resolve)
        ws.once('error', reject)
      }),
    ).rejects.toBeTruthy()
  })
})
