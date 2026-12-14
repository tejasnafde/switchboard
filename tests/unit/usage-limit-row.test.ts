import { describe, expect, it } from 'vitest'
import fixture from '../fixtures/usage-limit-row-cases.json'
import { antigravityErrorLimit } from '../../src/shared/limit-resume'
import {
  canSwitchAgent,
  formatUsageLimitMarker,
  lastUsageLimitRowId,
  parseUsageLimitMarker,
  usageLimitHeadline,
  usageLimitRowText,
} from '../../src/shared/usage-limit-row'

const opts = { locale: fixture.locale, timeZone: fixture.timeZone }

/** The vectors Android's UsageLimitRowsFixtureTest runs against its port of the text rule. */
describe('usage limit row fixture', () => {
  for (const c of fixture.cases) {
    it(c.id, () => {
      const limit = antigravityErrorLimit(c.message, c.receivedAtMs)
      expect(limit?.limitClass).toBe('usage_limit')
      expect(limit?.resetAt ?? null).toBe(c.resetAt)
      if (c.resetAt === null) return
      const row = { agent: c.agent, resetAt: c.resetAt, message: c.message }
      expect(usageLimitRowText(row, c.renderAtMs, opts)).toBe(c.text)
    })
  }
})

describe('usage limit marker', () => {
  it('round-trips and keeps the raw text', () => {
    const row = { agent: 'Antigravity', resetAt: 1797516860000, message: 'Resets in 103h44m20s.' }
    expect(parseUsageLimitMarker(formatUsageLimitMarker(row))).toEqual(row)
  })

  it('refuses a row without a numeric reset', () => {
    expect(parseUsageLimitMarker('[[sb:usage-limit]] {"agent":"A","message":"x","resetAt":"soon"}')).toBeNull()
    expect(parseUsageLimitMarker('[[sb:usage-limit]] {not json')).toBeNull()
    expect(parseUsageLimitMarker('Error: quota')).toBeNull()
  })
})

describe('canSwitchAgent', () => {
  it('needs another enabled account', () => {
    const agy = { id: 'antigravity-default', enabled: true }
    expect(canSwitchAgent([agy], agy.id)).toBe(false)
    expect(canSwitchAgent([agy, { id: 'claude-default', enabled: false }], agy.id)).toBe(false)
    expect(canSwitchAgent([agy, { id: 'claude-default', enabled: true }], agy.id)).toBe(true)
  })
})

describe('phone feed item', () => {
  it('maps a stored usage limit row to its own item and an error row to an error', async () => {
    const { systemRowItem } = await import('../../src/shared/client/thread-history')
    const row = { agent: 'Antigravity', resetAt: 1797516860000, message: 'Resets in 103h44m20s.' }
    expect(systemRowItem('m1', formatUsageLimitMarker(row))).toEqual({ kind: 'usageLimit', id: 'h-m1', row })
    expect(systemRowItem('m2', 'Error: boom')).toEqual({ kind: 'error', id: 'h-m2', message: 'Error: boom' })
  })

  it('offers the switch only when the picker lists another account', async () => {
    const { canSwitchFrom } = await import('../../src/shared/client/profiles')
    const inst = (id: string, agentType: string) =>
      ({
        id,
        agentType,
        displayName: id,
        enabled: true,
      }) as unknown as import('../../src/shared/types').ProviderInstance
    expect(canSwitchFrom([inst('antigravity-default', 'antigravity')], 'antigravity', undefined)).toBe(false)
    expect(
      canSwitchFrom(
        [inst('antigravity-default', 'antigravity'), inst('claude-default', 'claude-code')],
        'antigravity',
        undefined,
      ),
    ).toBe(true)
  })
})

describe('lastUsageLimitRowId', () => {
  const marker = formatUsageLimitMarker({ agent: 'Codex', resetAt: 1, message: 'limit' })
  it('picks the last system limit row, so only it says whether the chat resumes', () => {
    expect(
      lastUsageLimitRowId([
        { id: 'a', role: 'system', content: marker },
        { id: 'b', role: 'user', content: marker },
        { id: 'c', role: 'system', content: marker },
        { id: 'd', role: 'assistant', content: 'hi' },
      ]),
    ).toBe('c')
    expect(lastUsageLimitRowId([{ id: 'x', role: 'system', content: 'Error: boom' }])).toBeNull()
  })
})

describe('usageLimitHeadline', () => {
  const now = Date.UTC(2026, 11, 15, 4, 0)
  const row = { agent: 'Codex', resetAt: now + 3 * 3_600_000, message: 'raw' }
  const utc = { locale: 'en-GB', timeZone: 'UTC' }
  const clock = (ms: number) => new Date(ms).toISOString().slice(11, 16)
  const text = (outlook: Parameters<typeof usageLimitHeadline>[1]) => usageLimitHeadline(row, outlook, now, utc, clock)

  it('says a scheduled or done resume once, in place of the reset', () => {
    expect(text({ kind: 'resumes', at: row.resetAt })).toBe('Codex usage limit reached. Resumes by itself at 07:00.')
    expect(text({ kind: 'resumed', at: row.resetAt })).toBe('Codex usage limit reached. Resumed at 07:00.')
  })

  it('adds the date a day or more away', () => {
    expect(text({ kind: 'resumes', at: now + 4 * 86_400_000 })).toBe(
      'Codex usage limit reached. Resumes by itself at 04:00 on Sat 19 Dec.',
    )
  })

  it('keeps the reset headline when no resume will come, or none is known', () => {
    const reset = usageLimitRowText(row, now, utc)
    expect(reset).toBe('Codex usage limit reached. Resets in 3h.')
    expect(text({ kind: 'off' })).toBe(reset)
    expect(text({ kind: 'refused', reason: 'cancel' })).toBe(reset)
    expect(text(null)).toBe(reset)
  })
})
