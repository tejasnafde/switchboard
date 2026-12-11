/** How much of a usage limit is left, and how loudly to say so. */

export type LeftTone = 'neutral' | 'warning' | 'error'

/** At or below this much left, a limit warns. */
export const USAGE_WARN_LEFT = 20
/** At or below this much left, a limit is an error. */
export const USAGE_ERROR_LEFT = 10

/** 100 minus the used percent, clamped to 0..100 and rounded; null when the used percent is unknown. */
export function leftPercent(usedPercent: number | null): number | null {
  if (usedPercent === null || !Number.isFinite(usedPercent)) return null
  return Math.round(Math.min(100, Math.max(0, 100 - usedPercent)))
}

/** Error at 10 % left or less, warning at 20 % or less. */
export function leftTone(left: number | null): LeftTone {
  if (left === null) return 'neutral'
  if (left <= USAGE_ERROR_LEFT) return 'error'
  if (left <= USAGE_WARN_LEFT) return 'warning'
  return 'neutral'
}

/** The same scale read from a used percent, for meters that show use (the context ring). */
export function toneForUsed(usedPercent: number | null): LeftTone {
  return leftTone(leftPercent(usedPercent))
}
