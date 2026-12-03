/**
 * Maps the Claude CLI's plan usage into `ProviderUsage` windows. Two sources:
 *
 * - the Agent SDK's usage control request (`rate_limits` of
 *   `SDKControlGetUsageResponse`): `utilization` is 0-100 and `resets_at` ISO;
 * - a turn's `rate_limit_event` (`SDKRateLimitInfo`): `utilization` is a
 *   FRACTION (0-1, above 1 in overage) and `resetsAt` unix seconds.
 */

import { buildWindow, isoToMs, toPercent, unixSecondsToMs, type UsageOverage, type UsageWindow } from './provider-usage'

interface SdkBucket {
  utilization?: number | null
  resets_at?: string | null
}

/** The fields of `SDKControlGetUsageResponse['rate_limits']` read here. */
export interface ClaudeSdkRateLimits {
  five_hour?: SdkBucket | null
  seven_day?: SdkBucket | null
  model_scoped?: Array<SdkBucket & { display_name?: string }>
  extra_usage?: {
    is_enabled?: boolean
    monthly_limit?: number | null
    used_credits?: number | null
    utilization?: number | null
  } | null
}

export interface ClaudeUsageParse {
  windows: UsageWindow[]
  overage: UsageOverage[]
}

export function parseClaudeSdkUsage(limits: ClaudeSdkRateLimits): ClaudeUsageParse {
  const windows: UsageWindow[] = []
  if (limits.five_hour) {
    windows.push(
      buildWindow({
        id: 'five_hour',
        label: '5-hour session',
        kind: 'session',
        percent: limits.five_hour.utilization,
        resetsAtMs: isoToMs(limits.five_hour.resets_at),
        windowMinutes: 300,
      }),
    )
  }
  if (limits.seven_day) {
    windows.push(
      buildWindow({
        id: 'seven_day',
        label: 'Weekly',
        kind: 'weekly',
        percent: limits.seven_day.utilization,
        resetsAtMs: isoToMs(limits.seven_day.resets_at),
        windowMinutes: 10080,
      }),
    )
  }
  ;(limits.model_scoped ?? []).forEach((entry, index) => {
    const name = entry.display_name?.trim()
    windows.push(
      buildWindow({
        id: `weekly_scoped_${index}`,
        label: name ? `Weekly (${name})` : 'Weekly (scoped)',
        kind: 'model',
        percent: entry.utilization,
        resetsAtMs: isoToMs(entry.resets_at),
        windowMinutes: 10080,
      }),
    )
  })
  return { windows, overage: readOverage(limits.extra_usage) }
}

function readOverage(extra: ClaudeSdkRateLimits['extra_usage']): UsageOverage[] {
  if (!extra) return []
  const enabled = extra.is_enabled === true
  const percent = toPercent(extra.utilization)
  const used = extra.used_credits
  const limit = extra.monthly_limit
  const detail =
    typeof used === 'number' && typeof limit === 'number'
      ? `${used.toFixed(0)} of ${limit.toFixed(0)} credits`
      : undefined
  if (!enabled && percent === null && !detail) return []
  return [{ id: 'extra_usage', label: 'Extra usage', enabled, usedPercent: percent, ...(detail ? { detail } : {}) }]
}

/** The fields of `SDKRateLimitInfo` read here. */
export interface ClaudeRateLimitEventInfo {
  rateLimitType?: string
  utilization?: number
  resetsAt?: number
}

/**
 * Applies one `rate_limit_event` to a list of windows. Only the five-hour and
 * weekly windows map one to one; any other type, or an event with no
 * utilization, returns the list unchanged.
 */
export function applyClaudeRateLimitEvent(windows: UsageWindow[], info: ClaudeRateLimitEventInfo): UsageWindow[] {
  const id = info.rateLimitType
  if ((id !== 'five_hour' && id !== 'seven_day') || typeof info.utilization !== 'number') return windows
  const percent = info.utilization * 100
  const resetsAtMs = unixSecondsToMs(info.resetsAt)
  return windows.map((w) =>
    w.id === id
      ? buildWindow({
          id,
          label: w.label,
          kind: w.kind,
          percent,
          resetsAtMs: resetsAtMs ?? w.resetsAtMs,
          windowMinutes: w.windowMinutes,
        })
      : w,
  )
}
