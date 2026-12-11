import { describe, expect, it } from 'vitest'
import {
  formatReset,
  formatUpdatedAgo,
  leftPercent,
  leftTone,
  paceLeftPercent,
  resetLabel,
  shownPercent,
  toneForUsed,
} from '@shared/usage-left'
import { severityForPercent } from '@shared/provider-usage'

const NOW = Date.UTC(2026, 11, 11, 16, 26)
const MIN = 60_000

describe('one % left polarity', () => {
  it('turns used into left, rounded and clamped', () => {
    expect(leftPercent(38)).toBe(62)
    expect(leftPercent(120)).toBe(0)
    expect(leftPercent(-5)).toBe(100)
    expect(leftPercent(null)).toBeNull()
  })

  it('shows left by default and used when asked, number and bar together', () => {
    expect(shownPercent(62, false)).toEqual({ value: 62, unit: 'left', text: '62% left' })
    expect(shownPercent(62, true)).toEqual({ value: 38, unit: 'used', text: '38% used' })
  })
})

describe('one 20% / 10% severity scale', () => {
  it('warns at 20% left or less and errors at 10% left or less', () => {
    expect(leftTone(21)).toBe('neutral')
    expect(leftTone(20)).toBe('warning')
    expect(leftTone(11)).toBe('warning')
    expect(leftTone(10)).toBe('error')
    expect(leftTone(null)).toBe('neutral')
  })

  it('reads the same from a used percent (the context meter)', () => {
    expect(toneForUsed(79)).toBe('neutral')
    expect(toneForUsed(82)).toBe('warning')
    expect(toneForUsed(94)).toBe('error')
  })

  it('drives the provider window severity, so Accounts, Details and Codex resets agree', () => {
    expect(severityForPercent(79)).toBe('ok')
    expect(severityForPercent(80)).toBe('warn')
    expect(severityForPercent(86)).toBe('warn')
    expect(severityForPercent(90)).toBe('critical')
    expect(severityForPercent(null)).toBe('ok')
  })
})

describe('pace tick', () => {
  it('is the share of the window time still left', () => {
    // A 5-hour window that resets in 2h 15m has 45% of its time left.
    expect(paceLeftPercent(NOW + 135 * MIN, 300, NOW)).toBe(45)
  })

  it('is null when the reset or the window length is unknown', () => {
    expect(paceLeftPercent(null, 300, NOW)).toBeNull()
    expect(paceLeftPercent(NOW + MIN, null, NOW)).toBeNull()
  })

  it('clamps a stale or odd reset into the bar', () => {
    expect(paceLeftPercent(NOW - MIN, 300, NOW)).toBe(0)
    expect(paceLeftPercent(NOW + 400 * MIN, 300, NOW)).toBe(100)
  })
})

describe('one reset formatter', () => {
  it('counts down under a day', () => {
    expect(formatReset(NOW + 47 * MIN, NOW)).toBe('in 47m')
    expect(formatReset(NOW + 134 * MIN, NOW)).toBe('in 2h 14m')
    expect(formatReset(NOW + 120 * MIN, NOW)).toBe('in 2h')
    expect(formatReset(NOW + 20_000, NOW)).toBe('in 1m')
  })

  it('names the day from a day on, in the given locale', () => {
    const tue = Date.UTC(2026, 11, 15, 9, 0)
    expect(formatReset(tue, NOW, { locale: 'en-GB', timeZone: 'UTC' })).toBe('Tue 15 Dec')
  })

  it('says now for a passed reset and unknown for none', () => {
    expect(formatReset(NOW - MIN, NOW)).toBe('now')
    expect(formatReset(null, NOW)).toBeNull()
  })

  it('reads as a phrase with "resets"', () => {
    expect(resetLabel(NOW + 47 * MIN, NOW)).toBe('resets in 47m')
    expect(resetLabel(NOW - MIN, NOW)).toBe('resets now')
    expect(resetLabel(null, NOW)).toBe('not started')
  })
})

describe('updated N min ago', () => {
  it('reads the snapshot age', () => {
    expect(formatUpdatedAgo(NOW - 10_000, NOW)).toBe('just now')
    expect(formatUpdatedAgo(NOW - 2 * MIN, NOW)).toBe('2 min ago')
    expect(formatUpdatedAgo(NOW - 3 * 60 * MIN, NOW)).toBe('3 h ago')
    expect(formatUpdatedAgo(null, NOW)).toBe('never')
  })
})
