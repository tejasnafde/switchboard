/**
 * Claude subscription usage, asked of the Claude CLI itself through the Agent
 * SDK's usage control request. Switchboard never reads the Claude login: the
 * CLI started with this account's env reads (and refreshes) its own token.
 *
 * The probe is a prompt-less query, as in catalog-probe.ts: the CLI starts
 * and answers control requests, no turn is sent, and it is closed at once.
 */

import { homedir } from 'os'
import { parseClaudeSdkUsage, type ClaudeSdkRateLimits } from '@shared/claude-usage-parse'
import type { ProviderUsage } from '@shared/provider-usage'
import { createMainLogger } from '../../logger'
import { findClaudeBin } from '../adapters/claude-adapter'
import { runProbe } from '../run-probe'

const log = createMainLogger('provider:usage-claude')

const PROBE_TIMEOUT_MS = 20_000
const UNAVAILABLE = 'Usage unavailable.'

/** The fields of `SDKControlGetUsageResponse` read here. */
export interface ClaudeSdkUsageResponse {
  subscription_type?: string | null
  rate_limits_available?: boolean
  rate_limits?: ClaudeSdkRateLimits | null
}

/** Asks one started CLI for its usage. Experimental in the SDK, so its absence is not an error. */
export type ClaudeUsageReader = (env: Record<string, string>) => Promise<ClaudeSdkUsageResponse | null>

const readThroughSdk: ClaudeUsageReader = async (env) => {
  const sdk = await import('@anthropic-ai/claude-agent-sdk')
  const claudeBin = findClaudeBin()
  const prompt = (async function* () {
    await new Promise<never>(() => {})
  })()
  const query = sdk.query({
    prompt,
    options: { cwd: homedir(), env, ...(claudeBin ? { pathToClaudeCodeExecutable: claudeBin } : {}) },
  })
  let timer: NodeJS.Timeout | undefined
  try {
    const read = query.usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET
    if (typeof read !== 'function') return null
    return await Promise.race([
      read.call(query, { skipBehaviors: true }),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('claude usage timed out')), PROBE_TIMEOUT_MS)
      }),
    ])
  } finally {
    clearTimeout(timer)
    query.close()
  }
}

/** Pure: one CLI answer (null = the CLI has no usage request) to a reading. */
export function claudeUsageFromSdk(
  instanceId: string,
  response: ClaudeSdkUsageResponse | null,
  nowMs: number,
): ProviderUsage {
  const base: ProviderUsage = {
    instanceId,
    agentType: 'claude-code',
    status: 'ok',
    plan: response?.subscription_type ?? null,
    account: null,
    windows: [],
    overage: [],
    fetchedAtMs: nowMs,
  }
  if (!response) return { ...base, status: 'unsupported', message: UNAVAILABLE }
  const { windows, overage } = parseClaudeSdkUsage((response.rate_limits_available && response.rate_limits) || {})
  if (windows.length === 0 && overage.length === 0) {
    const message = base.plan
      ? 'No plan limits are reported for this account.'
      : 'No plan limits are reported. If this account has a Claude plan, run claude auth login.'
    return { ...base, status: 'not-applicable', message }
  }
  return { ...base, windows, overage }
}

/** True only when the CLI itself says so: a probe that fails is not a sign-out. */
async function readSignedOut(env: Record<string, string>): Promise<boolean> {
  const bin = findClaudeBin()
  if (!bin) return false
  const out = await runProbe(bin, ['auth', 'status'], env, 7000)
  try {
    return (JSON.parse(out.stdout) as { loggedIn?: unknown }).loggedIn === false
  } catch (err) {
    log.warn(`claude auth status gave no answer (exit ${out.status})`, out.error ?? err)
    return false
  }
}

export async function fetchClaudeUsage(
  instanceId: string,
  env: Record<string, string>,
  read: ClaudeUsageReader = readThroughSdk,
  signedOut: (env: Record<string, string>) => Promise<boolean> = readSignedOut,
): Promise<ProviderUsage> {
  let response: ClaudeSdkUsageResponse | null = null
  try {
    response = await read(env)
  } catch (err) {
    log.warn(`claude usage probe failed for ${instanceId}: ${err instanceof Error ? err.message : String(err)}`)
  }
  const usage = claudeUsageFromSdk(instanceId, response, Date.now())
  // The usage answer is the same for an API key and for a missing login.
  if (usage.status === 'not-applicable' && !usage.plan && (await signedOut(env))) {
    return { ...usage, status: 'unauthenticated', message: 'Signed out.' }
  }
  return usage
}
