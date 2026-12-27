/**
 * Auto-resume after a usage limit, for every chat: the pure rules.
 *
 * A turn that ends on a usage limit with a reset time arms one
 * `limit_resumes` row. At the reset the backend checks again (`fireChecks`)
 * and sends `limitResumeTurn()` through the approval result turn path; the
 * held queue follows. Quick repeat failures count in `streak`, and the third
 * one gives up. Stop, archive, settle, Cancel and a move disarm the row.
 *
 * The adapters use the classifiers below to mark a limited turn's end, and
 * `src/main/provider/limit-resume.ts` runs the rest on the desktop backend.
 */
import { runSlotFree, type HubRunningChild } from './hub'
import { unixSecondsToMs } from './provider-usage'
import { labsFlagOn } from './labs'

/**
 * Auto-resume (`limit_auto_resume`): on by default since 2026-12-12. The
 * Settings > Accounts switch "Resume after a limit resets" turns it off
 * (`AUTO_RESUME_AFTER_LIMIT_SETTING`); a stored 'false' in the old Labs row
 * still turns it off too.
 */
export const LIMIT_AUTO_RESUME_LABS_SETTING = 'labs.limit_auto_resume'
/** The backend serves the `provider:limit-resume-*` channels and `limit-resume.changed`. */
export const LIMIT_AUTO_RESUME_CAPABILITY = 'limit_auto_resume_v1'

/** Reads one backend settings row; `getSetting` from the db module fits. */
export type SettingReader = (key: string) => string | null

export function limitAutoResumeEnabled(env: NodeJS.ProcessEnv, getSetting: SettingReader): boolean {
  return labsFlagOn('limit_auto_resume', env, getSetting)
}

/** Settings, Accounts: "Resume after a usage limit resets". On by default. */
export const AUTO_RESUME_AFTER_LIMIT_SETTING = 'chats.autoResumeAfterLimit'

export function autoResumeAfterLimitOn(getSetting: SettingReader): boolean {
  return getSetting(AUTO_RESUME_AFTER_LIMIT_SETTING) !== 'false'
}

/** The timer fires this long after the reset, so the window is surely open. */
export const LIMIT_RESUME_FIRE_DELAY_MS = 60_000
/** A resumed turn that fails or hits the limit again within this counts in the streak. */
export const LIMIT_RESUME_QUICK_MS = 5 * 60_000
/** The streak at which the row gives up. */
export const LIMIT_RESUME_MAX_STREAK = 3

export type LimitResumeRowState = 'armed' | 'disarmed' | 'fired' | 'gave_up'

export type LimitDisarmReason =
  | 'stop'
  | 'parent_stop'
  | 'interrupt_child'
  | 'settle'
  | 'archive'
  | 'cancel'
  | 'new_brief'
  | 'moved'
  /** The user picked a model of another OpenCode provider, whose limits are its own. */
  | 'model_changed'
  /** A turn ended normally before the reset, so the chat is no longer limited. */
  | 'ran'
  /** The probe at the reset said the window is still closed and gave no new reset. */
  | 'no_reset'

/** The fields of a `limit_resumes` row the rules read. */
export interface LimitResumeRowView {
  state: LimitResumeRowState
  limitedTurnId: string
  resetAt: number
  requestId: string
  streak: number
  providerInstanceId: string
}

export type LimitState =
  | { kind: 'none' }
  | { kind: 'armed'; resetAt: number }
  | { kind: 'disarmed' }
  | { kind: 'gave_up' }
  | { kind: 'no_reset' }

/**
 * What the Limited row of any chat shows: "Resumes HH:MM", "Auto-resume off",
 * "Gave up after 3 tries", or "No reset time, resume by hand".
 * `limited` is whether the chat's queue is held by a usage limit now.
 */
export function limitState(limited: boolean, row: LimitResumeRowView | null): LimitState {
  if (!limited) return { kind: 'none' }
  if (row?.state === 'gave_up') return { kind: 'gave_up' }
  if (row?.state === 'armed') return { kind: 'armed', resetAt: row.resetAt }
  if (row?.state === 'disarmed') return { kind: 'disarmed' }
  return { kind: 'no_reset' }
}

/** How a turn's end was classified. Only `usage_limit` can arm. */
export type TurnLimitClass = 'usage_limit' | 'context_full' | 'other'

/**
 * What an adapter puts on `turn.completed` when the turn ended on a usage
 * limit or a full context window. No `limit` on the event means `other`.
 * `resetAt` is epoch ms.
 */
export interface TurnLimit {
  limitClass: Exclude<TurnLimitClass, 'other'>
  resetAt: number | null
}

/** Within one turn a usage limit stays: a later empty success or error does not replace it. */
export function mergeTurnLimit(prev: TurnLimit | null | undefined, next: TurnLimit | null): TurnLimit | null {
  return prev?.limitClass === 'usage_limit' ? prev : (next ?? prev ?? null)
}

/** Claude: every `rate_limit_event` rejection is a usage limit, with or without a reset. */
export function claudeRejectionLimit(resetsAtSeconds: unknown): TurnLimit {
  return { limitClass: 'usage_limit', resetAt: unixSecondsToMs(resetsAtSeconds) }
}

/** `TurnError` of the Codex app-server, as far as classification reads it. */
export interface CodexTurnErrorView {
  message?: string
  codexErrorInfo?: unknown
}

const CODEX_LIMIT_INFOS = new Set(['usageLimitExceeded', 'rateLimitExceeded'])

/**
 * Codex: a final error (no retry left) is a usage limit when the server says
 * so, when the retries ended on a 429, or when a gateway names a usage limit.
 * A full context window is `context_full`. Anything else is `other` (null).
 */
export function codexErrorLimit(
  error: CodexTurnErrorView | null | undefined,
  now: number = Date.now(),
): TurnLimit | null {
  if (!error) return null
  const info = error.codexErrorInfo
  const message = error.message ?? ''
  if (info === 'contextWindowExceeded') return { limitClass: 'context_full', resetAt: null }
  // Object variants carry the HTTP status, e.g. `responseTooManyFailedAttempts`.
  const status429 =
    typeof info === 'object' &&
    info !== null &&
    Object.values(info).some((v: { httpStatusCode?: unknown } | null) => v?.httpStatusCode === 429)
  const limited =
    (typeof info === 'string' && CODEX_LIMIT_INFOS.has(info)) ||
    status429 ||
    /\b429 Too Many Requests\b/i.test(message) ||
    /\busage limit\b/i.test(message)
  return limited
    ? { limitClass: 'usage_limit', resetAt: resetInMessage(message) ?? codexClockReset(message, now) }
    : null
}

/**
 * Codex: a final error that means the account is signed out. A login the
 * server refuses reads `unauthorized`; with no login at all the request fails
 * with a 401 inside the connection error (Codex 0.178).
 */
export function codexErrorSignedOut(error: CodexTurnErrorView | null | undefined): boolean {
  const info = error?.codexErrorInfo
  if (info === 'unauthorized') return true
  return (
    typeof info === 'object' &&
    info !== null &&
    Object.values(info).some((v: { httpStatusCode?: unknown } | null) => v?.httpStatusCode === 401)
  )
}

const MONTHS = 'janfebmaraprmayjunjulaugsepoctnovdec'
const CODEX_CLOCK_RE =
  /try again at (?:([a-z]{3})[a-z]*\.? (\d{1,2})(?:st|nd|rd|th)?,? (\d{4}),? )?(\d{1,2}):(\d{2})(?:\s*([ap])\.?m\b\.?)?/i

/**
 * Codex's own wording: "try again at 6:52 AM" (a local wall-clock time, no
 * date: earlier than now means tomorrow) or "try again at Dec 16th, 2026
 * 6:52 AM". Read in this machine's local time zone, the one Codex wrote it in.
 */
export function codexClockReset(message: string, now: number): number | null {
  const m = CODEX_CLOCK_RE.exec(message)
  if (!m) return null
  let hour = Number(m[4])
  const minute = Number(m[5])
  if (m[6]) {
    if (hour < 1 || hour > 12) return null
    hour = (hour % 12) + (m[6].toLowerCase() === 'p' ? 12 : 0)
  }
  if (hour > 23 || minute > 59) return null
  if (m[1]) {
    const month = MONTHS.indexOf(m[1].toLowerCase())
    if (month < 0 || month % 3 !== 0) return null
    return new Date(Number(m[3]), month / 3, Number(m[2]), hour, minute).getTime()
  }
  const at = new Date(now)
  at.setHours(hour, minute, 0, 0)
  if (at.getTime() <= now) at.setDate(at.getDate() + 1)
  return at.getTime()
}

/** "try again at 2026-10-21T15:40:00Z": only a full ISO time with a zone counts. */
function resetInMessage(message: string): number | null {
  const match = /try again at (\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2}))/i.exec(message)
  if (!match) return null
  const ms = Date.parse(match[1])
  return Number.isFinite(ms) ? ms : null
}

/** Short throttles (< 60s) are not usage limits and must not arm auto-resume. */
export const AGY_MIN_RESET_MS = 60_000

const AGY_QUOTA_ERROR_RE =
  /\b(?:RESOURCE_EXHAUSTED|QUOTA_EXHAUSTED|usage limit|quota (?:exceeded|exhausted|limit|reached)|exceeded (?:your |current )?quota|out of quota)\b/i
const AGY_CONTEXT_FULL_RE =
  /\b(?:context window|context length|prompt is too long|exceeds the maximum number of tokens|token limit exceeded)\b/i
const AGY_RESET_TIMESTAMP_RE = /\bquotaResetTimeStamp"?\s*:\s*"?([^\s\]",}]+)/
const AGY_RESET_DELAY_RE =
  /\b(?:quotaResetDelay|retryDelay)"?\s*:\s*"?((?:\d+(?:\.\d+)?(?:ns|us|µs|μs|ms|h|m|s))+)(?=[\s\]",}])|\bResets in ((?:\d+(?:\.\d+)?(?:ns|us|µs|μs|ms|h|m|s))+)(?!\w|\.\d)/
const GO_DURATION_PART_RE = /(\d+(?:\.\d+)?)(ns|us|µs|μs|ms|h|m|s)/g
const GO_DURATION_UNIT_MS: Record<string, number> = {
  ns: 1e-6,
  us: 1e-3,
  µs: 1e-3,
  μs: 1e-3,
  ms: 1,
  s: 1_000,
  m: 60_000,
  h: 3_600_000,
}

function antigravityResetInMessage(message: string, now: number): number | null {
  const ts = AGY_RESET_TIMESTAMP_RE.exec(message)?.[1]
  if (ts) {
    const ms = Date.parse(ts)
    if (Number.isFinite(ms) && ms > 0) return ms
  }
  const iso = resetInMessage(message)
  if (iso !== null) return iso
  const delayMatch = AGY_RESET_DELAY_RE.exec(message)
  const delay = delayMatch?.[1] ?? delayMatch?.[2]
  if (!delay) return null
  let delayMs = 0
  for (const [, amount, unit] of delay.matchAll(GO_DURATION_PART_RE)) {
    delayMs += Number(amount) * (GO_DURATION_UNIT_MS[unit] ?? 0)
  }
  return delayMs > 0 ? Math.round(now + delayMs) : null
}

/**
 * Antigravity: classify a failed turn's error message as a usage limit or a
 * full context window. Anything else is null (ordinary failure).
 */
export function antigravityErrorLimit(message: string, now: number = Date.now()): TurnLimit | null {
  if (!message) return null
  if (AGY_QUOTA_ERROR_RE.test(message)) {
    const resetAt = antigravityResetInMessage(message, now)
    if (resetAt !== null && resetAt - now < AGY_MIN_RESET_MS) return null
    return { limitClass: 'usage_limit', resetAt }
  }
  if (AGY_CONTEXT_FULL_RE.test(message)) {
    return { limitClass: 'context_full', resetAt: null }
  }
  return null
}

/**
 * Pick the reset time (epoch ms) from an `agy usage --json` reading for a
 * limited turn: prefers reached windows of the active model's group (Gemini
 * vs third-party Claude/GPT), then any reached window.
 */
export function antigravityResetAtFromUsage(
  usage: {
    status: string
    windows: ReadonlyArray<{
      id: string
      label: string
      usedPercent: number | null
      resetsAtMs: number | null
      reached?: boolean
    }>
  },
  model: string | undefined,
  now: number,
): number | null {
  if (usage.status !== 'ok' || usage.windows.length === 0) return null
  const isReached = (w: (typeof usage.windows)[number]) =>
    (w.reached === true || (w.usedPercent ?? 0) >= 100) && w.resetsAtMs !== null && w.resetsAtMs > now
  const isGemini = (w: (typeof usage.windows)[number]) => /^gemini-/i.test(w.id) || /gemini/i.test(w.label)
  let preferred = usage.windows
  if (model) {
    const thirdParty = /\b(?:claude|gpt|openai|opus|sonnet|haiku)\b/i.test(model)
    const group = usage.windows.filter((w) => (thirdParty ? !isGemini(w) : isGemini(w)))
    if (group.length > 0) preferred = group
  }
  const reachedPreferred = preferred.filter(isReached)
  const reached = reachedPreferred.length > 0 ? reachedPreferred : usage.windows.filter(isReached)
  if (reached.length === 0) return null
  return Math.max(...reached.map((w) => w.resetsAtMs!))
}

export type ArmDecision =
  | { arm: true }
  | { arm: false; reason: 'not_limit' | 'no_reset' | 'reset_not_after_end' | 'setting_off' | 'disarmed' }

export function shouldArm(input: {
  limitClass: TurnLimitClass
  resetAt: number | null
  turnId: string
  turnEndedAt: number
  settingOn: boolean
  row: LimitResumeRowView | null
}): ArmDecision {
  if (input.limitClass !== 'usage_limit') return { arm: false, reason: 'not_limit' }
  if (input.resetAt === null) return { arm: false, reason: 'no_reset' }
  if (input.resetAt <= input.turnEndedAt) return { arm: false, reason: 'reset_not_after_end' }
  if (!input.settingOn) return { arm: false, reason: 'setting_off' }
  // A disarm is for the limit it was made in: Stop on this limit stays
  // stopped, but a new limit later arms again.
  if (input.row?.state === 'disarmed' && input.row.limitedTurnId === input.turnId) {
    return { arm: false, reason: 'disarmed' }
  }
  return { arm: true }
}

/**
 * Whether the chat worked again after its auto-resume was armed. A turn that
 * BEGAN after the arm is not enough: a parent message, a task notification or
 * a retry sent while the window is still closed begins a turn the agent ends
 * at once with nothing in it, and that is no evidence the limit is over.
 * Output of the agent's own (text, or a tool call) is.
 */
export function workedAfterArm(input: {
  startedSeq: number | undefined
  activitySeq: number | undefined
  armedSeq: number | undefined
}): boolean {
  const armed = input.armedSeq ?? 0
  return (input.startedSeq ?? 0) > armed && (input.activitySeq ?? 0) > armed
}

export type FireDecision =
  | { action: 'fire' }
  | { action: 'drop'; reason: 'stale' | 'archived' | 'settled' | 'parent_held' | 'instance_changed' | 'no_reset' }
  | { action: 'wait'; reason: 'early' | 'needs_you' | 'no_slot' | 'closed' }
  | { action: 'rearm'; resetAt: number }

/** What the fresh usage probe of the instance says at fire time. */
export type UsageProbe = { open: true } | { open: false; resetAt: number | null }

/** For a child: its own state and the run slots it competes for. */
export interface FireChildContext {
  settled: boolean
  parentHeld: boolean
  slot: HubRunningChild
  running: readonly HubRunningChild[]
  perInstance: number
  perParent: number
}

/**
 * The checks under the conversation lock before a resume turn is sent, in
 * order. `manual` is Resume now: every check except the clock.
 */
export function fireChecks(input: {
  row: LimitResumeRowView | null
  requestId: string
  now: number
  manual: boolean
  archived: boolean
  liveRequestForUser: boolean
  currentInstanceId: string
  probe: UsageProbe
  child: FireChildContext | null
}): FireDecision {
  const { row } = input
  if (!row || row.state !== 'armed' || row.requestId !== input.requestId) return { action: 'drop', reason: 'stale' }
  if (!input.manual && input.now < row.resetAt + LIMIT_RESUME_FIRE_DELAY_MS) return { action: 'wait', reason: 'early' }
  if (input.archived) return { action: 'drop', reason: 'archived' }
  if (input.child?.settled) return { action: 'drop', reason: 'settled' }
  if (input.child?.parentHeld) return { action: 'drop', reason: 'parent_held' }
  if (input.liveRequestForUser) return { action: 'wait', reason: 'needs_you' }
  if (input.currentInstanceId !== row.providerInstanceId) return { action: 'drop', reason: 'instance_changed' }
  if (!input.probe.open) {
    // Resume now says the window is still closed and leaves the row as it is.
    if (input.manual) return { action: 'wait', reason: 'closed' }
    return input.probe.resetAt === null
      ? { action: 'drop', reason: 'no_reset' }
      : { action: 'rearm', resetAt: input.probe.resetAt }
  }
  const c = input.child
  if (c && !runSlotFree(c.slot, c.running, c.perInstance, c.perParent)) return { action: 'wait', reason: 'no_slot' }
  return { action: 'fire' }
}

/**
 * The streak after a resumed turn ends. A limit or failure within 5 minutes
 * of its start counts; anything else resets it. A re-arm after a closed probe
 * counts as `limited` with no run time.
 */
export function nextStreak(input: {
  streak: number
  startedAt: number
  endedAt: number
  outcome: 'limited' | 'failed' | 'ok'
}): { streak: number; gaveUp: boolean } {
  const quick = input.endedAt - input.startedAt < LIMIT_RESUME_QUICK_MS
  if (input.outcome === 'ok' || !quick) return { streak: 0, gaveUp: false }
  const streak = input.streak + 1
  return { streak, gaveUp: streak >= LIMIT_RESUME_MAX_STREAK }
}

export const LIMIT_RESUME_OPEN = '<switchboard-limit-resume>'
export const LIMIT_RESUME_CLOSE = '</switchboard-limit-resume>'

/** The resume turn's text. Every surface's synthetic split drops the block and shows a row. */
export function limitResumeTurn(): string {
  return `${LIMIT_RESUME_OPEN}\nUsage limit reset. Continue the task where you left off.\n${LIMIT_RESUME_CLOSE}`
}

/** The stored system row a resume leaves in the chat. */
export const LIMIT_RESUME_MARKER_PREFIX = '[[sb:limit-resume]]'
export const LIMIT_RESUME_MARKER_TEXT = 'Usage limit reset. Resumed the chat.'

export function limitResumeMarker(): string {
  return `${LIMIT_RESUME_MARKER_PREFIX} ${LIMIT_RESUME_MARKER_TEXT}`
}

/** The Limited row's text. `formatTime` turns epoch ms into "15:40". */
export function limitStateText(state: LimitState, formatTime: (ms: number) => string): string | null {
  switch (state.kind) {
    case 'none':
      return null
    case 'armed':
      return `Usage limit. Resumes ${formatTime(state.resetAt)}.`
    case 'disarmed':
      return 'Usage limit. Auto-resume off.'
    case 'gave_up':
      return `Usage limit. Gave up after ${LIMIT_RESUME_MAX_STREAK} tries.`
    case 'no_reset':
      return 'Usage limit. No reset time, resume by hand.'
  }
}

/** The line under the Limited row's title: what happens next. */
export function limitStateDetail(state: LimitState): string | null {
  switch (state.kind) {
    case 'none':
      return null
    case 'armed':
      return 'This chat carries on by itself then. A message you send now runs at once.'
    case 'disarmed':
    case 'gave_up':
      return 'Send a message after the reset to continue.'
    case 'no_reset':
      return 'Send a message to try again. It fails while the limit lasts.'
  }
}

/** Why a chat's limit will not resume by itself: a disarm, a skipped arm, or the give-up. */
export type LimitRefusal = LimitDisarmReason | 'no_reset_time' | 'reset_passed' | 'gave_up'

/**
 * What the scheduler will do, or did, about the chat's last usage limit: the
 * line under its limit row. Unlike `LimitState` it also says what happened
 * after the fire, and why a limit was never armed.
 */
export type LimitOutlook =
  | { kind: 'resumes'; at: number }
  | { kind: 'off' }
  | { kind: 'refused'; reason: LimitRefusal }
  | { kind: 'resumed'; at: number }

/** The backend serves `provider:limit-resume-outlook` (`LimitOutlook | null`). */
export const LIMIT_OUTLOOK_CAPABILITY = 'limit_outlook_v1'

/**
 * `skipped` is why the chat's current limit did not arm (none when it armed,
 * or when this process never saw the limit); `row` is its `limit_resumes` row.
 */
export function limitOutlook(input: {
  settingOn: boolean
  skipped: Exclude<ArmDecision, { arm: true }>['reason'] | null
  row: {
    state: LimitResumeRowState
    resetAt: number
    lastFiredAt: number | null
    disarmReason: LimitDisarmReason | null
  } | null
}): LimitOutlook | null {
  const { row } = input
  switch (input.skipped) {
    case 'setting_off':
      return { kind: 'off' }
    case 'no_reset':
      return { kind: 'refused', reason: 'no_reset_time' }
    case 'reset_not_after_end':
      return { kind: 'refused', reason: 'reset_passed' }
    case 'disarmed':
      return { kind: 'refused', reason: row?.disarmReason ?? 'cancel' }
    case 'not_limit':
      return null
  }
  if (!row) return input.settingOn ? null : { kind: 'off' }
  switch (row.state) {
    case 'armed':
      return input.settingOn ? { kind: 'resumes', at: row.resetAt } : { kind: 'off' }
    case 'fired':
      return { kind: 'resumed', at: row.lastFiredAt ?? row.resetAt }
    case 'gave_up':
      return { kind: 'refused', reason: 'gave_up' }
    case 'disarmed':
      // A fire that found the setting off disarms as `cancel`: that is the setting, not you.
      return input.settingOn ? { kind: 'refused', reason: row.disarmReason ?? 'cancel' } : { kind: 'off' }
  }
}

/** Whether an OpenCode model change goes to another provider ("opencode/x" to "google/y"). Unknown is no. */
export function changesModelProvider(from: string | null | undefined, to: string): boolean {
  const provider = (model: string) => (model.includes('/') ? model.split('/', 1)[0]! : null)
  const [before, after] = [from ? provider(from) : null, provider(to)]
  return before !== null && after !== null && before !== after
}

const REFUSAL_TEXT: Record<LimitRefusal, string> = {
  stop: 'the chat was stopped',
  parent_stop: 'its parent chat was stopped',
  interrupt_child: 'its parent chat stopped it',
  settle: 'the child chat was settled',
  archive: 'the chat was archived',
  cancel: 'you cancelled it',
  new_brief: 'the chat got a new brief',
  moved: 'the chat moved to another account',
  model_changed: 'the chat moved to another provider',
  ran: 'a newer message ran before the reset',
  no_reset: 'the account was still limited at the reset',
  no_reset_time: 'no reset time was found in the limit message',
  reset_passed: 'the reset time had already passed',
  gave_up: `it hit the limit again ${LIMIT_RESUME_MAX_STREAK} times after resuming`,
}

/** The setting's name as Settings > Accounts shows it. */
export const AUTO_RESUME_SETTING_LABEL = 'Resume after a limit resets'

/** "6:52" in the device's own clock format: the limit row and the chat list say the time alike. */
export function limitClock(ms: number): string {
  return new Date(ms).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })
}

/** The line under a chat's limit row. `formatTime` turns epoch ms into "6:52 AM". */
export function limitOutlookText(outlook: LimitOutlook, formatTime: (ms: number) => string): string {
  switch (outlook.kind) {
    case 'resumes':
      return `Resumes by itself at ${formatTime(outlook.at)}.`
    case 'off':
      return `Will not resume by itself: ${AUTO_RESUME_SETTING_LABEL} is off.`
    case 'refused': {
      const reason = REFUSAL_TEXT[outlook.reason]
      return reason ? `Will not resume by itself: ${reason}.` : 'Will not resume by itself.'
    }
    case 'resumed':
      return `Resumed at ${formatTime(outlook.at)}.`
  }
}

/**
 * What a chat list knows of a chat's usage limit: the `LimitState` of its last
 * `limit-resume.changed`, and whether the user opened the chat since.
 */
export interface LimitMark {
  state: LimitState
  seen: boolean
}

/** The mark after a `limit-resume.changed`. `viewing`: the chat is open on this screen now. */
export function nextLimitMark(prev: LimitMark | undefined, state: LimitState, viewing: boolean): LimitMark | undefined {
  if (state.kind === 'none') return undefined
  return { state, seen: viewing || (prev?.seen ?? false) }
}

/**
 * How a chat list shows a chat stopped by a usage limit. `waiting`: an
 * auto-resume is armed, so it waits for the reset and is not Needs you.
 * `needs_you`: no resume will come and the user has not opened it since.
 * `quiet`: no resume, but the user has seen it, so it leaves Needs you.
 * `normal`: not limited; every other error keeps its usual place.
 */
export type LimitListing = 'waiting' | 'needs_you' | 'quiet' | 'normal'

export function limitListing(mark: LimitMark | undefined): LimitListing {
  if (!mark || mark.state.kind === 'none') return 'normal'
  if (mark.state.kind === 'armed') return 'waiting'
  return mark.seen ? 'quiet' : 'needs_you'
}

/** The row hint of a waiting chat: "resumes 6:52". */
export function limitWaitingHint(mark: LimitMark | undefined, formatTime: (ms: number) => string): string | null {
  return mark?.state.kind === 'armed' ? `resumes ${formatTime(mark.state.resetAt)}` : null
}
