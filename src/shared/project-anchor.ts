/**
 * Project anchor, folder linking, and sleep status (`alwaysOn`) rules shared
 * across desktop, Expo iOS, and native Android (`ProjectAnchor.kt`, vectors in
 * `tests/fixtures/project-anchor-cases.json`).
 *
 * Pure: no electron, no react, no fs imports.
 */
import { remoteUrlKey } from './hub-remote'
import { labsFlagOn } from './labs'
import type { SettingReader } from './limit-resume'

/** Advertised in `ready.capabilities` while `labs.multi_device_projects` is on. */
export const PROJECT_ANCHOR_CAPABILITY = 'project_anchor_v1'

/** Optional opt-in plain-UUID file placed inside a non-git folder so cloud-synced copies auto-link. */
export const PROJECT_ANCHOR_FILE = '.switchboard-project'

/** Local machine alwaysOn override setting key (`'auto' | 'always-on' | 'may-sleep'`). */
export const MACHINE_ALWAYS_ON_OVERRIDE_SETTING = 'machine.alwaysOnOverride'

export type AlwaysOnOverride = 'auto' | 'always-on' | 'may-sleep'

export type MachineKind = 'desktop' | 'server'

export interface MachineDescriptor {
  installId: string
  label: string
  alwaysOn: boolean
  kind: MachineKind
}

export interface ProjectIdentity {
  /** Normalized canonical repo key (`host/owner/repo`), from upstream -> origin -> first network remote. */
  canonicalKey: string | null
  /** Normalized origin remote key (`host/owner/repo`), or null. */
  originKey: string | null
  /** Plain UUID from `.switchboard-project` inside a non-git folder, or null. */
  anchorId: string | null
  /** Whether the folder is a git repository. */
  isGit: boolean
}

export type ProjectLinkKind = 'manual' | 'separate' | 'dismissed'

export interface ProjectLinkRecord {
  machineId: string
  projectPath: string
  anchorId: string
  linkKind: ProjectLinkKind
  updatedAt: number
}

export type AnchoredMachineStatus = 'connected' | 'connecting' | 'offline' | 'error'

export interface AnchoredMachineInput {
  machineId: string
  machineLabel: string
  isLocal?: boolean
  alwaysOn: boolean
  status: AnchoredMachineStatus
}

export interface AnchoredProjectMemberInput {
  machineId: string
  projectPath: string
  name: string
  identity?: ProjectIdentity | null
  latestActivityAt?: number
  sessionCount?: number
}

export interface AnchoredProjectMember {
  machineId: string
  machineLabel: string
  projectPath: string
  name: string
  isGit: boolean
  canonicalKey: string | null
  originKey: string | null
  anchorId: string | null
  alwaysOn: boolean
  status: AnchoredMachineStatus
  keptSeparate: boolean
}

export type AnchorMatchKind = 'git' | 'file' | 'manual' | 'single'

export interface AnchoredProjectGroup {
  anchorKey: string
  displayName: string
  matchKind: AnchorMatchKind
  canonicalKey: string | null
  members: AnchoredProjectMember[]
  latestActivityAt: number
  awakeMachineIds: string[]
  defaultNewChatMachineId: string | null
}

export interface FolderLinkSuggestionMember {
  machineId: string
  machineLabel: string
  projectPath: string
  name: string
}

export interface FolderLinkSuggestion {
  id: string
  folderName: string
  members: FolderLinkSuggestionMember[]
}

export interface AnchorGroupingResult {
  groups: AnchoredProjectGroup[]
  suggestions: FolderLinkSuggestion[]
}

/**
 * Client-local visibility preferences: hiding a machine or project hides it on
 * THIS client only (never deletes data or changes remote access).
 */
export interface ProjectVisibilityFilter {
  hiddenMachineIds: readonly string[]
  hiddenAnchorKeys: readonly string[]
}

export interface HiddenProjectEntry {
  group: AnchoredProjectGroup
  reason: 'project' | 'machine'
}

export interface FilteredAnchoredProjects {
  visibleGroups: AnchoredProjectGroup[]
  hiddenGroups: HiddenProjectEntry[]
  visibleSuggestions: FolderLinkSuggestion[]
  hiddenProjectCount: number
  hiddenMachineCount: number
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

export function multiDeviceProjectsEnabled(env: NodeJS.ProcessEnv, getSetting: SettingReader): boolean {
  return labsFlagOn('multi_device_projects', env, getSetting)
}

export function isAlwaysOnOverride(value: unknown): value is AlwaysOnOverride {
  return value === 'auto' || value === 'always-on' || value === 'may-sleep'
}

export function parseAlwaysOnOverride(value: string | null | undefined): AlwaysOnOverride {
  return isAlwaysOnOverride(value) ? value : 'auto'
}

/**
 * Effective alwaysOn value for a machine: explicit override beats detected or
 * reported hardware status, which beats the kind fallback.
 */
export function resolveAlwaysOn(
  override: AlwaysOnOverride | null | undefined,
  detectedOrReported: boolean | null | undefined,
  fallback: boolean,
): boolean {
  if (override === 'always-on') return true
  if (override === 'may-sleep') return false
  if (typeof detectedOrReported === 'boolean') return detectedOrReported
  return fallback
}

/**
 * Parse a `.switchboard-project` file. Only an opaque UUID is accepted so paths,
 * emails, or structured secrets can never travel through it.
 */
export function parseProjectAnchorFile(content: string): string | null {
  const trimmed = content.trim()
  if (!UUID_RE.test(trimmed)) return null
  return trimmed.toLowerCase()
}

/**
 * Parse `git remote -v` output into normalized, credential-free repository keys.
 * `canonicalKey` prefers `upstream`, then `origin`, then the first valid network
 * fetch remote. Local paths and `file://` remotes return null.
 */
export function parseGitRemotesForIdentity(gitRemoteOutput: string): {
  canonicalKey: string | null
  originKey: string | null
} {
  let upstreamKey: string | null = null
  let originKey: string | null = null
  let firstKey: string | null = null

  for (const rawLine of gitRemoteOutput.split(/\r?\n/)) {
    const match = /^(\S+)\s+(\S+)\s+\(fetch\)\s*$/.exec(rawLine.trim())
    if (!match) continue
    const remoteName = match[1]!
    const key = remoteUrlKey(match[2]!)
    if (!key) continue
    if (firstKey === null) firstKey = key
    if (remoteName === 'upstream' && upstreamKey === null) upstreamKey = key
    if (remoteName === 'origin' && originKey === null) originKey = key
  }

  return {
    canonicalKey: upstreamKey ?? originKey ?? firstKey,
    originKey,
  }
}

export function parseMachineDescriptor(value: unknown): MachineDescriptor | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  const d = value as Record<string, unknown>
  if (typeof d.installId !== 'string' || d.installId.trim().length === 0) return null
  if (typeof d.label !== 'string' || d.label.trim().length === 0) return null
  if (typeof d.alwaysOn !== 'boolean') return null
  if (d.kind !== 'desktop' && d.kind !== 'server') return null
  return {
    installId: d.installId,
    label: d.label,
    alwaysOn: d.alwaysOn,
    kind: d.kind,
  }
}

export function parseProjectIdentity(value: unknown): ProjectIdentity | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  const p = value as Record<string, unknown>
  if (typeof p.isGit !== 'boolean') return null
  const canonicalKey = typeof p.canonicalKey === 'string' && p.canonicalKey.trim() ? p.canonicalKey.trim() : null
  const originKey = typeof p.originKey === 'string' && p.originKey.trim() ? p.originKey.trim() : null
  const anchorId = typeof p.anchorId === 'string' ? parseProjectAnchorFile(p.anchorId) : null
  return { canonicalKey, originKey, anchorId, isGit: p.isGit }
}

function folderBasename(projectPath: string, fallbackName: string): string {
  const normalized = projectPath.replace(/\\/g, '/').replace(/\/+$/, '')
  const last = normalized.split('/').pop()?.trim()
  return last && last.length > 0 ? last : fallbackName.trim()
}

function linkMapKey(machineId: string, projectPath: string): string {
  return `${machineId}\0${projectPath}`
}

/**
 * Group projects across machines by git repository identity, opt-in
 * `.switchboard-project` UUID, or explicit manual link, while honoring
 * `separate` overrides and producing one-click suggestions for unlinked
 * same-basename non-git folders across distinct machines.
 */
export function groupAnchoredProjects(
  machines: readonly AnchoredMachineInput[],
  members: readonly AnchoredProjectMemberInput[],
  links: readonly ProjectLinkRecord[],
): AnchorGroupingResult {
  const machineById = new Map<string, { info: AnchoredMachineInput; order: number }>()
  machines.forEach((m, index) => {
    machineById.set(m.machineId, { info: m, order: index })
  })

  const linkByMember = new Map<string, ProjectLinkRecord>()
  for (const link of links) {
    linkByMember.set(linkMapKey(link.machineId, link.projectPath), link)
  }

  interface MutableGroup {
    anchorKey: string
    matchKind: AnchorMatchKind
    canonicalKey: string | null
    members: AnchoredProjectMember[]
    latestActivityAt: number
  }

  const groupMap = new Map<string, MutableGroup>()
  const suggestionBuckets = new Map<string, Array<{ member: AnchoredProjectMember; basename: string }>>()

  for (const input of members) {
    const machineEntry = machineById.get(input.machineId)
    const machineInfo: AnchoredMachineInput = machineEntry?.info ?? {
      machineId: input.machineId,
      machineLabel: input.machineId,
      isLocal: input.machineId === 'local',
      alwaysOn: true,
      status: 'offline',
    }
    const id = input.identity ?? null
    const isGit = id?.isGit === true
    const canonicalKey = id?.canonicalKey ? id.canonicalKey.trim().toLowerCase() : null
    const originKey = id?.originKey ? id.originKey.trim().toLowerCase() : null
    const fileAnchorId = id?.anchorId ? parseProjectAnchorFile(id.anchorId) : null
    const link = linkByMember.get(linkMapKey(input.machineId, input.projectPath))

    let anchorKey: string
    let matchKind: AnchorMatchKind
    let groupCanonicalKey: string | null = null
    let keptSeparate = false

    if (link?.linkKind === 'separate') {
      anchorKey = `separate:${input.machineId}:${input.projectPath}`
      matchKind = 'single'
      keptSeparate = true
    } else if (link?.linkKind === 'manual' && link.anchorId.trim().length > 0) {
      anchorKey = `manual:${link.anchorId.trim()}`
      matchKind = 'manual'
    } else if (isGit && (canonicalKey || originKey)) {
      const repoKey = (canonicalKey ?? originKey)!
      anchorKey = `git:${repoKey}`
      matchKind = 'git'
      groupCanonicalKey = repoKey
    } else if (!isGit && fileAnchorId) {
      anchorKey = `file:${fileAnchorId}`
      matchKind = 'file'
    } else {
      anchorKey = `single:${input.machineId}:${input.projectPath}`
      matchKind = 'single'
    }

    const member: AnchoredProjectMember = {
      machineId: input.machineId,
      machineLabel: machineInfo.machineLabel,
      projectPath: input.projectPath,
      name: input.name,
      isGit,
      canonicalKey,
      originKey,
      anchorId: fileAnchorId,
      alwaysOn: machineInfo.alwaysOn,
      status: machineInfo.status,
      keptSeparate,
    }

    const activity = input.latestActivityAt ?? 0
    const existing = groupMap.get(anchorKey)
    if (existing) {
      existing.members.push(member)
      if (activity > existing.latestActivityAt) existing.latestActivityAt = activity
    } else {
      groupMap.set(anchorKey, {
        anchorKey,
        matchKind,
        canonicalKey: groupCanonicalKey,
        members: [member],
        latestActivityAt: activity,
      })
    }

    // Eligible for one-click cross-machine link suggestion:
    // non-git, no .switchboard-project file, and not manual/separate/dismissed.
    if (!isGit && !fileAnchorId && !link) {
      const base = folderBasename(input.projectPath, input.name)
      const normalized = base.toLowerCase()
      if (normalized.length > 0) {
        const list = suggestionBuckets.get(normalized) ?? []
        list.push({ member, basename: base })
        suggestionBuckets.set(normalized, list)
      }
    }
  }

  const compareMembers = (a: AnchoredProjectMember, b: AnchoredProjectMember): number => {
    const aEntry = machineById.get(a.machineId)
    const bEntry = machineById.get(b.machineId)
    const aLocal = aEntry?.info.isLocal === true || a.machineId === 'local' ? 0 : 1
    const bLocal = bEntry?.info.isLocal === true || b.machineId === 'local' ? 0 : 1
    if (aLocal !== bLocal) return aLocal - bLocal
    const aOrder = aEntry?.order ?? Number.MAX_SAFE_INTEGER
    const bOrder = bEntry?.order ?? Number.MAX_SAFE_INTEGER
    if (aOrder !== bOrder) return aOrder - bOrder
    const machineCmp = a.machineId.localeCompare(b.machineId)
    if (machineCmp !== 0) return machineCmp
    return a.projectPath.localeCompare(b.projectPath)
  }

  const groups: AnchoredProjectGroup[] = [...groupMap.values()].map((g) => {
    g.members.sort(compareMembers)
    const awakeMachineIds: string[] = []
    for (const m of g.members) {
      if (m.status === 'connected' && !awakeMachineIds.includes(m.machineId)) {
        awakeMachineIds.push(m.machineId)
      }
    }
    return {
      anchorKey: g.anchorKey,
      displayName: g.members[0]!.name,
      matchKind: g.matchKind,
      canonicalKey: g.canonicalKey,
      members: g.members,
      latestActivityAt: g.latestActivityAt,
      awakeMachineIds,
      defaultNewChatMachineId: awakeMachineIds[0] ?? null,
    }
  })

  groups.sort((a, b) => {
    if (b.latestActivityAt !== a.latestActivityAt) return b.latestActivityAt - a.latestActivityAt
    const nameCmp = a.displayName.toLowerCase().localeCompare(b.displayName.toLowerCase())
    if (nameCmp !== 0) return nameCmp
    return a.anchorKey.localeCompare(b.anchorKey)
  })

  const suggestions: FolderLinkSuggestion[] = []
  for (const [normalized, entries] of suggestionBuckets.entries()) {
    const distinctMachines = new Set(entries.map((e) => e.member.machineId))
    if (distinctMachines.size < 2) continue
    entries.sort((a, b) => compareMembers(a.member, b.member))
    suggestions.push({
      id: `suggest:${normalized}`,
      folderName: entries[0]!.basename,
      members: entries.map((e) => ({
        machineId: e.member.machineId,
        machineLabel: e.member.machineLabel,
        projectPath: e.member.projectPath,
        name: e.member.name,
      })),
    })
  }
  suggestions.sort((a, b) => a.folderName.toLowerCase().localeCompare(b.folderName.toLowerCase()))

  return { groups, suggestions }
}

/**
 * Apply per-client visibility preferences (`hiddenMachineIds` and
 * `hiddenAnchorKeys`) to a consolidated grouping result.
 *
 * Hiding a machine removes its members from every project group. A project
 * held on both a hidden machine and a visible machine stays visible with only
 * its visible machine(s); a project held exclusively on hidden machines moves
 * into `hiddenGroups` with `reason: 'machine'`.
 */
export function applyProjectVisibility(
  result: AnchorGroupingResult,
  filter: ProjectVisibilityFilter,
): FilteredAnchoredProjects {
  const hiddenMachines = new Set(filter.hiddenMachineIds)
  const hiddenAnchors = new Set(filter.hiddenAnchorKeys)

  const visibleGroups: AnchoredProjectGroup[] = []
  const hiddenGroups: HiddenProjectEntry[] = []

  for (const group of result.groups) {
    if (hiddenAnchors.has(group.anchorKey)) {
      hiddenGroups.push({ group, reason: 'project' })
      continue
    }
    const keptMembers =
      hiddenMachines.size === 0 ? group.members : group.members.filter((m) => !hiddenMachines.has(m.machineId))
    if (keptMembers.length === 0) {
      hiddenGroups.push({ group, reason: 'machine' })
      continue
    }
    if (keptMembers.length === group.members.length) {
      visibleGroups.push(group)
    } else {
      const awakeMachineIds: string[] = []
      for (const m of keptMembers) {
        if (m.status === 'connected' && !awakeMachineIds.includes(m.machineId)) {
          awakeMachineIds.push(m.machineId)
        }
      }
      visibleGroups.push({
        ...group,
        displayName: keptMembers[0]!.name,
        members: keptMembers,
        awakeMachineIds,
        defaultNewChatMachineId: awakeMachineIds[0] ?? null,
      })
    }
  }

  const visibleSuggestions: FolderLinkSuggestion[] = []
  for (const s of result.suggestions) {
    const kept = hiddenMachines.size === 0 ? s.members : s.members.filter((m) => !hiddenMachines.has(m.machineId))
    const distinctMachines = new Set(kept.map((m) => m.machineId))
    if (distinctMachines.size >= 2) {
      visibleSuggestions.push({ ...s, members: kept })
    }
  }

  return {
    visibleGroups,
    hiddenGroups,
    visibleSuggestions,
    hiddenProjectCount: hiddenGroups.length,
    hiddenMachineCount: hiddenMachines.size,
  }
}

/** Short inline label for the sidebar / phone hidden footer, or null when nothing is hidden. */
export function hiddenSummaryLabel(hiddenProjectCount: number, hiddenMachineCount: number): string | null {
  if (hiddenProjectCount <= 0 && hiddenMachineCount <= 0) return null
  if (hiddenProjectCount > 0 && hiddenMachineCount > 0) {
    return `${hiddenProjectCount} hidden (${hiddenMachineCount} ${hiddenMachineCount === 1 ? 'machine' : 'machines'})`
  }
  const n = hiddenProjectCount > 0 ? hiddenProjectCount : hiddenMachineCount
  return `${n} hidden`
}

export interface ProjectMachineBadge {
  count: number
  labels: string[]
  compactLabel: string
  tooltip: string
}

export type QuietMachineState = 'connected' | 'connecting' | 'asleep' | 'offline'

export interface QuietMachineEntry {
  machineId: string
  machineLabel: string
  state: QuietMachineState
}

export interface QuietMachineSummary {
  entries: QuietMachineEntry[]
  asleepLabels: string[]
  offlineLabels: string[]
  connectingLabels: string[]
  /** Single quiet footer line summarizing asleep/offline/connecting machines once per machine, or null when all are awake. */
  summaryLine: string | null
}

export interface LinkSuggestionBanner {
  primary: FolderLinkSuggestion
  extraCount: number
  label: string
}

/** True only when a consolidated project lives on more than one distinct machine. */
export function projectSpansMultipleMachines(group: Pick<AnchoredProjectGroup, 'members'>): boolean {
  const seen = new Set<string>()
  for (const member of group.members) {
    seen.add(member.machineId)
    if (seen.size > 1) return true
  }
  return false
}

/**
 * Quiet machine badge for a project row. Returns null when the project lives on
 * a single machine so single-machine rows stay visually identical to the calm
 * flag-off sidebar.
 */
export function projectMachineBadge(group: Pick<AnchoredProjectGroup, 'members'>): ProjectMachineBadge | null {
  const machineIds = new Set<string>()
  const labels: string[] = []
  for (const member of group.members) {
    if (machineIds.has(member.machineId)) continue
    machineIds.add(member.machineId)
    if (!labels.includes(member.machineLabel)) labels.push(member.machineLabel)
  }
  if (machineIds.size <= 1) return null
  return {
    count: machineIds.size,
    labels,
    compactLabel: labels.join(' · '),
    tooltip: `On ${labels.join(', ')}`,
  }
}

/**
 * Quiet machine label for a chat row inside an expanded project. Shown only
 * when the parent project spans multiple machines; never per-row on single-machine
 * projects and never carrying per-row asleep/offline badges.
 */
export function chatRowMachineBadge(group: Pick<AnchoredProjectGroup, 'members'>, machineLabel: string): string | null {
  if (!projectSpansMultipleMachines(group)) return null
  return machineLabel
}

/**
 * Summarize non-local machines once per machine so Asleep and Offline states
 * appear calmly in one footer line instead of repeating on every project or chat row.
 */
export function summarizeQuietMachines(machines: readonly AnchoredMachineInput[]): QuietMachineSummary {
  const entries: QuietMachineEntry[] = []
  const asleepLabels: string[] = []
  const offlineLabels: string[] = []
  const connectingLabels: string[] = []

  for (const m of machines) {
    if (m.isLocal) continue
    let state: QuietMachineState
    if (m.status === 'connected') {
      state = 'connected'
    } else if (m.status === 'connecting') {
      state = 'connecting'
      connectingLabels.push(m.machineLabel)
    } else if (!m.alwaysOn) {
      state = 'asleep'
      asleepLabels.push(m.machineLabel)
    } else {
      state = 'offline'
      offlineLabels.push(m.machineLabel)
    }
    entries.push({ machineId: m.machineId, machineLabel: m.machineLabel, state })
  }

  const nonAwakeTotal = asleepLabels.length + offlineLabels.length + connectingLabels.length
  let summaryLine: string | null = null
  if (nonAwakeTotal > 0) {
    const parts: string[] = []
    if (nonAwakeTotal <= 2) {
      if (asleepLabels.length > 0) parts.push(`${asleepLabels.join(', ')} asleep`)
      if (offlineLabels.length > 0) parts.push(`${offlineLabels.join(', ')} offline`)
      if (connectingLabels.length > 0) parts.push(`${connectingLabels.join(', ')} connecting`)
    } else {
      if (asleepLabels.length > 0) parts.push(`${asleepLabels.length} asleep`)
      if (offlineLabels.length > 0) parts.push(`${offlineLabels.length} offline`)
      if (connectingLabels.length > 0) parts.push(`${connectingLabels.length} connecting`)
    }
    summaryLine = parts.join(' · ')
  }

  return { entries, asleepLabels, offlineLabels, connectingLabels, summaryLine }
}

/** Collapse all pending folder-link suggestions into one single dismissible line. */
export function summarizeLinkSuggestions(suggestions: readonly FolderLinkSuggestion[]): LinkSuggestionBanner | null {
  const primary = suggestions[0]
  if (!primary) return null
  const extraCount = suggestions.length - 1
  const label =
    extraCount > 0
      ? `Link "${primary.folderName}"? (+${extraCount} more)`
      : `Link "${primary.folderName}" (${primary.members.map((m) => m.machineLabel).join(' & ')})?`
  return { primary, extraCount, label }
}
