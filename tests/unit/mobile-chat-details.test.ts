import { describe, expect, it } from 'vitest'
import { colors } from '../../apps/mobile/src/theme'
import { contrastRatio } from './helpers/contrast'

describe('chat details sheet colours', () => {
  // The phone has one dark theme; the sheet sits on surfaceRaised.
  it.each([
    ['text', colors.text],
    ['textDim', colors.textDim],
    ['green', colors.green],
    ['amber', colors.amber],
    ['red', colors.red],
  ])('%s reads at 4.5:1 or better on the sheet', (_, colour) => {
    expect(contrastRatio(colour, colors.surfaceRaised)).toBeGreaterThanOrEqual(4.5)
  })
})
