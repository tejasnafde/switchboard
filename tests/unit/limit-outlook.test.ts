import { describe, expect, it } from 'vitest'
import cases from '../fixtures/limit-resume-cases.json'
import {
  codexClockReset,
  codexErrorLimit,
  limitOutlook,
  limitOutlookText,
  type LimitOutlook,
} from '../../src/shared/limit-resume'
import { usageLimitRowText } from '../../src/shared/usage-limit-row'

/** The owner's report, word for word. */
const CODEX_TEXT =
  "You've hit your usage limit. Upgrade to Pro (https://chatgpt.com/explore/pro), visit https://chatgpt.com/settings/usage to purchase more credits or try again at 6:52 AM."

const local = (h: number, m: number, day = 15) => new Date(2026, 11, day, h, m).getTime()

describe('Codex "try again at <clock>"', () => {
  it('reads a later time today', () => {
    expect(codexErrorLimit({ message: CODEX_TEXT }, local(3, 10))).toEqual({
      limitClass: 'usage_limit',
      resetAt: local(6, 52),
    })
  })

  it('reads a time earlier than now as tomorrow', () => {
    expect(codexErrorLimit({ message: CODEX_TEXT }, local(8, 0))?.resetAt).toBe(local(6, 52, 16))
  })

  it('reads PM, 12 AM and a dated time', () => {
    expect(codexClockReset('try again at 12:05 PM.', local(9, 0))).toBe(local(12, 5))
    expect(codexClockReset('try again at 12:05 AM.', local(9, 0))).toBe(local(0, 5, 16))
    expect(codexClockReset('try again at Dec 17th, 2026 6:52 AM.', local(9, 0))).toBe(local(6, 52, 17))
  })

  it('still prefers a full ISO time and ignores text with no time', () => {
    expect(codexErrorLimit({ message: 'usage limit, try again at 2026-10-21T15:40:00Z' })?.resetAt).toBe(
      Date.parse('2026-10-21T15:40:00Z'),
    )
    expect(codexErrorLimit({ message: "You've hit your usage limit." }, local(3, 0))?.resetAt).toBeNull()
    expect(codexClockReset('try again at 13:05 PM', local(3, 0))).toBeNull()
  })

  it('gives the friendly limit row a reset to count down to', () => {
    const resetAt = codexErrorLimit({ message: CODEX_TEXT }, local(3, 10))!.resetAt!
    expect(usageLimitRowText({ agent: 'Codex', resetAt, message: CODEX_TEXT }, local(3, 10))).toMatch(
      /^Codex usage limit reached\. Resets in 3h 42m\.$/,
    )
  })
})

describe('limitOutlook', () => {
  const row = (state: 'armed' | 'fired' | 'gave_up' | 'disarmed', more = {}) => ({
    state,
    resetAt: 1000,
    lastFiredAt: null,
    disarmReason: null,
    ...more,
  })

  it('says when an armed resume fires, and that it fired', () => {
    expect(limitOutlook({ settingOn: true, skipped: null, row: row('armed') })).toEqual({ kind: 'resumes', at: 1000 })
    expect(limitOutlook({ settingOn: true, skipped: null, row: row('fired', { lastFiredAt: 1060 }) })).toEqual({
      kind: 'resumed',
      at: 1060,
    })
  })

  it('says the setting is off', () => {
    expect(limitOutlook({ settingOn: false, skipped: 'setting_off', row: null })).toEqual({ kind: 'off' })
    expect(limitOutlook({ settingOn: false, skipped: null, row: row('armed') })).toEqual({ kind: 'off' })
    expect(limitOutlook({ settingOn: false, skipped: null, row: null })).toEqual({ kind: 'off' })
    // A fire that found the setting off disarms as cancel: the line names the setting, not you.
    expect(limitOutlook({ settingOn: false, skipped: null, row: row('disarmed', { disarmReason: 'cancel' }) })).toEqual(
      { kind: 'off' },
    )
  })

  it('names why the scheduler refused', () => {
    expect(limitOutlook({ settingOn: true, skipped: 'no_reset', row: row('fired') })).toEqual({
      kind: 'refused',
      reason: 'no_reset_time',
    })
    expect(limitOutlook({ settingOn: true, skipped: null, row: row('disarmed', { disarmReason: 'archive' }) })).toEqual(
      { kind: 'refused', reason: 'archive' },
    )
    expect(limitOutlook({ settingOn: true, skipped: null, row: row('gave_up') })).toEqual({
      kind: 'refused',
      reason: 'gave_up',
    })
  })

  it('says nothing for a chat the scheduler knows nothing about', () => {
    expect(limitOutlook({ settingOn: true, skipped: null, row: null })).toBeNull()
  })

  it('words every case of the shared fixture', () => {
    for (const c of cases.limitOutlookText) {
      expect(
        limitOutlookText(c.input.outlook as LimitOutlook, () => c.input.time),
        c.name,
      ).toBe(c.expected.text)
    }
  })
})
