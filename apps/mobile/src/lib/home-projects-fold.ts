/**
 * The fold of Home's whole Projects section (or Machines, without the
 * project-anchored view). Folded, Home shows only Recents and any machine
 * security alerts. Kept per device in the prefs store, open by default.
 */

/** "PROJECTS 12" while folded, so the section still says what it holds. */
export function foldedSectionLabel(base: string, collapsed: boolean, count: number | null): string {
  return collapsed && count !== null ? `${base} ${count}` : base
}

export interface HomeMachineList {
  /** The machine list's own header carries the fold (no anchored Projects header above it). */
  foldHeader: boolean
  /** Every machine row, or only the refused and certificate-changed ones. */
  rows: 'all' | 'security'
}

export function homeMachineList(
  anchorReplacesMachines: boolean,
  machinesExpanded: boolean,
  projectsCollapsed: boolean,
): HomeMachineList {
  if (!anchorReplacesMachines) return { foldHeader: true, rows: projectsCollapsed ? 'security' : 'all' }
  return { foldHeader: false, rows: !projectsCollapsed && machinesExpanded ? 'all' : 'security' }
}
