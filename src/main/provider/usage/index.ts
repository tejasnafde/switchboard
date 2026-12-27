/**
 * Per-instance subscription usage lookup, behind the Settings "Usage" button.
 *
 * Nothing here reads or writes a credential, and nothing touches a running
 * session. Each provider's own CLI reads its login and reports the usage.
 */

import { isGenericAcpAgent } from '@shared/acp-agents'
import { agentLabel } from '@shared/types'
import { getProviderInstanceFull, recordInstancePlan, type ProviderInstanceRow } from '../../db/provider-instances'
import { resolveInstanceEnv } from '../instance-env'
import { findCodexPath } from '../adapters/codex-adapter'
import type { ProviderUsage } from '@shared/provider-usage'
import { usageCache as cache } from './cache'
import { createMainLogger } from '../../logger'
import { fetchClaudeUsage } from './claude-usage'
import { fetchCodexUsage } from './codex-usage'
import { fetchOpencodeUsage } from './opencode-usage'
import { fetchAntigravityUsage, forgetAntigravityUsage } from './antigravity-usage'
import { accountTokenKey } from '@shared/provider-auth-format'
import { fetchCopilotUsage } from './copilot-usage'
import { opencodeV2ServerEnabled } from '../adapters/opencode/version'
import { genericAcpLaunchConfig } from '../adapters/acp/agents'
import { consumeCodexReset, ResetKeyBook } from './codex-reset'
import type { CodexResetOutcome, CodexResetResult } from '@shared/codex-reset'

export { disposeUsageProbes } from './codex-usage'

const log = createMainLogger('provider:usage')

/** Long enough that a double-click is free, short enough to stay truthful. */
const CACHE_TTL_MS = 45_000

/**
 * A probe in flight, with how strong a request it answers (see `strength`).
 * `stale` is set when its instance is edited or deleted while it runs: its
 * reading is then for the old credential, so it is neither cached nor handed
 * to a request made after the edit.
 */
interface ActiveProbe {
  task: Promise<ProviderUsage>
  strength: number
  stale: boolean
}
const inFlight = new Map<string, ActiveProbe>()

const resetKeys = new ResetKeyBook()
const consuming = new Map<string, Promise<CodexResetResult>>()

/**
 * Codex, Antigravity, Copilot and OpenCode probes spawn a large binary, so they run one at a
 * time no matter how fast the user clicks down a list of instances.
 */
let codexQueue: Promise<unknown> = Promise.resolve()
function runExclusive<T>(task: () => Promise<T>): Promise<T> {
  const next = codexQueue.then(task, task)
  codexQueue = next.catch(() => undefined)
  return next
}

function flat(
  instanceId: string,
  agentType: ProviderUsage['agentType'],
  status: ProviderUsage['status'],
  message: string,
): ProviderUsage {
  return {
    instanceId,
    agentType,
    status,
    plan: null,
    account: null,
    windows: [],
    overage: [],
    message,
    fetchedAtMs: Date.now(),
  }
}

export interface UsageRequestOptions {
  force?: boolean
}

/**
 * The instance a usage probe spawns with. Claude, Codex, Antigravity and Copilot probes apply the
 * stored env overlay (an oauth_dir profile can carry one too, for example
 * ANTHROPIC_BASE_URL); `getProviderInstanceFull` decrypts it only when the
 * row's key list does not prove it empty, because each decrypt can be a
 * keychain prompt on an unsigned macOS build and Accounts reads every
 * instance's usage when it opens. Other kinds never decrypt.
 */
export function usageInstance(id: string): ProviderInstanceRow | null {
  const meta = getProviderInstanceFull(id, { withEnv: false })
  if (!meta) return null
  const spawnsWithEnv =
    meta.agentType === 'claude-code' ||
    meta.agentType === 'codex' ||
    meta.agentType === 'antigravity' ||
    meta.agentType === 'copilot' ||
    (meta.agentType === 'opencode' && opencodeV2ServerEnabled())
  return spawnsWithEnv ? (getProviderInstanceFull(id) ?? meta) : meta
}

async function probe(
  id: string,
  agentType: ProviderUsage['agentType'],
  opts: UsageRequestOptions,
): Promise<ProviderUsage> {
  const instance = usageInstance(id)
  if (!instance) return flat(id, agentType, 'unsupported', 'Instance not found.')

  const env = resolveInstanceEnv(instance)

  if (instance.agentType === 'claude-code') {
    return fetchClaudeUsage(id, env)
  }

  if (instance.agentType === 'codex') {
    const bin = findCodexPath()
    if (!bin) {
      return flat(id, 'codex', 'error', 'codex binary not found - install Codex and ensure it is on PATH.')
    }
    return runExclusive(() => fetchCodexUsage(id, env, bin, instance.oauthDir))
  }

  if (instance.agentType === 'opencode') {
    return runExclusive(() => fetchOpencodeUsage(id, env))
  }
  if (instance.agentType === 'antigravity') {
    const launch = genericAcpLaunchConfig('antigravity')
    const bin = launch.findBinary(id)
    if (!bin) return flat(id, 'antigravity', 'error', launch.notFoundMessage)
    return runExclusive(() => fetchAntigravityUsage(id, bin, launch.buildEnv(env), opts))
  }
  if (instance.agentType === 'copilot') {
    const launch = genericAcpLaunchConfig('copilot')
    const bin = launch.findBinary(id)
    if (!bin) return flat(id, 'copilot', 'error', launch.notFoundMessage)
    return runExclusive(() =>
      fetchCopilotUsage(id, bin, launch.buildEnv(env), accountTokenKey('copilot', Object.keys(env))),
    )
  }
  if (isGenericAcpAgent(instance.agentType)) {
    return flat(
      id,
      instance.agentType,
      'not-applicable',
      `${agentLabel(instance.agentType)} does not report a quota over the Agent Client Protocol.`,
    )
  }

  return flat(id, instance.agentType, 'unsupported', `Usage reporting is not available for ${instance.agentType}.`)
}

/**
 * Drop a cached reading. Called when an instance is edited or deleted, since
 * changing its oauth dir points it at a different credential and the old
 * numbers would otherwise stand for up to the TTL.
 */
export function invalidateUsage(id?: string): void {
  forgetAntigravityUsage(id)
  if (id === undefined) {
    cache.clear()
    for (const active of inFlight.values()) active.stale = true
    return
  }
  cache.delete(id)
  const active = inFlight.get(id)
  if (active) active.stale = true
}

/** 0 = may be cached, 1 = forced (the Usage refresh). */
function strength(opts: UsageRequestOptions): number {
  return opts.force ? 1 : 0
}

/** The fresh cached reading, or null. Starts nothing: for reads nobody asked for. */
export function cachedInstanceUsage(id: string): ProviderUsage | null {
  const cached = cache.get(id)
  return cached && Date.now() - cached.fetchedAtMs < CACHE_TTL_MS ? cached : null
}

export async function fetchInstanceUsage(id: string, opts: UsageRequestOptions = {}): Promise<ProviderUsage> {
  const wanted = strength(opts)
  if (wanted > 0) cache.delete(id)
  else {
    const cached = cache.get(id)
    if (cached && Date.now() - cached.fetchedAtMs < CACHE_TTL_MS) return cached
  }

  // A probe in flight answers any request no stronger than its own, unless
  // it is stale. Otherwise the request waits for it and then runs its own:
  // never two probes at once, since each starts a CLI, never an unforced reading handed to a forced request, and never the old
  // credential's reading handed to a request made after an edit.
  const joinable = (candidate: ActiveProbe) => !candidate.stale && candidate.strength >= wanted
  let existing = inFlight.get(id)
  while (existing) {
    if (joinable(existing)) return existing.task
    await Promise.allSettled([existing.task])
    existing = inFlight.get(id)
  }

  // Resolved up front so a probe that throws can still report the right kind.
  const agentType = getProviderInstanceFull(id, { withEnv: false })?.agentType ?? 'claude-code'

  const task: Promise<ProviderUsage> = probe(id, agentType, opts)
    .then((result) => {
      if (!active.stale) {
        cache.set(id, result)
        rememberPlan(result)
      }
      return result
    })
    .catch((err): ProviderUsage => {
      const message = err instanceof Error ? err.message : String(err)
      log.warn(`usage probe threw for ${id}: ${message}`)
      return flat(id, agentType, 'error', message)
    })
    .finally(() => {
      if (inFlight.get(id)?.task === task) inFlight.delete(id)
    })

  const active: ActiveProbe = { task, strength: wanted, stale: false }
  inFlight.set(id, active)
  return task
}

/** Keeps the plan a signed-in reading named, so Accounts shows it before the next reading. */
function rememberPlan(usage: ProviderUsage): void {
  if (usage.status !== 'ok' || !usage.plan) return
  try {
    recordInstancePlan(usage.instanceId, usage.plan)
  } catch (err) {
    log.warn(`could not keep the plan of ${usage.instanceId}`, err)
  }
}

async function spendReset(id: string, creditId: string | null): Promise<CodexResetOutcome> {
  const instance = usageInstance(id)
  if (!instance || instance.agentType !== 'codex') {
    log.warn(`reset asked for ${id}, which is not a Codex account`)
    return 'unknown'
  }
  const bin = findCodexPath()
  if (!bin) {
    log.warn('reset asked for, but the codex binary was not found')
    return 'unknown'
  }
  const env = resolveInstanceEnv(instance)
  const attempt = resetKeys.take(id, creditId)
  const outcome = await runExclusive(() => consumeCodexReset(env, bin, attempt))
  resetKeys.settle(id, attempt, outcome)
  log.info(`reset for ${id}: ${outcome}`)
  return outcome
}

/**
 * Spend one banked Codex reset for this instance, then read its usage again
 * whatever the outcome, so the card shows the bars and count Codex reports.
 * A second click while one runs joins it rather than starting another.
 */
export function consumeInstanceReset(id: string, creditId: string | null): Promise<CodexResetResult> {
  const running = consuming.get(id)
  if (running) return running
  const task = spendReset(id, creditId)
    .catch((err): CodexResetOutcome => {
      log.warn(`reset threw for ${id}: ${err instanceof Error ? err.message : String(err)}`)
      return 'unknown'
    })
    .then(async (outcome) => {
      invalidateUsage(id)
      return { outcome, usage: await fetchInstanceUsage(id, { force: true }) }
    })
    .finally(() => consuming.delete(id))
  consuming.set(id, task)
  return task
}

/** The instance was deleted: drop its pending reset attempt. Edits keep it,
 *  so a rename between a lost reply and "Try again" cannot spend twice. */
export function forgetResetAttempt(id: string): void {
  resetKeys.forget(id)
}

/** Test seam: whether a reset attempt (and its key) is pending for the instance. */
export function hasPendingReset(id: string): boolean {
  return resetKeys.has(id)
}
