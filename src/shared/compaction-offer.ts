/** Idle compaction: a token-heavy chat whose prompt cache has expired is
 *  cheaper to continue after `/compact`. Shared by the backend scheduler,
 *  the desktop and Expo (Android ports it in CompactionOfferPolicy.kt; both
 *  run tests/fixtures/compaction-offer-cases.json). */
export const COMPACTION_OFFER_MIN_TOKENS = 100_000

export type IdleCompactionMode = 'on-return' | 'before-expiry' | 'never'

export const IDLE_COMPACTION_MODES: readonly { value: IdleCompactionMode; label: string }[] = [
  { value: 'on-return', label: 'When you return' },
  { value: 'before-expiry', label: 'Before the cache expires' },
  { value: 'never', label: 'Never' },
]

/** Backend setting: the mode for accounts that do not set their own. */
export const IDLE_COMPACTION_DEFAULT_SETTING = 'compaction.idleDefault'

/** Backend setting holding one account's compaction choices as JSON. */
export const accountCompactionSettingKey = (instanceId: string): string => `compaction.account.${instanceId}`

export interface AccountCompaction {
  idle?: IdleCompactionMode
  /** Claude only: compact after this many tokens instead of Claude's default. */
  autoCompactWindow?: number
  /** Claude only: let Claude Code prepare summaries in the background. */
  precompute?: boolean
}

export const AUTO_COMPACT_WINDOW_MIN = 100_000
export const AUTO_COMPACT_WINDOW_MAX = 1_000_000

export function parseIdleCompactionMode(raw: unknown): IdleCompactionMode | undefined {
  return IDLE_COMPACTION_MODES.some((m) => m.value === raw) ? (raw as IdleCompactionMode) : undefined
}

/** What the "Auto-compact after" field holds: null when empty (Claude's default). */
export function parseAutoCompactWindow(text: string): number | null | 'invalid' {
  const digits = text.trim().replace(/[,_\s]/g, '')
  if (!digits) return null
  if (!/^\d+$/.test(digits)) return 'invalid'
  const n = Number(digits)
  return n >= AUTO_COMPACT_WINDOW_MIN && n <= AUTO_COMPACT_WINDOW_MAX ? n : 'invalid'
}

export function parseAccountCompaction(raw: string | null | undefined): AccountCompaction {
  if (!raw) return {}
  let value: unknown
  try {
    value = JSON.parse(raw)
  } catch {
    // Unreadable means unset: the account follows the defaults.
    return {}
  }
  if (!value || typeof value !== 'object') return {}
  const v = value as Record<string, unknown>
  const out: AccountCompaction = {}
  const idle = parseIdleCompactionMode(v.idle)
  if (idle) out.idle = idle
  if (
    typeof v.autoCompactWindow === 'number' &&
    parseAutoCompactWindow(String(v.autoCompactWindow)) === v.autoCompactWindow
  )
    out.autoCompactWindow = v.autoCompactWindow
  if (typeof v.precompute === 'boolean') out.precompute = v.precompute
  return out
}

/** Prompt cache lifetime: about an hour on subscriptions, five minutes on API keys. */
export function promptCacheTtlMs(apiKey: boolean): number {
  return apiKey ? 5 * 60_000 : 60 * 60_000
}

/** What a client needs to show the chip, answered by `provider:compaction-policy`. */
export interface CompactionPolicy {
  mode: IdleCompactionMode
  cacheTtlMs: number
}

export function resolveCompactionPolicy(
  account: AccountCompaction,
  defaultMode: IdleCompactionMode | undefined,
  apiKey: boolean,
): CompactionPolicy {
  return { mode: account.idle ?? defaultMode ?? 'on-return', cacheTtlMs: promptCacheTtlMs(apiKey) }
}

/** The chip shows a little after the cache expired (70 minutes on a subscription, as before). */
export function compactionOfferIdleMs(cacheTtlMs: number): number {
  return cacheTtlMs + 10 * 60_000
}

/** When 'Before the cache expires' sends `/compact`: 5 minutes early on an hour, 1 on five. */
export function autoCompactDueAt(lastActivityAt: number, cacheTtlMs: number): number {
  return lastActivityAt + cacheTtlMs - Math.min(5 * 60_000, cacheTtlMs / 5)
}

/** Keep dismisses the chip for one idle period: until the chat's last message changes. */
export function compactionOfferKey(chatId: string, lastMessageAt: number | undefined): string {
  return `${chatId}:${lastMessageAt ?? ''}`
}

/** Agents whose adapter reports compaction, so the meter moves after a Compact. */
export function compactsOnRequest(provider: string | undefined): boolean {
  return provider === 'claude-code' || provider === 'claude' || provider === 'codex'
}

export interface CompactionOfferInput {
  /** Desktop sessions say 'claude-code', the phone's ProviderKind says 'claude'. */
  provider: string | undefined
  usedTokens: number | undefined
  lastMessageAt: number | undefined
  busy: boolean
  now: number
  /** Absent (an older backend): when you return, on a subscription cache. */
  policy?: CompactionPolicy
}

export function shouldOfferCompaction(input: CompactionOfferInput): boolean {
  if (!compactsOnRequest(input.provider) || input.busy) return false
  const policy = input.policy ?? { mode: 'on-return', cacheTtlMs: promptCacheTtlMs(false) }
  // 'Before the cache expires' shows the chip too, once it missed its moment.
  if (policy.mode === 'never') return false
  if (!input.usedTokens || input.usedTokens < COMPACTION_OFFER_MIN_TOKENS) return false
  if (!input.lastMessageAt) return false
  return input.now - input.lastMessageAt >= compactionOfferIdleMs(policy.cacheTtlMs)
}

/** The account editor's fields as the stored row, or the error to show. Claude-only fields are dropped for other agents. */
export function accountCompactionFromForm(
  agentType: string,
  form: { idle: string; windowText: string; precompute: boolean },
): { value: AccountCompaction } | { error: string } {
  const value: AccountCompaction = {}
  const idle = parseIdleCompactionMode(form.idle)
  if (idle) value.idle = idle
  if (agentType !== 'claude-code') return { value }
  const window = parseAutoCompactWindow(form.windowText)
  if (window === 'invalid') return { error: 'Auto-compact after takes 100,000 to 1,000,000 tokens, or leave it empty.' }
  if (window !== null) value.autoCompactWindow = window
  if (form.precompute) value.precompute = true
  return { value }
}
