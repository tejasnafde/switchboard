/**
 * 'Before the cache expires': send `/compact` to an idle, token-heavy chat
 * shortly before its prompt cache expires, while the history is still cached.
 * A missed moment (busy, app closed, archived, snoozed) falls back to the
 * chip clients show by the same policy (`shouldOfferCompaction`).
 */
import {
  accountCompactionSettingKey,
  autoCompactDueAt,
  COMPACTION_OFFER_MIN_TOKENS,
  compactsOnRequest,
  IDLE_COMPACTION_DEFAULT_SETTING,
  parseAccountCompaction,
  parseIdleCompactionMode,
  resolveCompactionPolicy,
  type AccountCompaction,
  type CompactionPolicy,
} from '../../shared/compaction-offer'
import { defaultInstanceId, type AgentType } from '../../shared/types'
import { getSetting } from '../db/database'
import { listProviderInstances } from '../db/provider-instances'
import { createMainLogger } from '../logger'

const log = createMainLogger('provider:idle-compact')

export function accountCompaction(agentType: string, instanceId: string | null | undefined): AccountCompaction {
  try {
    return parseAccountCompaction(
      getSetting(accountCompactionSettingKey(instanceId || defaultInstanceId(agentType as AgentType))),
    )
  } catch (err) {
    log.warn('could not read account compaction settings; using defaults', err)
    return {}
  }
}

/** Env keys that make an account pay per token, where the prompt cache lasts five minutes. */
const API_KEY_ENV = [
  'ANTHROPIC_API_KEY',
  'ANTHROPIC_AUTH_TOKEN',
  'CLAUDE_CODE_USE_BEDROCK',
  'CLAUDE_CODE_USE_VERTEX',
  'OPENAI_API_KEY',
]

/** The chat's idle policy, or null for an agent whose adapter cannot compact on request. */
export function compactionPolicyFor(agentType: string, instanceId: string | null | undefined): CompactionPolicy | null {
  return compactsOnRequest(agentType) ? readPolicy(agentType, instanceId) : null
}

/** OpenCode compacts early (see `opencodeCompactAt`) unless its account says Never. */
export function compactsEarlyFor(agentType: string, instanceId: string | null | undefined): boolean {
  return agentType === 'opencode' && readPolicy(agentType, instanceId).mode !== 'never'
}

function readPolicy(agentType: string, instanceId: string | null | undefined): CompactionPolicy {
  const id = instanceId || defaultInstanceId(agentType as AgentType)
  let apiKey = false
  let defaultMode
  try {
    apiKey =
      listProviderInstances()
        .find((i) => i.id === id)
        ?.envKeys.some((k) => API_KEY_ENV.includes(k)) ?? false
    defaultMode = parseIdleCompactionMode(getSetting(IDLE_COMPACTION_DEFAULT_SETTING))
  } catch (err) {
    log.warn('could not read the idle compaction default; using when you return', err)
  }
  return resolveCompactionPolicy(accountCompaction(agentType, id), defaultMode, apiKey)
}

/**
 * Claude Code settings for a query (the SDK's `settings`, flag tier, which
 * beats the user's own files). Switchboard runs idle compaction itself, so
 * Claude Code's own is off. Background summaries cost usage even when unused,
 * so they are off unless the account turns them on.
 */
export function claudeCompactionSettings(account: AccountCompaction): {
  idleCompaction: false
  precomputeCompactionEnabled: boolean
  autoCompactWindow?: number
} {
  return {
    idleCompaction: false,
    precomputeCompactionEnabled: account.precompute === true,
    ...(account.autoCompactWindow ? { autoCompactWindow: account.autoCompactWindow } : {}),
  }
}

/**
 * OpenCode compacts by itself mid-turn once the context passes its usable
 * window (the model's context minus an output reserve of up to 32,000
 * tokens), which stalls that turn. Compacting while idle at 65% of that point
 * keeps long sessions fast. ponytail: assumes the 32,000 reserve, since ACP
 * reports only the context size; a model with a smaller input limit
 * compacts earlier by itself, which this then misses.
 */
export const OPENCODE_EARLY_RATIO = 0.65
const OPENCODE_OUTPUT_RESERVE = 32_000
export function opencodeCompactAt(contextTokens: number): number {
  return Math.round(OPENCODE_EARLY_RATIO * Math.max(0, contextTokens - OPENCODE_OUTPUT_RESERVE))
}
/** A beat after the turn ends, so a message sent right then starts first. */
const EARLY_DELAY_MS = 3_000

export interface IdleCompactorHost {
  policy(threadId: string): CompactionPolicy | null
  /** OpenCode, on an account whose idle compaction is not Never. */
  compactsEarly(threadId: string): boolean
  /** A turn runs, is being prepared, messages wait in the queue, or a card is open. */
  busy(threadId: string): boolean
  archived(threadId: string): boolean
  snoozed(threadId: string): boolean
  sendCompact(threadId: string): Promise<boolean>
}

export class IdleCompactor {
  private timers = new Map<string, ReturnType<typeof setTimeout>>()
  private usedTokens = new Map<string, number>()
  private maxTokens = new Map<string, number>()
  /** When the last turn ended, while the chat is idle. */
  private idleSince = new Map<string, number>()
  /** Chats whose next turn end is the compaction sent here. */
  private compacting = new Set<string>()

  constructor(private host: IdleCompactorHost) {}

  onUsage(threadId: string, usedTokens: number, maxTokens?: number | null): void {
    this.usedTokens.set(threadId, usedTokens)
    if (maxTokens) this.maxTokens.set(threadId, maxTokens)
    // Claude's exact size arrives just after the turn end, so it sets the timer again.
    if (this.idleSince.has(threadId)) this.arm(threadId)
  }

  onTurnStarted(threadId: string): void {
    this.clear(threadId)
    this.idleSince.delete(threadId)
  }

  /** A compaction ended: the size reported before it is stale until the next turn reports one. */
  onCompacted(threadId: string): void {
    this.clear(threadId)
    this.usedTokens.delete(threadId)
  }

  onTurnEnded(threadId: string, usedTokens?: number): void {
    if (usedTokens !== undefined) this.usedTokens.set(threadId, usedTokens)
    this.clear(threadId)
    // One try per idle stretch: a compaction that failed, or left the chat heavy, must not repeat every hour.
    if (this.compacting.delete(threadId)) return
    this.idleSince.set(threadId, Date.now())
    this.arm(threadId)
  }

  private arm(threadId: string): void {
    this.clear(threadId)
    const since = this.idleSince.get(threadId) ?? Date.now()
    let delay: number | null = null
    try {
      if (this.early(threadId)) delay = EARLY_DELAY_MS
      else if (this.heavy(threadId)) {
        const policy = this.host.policy(threadId)
        if (policy?.mode === 'before-expiry') delay = autoCompactDueAt(since, policy.cacheTtlMs) - Date.now()
      }
    } catch (err) {
      log.warn('idle compaction not armed: could not read the chat settings', { threadId, err })
    }
    if (delay === null) return
    const timer = setTimeout(() => void this.fire(threadId), delay)
    timer.unref?.()
    this.timers.set(threadId, timer)
  }

  forget(threadId: string): void {
    this.clear(threadId)
    this.usedTokens.delete(threadId)
    this.maxTokens.delete(threadId)
    this.idleSince.delete(threadId)
    this.compacting.delete(threadId)
  }

  private early(threadId: string): boolean {
    const max = this.maxTokens.get(threadId)
    return !!max && (this.usedTokens.get(threadId) ?? 0) >= opencodeCompactAt(max) && this.host.compactsEarly(threadId)
  }

  private heavy(threadId: string): boolean {
    return (this.usedTokens.get(threadId) ?? 0) >= COMPACTION_OFFER_MIN_TOKENS
  }

  private clear(threadId: string): void {
    const timer = this.timers.get(threadId)
    if (timer) clearTimeout(timer)
    this.timers.delete(threadId)
  }

  private async fire(threadId: string): Promise<void> {
    this.timers.delete(threadId)
    let skip: string | null
    try {
      const due = this.early(threadId) || (this.heavy(threadId) && this.host.policy(threadId)?.mode === 'before-expiry')
      skip = !due
        ? 'no longer due'
        : this.host.busy(threadId)
          ? 'busy'
          : this.host.archived(threadId)
            ? 'archived'
            : this.host.snoozed(threadId)
              ? 'snoozed'
              : null
    } catch (err) {
      log.warn('idle compaction skipped: could not read the chat settings', { threadId, err })
      return
    }
    if (skip) {
      log.info('idle compaction skipped', { threadId, skip })
      return
    }
    this.idleSince.delete(threadId)
    this.compacting.add(threadId)
    const sent = await this.host.sendCompact(threadId).catch((err: unknown) => {
      log.warn('idle compaction was not sent', { threadId, err })
      return false
    })
    if (!sent) this.compacting.delete(threadId)
    log.info('idle compaction', { threadId, sent })
  }
}
