export const RECENT_SESSION_LIMITS = [4, 6, 8, 12] as const
export type RecentSessionLimit = (typeof RECENT_SESSION_LIMITS)[number]
export const DEFAULT_RECENT_SESSION_LIMIT: RecentSessionLimit = 4
export const RECENT_SESSION_PAGE_SIZE = 5
export const RECENT_SESSION_LIMIT_SETTING = 'sidebar.recentSessionLimit'
export const RECENT_SESSION_LIMIT_CHANGED = 'sb-recent-session-limit-changed'

export function parseRecentSessionLimit(value: string | null): RecentSessionLimit {
  const parsed = Number(value)
  return RECENT_SESSION_LIMITS.find((limit) => limit === parsed) ?? DEFAULT_RECENT_SESSION_LIMIT
}

/** The Projects section shows unless folded, and always while a filter runs (its matches live there). */
export function projectsSectionOpen(collapsed: boolean, filtering: boolean): boolean {
  return !collapsed || filtering
}

// ponytail: a fixed two-line row height and header allowance; measure a row if the row style changes a lot.
const RECENT_ROW_PX = 40
const RECENT_CHROME_PX = 120

/** With the projects folded, Done recently fills the list's height instead of stopping at the setting. */
export function fillRecentLimit(limit: number, listHeight: number, projectsCollapsed: boolean): number {
  if (!projectsCollapsed) return limit
  return Math.max(limit, Math.floor((listHeight - RECENT_CHROME_PX) / RECENT_ROW_PX))
}
