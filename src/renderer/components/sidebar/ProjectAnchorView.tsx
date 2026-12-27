/**
 * Project-anchored sidebar view (behind Labs flag `multi_device_projects`).
 *
 * Replaces the flag-off machine/workspace tree with one calm, flat list of
 * consolidated projects across local and remote machines using the same
 * `.sidebar-project` and `.sidebar-thread` primitives, row height, spacing,
 * and typography as the flag-off sidebar.
 *
 * Calm presentation rules (shared via `@shared/project-anchor`):
 * - Projects start collapsed by default (matching the flag-off sidebar).
 * - Machine badges appear only when a project spans more than one machine;
 *   single-machine projects and their chats stay clean at rest.
 * - Asleep and offline states appear once per machine in one quiet footer line,
 *   never repeated per project or chat row.
 * - Link suggestions collapse to one dismissible line; hidden items sit in one
 *   small footer line backed by a Radix Popover.
 */
import { ChatTitleText } from '../chat/ChatTitleText'
import { useEffect, useMemo, useState, type MouseEvent } from 'react'
import { toAgentProvider, type Project, type SessionSummary } from '@shared/types'
import type { Machine } from '@shared/machines'
import {
  applyProjectVisibility,
  chatRowMachineBadge,
  groupAnchoredProjects,
  hiddenSummaryLabel,
  projectMachineBadge,
  resolveAlwaysOn,
  summarizeLinkSuggestions,
  summarizeQuietMachines,
  type AnchoredMachineInput,
  type AnchoredProjectGroup,
  type AnchoredProjectMember,
  type AnchoredProjectMemberInput,
  type QuietMachineState,
} from '@shared/project-anchor'
import { localMachineLabel } from '@shared/local-os'
import { machineShown } from './machine-filter'
import { useSidebarMachineFilter } from './MachineFilterChip'
import { useMachineStore } from '../../stores/machine-store'
import { useVisibleMachineProjects } from '../../services/chat-move'
import { useLayoutStore } from '../../stores/layout-store'
import { useProjectLinksStore } from '../../stores/project-links-store'
import { useProjectVisibilityStore } from '../../stores/project-visibility-store'
import { cachedProjects } from './machine-snapshot'
import { ProjectFavicon } from './ProjectFavicon'
import { SessionAgentMark } from './SessionAgentMark'
import { sidebarPrefetchProps } from '../../services/chat-prefetch'
import { UnreadBadge, GroupUnreadBadge } from './UnreadBadge'
import { RelativeTimeLabel } from './RelativeTimeLabel'
import { LinkFolderDialog, type LinkableFolderOption } from './LinkFolderDialog'
import { Popover, PopoverContent, PopoverTrigger } from '../ui/popover'

interface AnchoredSessionRow {
  machineId: string
  machineLabel: string
  projectPath: string
  session: SessionSummary
  connected: boolean
  alwaysOn: boolean
}

function memberLatestActivity(sessions: ReadonlyArray<{ startedAt?: number }>): number {
  let max = 0
  for (const s of sessions) {
    if (typeof s.startedAt === 'number' && s.startedAt > max) max = s.startedAt
  }
  return max
}

function quietStateLabel(state: QuietMachineState): string {
  switch (state) {
    case 'connected':
      return 'Connected'
    case 'connecting':
      return 'Connecting'
    case 'asleep':
      return 'Asleep'
    case 'offline':
      return 'Offline'
  }
}

function ComposeIcon() {
  return (
    <svg
      aria-hidden="true"
      width="12"
      height="12"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2.5"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <path d="M12 20h9" />
      <path d="M16.5 3.5a2.121 2.121 0 0 1 3 3L7 19l-4 1 1-4L16.5 3.5z" />
    </svg>
  )
}

export function ProjectAnchorView({
  localProjects,
  filterQuery,
  onOpenSession,
  onNewChat,
  onSessionContextMenu,
  onEditMachine,
  onReloadLocalProjects,
  onGroupCount,
}: {
  localProjects: Project[]
  /** How many projects the list holds, for the sidebar's Projects header. */
  onGroupCount?: (count: number) => void
  filterQuery: string
  onOpenSession?: (session: SessionSummary, projectPath: string, machineId: string) => void
  onNewChat?: (projectPath: string, machineId: string) => void
  onSessionContextMenu?: (e: MouseEvent, machineId: string, projectPath: string, session: SessionSummary) => void
  onEditMachine?: (machine: Machine) => void
  onReloadLocalProjects?: () => void
}) {
  const remotes = useMachineStore((s) => s.remotes)
  const connections = useMachineStore((s) => s.connections)
  // Without chats hidden because they moved to another machine.
  const machineProjects = useVisibleMachineProjects()
  const snapshots = useMachineStore((s) => s.snapshots)
  const connect = useMachineStore((s) => s.connect)
  const disconnect = useMachineStore((s) => s.disconnect)
  const activeSessionId = useLayoutStore((s) => s.primarySessionId)
  const activeMachineId = useMachineStore((s) => s.activeMachineId)

  const links = useProjectLinksStore((s) => s.links)
  const hydrateLinks = useProjectLinksStore((s) => s.hydrate)
  const linkFolders = useProjectLinksStore((s) => s.linkFolders)
  const unlinkFolder = useProjectLinksStore((s) => s.unlinkFolder)
  const setGroupingOverride = useProjectLinksStore((s) => s.setGroupingOverride)
  const dismissSuggestion = useProjectLinksStore((s) => s.dismissSuggestion)
  const writeAnchorFile = useProjectLinksStore((s) => s.writeAnchorFile)

  const hiddenMachineIds = useProjectVisibilityStore((s) => s.hiddenMachineIds)
  const hiddenAnchorKeys = useProjectVisibilityStore((s) => s.hiddenAnchorKeys)
  const hideMachine = useProjectVisibilityStore((s) => s.hideMachine)
  const showMachine = useProjectVisibilityStore((s) => s.showMachine)
  const hideProject = useProjectVisibilityStore((s) => s.hideProject)
  const showProject = useProjectVisibilityStore((s) => s.showProject)
  const showAllHidden = useProjectVisibilityStore((s) => s.showAll)

  // Collapsed by default, matching the flag-off sidebar.
  const [expandedAnchors, setExpandedAnchors] = useState<ReadonlySet<string>>(new Set())
  const [openMenuAnchor, setOpenMenuAnchor] = useState<string | null>(null)
  const [linkDialogSource, setLinkDialogSource] = useState<LinkableFolderOption | null>(null)

  const connectedRemoteIds = useMemo(
    () => remotes.filter((m) => connections[m.id] === 'connected').map((m) => m.id),
    [remotes, connections],
  )
  const connectedKey = connectedRemoteIds.join(',')

  useEffect(() => {
    void hydrateLinks(['local', ...connectedRemoteIds])
  }, [connectedKey, hydrateLinks])

  const localName = localMachineLabel()

  const { machines, memberInputs, sessionsByMemberKey, allLinkableFolders } = useMemo(() => {
    const machineInputs: AnchoredMachineInput[] = [
      { machineId: 'local', machineLabel: localName, isLocal: true, alwaysOn: true, status: 'connected' },
      ...remotes.map((m): AnchoredMachineInput => ({
        machineId: m.id,
        machineLabel: m.name,
        isLocal: false,
        alwaysOn: resolveAlwaysOn(m.alwaysOnOverride, m.reportedAlwaysOn, true),
        status: connections[m.id] ?? 'offline',
      })),
    ]

    const inputs: AnchoredProjectMemberInput[] = []
    const sessionMap = new Map<string, SessionSummary[]>()
    const linkables: LinkableFolderOption[] = []

    for (const p of localProjects) {
      const key = `local\0${p.path}`
      sessionMap.set(key, p.sessions)
      inputs.push({
        machineId: 'local',
        projectPath: p.path,
        name: p.name,
        identity: p.identity ?? null,
        latestActivityAt: memberLatestActivity(p.sessions),
        sessionCount: p.sessions.length,
      })
      linkables.push({
        machineId: 'local',
        machineLabel: localName,
        projectPath: p.path,
        name: p.name,
        isGit: p.identity?.isGit === true,
      })
    }

    for (const m of remotes) {
      const status = connections[m.id] ?? 'offline'
      const live = status === 'connected' ? machineProjects[m.id] : undefined
      if (live) {
        for (const p of live) {
          const key = `${m.id}\0${p.path}`
          sessionMap.set(key, p.sessions)
          inputs.push({
            machineId: m.id,
            projectPath: p.path,
            name: p.name,
            identity: p.identity ?? null,
            latestActivityAt: memberLatestActivity(p.sessions),
            sessionCount: p.sessions.length,
          })
          linkables.push({
            machineId: m.id,
            machineLabel: m.name,
            projectPath: p.path,
            name: p.name,
            isGit: p.identity?.isGit === true,
          })
        }
      } else {
        for (const p of cachedProjects(snapshots[m.id])) {
          const key = `${m.id}\0${p.path}`
          const summaries: SessionSummary[] = p.sessions.map((s) => ({
            id: s.id,
            title: s.title,
            source: toAgentProvider(s.agentType),
            agentType: s.agentType ?? null,
            startedAt: s.startedAt ?? 0,
            messageCount: 0,
            filePath: '',
          }))
          sessionMap.set(key, summaries)
          inputs.push({
            machineId: m.id,
            projectPath: p.path,
            name: p.name,
            identity: p.identity ?? null,
            latestActivityAt: memberLatestActivity(summaries),
            sessionCount: summaries.length,
          })
          linkables.push({
            machineId: m.id,
            machineLabel: m.name,
            projectPath: p.path,
            name: p.name,
            isGit: p.identity?.isGit === true,
          })
        }
      }
    }

    return {
      machines: machineInputs,
      memberInputs: inputs,
      sessionsByMemberKey: sessionMap,
      allLinkableFolders: linkables,
    }
  }, [localProjects, localName, remotes, connections, machineProjects, snapshots])

  const machineFilter = useSidebarMachineFilter()
  const grouped = useMemo(
    () =>
      groupAnchoredProjects(
        machines,
        memberInputs.filter((m) => machineShown(machineFilter, m.machineId)),
        links,
      ),
    [machines, memberInputs, links, machineFilter],
  )
  const activeHiddenMachineIds = useMemo(() => {
    const known = new Set(machines.map((m) => m.machineId))
    return hiddenMachineIds.filter((id) => known.has(id))
  }, [hiddenMachineIds, machines])
  const filtered = useMemo(
    () =>
      applyProjectVisibility(grouped, {
        hiddenMachineIds: activeHiddenMachineIds,
        hiddenAnchorKeys,
      }),
    [grouped, activeHiddenMachineIds, hiddenAnchorKeys],
  )
  const groupCount = filtered.visibleGroups.length
  useEffect(() => onGroupCount?.(groupCount), [groupCount, onGroupCount])
  const hiddenLabel = useMemo(
    () => hiddenSummaryLabel(filtered.hiddenProjectCount, filtered.hiddenMachineCount),
    [filtered.hiddenProjectCount, filtered.hiddenMachineCount],
  )
  const hiddenMachineSet = useMemo(() => new Set(activeHiddenMachineIds), [activeHiddenMachineIds])
  const quietMachines = useMemo(() => summarizeQuietMachines(machines), [machines])
  const suggestionBanner = useMemo(
    () => summarizeLinkSuggestions(filtered.visibleSuggestions),
    [filtered.visibleSuggestions],
  )

  const query = filterQuery.trim().toLowerCase()

  const visibleGroups = useMemo(() => {
    return filtered.visibleGroups
      .map((group) => {
        const rows: AnchoredSessionRow[] = []
        for (const member of group.members) {
          const list = sessionsByMemberKey.get(`${member.machineId}\0${member.projectPath}`) ?? []
          for (const session of list) {
            rows.push({
              machineId: member.machineId,
              machineLabel: member.machineLabel,
              projectPath: member.projectPath,
              session,
              connected: member.status === 'connected',
              alwaysOn: member.alwaysOn,
            })
          }
        }
        rows.sort((a, b) => (b.session.startedAt || 0) - (a.session.startedAt || 0))
        if (!query) return { group, rows }
        const projectHit = group.displayName.toLowerCase().includes(query)
        const matchingRows = projectHit
          ? rows
          : rows.filter(
              (r) => r.session.title.toLowerCase().includes(query) || r.machineLabel.toLowerCase().includes(query),
            )
        if (!projectHit && matchingRows.length === 0) return null
        return { group, rows: matchingRows }
      })
      .filter((x): x is { group: AnchoredProjectGroup; rows: AnchoredSessionRow[] } => x !== null)
  }, [filtered.visibleGroups, sessionsByMemberKey, query])

  const toggleAnchor = (anchorKey: string) => {
    setExpandedAnchors((prev) => {
      const next = new Set(prev)
      next.has(anchorKey) ? next.delete(anchorKey) : next.add(anchorKey)
      return next
    })
  }

  const handleNewChatDefault = (group: AnchoredProjectGroup) => {
    if (!onNewChat) return
    const targetMachineId = group.defaultNewChatMachineId
    if (!targetMachineId) return
    const targetMember = group.members.find((m) => m.machineId === targetMachineId)
    if (targetMember) onNewChat(targetMember.projectPath, targetMember.machineId)
  }

  const showFooter = Boolean(suggestionBanner || hiddenLabel || remotes.length > 0)

  return (
    <div data-project-anchor-list>
      {visibleGroups.map(({ group, rows }) => {
        const isCollapsed = !query && !expandedAnchors.has(group.anchorKey)
        const primaryMember = group.members[0]!
        const awakeMembers = group.members.filter((m) => m.status === 'connected')
        const badge = projectMachineBadge(group)
        const projectTitle = badge
          ? `${group.displayName} (${badge.tooltip})`
          : primaryMember.machineId !== 'local'
            ? `${group.displayName} (${primaryMember.machineLabel})`
            : group.displayName

        return (
          <div key={group.anchorKey} className="sidebar-project" data-anchor-key={group.anchorKey}>
            <div
              className="sidebar-project-header"
              onContextMenu={(e) => {
                e.preventDefault()
                e.stopPropagation()
                setOpenMenuAnchor(group.anchorKey)
              }}
            >
              <button
                type="button"
                className="sidebar-project-toggle"
                onClick={() => toggleAnchor(group.anchorKey)}
                aria-expanded={!isCollapsed}
                title={projectTitle}
              >
                <span className="sidebar-chevron">{isCollapsed ? '▶' : '▼'}</span>
                <ProjectFavicon projectPath={primaryMember.projectPath} />
                <span className="sidebar-project-name">{group.displayName}</span>
                {badge && (
                  <span
                    role="img"
                    aria-label={badge.tooltip}
                    className="inline-flex shrink-0 items-center text-[var(--text-muted)] opacity-75"
                    title={badge.tooltip}
                    data-project-machines={badge.labels.join(',')}
                  >
                    <svg
                      aria-hidden="true"
                      width="11"
                      height="11"
                      viewBox="0 0 24 24"
                      fill="none"
                      stroke="currentColor"
                      strokeWidth="2"
                      strokeLinecap="round"
                      strokeLinejoin="round"
                    >
                      <rect x="3" y="4" width="18" height="6" rx="1" />
                      <rect x="3" y="14" width="18" height="6" rx="1" />
                    </svg>
                  </span>
                )}
                <GroupUnreadBadge sessionIds={rows.map((r) => r.session.id)} expanded={!isCollapsed} />
                <span className="sidebar-project-count">{rows.length || ''}</span>
              </button>

              <div className="sidebar-project-actions-hover">
                {onNewChat && awakeMembers.length === 1 && (
                  <button
                    type="button"
                    className="sidebar-project-compose"
                    onClick={(e) => {
                      e.stopPropagation()
                      handleNewChatDefault(group)
                    }}
                    title={`New thread on ${awakeMembers[0]!.machineLabel}`}
                  >
                    <ComposeIcon />
                  </button>
                )}

                {onNewChat && awakeMembers.length > 1 && (
                  <Popover>
                    <PopoverTrigger asChild>
                      <button
                        type="button"
                        className="sidebar-project-compose"
                        onClick={(e) => e.stopPropagation()}
                        title="New thread (choose machine)"
                      >
                        <ComposeIcon />
                      </button>
                    </PopoverTrigger>
                    <PopoverContent side="right" align="start" className="w-52 p-1 text-[12px]">
                      <div className="px-2 py-1 text-[10.5px] font-medium text-[var(--text-muted)]">
                        Start new thread on
                      </div>
                      {group.members.map((m) => {
                        const awake = m.status === 'connected'
                        return (
                          <button
                            key={`${m.machineId}\0${m.projectPath}`}
                            type="button"
                            disabled={!awake}
                            className="flex w-full cursor-pointer items-center justify-between rounded-[5px] border-0 bg-transparent px-2 py-1.5 text-left text-[12px] text-[var(--text-primary)] [font:inherit] hover:bg-[var(--bg-hover)] disabled:cursor-default disabled:opacity-50"
                            onClick={() => onNewChat(m.projectPath, m.machineId)}
                          >
                            <span className="truncate">{m.machineLabel}</span>
                            <span className="text-[10.5px] text-[var(--text-muted)]">
                              {awake
                                ? m.machineId === group.defaultNewChatMachineId
                                  ? 'Default'
                                  : 'Ready'
                                : m.alwaysOn
                                  ? 'Offline'
                                  : 'Asleep'}
                            </span>
                          </button>
                        )
                      })}
                    </PopoverContent>
                  </Popover>
                )}

                <ProjectAnchorMenu
                  group={group}
                  open={openMenuAnchor === group.anchorKey}
                  onOpenChange={(open) => setOpenMenuAnchor(open ? group.anchorKey : null)}
                  onOpenLinkDialog={(member) =>
                    setLinkDialogSource({
                      machineId: member.machineId,
                      machineLabel: member.machineLabel,
                      projectPath: member.projectPath,
                      name: member.name,
                      isGit: member.isGit,
                    })
                  }
                  onHideProject={() => hideProject(group.anchorKey)}
                  onKeepSeparate={(member) =>
                    void setGroupingOverride(member.machineId, member.projectPath, 'separate')
                  }
                  onRestoreGrouping={(member) => void setGroupingOverride(member.machineId, member.projectPath, null)}
                  onUnlink={(member) => void unlinkFolder(member.machineId, member.projectPath)}
                  onWriteAnchorFile={async (member) => {
                    const id = await writeAnchorFile(member.projectPath)
                    if (id) onReloadLocalProjects?.()
                  }}
                />
              </div>
            </div>

            {!isCollapsed && (
              <div className="sidebar-threads">
                {rows.map((row) => {
                  const rowKey = `${row.machineId}\0${row.session.id}`
                  const isActive = activeSessionId === row.session.id && activeMachineId === row.machineId
                  const openable = row.connected && Boolean(onOpenSession)
                  const asleep = !row.connected && !row.alwaysOn
                  const machineBadge = chatRowMachineBadge(group, row.machineLabel)
                  return (
                    <div
                      key={rowKey}
                      className={`sidebar-thread ${isActive ? 'sidebar-thread-active' : ''}`}
                      onContextMenu={
                        row.connected && onSessionContextMenu
                          ? (e) => {
                              e.preventDefault()
                              e.stopPropagation()
                              onSessionContextMenu(e, row.machineId, row.projectPath, row.session)
                            }
                          : undefined
                      }
                    >
                      <button
                        type="button"
                        className={`sidebar-thread-main ${openable ? '' : 'opacity-60'}`}
                        aria-current={isActive ? 'page' : undefined}
                        disabled={!openable}
                        title={
                          openable
                            ? `${row.session.title} (${row.machineLabel})`
                            : asleep
                              ? `${row.machineLabel} is asleep. Wake it to reply.`
                              : `${row.machineLabel} is offline. Connect to open.`
                        }
                        {...sidebarPrefetchProps(row.session, row.machineId, openable)}
                        onClick={() => openable && onOpenSession?.(row.session, row.projectPath, row.machineId)}
                      >
                        <SessionAgentMark session={row.session} />
                        <span className="sidebar-thread-title">
                          <ChatTitleText title={row.session.title} pending={row.session.titlePending} />
                        </span>
                        {machineBadge && (
                          <span
                            className="max-w-[72px] shrink-0 truncate text-[10px] text-[var(--text-muted)]"
                            data-machine-badge={row.machineId}
                          >
                            {machineBadge}
                          </span>
                        )}
                        <UnreadBadge sessionId={row.session.id} />
                        {row.session.startedAt > 0 && (
                          <RelativeTimeLabel className="sidebar-thread-time" timestamp={row.session.startedAt} />
                        )}
                      </button>
                    </div>
                  )
                })}
              </div>
            )}
          </div>
        )
      })}

      {query && visibleGroups.length === 0 && (
        <div className="sidebar-empty" style={{ padding: '14px', textAlign: 'center' }}>
          No matches for &quot;{filterQuery}&quot;
        </div>
      )}

      {showFooter && (
        <div className="mt-1 flex flex-col gap-0.5 px-3.5 py-1 text-[11px] text-[var(--text-muted)]">
          {suggestionBanner && (
            <div
              className="flex items-center gap-1.5 py-0.5"
              data-link-suggestion={suggestionBanner.primary.id}
              title={suggestionBanner.label}
            >
              <span className="min-w-0 flex-1 truncate">{suggestionBanner.label}</span>
              <button
                type="button"
                className="shrink-0 cursor-pointer border-0 bg-transparent p-0 text-[11px] text-[var(--accent)] [font:inherit] hover:underline"
                onClick={() =>
                  void linkFolders(
                    suggestionBanner.primary.members.map((m) => ({
                      machineId: m.machineId,
                      projectPath: m.projectPath,
                    })),
                  )
                }
              >
                Link
              </button>
              <button
                type="button"
                className="shrink-0 cursor-pointer border-0 bg-transparent px-0.5 py-0 text-[12px] leading-none text-[var(--text-muted)] [font:inherit] hover:text-[var(--text-primary)]"
                aria-label="Dismiss link suggestion"
                title="Dismiss"
                onClick={() =>
                  void dismissSuggestion(
                    suggestionBanner.primary.members.map((m) => ({
                      machineId: m.machineId,
                      projectPath: m.projectPath,
                    })),
                    suggestionBanner.primary.folderName,
                  )
                }
              >
                ×
              </button>
            </div>
          )}

          {remotes.length > 0 && (
            <Popover>
              <PopoverTrigger asChild>
                <button
                  type="button"
                  className="flex w-full cursor-pointer items-center gap-1.5 border-0 bg-transparent px-0 py-0.5 text-left text-[11px] text-[var(--text-muted)] [font:inherit] hover:text-[var(--text-secondary)]"
                  data-quiet-machines-footer
                  title={quietMachines.summaryLine ?? `Machines (${remotes.length + 1})`}
                >
                  <span className="min-w-0 flex-1 truncate">
                    {quietMachines.summaryLine ?? `${remotes.length + 1} machines`}
                  </span>
                </button>
              </PopoverTrigger>
              <PopoverContent side="right" align="end" className="w-64 p-1.5 text-[12px]">
                <div className="px-2 py-1 text-[10.5px] font-medium text-[var(--text-muted)]">Machines</div>
                <div className="flex items-center justify-between gap-2 rounded-[5px] px-2 py-1.5 text-[var(--text-secondary)]">
                  <span className="truncate">{localName}</span>
                  <div className="flex shrink-0 items-center gap-2">
                    <span className="text-[10.5px] text-[var(--text-muted)]">This computer</span>
                    <button
                      type="button"
                      className="cursor-pointer border-0 bg-transparent p-0 text-[11px] text-[var(--accent)] [font:inherit] hover:underline"
                      onClick={() => (hiddenMachineSet.has('local') ? showMachine('local') : hideMachine('local'))}
                    >
                      {hiddenMachineSet.has('local') ? 'Show' : 'Hide'}
                    </button>
                  </div>
                </div>
                {remotes.map((m) => {
                  const status = connections[m.id] ?? 'offline'
                  const entry = quietMachines.entries.find((e) => e.machineId === m.id)
                  const asleep = entry?.state === 'asleep'
                  const isHidden = hiddenMachineSet.has(m.id)
                  return (
                    <div key={m.id} className="flex items-center justify-between gap-2 rounded-[5px] px-2 py-1.5">
                      <div className="min-w-0 flex-1">
                        <div
                          className={`truncate text-[12px] ${isHidden ? 'text-[var(--text-muted)] line-through' : 'text-[var(--text-primary)]'}`}
                        >
                          {m.name}
                        </div>
                        {entry && (
                          <div className="text-[10.5px] text-[var(--text-muted)]">{quietStateLabel(entry.state)}</div>
                        )}
                      </div>
                      <div className="flex shrink-0 items-center gap-2">
                        <button
                          type="button"
                          className="cursor-pointer border-0 bg-transparent p-0 text-[11px] text-[var(--text-muted)] [font:inherit] hover:text-[var(--text-primary)]"
                          onClick={() => (isHidden ? showMachine(m.id) : hideMachine(m.id))}
                        >
                          {isHidden ? 'Show' : 'Hide'}
                        </button>
                        {status === 'connected' ? (
                          <button
                            type="button"
                            className="cursor-pointer border-0 bg-transparent p-0 text-[11px] text-[var(--text-muted)] [font:inherit] hover:text-[var(--text-primary)]"
                            onClick={() => void disconnect(m.id)}
                          >
                            Disconnect
                          </button>
                        ) : status === 'connecting' ? (
                          <button
                            type="button"
                            className="cursor-pointer border-0 bg-transparent p-0 text-[11px] text-[var(--text-muted)] [font:inherit] hover:text-[var(--text-primary)]"
                            onClick={() => void disconnect(m.id)}
                          >
                            Cancel
                          </button>
                        ) : (
                          <button
                            type="button"
                            className="cursor-pointer border-0 bg-transparent p-0 text-[11px] text-[var(--accent)] [font:inherit] hover:underline"
                            onClick={() => void connect(m.id)}
                          >
                            {asleep ? 'Wake check' : 'Connect'}
                          </button>
                        )}
                        {onEditMachine && (
                          <button
                            type="button"
                            className="cursor-pointer border-0 bg-transparent p-0 text-[11px] text-[var(--text-muted)] [font:inherit] hover:text-[var(--text-primary)]"
                            title="Edit machine"
                            aria-label={`Edit ${m.name}`}
                            onClick={() => onEditMachine(m)}
                          >
                            Edit
                          </button>
                        )}
                      </div>
                    </div>
                  )
                })}
              </PopoverContent>
            </Popover>
          )}

          {hiddenLabel && (
            <Popover>
              <PopoverTrigger asChild>
                <button
                  type="button"
                  className="flex w-full cursor-pointer items-center justify-between border-0 bg-transparent px-0 py-0.5 text-left text-[11px] text-[var(--text-muted)] [font:inherit] hover:text-[var(--text-secondary)]"
                  data-hidden-summary
                >
                  <span className="truncate">{hiddenLabel}</span>
                </button>
              </PopoverTrigger>
              <PopoverContent side="right" align="end" className="w-60 p-1.5 text-[12px]">
                <div className="flex items-center justify-between px-2 py-1">
                  <span className="text-[10.5px] font-medium text-[var(--text-muted)]">Hidden on this device</span>
                  <button
                    type="button"
                    className="cursor-pointer border-0 bg-transparent p-0 text-[11px] text-[var(--accent)] [font:inherit] hover:underline"
                    onClick={() => showAllHidden()}
                  >
                    Show all
                  </button>
                </div>
                {machines
                  .filter((m) => hiddenMachineSet.has(m.machineId))
                  .map((m) => (
                    <div
                      key={`hidden-machine:${m.machineId}`}
                      className="flex items-center justify-between gap-2 rounded-[5px] px-2 py-1"
                    >
                      <span className="truncate text-[var(--text-secondary)]">{m.machineLabel} (machine)</span>
                      <button
                        type="button"
                        className="shrink-0 cursor-pointer border-0 bg-transparent p-0 text-[11px] text-[var(--accent)] [font:inherit] hover:underline"
                        onClick={() => showMachine(m.machineId)}
                      >
                        Show
                      </button>
                    </div>
                  ))}
                {filtered.hiddenGroups
                  .filter((entry) => entry.reason === 'project')
                  .map((entry) => (
                    <div
                      key={`hidden-proj:${entry.group.anchorKey}`}
                      className="flex items-center justify-between gap-2 rounded-[5px] px-2 py-1"
                    >
                      <span className="truncate text-[var(--text-secondary)]">{entry.group.displayName}</span>
                      <button
                        type="button"
                        className="shrink-0 cursor-pointer border-0 bg-transparent p-0 text-[11px] text-[var(--accent)] [font:inherit] hover:underline"
                        onClick={() => showProject(entry.group.anchorKey)}
                      >
                        Show
                      </button>
                    </div>
                  ))}
              </PopoverContent>
            </Popover>
          )}
        </div>
      )}

      {linkDialogSource && (
        <LinkFolderDialog
          source={linkDialogSource}
          candidates={allLinkableFolders}
          onClose={() => setLinkDialogSource(null)}
          onLinked={onReloadLocalProjects}
        />
      )}
    </div>
  )
}

function ProjectAnchorMenu({
  group,
  open,
  onOpenChange,
  onOpenLinkDialog,
  onHideProject,
  onKeepSeparate,
  onRestoreGrouping,
  onUnlink,
  onWriteAnchorFile,
}: {
  group: AnchoredProjectGroup
  open: boolean
  onOpenChange: (open: boolean) => void
  onOpenLinkDialog: (member: AnchoredProjectMember) => void
  onHideProject: () => void
  onKeepSeparate: (member: AnchoredProjectMember) => void
  onRestoreGrouping: (member: AnchoredProjectMember) => void
  onUnlink: (member: AnchoredProjectMember) => void
  onWriteAnchorFile: (member: AnchoredProjectMember) => void
}) {
  const primary = group.members[0]!
  const canKeepSeparate = group.members.length > 1 && (group.matchKind === 'git' || group.matchKind === 'file')
  const isKeptSeparate = primary.keptSeparate
  const isManual = group.matchKind === 'manual'
  const localNonGitWithoutFile = group.members.find((m) => m.machineId === 'local' && !m.isGit && !m.anchorId)

  const run = (fn: () => void) => {
    onOpenChange(false)
    fn()
  }

  return (
    <Popover open={open} onOpenChange={onOpenChange}>
      <PopoverTrigger asChild>
        <button
          type="button"
          className="sidebar-project-more"
          aria-label={`Project options for ${group.displayName}`}
          onClick={(e) => e.stopPropagation()}
        >
          <svg aria-hidden="true" width="12" height="12" viewBox="0 0 24 24" fill="currentColor">
            <circle cx="5" cy="12" r="1.6" />
            <circle cx="12" cy="12" r="1.6" />
            <circle cx="19" cy="12" r="1.6" />
          </svg>
        </button>
      </PopoverTrigger>
      <PopoverContent side="right" align="start" className="w-56 p-1 text-[12px]">
        <button
          type="button"
          className="flex w-full cursor-pointer items-center rounded-[5px] border-0 bg-transparent px-2 py-1.5 text-left text-[var(--text-primary)] [font:inherit] hover:bg-[var(--bg-hover)]"
          onClick={() => run(onHideProject)}
        >
          Hide on this device
        </button>
        <button
          type="button"
          className="flex w-full cursor-pointer items-center rounded-[5px] border-0 bg-transparent px-2 py-1.5 text-left text-[var(--text-primary)] [font:inherit] hover:bg-[var(--bg-hover)]"
          onClick={() => run(() => onOpenLinkDialog(primary))}
        >
          Link folder to project...
        </button>
        {localNonGitWithoutFile && (
          <button
            type="button"
            className="flex w-full cursor-pointer items-center rounded-[5px] border-0 bg-transparent px-2 py-1.5 text-left text-[var(--text-primary)] [font:inherit] hover:bg-[var(--bg-hover)]"
            onClick={() => run(() => onWriteAnchorFile(localNonGitWithoutFile))}
          >
            Write .switchboard-project ID file
          </button>
        )}
        {canKeepSeparate &&
          group.members.map((m) => (
            <button
              key={`sep:${m.machineId}\0${m.projectPath}`}
              type="button"
              className="flex w-full cursor-pointer items-center rounded-[5px] border-0 bg-transparent px-2 py-1.5 text-left text-[var(--text-primary)] [font:inherit] hover:bg-[var(--bg-hover)]"
              onClick={() => run(() => onKeepSeparate(m))}
            >
              Keep {m.machineLabel} separate
            </button>
          ))}
        {isKeptSeparate && (
          <button
            type="button"
            className="flex w-full cursor-pointer items-center rounded-[5px] border-0 bg-transparent px-2 py-1.5 text-left text-[var(--text-primary)] [font:inherit] hover:bg-[var(--bg-hover)]"
            onClick={() => run(() => onRestoreGrouping(primary))}
          >
            Restore auto-grouping
          </button>
        )}
        {isManual &&
          group.members.map((m) => (
            <button
              key={`unlink:${m.machineId}\0${m.projectPath}`}
              type="button"
              className="flex w-full cursor-pointer items-center rounded-[5px] border-0 bg-transparent px-2 py-1.5 text-left text-[var(--text-primary)] [font:inherit] hover:bg-[var(--bg-hover)]"
              onClick={() => run(() => onUnlink(m))}
            >
              Unlink {m.machineLabel}
            </button>
          ))}
      </PopoverContent>
    </Popover>
  )
}
