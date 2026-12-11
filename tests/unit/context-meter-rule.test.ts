import { describe, expect, it } from 'vitest'
import { contextMeterView } from '@shared/context-meter'
import { leftTone, toneForUsed, USAGE_ERROR_LEFT, USAGE_WARN_LEFT } from '@shared/usage-left'

describe('context meter rule', () => {
  it('reads as % left, like the Usage view', () => {
    expect(contextMeterView(60_000, 200_000)).toMatchObject({ left: 70, tone: 'neutral', label: 'Context 70% left' })
  })

  it('warns at 20% left and errors at 10% left, the usage thresholds', () => {
    expect(USAGE_WARN_LEFT).toBe(20)
    expect(USAGE_ERROR_LEFT).toBe(10)
    expect(contextMeterView(160_000, 200_000).tone).toBe('warning')
    expect(contextMeterView(158_000, 200_000).tone).toBe('neutral')
    expect(contextMeterView(180_000, 200_000).tone).toBe('error')
    expect(toneForUsed(85)).toBe(leftTone(15))
  })

  it('has no percent without a window size', () => {
    expect(contextMeterView(1_200, null)).toEqual({ left: null, tone: 'neutral', label: 'Context 1.2k tokens used' })
  })
})
