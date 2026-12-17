import { describe, expect, it } from 'vitest'
import cases from '../fixtures/compaction-offer-cases.json'
import {
  accountCompactionFromForm,
  accountCompactionSettingKey,
  autoCompactDueAt,
  compactionOfferKey,
  parseAccountCompaction,
  parseAutoCompactWindow,
  parseIdleCompactionMode,
  promptCacheTtlMs,
  resolveCompactionPolicy,
  shouldOfferCompaction,
  type CompactionPolicy,
} from '../../src/shared/compaction-offer'

const now = 1_800_000_000_000

describe('shouldOfferCompaction (shared fixture, Android runs the same cases)', () => {
  for (const c of cases) {
    it(c.id, () => {
      expect(
        shouldOfferCompaction({
          provider: c.input.provider,
          usedTokens: c.input.usedTokens,
          lastMessageAt: c.input.idleMs == null ? undefined : now - c.input.idleMs,
          busy: c.input.busy,
          now,
          policy: (c.policy as CompactionPolicy | null) ?? undefined,
        }),
      ).toBe(c.expected)
    })
  }
})

describe('idle compaction settings', () => {
  it('reads a mode, and anything else as unset', () => {
    expect(parseIdleCompactionMode('before-expiry')).toBe('before-expiry')
    expect(parseIdleCompactionMode('soon')).toBeUndefined()
    expect(parseIdleCompactionMode(null)).toBeUndefined()
  })

  it('takes an auto-compact window from 100,000 to 1,000,000 tokens', () => {
    expect(parseAutoCompactWindow('')).toBeNull()
    expect(parseAutoCompactWindow(' 300,000 ')).toBe(300_000)
    expect(parseAutoCompactWindow('100000')).toBe(100_000)
    expect(parseAutoCompactWindow('1000000')).toBe(1_000_000)
    expect(parseAutoCompactWindow('99999')).toBe('invalid')
    expect(parseAutoCompactWindow('1000001')).toBe('invalid')
    expect(parseAutoCompactWindow('2e5')).toBe('invalid')
  })

  it('reads an account row and drops what it does not know', () => {
    expect(parseAccountCompaction(null)).toEqual({})
    expect(parseAccountCompaction('not json')).toEqual({})
    expect(
      parseAccountCompaction(JSON.stringify({ idle: 'never', autoCompactWindow: 250_000, precompute: true, other: 1 })),
    ).toEqual({ idle: 'never', autoCompactWindow: 250_000, precompute: true })
    expect(parseAccountCompaction(JSON.stringify({ idle: 'x', autoCompactWindow: 5, precompute: 'yes' }))).toEqual({})
    expect(accountCompactionSettingKey('claude-work')).toBe('compaction.account.claude-work')
  })

  it('lets the account beat the default, and the default beat when you return', () => {
    expect(resolveCompactionPolicy({}, undefined, false).mode).toBe('on-return')
    expect(resolveCompactionPolicy({}, 'never', false).mode).toBe('never')
    expect(resolveCompactionPolicy({ idle: 'before-expiry' }, 'never', false).mode).toBe('before-expiry')
  })

  it('uses an hour of cache on subscriptions and five minutes on API keys', () => {
    expect(promptCacheTtlMs(false)).toBe(60 * 60_000)
    expect(promptCacheTtlMs(true)).toBe(5 * 60_000)
    expect(resolveCompactionPolicy({}, undefined, true).cacheTtlMs).toBe(5 * 60_000)
  })

  it('compacts shortly before the cache expires', () => {
    expect(autoCompactDueAt(1000, 60 * 60_000)).toBe(1000 + 55 * 60_000)
    expect(autoCompactDueAt(1000, 5 * 60_000)).toBe(1000 + 4 * 60_000)
  })

  it('keys a Keep to one idle period', () => {
    expect(compactionOfferKey('a', 10)).not.toBe(compactionOfferKey('a', 11))
    expect(compactionOfferKey('a', 10)).toBe(compactionOfferKey('a', 10))
  })

  it('turns the account editor into the stored row', () => {
    expect(accountCompactionFromForm('claude-code', { idle: 'default', windowText: '', precompute: false })).toEqual({
      value: {},
    })
    expect(
      accountCompactionFromForm('claude-code', { idle: 'never', windowText: '300,000', precompute: true }),
    ).toEqual({
      value: { idle: 'never', autoCompactWindow: 300_000, precompute: true },
    })
    expect(
      accountCompactionFromForm('claude-code', { idle: 'default', windowText: '50000', precompute: false }),
    ).toHaveProperty('error')
    expect(accountCompactionFromForm('codex', { idle: 'before-expiry', windowText: 'junk', precompute: true })).toEqual(
      {
        value: { idle: 'before-expiry' },
      },
    )
  })
})
