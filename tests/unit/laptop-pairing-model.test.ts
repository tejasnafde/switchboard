import { describe, expect, it } from 'vitest'
import {
  canJoin,
  defaultLaptopScopes,
  formatCountdown,
  formatShortCode,
  laptopStatusText,
  LAPTOP_SCOPE_OPTIONS,
  newlyConnected,
  oneWayPromptText,
  oneWayWaitingText,
  pairButtonLabel,
  pairRequestPromptText,
  secondsLeft,
  toggleScope,
  type JoinForm,
} from '../../src/renderer/components/settings/laptop-pairing-model'
import { buildLaptopPairingLink } from '../../src/shared/machine-routes'

const form = (over: Partial<JoinForm>): JoinForm => ({
  mode: 'code',
  link: '',
  address: '',
  code: '',
  checkedFingerprint: null,
  checkConfirmed: false,
  ...over,
})

describe('scope boxes', () => {
  it('ticks chat, moves and terminals by default and never offers admin', () => {
    expect(defaultLaptopScopes()).toEqual(['chat', 'move', 'terminal'])
    expect(LAPTOP_SCOPE_OPTIONS.map((o) => o.scope)).not.toContain('admin')
    expect(LAPTOP_SCOPE_OPTIONS.find((o) => o.scope === 'chat')?.locked).toBe(true)
  })
  it('cannot untick chat', () => {
    expect(toggleScope(['chat', 'move'], 'chat', false)).toEqual(['chat', 'move'])
    expect(toggleScope(['chat', 'move'], 'move', false)).toEqual(['chat'])
    expect(toggleScope(['chat'], 'pr-write', true)).toEqual(['chat', 'pr-write'])
  })
})

describe('countdown and code', () => {
  it('shows minutes and seconds left', () => {
    expect(secondsLeft(10_500, 1_000)).toBe(10)
    expect(secondsLeft(0, 1_000)).toBe(0)
    expect(formatCountdown(299)).toBe('4:59')
    expect(formatShortCode('ABC234')).toBe('ABC-234')
  })
})

describe('canJoin', () => {
  it('needs a valid link on the link path', () => {
    expect(canJoin(form({ mode: 'link', link: 'nope' }))).toBe(false)
    const link = buildLaptopPairingLink({ urls: ['wss://192.168.1.5:8765'], fingerprint: 'ab'.repeat(32), code: 'c' })
    expect(canJoin(form({ mode: 'link', link }))).toBe(true)
  })
  it('needs the certificate checked and confirmed before a typed code', () => {
    const base = form({ address: '192.168.1.5', code: 'abc-234' })
    expect(canJoin(base)).toBe(false)
    expect(canJoin({ ...base, checkedFingerprint: 'ab'.repeat(32) })).toBe(false)
    expect(canJoin({ ...base, checkedFingerprint: 'ab'.repeat(32), checkConfirmed: true })).toBe(true)
  })
})

describe('laptopStatusText', () => {
  it('reads Asleep for a laptop and Offline for an always-on machine', () => {
    expect(laptopStatusText({ status: 'offline', alwaysOn: false, lastError: null })).toBe('Asleep')
    expect(laptopStatusText({ status: undefined, alwaysOn: true, lastError: null })).toBe('Offline')
    expect(laptopStatusText({ status: 'connected', alwaysOn: false, lastError: null })).toBe('Connected')
    expect(laptopStatusText({ status: 'error', alwaysOn: false, lastError: 'Pair again.' })).toBe('Pair again.')
  })
})

describe('pairing both ways', () => {
  it('says which side cannot see which', () => {
    expect(oneWayPromptText('dock')).toBe(
      'dock can see this computer, but this computer cannot see dock. Finish pairing?',
    )
    expect(pairRequestPromptText('Mac')).toBe('Pair with Mac? It can then reach this computer too.')
  })

  it('tells the asking side where the request went: now, or on the next connect', () => {
    expect(oneWayWaitingText('dock', true)).toBe('Confirm on dock to finish pairing.')
    expect(oneWayWaitingText('dock', false)).toBe(
      'dock is not connected now. It will be asked when it next connects, within 24 hours.',
    )
  })

  it('folds turning connections on into the one button', () => {
    expect(pairButtonLabel('Pair', { reachable: true })).toBe('Pair')
    expect(pairButtonLabel('Pair', { reachable: false, canEnable: true })).toBe('Turn on connections and pair')
    expect(pairButtonLabel('Show code', { reachable: false, canEnable: false })).toBe('Show code')
    expect(pairButtonLabel('Pair', null)).toBe('Pair')
  })

  it('asks only laptops that just connected', () => {
    expect(
      newlyConnected(
        { a: 'connecting', b: 'connected' },
        { a: 'connected', b: 'connected', c: 'connected', d: 'error' },
        new Set(['a', 'b', 'd']),
      ),
    ).toEqual(['a'])
  })
})
