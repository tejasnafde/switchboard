/**
 * What the Accounts page shows, as pure functions: the order of the accounts,
 * the default account and the credential line. Usage math is `usage-left.ts`
 * and the quota link is `usage-view.ts`.
 */
import { speaksAcp } from '@shared/acp-agents'
import { defaultInstanceId, type AgentType, type ProviderInstance } from '@shared/types'
import { resolveMachineInstanceId } from '@shared/session-defaults'
import type { ProviderUsage, UsageWindow } from '@shared/provider-usage'
import { leftPercent } from '@shared/usage-left'
import { credentialHomeDisplay } from '../../shared/provider-instance-display'

/** Signed out, or its usage could not be read at all. */
export function needsAttention(usage: ProviderUsage | undefined): boolean {
  return usage?.status === 'unauthenticated' || usage?.status === 'error'
}

function numbered(usage: ProviderUsage | undefined): (UsageWindow & { usedPercent: number })[] {
  if (usage?.status !== 'ok') return []
  return usage.windows.filter((w): w is UsageWindow & { usedPercent: number } => w.usedPercent !== null)
}

/** The % left of the fullest window, or null when nothing was reported. */
export function roomLeft(usage: ProviderUsage | undefined): number | null {
  const windows = numbered(usage)
  if (windows.length === 0) return null
  return leftPercent(Math.max(...windows.map((w) => w.usedPercent)))
}

/** Most room first, then accounts with no numbers, then the ones needing attention. */
export function sortByRoomLeft(
  instances: readonly ProviderInstance[],
  usages: Readonly<Record<string, ProviderUsage>>,
): ProviderInstance[] {
  const rank = (inst: ProviderInstance) => {
    const usage = usages[inst.id]
    if (needsAttention(usage)) return -2
    return roomLeft(usage) ?? -1
  }
  return [...instances].sort((a, b) => rank(b) - rank(a))
}

/**
 * The card order while the page stays open: accounts already shown keep their
 * place, whatever their usage says now, and only accounts new to the page are
 * sorted (by the readings at hand) and appended. Re-sorting as each reading
 * landed made the cards jump; the page sorts afresh the next time it opens.
 */
export function stableOrder(
  shown: readonly string[],
  instances: readonly ProviderInstance[],
  usages: Readonly<Record<string, ProviderUsage>>,
): ProviderInstance[] {
  const byId = new Map(instances.map((i) => [i.id, i]))
  const kept = shown.flatMap((id) => byId.get(id) ?? [])
  const keptIds = new Set(kept.map((i) => i.id))
  return [
    ...kept,
    ...sortByRoomLeft(
      instances.filter((i) => !keptIds.has(i.id)),
      usages,
    ),
  ]
}

/** Where the account's credentials come from, for the card's muted line. */
export function credentialSummary(inst: ProviderInstance): string {
  if (inst.authMode === 'env' && inst.envKeys.length > 0) return `API key (${inst.envKeys.join(', ')})`
  if (speaksAcp(inst.agentType)) return 'Shell environment'
  return credentialHomeDisplay(inst.effectiveOauthDir, inst.effectiveOauthDirSource).text
}

/**
 * The account a new chat of this kind starts on: the machine default the
 * composer writes, while it still names one of these accounts, else the
 * structural `<kind>-default` row the backend falls back to.
 */
export function defaultAccountId(
  kind: AgentType,
  instances: readonly ProviderInstance[],
  stored: { scoped?: string; legacy?: string },
): string {
  const owner = (id: string | undefined) => instances.find((i) => i.id === id)?.agentType ?? null
  const id = resolveMachineInstanceId({
    agentType: kind,
    scoped: stored.scoped,
    legacy: stored.legacy,
    legacyAgentType: owner(stored.legacy),
  })
  return id && owner(id) === kind ? id : defaultInstanceId(kind)
}

/** Reads each key on its own, so one failed read keeps the rest. */
export async function readSettings(
  keys: readonly string[],
  get: (key: string) => Promise<string | null>,
): Promise<{ values: Record<string, string>; failed: { key: string; reason: unknown }[] }> {
  const results = await Promise.allSettled(keys.map((key) => get(key)))
  const values: Record<string, string> = {}
  const failed: { key: string; reason: unknown }[] = []
  results.forEach((result, i) => {
    if (result.status === 'rejected') failed.push({ key: keys[i], reason: result.reason })
    else if (result.value) values[keys[i]] = result.value
  })
  return { values, failed }
}
