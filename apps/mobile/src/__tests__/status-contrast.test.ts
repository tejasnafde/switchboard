/**
 * Status text reads at 4.5:1 or better on the phone's backgrounds, in dark
 * (what the app draws) and in light (the desktop's light values kept in
 * `lightStatus`). The fills (error, warning, success) are for dots and bars,
 * not text: in light the warning fill is a straw that fails as text.
 */
import { colors, lightStatus } from '../theme'

function channel(value: number): number {
  const c = value / 255
  return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4
}

function luminance(hex: string): number {
  const n = parseInt(hex.slice(1, 7), 16)
  return 0.2126 * channel((n >> 16) & 255) + 0.7152 * channel((n >> 8) & 255) + 0.0722 * channel(n & 255)
}

function contrast(a: string, b: string): number {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x)
  return (hi + 0.05) / (lo + 0.05)
}

describe('status colour contrast', () => {
  const dark = [colors.bg, colors.surface, colors.surfaceRaised]
  const light = [lightStatus.bg, lightStatus.surface]

  it.each(['textError', 'textWarning', 'textSuccess'] as const)('dark %s reads at 4.5:1 or better', (token) => {
    for (const bg of dark) expect(contrast(colors[token], bg)).toBeGreaterThanOrEqual(4.5)
  })

  it.each(['textError', 'textWarning', 'textSuccess'] as const)('light %s reads at 4.5:1 or better', (token) => {
    for (const bg of light) expect(contrast(lightStatus[token], bg)).toBeGreaterThanOrEqual(4.5)
  })

  it('a white label reads on the destructive fill', () => {
    expect(contrast(colors.onDestructiveFill, colors.destructiveFill)).toBeGreaterThanOrEqual(4.5)
    expect(lightStatus.destructiveFill).toBe(colors.destructiveFill)
  })

  it('the neutral bar colour is set once', () => {
    expect(colors.barFill).toBe(colors.barNeutral)
  })
})
