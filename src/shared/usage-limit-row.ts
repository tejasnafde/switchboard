/**
 * The chat row for a turn that ended on a usage limit with a known reset:
 * "Antigravity usage limit reached. Resets in 47m." instead of the agent's raw
 * text ("... Resets in 103h44m20s."). The backend parses the reset once
 * (`antigravityErrorLimit` in `limit-resume.ts`) and stores it as an absolute
 * time, so a reload days later still names the right moment. The raw text is
 * kept in the row for the details view. Android ports the text rule as
 * `UsageLimitRows.kt`; both run `tests/fixtures/usage-limit-row-cases.json`.
 */
import { limitClock, limitOutlookText, type LimitOutlook } from './limit-resume'
import { formatReset, formatResetExact, type ResetFormatOptions } from './usage-left'

export const USAGE_LIMIT_MARKER_PREFIX = '[[sb:usage-limit]]'

/** The hint under the row when the composer can switch to another agent. */
export const USAGE_LIMIT_SWITCH_HINT = 'Switch agent to keep going.'

export interface UsageLimitRow {
  /** The agent's display name, e.g. "Antigravity". */
  agent: string
  /** Epoch ms. */
  resetAt: number
  /** The agent's own error text, shown only in the row's details. */
  message: string
}

const DAY_MS = 24 * 60 * 60_000

export function formatUsageLimitMarker(row: UsageLimitRow): string {
  return `${USAGE_LIMIT_MARKER_PREFIX} ${JSON.stringify(row)}`
}

export function parseUsageLimitMarker(content: string): UsageLimitRow | null {
  if (!content.startsWith(USAGE_LIMIT_MARKER_PREFIX)) return null
  try {
    const raw: unknown = JSON.parse(content.slice(USAGE_LIMIT_MARKER_PREFIX.length))
    if (!raw || typeof raw !== 'object') return null
    const r = raw as Record<string, unknown>
    if (typeof r.agent !== 'string' || typeof r.message !== 'string') return null
    if (typeof r.resetAt !== 'number' || !Number.isFinite(r.resetAt)) return null
    return { agent: r.agent, resetAt: r.resetAt, message: r.message }
  } catch {
    // A truncated or hand-edited row falls through to the unknown-marker notice.
    return null
  }
}

/**
 * `Antigravity usage limit reached. Resets in 3h 12m.` under a day,
 * `... Resets Thu 17 Dec, 14:14 (in 4 days).` beyond, and
 * `... Reset Thu 17 Dec, 14:14.` once the time has passed.
 */
export function usageLimitRowText(row: UsageLimitRow, nowMs: number, opts: ResetFormatOptions = {}): string {
  const head = `${row.agent} usage limit reached.`
  const exact = formatResetExact(row.resetAt, opts)
  const deltaMs = row.resetAt - nowMs
  if (deltaMs <= 0) return `${head} Reset ${exact}.`
  if (deltaMs < DAY_MS) return `${head} Resets ${formatReset(row.resetAt, nowMs, opts)}.`
  const days = Math.round(deltaMs / DAY_MS)
  return `${head} Resets ${exact} (in ${days} ${days === 1 ? 'day' : 'days'}).`
}

/**
 * The row's headline. With a resume scheduled or done the reset is said once,
 * as the resume: `Codex usage limit reached. Resumes by itself at 6:52.`
 * (`... at 6:52 on Thu 17 Dec.` a day or more away). Otherwise
 * `usageLimitRowText`, and the row says below it why no resume will come.
 */
export function usageLimitHeadline(
  row: UsageLimitRow,
  outlook: LimitOutlook | null,
  nowMs: number,
  opts: ResetFormatOptions = {},
  clock: (ms: number) => string = limitClock,
): string {
  if (outlook?.kind !== 'resumes' && outlook?.kind !== 'resumed') return usageLimitRowText(row, nowMs, opts)
  const day = new Intl.DateTimeFormat(opts.locale, {
    weekday: 'short',
    day: 'numeric',
    month: 'short',
    ...(opts.timeZone ? { timeZone: opts.timeZone } : {}),
  })
  const when = (ms: number) =>
    Math.abs(ms - nowMs) < DAY_MS ? clock(ms) : `${clock(ms)} on ${day.format(new Date(ms)).replace(/,/g, '')}`
  return `${row.agent} usage limit reached. ${limitOutlookText(outlook, when)}`
}

/**
 * Whether the hint to switch agent helps: some other enabled account (another
 * agent, or another account of this one) can take the next message.
 */
export function canSwitchAgent(
  instances: ReadonlyArray<{ id: string; enabled: boolean }>,
  currentInstanceId: string,
): boolean {
  return instances.some((i) => i.enabled && i.id !== currentInstanceId)
}

/**
 * The id of the chat's last usage limit row: only it carries the line that
 * says whether the chat resumes by itself (`limitOutlookText`), since the
 * scheduler keeps one state per chat, for its latest limit.
 */
export function lastUsageLimitRowId(
  messages: ReadonlyArray<{ id: string; role: string; content: string }>,
): string | null {
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i]
    if (m.role === 'system' && parseUsageLimitMarker(m.content)) return m.id
  }
  return null
}
