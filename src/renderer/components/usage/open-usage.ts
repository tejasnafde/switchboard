/**
 * Opens the Usage view from anywhere (Settings sidebar, Accounts, chat
 * Details, the main sidebar) without prop drilling: App listens for the event.
 * A target names the row to scroll to and highlight.
 */
import type { AgentType } from '@shared/types'

export const OPEN_USAGE_EVENT = 'sb:open-usage'

export interface UsageTarget {
  agent: AgentType
  instanceId: string
  /** The bucket row (Antigravity), or null for the account's own row. */
  row: string | null
  /** The machine the account lives on (a chat's machine); this Mac when absent. */
  machineId?: string
}

export function openUsage(target?: UsageTarget): void {
  window.dispatchEvent(new CustomEvent<UsageTarget | undefined>(OPEN_USAGE_EVENT, { detail: target }))
}

/** The event's target, when it names one. */
export function usageTargetOf(event: Event): UsageTarget | null {
  const detail = (event as CustomEvent<unknown>).detail
  if (typeof detail !== 'object' || detail === null) return null
  const { agent, instanceId, row, machineId } = detail as Record<string, unknown>
  if (typeof agent !== 'string' || typeof instanceId !== 'string') return null
  return {
    agent: agent as AgentType,
    instanceId,
    row: typeof row === 'string' ? row : null,
    ...(typeof machineId === 'string' ? { machineId } : {}),
  }
}

/** The `data-usage-row` value of one grid row. */
export function usageRowKey(instanceId: string, row: string | null): string {
  return row ? `${instanceId}::${row}` : instanceId
}
