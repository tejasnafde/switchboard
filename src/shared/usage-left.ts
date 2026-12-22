/**
 * The usage math every surface shares: desktop Usage, Accounts, chat Details,
 * the context meter, Codex reset eligibility, and both phones.
 *
 * - One polarity: a limit reads as `% left`, and its bar fills to `% left`.
 *   `shownPercent` flips number and bar together for the `% used` preference.
 * - One severity scale: 20% left or less warns, 10% left or less is an error.
 * - One reset formatter: `in 2h 14m` under a day, then the day (`Tue 15 Dec`)
 *   in the user's locale.
 */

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

export interface ShownPercent {
  value: number
  unit: 'left' | 'used'
  text: string
}

/** The number and the bar width for one limit, in the polarity the user chose. */
export function shownPercent(left: number, showUsed: boolean): ShownPercent {
  const value = showUsed ? 100 - left : left
  const unit = showUsed ? 'used' : 'left'
  return { value, unit, text: `${value}% ${unit}` }
}

/**
 * The pace tick: the share of the window's time still left, 0..100, so the
 * tick sits right of the fill when use runs ahead of the clock. Null when the
 * reset or the window length is unknown.
 */
export function paceLeftPercent(resetsAtMs: number | null, windowMinutes: number | null, nowMs: number): number | null {
  if (resetsAtMs === null || !Number.isFinite(resetsAtMs)) return null
  if (windowMinutes === null || !Number.isFinite(windowMinutes) || windowMinutes <= 0) return null
  const share = ((resetsAtMs - nowMs) / (windowMinutes * 60_000)) * 100
  return Math.round(Math.min(100, Math.max(0, share)))
}

export interface ResetFormatOptions {
  /** BCP 47 locale; the user's own when absent. */
  locale?: string
  /** For tests; the local zone when absent. */
  timeZone?: string
}

const shortDateFormatters = new Map<string, Intl.DateTimeFormat>()
const exactDateFormatters = new Map<string, Intl.DateTimeFormat>()

function shortDateFormatter(opts: ResetFormatOptions): Intl.DateTimeFormat {
  const key = `${opts.locale ?? ''}\0${opts.timeZone ?? ''}`
  let fmt = shortDateFormatters.get(key)
  if (!fmt) {
    fmt = new Intl.DateTimeFormat(opts.locale, {
      weekday: 'short',
      day: 'numeric',
      month: 'short',
      ...(opts.timeZone ? { timeZone: opts.timeZone } : {}),
    })
    shortDateFormatters.set(key, fmt)
  }
  return fmt
}

function exactDateFormatter(opts: ResetFormatOptions): Intl.DateTimeFormat {
  const key = `${opts.locale ?? ''}\0${opts.timeZone ?? ''}`
  let fmt = exactDateFormatters.get(key)
  if (!fmt) {
    fmt = new Intl.DateTimeFormat(opts.locale, {
      weekday: 'short',
      day: 'numeric',
      month: 'short',
      hour: '2-digit',
      minute: '2-digit',
      ...(opts.timeZone ? { timeZone: opts.timeZone } : {}),
    })
    exactDateFormatters.set(key, fmt)
  }
  return fmt
}

/**
 * When a limit resets: `in 47m`, `in 2h 14m` under a day, then the day
 * (`Tue 15 Dec`, in the locale's order). `now` once passed; null when unknown.
 */
export function formatReset(resetsAtMs: number | null, nowMs: number, opts: ResetFormatOptions = {}): string | null {
  if (resetsAtMs === null || !Number.isFinite(resetsAtMs)) return null
  const deltaMs = resetsAtMs - nowMs
  if (deltaMs <= 0) return 'now'
  const totalMinutes = Math.max(1, Math.floor(deltaMs / 60_000))
  if (totalMinutes < 60) return `in ${totalMinutes}m`
  const hours = Math.floor(totalMinutes / 60)
  if (hours < 24) {
    const minutes = totalMinutes % 60
    return minutes > 0 ? `in ${hours}h ${minutes}m` : `in ${hours}h`
  }
  return shortDateFormatter(opts).format(resetsAtMs).replace(/,/g, '')
}

/** `resets in 47m`, `resets Tue 15 Dec`, or `not started` for a window with no reset yet. */
export function resetLabel(resetsAtMs: number | null, nowMs: number, opts: ResetFormatOptions = {}): string {
  const when = formatReset(resetsAtMs, nowMs, opts)
  return when === null ? 'not started' : `resets ${when}`
}

/** The exact reset, for a hover or a popover: `Tue 15 Dec, 09:00`. */
export function formatResetExact(resetsAtMs: number | null, opts: ResetFormatOptions = {}): string | null {
  if (resetsAtMs === null || !Number.isFinite(resetsAtMs)) return null
  return exactDateFormatter(opts).format(resetsAtMs)
}

/** `Updated just now`, `2 min ago`, `3 h ago`: the age of a usage snapshot. */
export function formatUpdatedAgo(fetchedAtMs: number | null, nowMs: number): string {
  if (fetchedAtMs === null || !Number.isFinite(fetchedAtMs)) return 'never'
  const minutes = Math.floor((nowMs - fetchedAtMs) / 60_000)
  if (minutes < 1) return 'just now'
  if (minutes < 60) return `${minutes} min ago`
  const hours = Math.floor(minutes / 60)
  if (hours < 24) return `${hours} h ago`
  return `${Math.floor(hours / 24)} d ago`
}
