/**
 * A request to finish a one-way laptop pairing reaches the other laptop
 * whether it is connected when the request is made or connects later: the ask
 * is kept on its session until it is answered (paired back or declined) or
 * expires, and is pushed again when that laptop's session authenticates.
 */
import { createMigratedDb } from './helpers/test-db'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const logged = vi.hoisted(() => [] as string[])
vi.mock('../../src/main/logger', () => ({
  createMainLogger: () => ({
    info: (m: string) => logged.push(m),
    warn: (m: string) => logged.push(m),
    error: () => {},
    debug: () => {},
  }),
}))

const pairing = await import('../../src/main/machines/laptop-pairing')
const sessions = await import('../../src/main/backend/device-sessions')
const { withBackendRequestContext } = await import('../../src/main/backend/request-context')

const DOCK = 'hub-dddddddd-0001'
const HOUR = 60 * 60_000
const DOCK_DESCRIPTION = {
  installId: DOCK,
  label: 'dock',
  alwaysOn: false,
  tlsFingerprint: 'dd'.repeat(32),
  routes: [{ kind: 'lan', url: 'wss://192.168.1.9:8765' }],
}

function macDeps(): Parameters<typeof pairing.requestFinishPairing>[0] {
  return {
    endpoint: () => ({ listening: true, port: 8765, reason: null, fingerprint: 'aa'.repeat(32) }),
    enableConnections: () => ({ listening: true, port: 8765, reason: null }),
    self: () => ({
      identity: { installId: 'hub-mac-0001', name: 'Mac', platform: 'macos' },
      label: 'Mac',
      alwaysOn: false,
    }),
    interfaces: () => ({}),
    openPeer: async () => ({
      client: { invoke: async () => ({ ok: true }), close: () => {} },
      scopes: ['chat'],
    }),
    observeFingerprint: async () => '',
    keychainReady: () => true,
    saveToken: () => {},
    loadToken: () => null,
    deleteToken: () => {},
    connect: () => {},
    forget: async () => {},
  }
}

/** Dock joined the Mac one way with an older build, a day ago. */
function dockSession(): { id: string; createdAt: number } {
  const card = sessions.createPairingCode(Date.now(), { kind: 'laptop', scopes: [], mutual: false })
  sessions.redeemPairingCode(card.code, 'dock', ['chat'], { device: { installId: DOCK, name: 'dock' } })
  const s = sessions.listSessions().at(-1)!
  return { id: s.id, createdAt: s.createdAt }
}

const asDock = <T>(id: string, fn: () => T): T =>
  withBackendRequestContext({ clientScope: 'x', transport: 'remote', deviceScopes: ['chat'], deviceSessionId: id }, fn)

beforeEach(() => {
  createMigratedDb()
  logged.length = 0
})

describe('finishing a one-way pairing reaches the other laptop', () => {
  it('while it is connected: says so, and its ask answers at once', () => {
    const { id } = dockSession()
    const now = Date.now() + 3 * 60_000
    const sent = pairing.requestFinishPairing(macDeps(), DOCK, now, (sid) => sid === id)
    expect(sent).toMatchObject({ name: 'Mac', connected: true })
    expect(asDock(id, () => pairing.pendingPairRequest(macDeps(), now + 1000))).toEqual({
      requested: true,
      name: 'Mac',
    })
    expect(logged.some((l) => /asked dock to finish pairing.*connected now/.test(l))).toBe(true)
    expect(logged.some((l) => /dock picked up the request to finish pairing/.test(l))).toBe(true)
  })

  it('while it is away: kept, pushed when it connects hours later, and still answered then', () => {
    const { id } = dockSession()
    const sentAt = Date.now() + 3 * 60_000
    const sent = pairing.requestFinishPairing(macDeps(), DOCK, sentAt, () => false)
    expect(sent.connected).toBe(false)
    expect(logged.some((l) => /asked dock to finish pairing.*next connect/.test(l))).toBe(true)
    // Dock was asleep for four hours (the 07:38 request, its 11:25 connect).
    const connectAt = sentAt + 4 * HOUR
    expect(pairing.finishRequestOnConnect(DOCK, connectAt)).toEqual({ name: 'dock' })
    expect(asDock(id, () => pairing.pendingPairRequest(macDeps(), connectAt))).toEqual({
      requested: true,
      name: 'Mac',
    })
  })

  it('is pushed only when the laptop comes online, not for a second socket of a connected one', () => {
    const { id } = dockSession()
    const sentAt = Date.now() + 3 * 60_000
    pairing.requestFinishPairing(macDeps(), DOCK, sentAt, () => true)
    // Its window is already connected; this auth is finishPairing's own dial.
    expect(pairing.finishRequestOnConnect(DOCK, sentAt + 1000, (sid) => sid === id)).toBeNull()
  })

  it('names the paired laptop in the log on the other side when the request arrives and when it is declined', () => {
    expect(pairing.finishRequestNote('Mac', 'received')).toBe('Mac asks this computer to finish pairing both ways')
    expect(pairing.finishRequestNote('Mac', 'declined')).toBe('declined finishing the pairing both ways with Mac')
  })

  it('is not pushed for a pairing still in flight (a fresh mutual card grant)', () => {
    const card = sessions.createPairingCode(Date.now(), { kind: 'laptop', scopes: [], mutual: true })
    sessions.redeemPairingCode(card.code, 'dock', ['chat'], { device: { installId: DOCK, name: 'dock' } })
    expect(pairing.finishRequestOnConnect(DOCK, Date.now())).toBeNull()
  })

  it('answered by pairing back: no longer pending on either path', async () => {
    const { id } = dockSession()
    pairing.requestFinishPairing(macDeps(), DOCK, Date.now(), () => false)
    await asDock(id, () => pairing.handlePairBack(macDeps(), { token: 'tok-on-dock', description: DOCK_DESCRIPTION }))
    expect(asDock(id, () => pairing.pendingPairRequest(macDeps()))).toEqual({ requested: false })
    expect(pairing.finishRequestOnConnect(DOCK, Date.now() + HOUR)).toBeNull()
  })

  it('answered by Cancel on the other laptop: the grant is dropped and logged', () => {
    const { id } = dockSession()
    pairing.requestFinishPairing(macDeps(), DOCK, Date.now(), () => true)
    expect(asDock(id, () => pairing.declinePairRequest(macDeps()))).toEqual({ ok: true })
    expect(logged.some((l) => /dock declined finishing the pairing/.test(l))).toBe(true)
    expect(asDock(id, () => pairing.pendingPairRequest(macDeps()))).toEqual({ requested: false })
    expect(pairing.finishRequestOnConnect(DOCK, Date.now() + HOUR)).toBeNull()
    // The pair-back it no longer holds is refused.
    expect(sessions.consumePairBackGrant(id)).toBe(false)
  })

  it('expires unanswered: nothing is pushed or answered and the grant is cleared', () => {
    const { id } = dockSession()
    const sentAt = Date.now()
    pairing.requestFinishPairing(macDeps(), DOCK, sentAt, () => false)
    const after = sentAt + pairing.FINISH_PAIRING_WINDOW_MS + 1
    expect(pairing.finishRequestOnConnect(DOCK, after)).toBeNull()
    expect(asDock(id, () => pairing.pendingPairRequest(macDeps(), after))).toEqual({ requested: false })
    expect(sessions.listSessions().find((s) => s.id === id)?.pairBackUntil).toBeUndefined()
    expect(logged.some((l) => /request to finish pairing with dock expired/.test(l))).toBe(true)
  })

  it('lasts long enough to cover a laptop that sleeps overnight', () => {
    expect(pairing.FINISH_PAIRING_WINDOW_MS).toBeGreaterThanOrEqual(12 * HOUR)
  })
})
