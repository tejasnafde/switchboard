/**
 * The usage readings, one per instance. Kept apart from index.ts so the
 * Claude adapter can feed it a `rate_limit_event` without importing the
 * probes (and through them the adapter itself).
 */

import { applyClaudeRateLimitEvent, type ClaudeRateLimitEventInfo } from '@shared/claude-usage-parse'
import type { ProviderUsage } from '@shared/provider-usage'

export const usageCache = new Map<string, ProviderUsage>()

/**
 * A running Claude chat reported a `rate_limit_event`: move the matching
 * window of the cached reading, so the bars follow the chat between probes.
 * With no cached reading there is nothing to update; the next probe reads all.
 */
export function noteClaudeRateLimit(instanceId: string | null | undefined, info: ClaudeRateLimitEventInfo): void {
  if (!instanceId) return
  const cached = usageCache.get(instanceId)
  if (cached?.status !== 'ok') return
  usageCache.set(instanceId, { ...cached, windows: applyClaudeRateLimitEvent(cached.windows, info) })
}
