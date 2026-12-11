/**
 * Laptop pairing in the device session store: the card's scopes ride on the
 * one-time code, the typed six-character code redeems the same code, wrong
 * guesses burn it, and a mutual pairing lets the new laptop pair back once.
 */
import { createMigratedDb } from './helpers/test-db'
import { describe, it, expect, beforeEach, vi } from 'vitest'

vi.mock('../../src/main/logger', () => ({
  createMainLogger: () => ({ info: () => {}, warn: () => {}, error: () => {}, debug: () => {} }),
}))

const sessions = await import('../../src/main/backend/device-sessions')
const {
  laptopPairingScopes,
  isChannelAllowed,
  PHONE_SCOPES,
  LAPTOP_DEFAULT_SCOPES,
  PAIRING_MAX_FAILED_ATTEMPTS,
  PAIR_BACK_WINDOW_MS,
  isSettingReadAllowed,
} = await import('../../src/shared/device-auth')

const LAPTOP_B = { installId: 'hub-0b6f3a4e-1c2d-4e5f-8a9b-0c1d2e3f4a5b', name: 'Laptop B', platform: 'macos' as const }

beforeEach(() => {
  createMigratedDb()
})

describe('laptop scopes', () => {
  it('always holds chat and never admin or hub', () => {
    expect(laptopPairingScopes(['terminal', 'admin', 'hub', 'move'])).toEqual(['chat', 'terminal', 'move'])
    expect(laptopPairingScopes([])).toEqual(['chat'])
    expect(LAPTOP_DEFAULT_SCOPES).toEqual(['chat', 'move', 'terminal'])
  })

  it('gates chat moves behind move', () => {
    expect(isChannelAllowed(['chat'], 'chat-move:start')).toBe(false)
    expect(isChannelAllowed(['chat', 'move'], 'chat-move:start')).toBe(true)
  })

  it('gates the pairing card behind admin, and keeps pair-back open to a paired laptop', () => {
    expect(isChannelAllowed([...LAPTOP_DEFAULT_SCOPES], 'peer-pairing:create-card')).toBe(false)
    expect(isChannelAllowed([...LAPTOP_DEFAULT_SCOPES], 'peer-link:pair-back')).toBe(true)
  })

  it('keeps the stored laptop credentials out of a device read', () => {
    expect(isSettingReadAllowed(['chat'], 'machine.peerSessions')).toBe(false)
  })
})

describe('laptop pairing codes', () => {
  it('stores the card scopes and redeems the typed short code for them', () => {
    const card = sessions.createPairingCode(Date.now(), {
      kind: 'laptop',
      scopes: ['chat', 'terminal', 'admin'],
      mutual: false,
    })
    expect(card.shortCode).toMatch(/^[A-Z2-9]{6}$/)
    const typed = `${card.shortCode!.slice(0, 3).toLowerCase()}-${card.shortCode!.slice(3)}`
    const result = sessions.redeemPairingCode(typed, 'Laptop B', [...PHONE_SCOPES], { device: LAPTOP_B })
    expect(result.ok).toBe(true)
    expect(result.scopes).toEqual(['chat', 'terminal'])
  })

  it('redeems the long code from the link too', () => {
    const card = sessions.createPairingCode(Date.now(), { kind: 'laptop', scopes: [...LAPTOP_DEFAULT_SCOPES] })
    const result = sessions.redeemPairingCode(card.code, 'Laptop B', [...PHONE_SCOPES])
    expect(result.ok).toBe(true)
    expect(result.scopes).toEqual(['chat', 'move', 'terminal'])
  })

  it('keeps a phone code at phone scopes and without a short code', () => {
    const code = sessions.createPairingCode()
    expect(code.shortCode).toBeUndefined()
    const result = sessions.redeemPairingCode(code.code, 'Phone', [...PHONE_SCOPES])
    expect(result.scopes).toEqual(['chat'])
  })

  it('never counts misses against a phone QR', () => {
    const code = sessions.createPairingCode()
    for (let i = 0; i < PAIRING_MAX_FAILED_ATTEMPTS + 2; i++) sessions.redeemPairingCode('junk', 'x', ['chat'])
    expect(sessions.redeemPairingCode(code.code, 'Phone', [...PHONE_SCOPES]).ok).toBe(true)
  })

  it('burns the code after too many wrong guesses', () => {
    const card = sessions.createPairingCode(Date.now(), { kind: 'laptop', scopes: ['chat'] })
    for (let i = 0; i < PAIRING_MAX_FAILED_ATTEMPTS; i++) {
      expect(sessions.redeemPairingCode('ZZZZZZ', 'x', ['chat']).ok).toBe(false)
    }
    const late = sessions.redeemPairingCode(card.shortCode!, 'x', ['chat'])
    expect(late.ok).toBe(false)
    expect(late.error).toMatch(/expired or already used/)
  })
})

describe('pair back', () => {
  it('lets a mutual pairing pair back once, inside the window', () => {
    const now = 1_000_000
    const card = sessions.createPairingCode(now, { kind: 'laptop', scopes: ['chat'], mutual: true })
    sessions.redeemPairingCode(card.code, 'Laptop B', ['chat'], { device: LAPTOP_B }, now)
    const id = sessions.listSessions()[0].id
    expect(sessions.consumePairBackGrant(id, now + 1000)).toBe(true)
    expect(sessions.consumePairBackGrant(id, now + 2000)).toBe(false)
  })

  it('refuses pair back after the window or without mutual', () => {
    const now = 1_000_000
    const mutual = sessions.createPairingCode(now, { kind: 'laptop', scopes: ['chat'], mutual: true })
    sessions.redeemPairingCode(mutual.code, 'B', ['chat'], {}, now)
    const late = sessions.listSessions()[0].id
    expect(sessions.consumePairBackGrant(late, now + PAIR_BACK_WINDOW_MS + 1)).toBe(false)

    const oneWay = sessions.createPairingCode(now, { kind: 'laptop', scopes: ['chat'] })
    sessions.redeemPairingCode(oneWay.code, 'C', ['chat'], {}, now)
    const other = sessions.listSessions()[1].id
    expect(sessions.consumePairBackGrant(other, now)).toBe(false)
  })
})

describe('minted peer sessions', () => {
  it('mints a session for the other laptop and revokes it by install id', () => {
    const minted = sessions.mintPeerSession('Laptop A', ['chat', 'admin', 'terminal'], {
      installId: 'hub-aaaaaaaa-bbbb',
      name: 'Laptop A',
    })
    const found = sessions.authenticateSession(minted.token)
    expect(found?.scopes).toEqual(['chat', 'terminal'])
    expect(sessions.revokeSessionsForInstall('hub-aaaaaaaa-bbbb')).toBe(1)
    expect(sessions.authenticateSession(minted.token)).toBeNull()
  })
})
