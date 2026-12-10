/**
 * Project-anchored sidebar view (behind Labs flag `multi_device_projects`).
 *
 * Groups git repositories (by normalized remote URL) and explicitly linked or
 * `.switchboard-project` non-git folders across local and remote machines into
 * one top-level project list sorted by recent activity.
 *
 * Every chat row carries a compact machine badge and stays keyed by
 * `(machineId, sessionId)` so two machines never mix chats. Sleeping laptops
 * (`alwaysOn: false`) appear calmly as Asleep with their cached list intact.
 */
import { useEffect, useMemo, useState, type MouseEvent } from 'react'
import { toAgentProvider, type Project, type SessionSummary } from '@shared/types'
import type { Machine } from '@shared/machines'
import {
  applyProjectVisibility,
  groupAnchoredProjects,
  hiddenSummaryLabel,
  resolveAlwaysOn,
  type AnchoredMachineInput,
  type AnchoredProjectGroup,
  type AnchoredProjectMember,
  type AnchoredProjectMemberInput,
} from '@shared/project-anchor'
import { localMachineLabel } from '@shared/local-os'
import { useMachineStore } from '../../stores/machine-store'
import { useLayoutStore } from '../../stores/layout-store'
import { useProjectLinksStore } from '../../stores/project-links-store'
import { useProjectVisibilityStore } from '../../stores/project-visibility-store'
import { cachedProjects } from './machine-snapshot'
import { ProjectFavicon } from './ProjectFavicon'
import { SessionAgentMark } from './SessionAgentMark'
import { UnreadBadge, GroupUnreadBadge } from './UnreadBadge'
import { RelativeTimeLabel } from './RelativeTimeLabel'
import { MachineHealthIndicator } from './MachineHealthIndicator'
import { LinkFolderDialog, type LinkableFolderOption } from './LinkFolderDialog'
import { Popover, PopoverContent, PopoverTrigger } from '../ui/popover'
import { Button } from '../ui/button'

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

export function ProjectAnchorView({
  localProjects,
  filterQuery,
  onOpenSession,
  onNewChat,
  onSessionContextMenu,
  onEditMachine,
  onReloadLocalProjects,
}: {
  localProjects: Project[]
  filterQuery: string
  onOpenSession?: (session: SessionSummary, projectPath: string, machineId: string) => void
  onNewChat?: (projectPath: string, machineId: string) => void
  onSessionContextMenu?: (e: MouseEvent, machineId: string, projectPath: string, session: SessionSummary) => void
  onEditMachine?: (machine: Machine) => void
  onReloadLocalProjects?: () => void
}) {
  const remotes = useMachineStore((s) => s.remotes)
  const connections = useMachineStore((s) => s.connections)
  const machineProjects = useMachineStore((s) => s.projects)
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

  const [collapsedAnchors, setCollapsedAnchors] = useState<ReadonlySet<string>>(new Set())
  const [machinesExpanded, setMachinesExpanded] = useState(false)
  const [hiddenExpanded, setHiddenExpanded] = useState(false)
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

  const grouped = useMemo(() => groupAnchoredProjects(machines, memberInputs, links), [machines, memberInputs, links])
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
  const hiddenLabel = useMemo(
    () => hiddenSummaryLabel(filtered.hiddenProjectCount, filtered.hiddenMachineCount),
    [filtered.hiddenProjectCount, filtered.hiddenMachineCount],
  )
  const hiddenMachineSet = useMemo(() => new Set(activeHiddenMachineIds), [activeHiddenMachineIds])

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
    setCollapsedAnchors((prev) => {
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

  return (
    <div className="flex flex-col gap-1">
      {filtered.visibleSuggestions.map((suggestion) => {
        const machineNames = suggestion.members.map((m) => m.machineLabel).join(' & ')
        return (
          <div
            key={suggestion.id}
            className="mx-2 my-1 rounded-[8px] border border-[var(--border)] bg-[var(--bg-surface)] px-2.5 py-2 text-[11.5px] leading-4"
            data-link-suggestion={suggestion.id}
          >
            <div className="text-[var(--text-primary)]">
              Same folder <span className="font-medium">{suggestion.folderName}</span> on {machineNames}?
            </div>
            <div className="mt-1.5 flex items-center gap-1.5">
              <Button
                size="sm"
                className="h-6 px-2 text-[11px]"
                onClick={() =>
                  void linkFolders(
                    suggestion.members.map((m) => ({ machineId: m.machineId, projectPath: m.projectPath })),
                  )
                }
              >
                Link
              </Button>
              <Button
                variant="ghost"
                size="sm"
                className="h-6 px-2 text-[11px]"
                onClick={() =>
                  void dismissSuggestion(
                    suggestion.members.map((m) => ({ machineId: m.machineId, projectPath: m.projectPath })),
                    suggestion.folderName,
                  )
                }
              >
                Dismiss
              </Button>
            </div>
          </div>
        )
      })}

      {visibleGroups.map(({ group, rows }) => {
        const isCollapsed = !query && collapsedAnchors.has(group.anchorKey)
        const primaryMember = group.members[0]!
        const awakeMembers = group.members.filter((m) => m.status === 'connected')
        const holdingMachineLabels = [...new Set(group.members.map((m) => m.machineLabel))]
        const showsMachinesOnRow = holdingMachineLabels.length > 1 || group.members.some((m) => m.machineId !== 'local')
        return (
          <div key={group.anchorKey} className="sidebar-project" data-anchor-key={group.anchorKey}>
            <div className="sidebar-project-header">
              <button
                type="button"
                className="sidebar-project-toggle"
                onClick={() => toggleAnchor(group.anchorKey)}
                aria-expanded={!isCollapsed}
              >
                <span className="sidebar-chevron">{isCollapsed ? '▶' : '▼'}</span>
                <ProjectFavicon projectPath={primaryMember.projectPath} />
                <span className="sidebar-project-name">{group.displayName}</span>
                {showsMachinesOnRow && (
                  <span
                    className="ml-1 max-w-[110px] truncate rounded-[4px] bg-[var(--bg-tertiary)] px-1 py-px text-[10px] text-[var(--text-muted)]"
                    title={`On ${holdingMachineLabels.join(', ')}`}
                    data-project-machines={holdingMachineLabels.join(',')}
                  >
                    {holdingMachineLabels.join(' · ')}
                  </span>
                )}
                <GroupUnreadBadge sessionIds={rows.map((r) => r.session.id)} expanded={!isCollapsed} />
                <span className="sidebar-project-count">{rows.length || ''}</span>
              </button>

              {onNewChat && awakeMembers.length === 1 && (
                <button
                  type="button"
                  className="sidebar-project-compose"
                  onClick={(e) => {
                    e.stopPropagation()
                    handleNewChatDefault(group)
                  }}
                  title={`New chat on ${awakeMembers[0]!.machineLabel}`}
                >
                  +
                </button>
              )}

              {onNewChat && awakeMembers.length > 1 && (
                <Popover>
                  <PopoverTrigger asChild>
                    <button
                      type="button"
                      className="sidebar-project-compose"
                      onClick={(e) => e.stopPropagation()}
                      title="New chat (choose machine)"
                    >
                      +
                    </button>
                  </PopoverTrigger>
                  <PopoverContent side="right" align="start" className="w-52 p-1 text-[12px]">
                    <div className="px-2 py-1 text-[10.5px] font-medium text-[var(--text-muted)]">
                      Start new chat on
                    </div>
                    {group.members.map((m) => {
                      const awake = m.status === 'connected'
                      return (
                        <button
                          key={`${m.machineId}\0${m.projectPath}`}
                          type="button"
                          disabled={!awake}
                          className="flex w-full items-center justify-between rounded-[5px] px-2 py-1.5 text-left text-[12px] text-[var(--text-primary)] hover:bg-[var(--bg-hover)] disabled:cursor-default disabled:opacity-50"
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
                onKeepSeparate={(member) => void setGroupingOverride(member.machineId, member.projectPath, 'separate')}
                onRestoreGrouping={(member) => void setGroupingOverride(member.machineId, member.projectPath, null)}
                onUnlink={(member) => void unlinkFolder(member.machineId, member.projectPath)}
                onWriteAnchorFile={async (member) => {
                  const id = await writeAnchorFile(member.projectPath)
                  if (id) onReloadLocalProjects?.()
                }}
              />
            </div>

            {!isCollapsed && (
              <div className="sidebar-threads">
                {rows.map((row) => {
                  const rowKey = `${row.machineId}\0${row.session.id}`
                  const isActive = activeSessionId === row.session.id && activeMachineId === row.machineId
                  const openable = row.connected && Boolean(onOpenSession)
                  const asleep = !row.connected && !row.alwaysOn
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
                        className="sidebar-thread-main"
                        aria-current={isActive ? 'page' : undefined}
                        disabled={!openable}
                        title={
                          openable
                            ? `${row.session.title} (${row.machineLabel})`
                            : asleep
                              ? `${row.machineLabel} is asleep. Wake it to reply.`
                              : `${row.machineLabel} is offline. Connect to open.`
                        }
                        onClick={() => openable && onOpenSession?.(row.session, row.projectPath, row.machineId)}
                      >
                        <SessionAgentMark session={row.session} />
                        <span className="sidebar-thread-title">{row.session.title}</span>
                        <span
                          className="ml-1 inline-flex shrink-0 items-center gap-1 rounded-[4px] bg-[var(--bg-tertiary)] px-1 py-px text-[10px] text-[var(--text-muted)]"
                          data-machine-badge={row.machineId}
                        >
                          <span
                            aria-hidden="true"
                            className={
                              'size-1.5 rounded-full ' +
                              (row.connected
                                ? 'bg-[var(--success)] opacity-70'
                                : asleep
                                  ? 'bg-[var(--text-muted)] opacity-60'
                                  : 'bg-[var(--error)] opacity-70')
                            }
                          />
                          {row.machineLabel}
                        </span>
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

      {hiddenLabel && (
        <section className="mx-2 mt-1 rounded-[6px] border border-[var(--border)] bg-[var(--bg-surface)] px-2 py-1 text-[11px]">
          <div className="flex items-center justify-between gap-2">
            <button
              type="button"
              className="flex flex-1 items-center gap-1.5 text-left text-[var(--text-muted)] hover:text-[var(--text-primary)]"
              onClick={() => setHiddenExpanded((v) => !v)}
              aria-expanded={hiddenExpanded}
              data-hidden-summary
            >
              <span>{hiddenExpanded ? '▼' : '▶'}</span>
              <span>{hiddenLabel}</span>
            </button>
            <button
              type="button"
              className="text-[10.5px] text-[var(--accent)] hover:underline"
              onClick={() => {
                showAllHidden()
                setHiddenExpanded(false)
              }}
            >
              Show all
            </button>
          </div>
          {hiddenExpanded && (
            <div className="mt-1.5 flex flex-col gap-1 border-t border-[var(--border)] pt-1.5">
              {machines
                .filter((m) => hiddenMachineSet.has(m.machineId))
                .map((m) => (
                  <div key={`hidden-machine:${m.machineId}`} className="flex items-center justify-between gap-2 py-0.5">
                    <span className="truncate text-[var(--text-secondary)]">{m.machineLabel} (machine)</span>
                    <button
                      type="button"
                      className="text-[10.5px] text-[var(--accent)] hover:underline"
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
                    className="flex items-center justify-between gap-2 py-0.5"
                  >
                    <span className="truncate text-[var(--text-secondary)]">
                      {entry.group.displayName} ({entry.group.members.map((m) => m.machineLabel).join(', ')})
                    </span>
                    <button
                      type="button"
                      className="text-[10.5px] text-[var(--accent)] hover:underline"
                      onClick={() => showProject(entry.group.anchorKey)}
                    >
                      Show
                    </button>
                  </div>
                ))}
            </div>
          )}
        </section>
      )}

      {remotes.length > 0 && (
        <section className="mt-2 border-t border-[var(--border)] pt-1.5">
          <button
            type="button"
            className="sidebar-machine-toggle w-full px-2 py-1 text-[11px] text-[var(--text-muted)]"
            onClick={() => setMachinesExpanded((v) => !v)}
            aria-expanded={machinesExpanded}
          >
            <span className="sidebar-chevron">{machinesExpanded ? '▼' : '▶'}</span>
            <span className="sidebar-machine-name">Machines ({remotes.length + 1})</span>
          </button>
          {machinesExpanded && (
            <div className="flex flex-col gap-1 px-2 py-1 text-[11.5px]">
              <div className="flex items-center justify-between gap-1.5 py-0.5 text-[var(--text-secondary)]">
                <span className="truncate">{localName}</span>
                <div className="flex shrink-0 items-center gap-1.5">
                  <span className="text-[10px] text-[var(--text-muted)]">This computer</span>
                  <button
                    type="button"
                    className="machine-connect"
                    onClick={() => (hiddenMachineSet.has('local') ? showMachine('local') : hideMachine('local'))}
                  >
                    {hiddenMachineSet.has('local') ? 'Show' : 'Hide'}
                  </button>
                </div>
              </div>
              {remotes.map((m) => {
                const status = connections[m.id] ?? 'offline'
                const alwaysOn = resolveAlwaysOn(m.alwaysOnOverride, m.reportedAlwaysOn, true)
                const asleep = (status === 'offline' || status === 'error') && !alwaysOn
                const isHidden = hiddenMachineSet.has(m.id)
                return (
                  <div key={m.id} className="flex items-center justify-between gap-1.5 py-0.5">
                    <span
                      className={`truncate ${isHidden ? 'text-[var(--text-muted)] line-through' : 'text-[var(--text-primary)]'}`}
                    >
                      {m.name}
                    </span>
                    <div className="flex shrink-0 items-center gap-1.5">
                      <MachineHealthIndicator machineId={m.id} />
                      <button
                        type="button"
                        className="machine-connect"
                        onClick={() => (isHidden ? showMachine(m.id) : hideMachine(m.id))}
                      >
                        {isHidden ? 'Show' : 'Hide'}
                      </button>
                      {status === 'connected' ? (
                        <button type="button" className="machine-connect" onClick={() => void disconnect(m.id)}>
                          Disconnect
                        </button>
                      ) : status === 'connecting' ? (
                        <button type="button" className="machine-connect" onClick={() => void disconnect(m.id)}>
                          Cancel
                        </button>
                      ) : (
                        <button type="button" className="machine-connect" onClick={() => void connect(m.id)}>
                          {asleep ? 'Wake check' : 'Connect'}
                        </button>
                      )}
                      {onEditMachine && (
                        <button
                          type="button"
                          className="machine-edit"
                          title="Edit machine"
                          onClick={() => onEditMachine(m)}
                        >
                          ✎
                        </button>
                      )}
                    </div>
                  </div>
                )
              })}
            </div>
          )}
        </section>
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
  onOpenLinkDialog,
  onHideProject,
  onKeepSeparate,
  onRestoreGrouping,
  onUnlink,
  onWriteAnchorFile,
}: {
  group: AnchoredProjectGroup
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

  return (
    <Popover>
      <PopoverTrigger asChild>
        <button
          type="button"
          className="sidebar-workspace-actions"
          aria-label={`Project grouping options for ${group.displayName}`}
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
          className="flex w-full items-center rounded-[5px] px-2 py-1.5 text-left text-[var(--text-primary)] hover:bg-[var(--bg-hover)]"
          onClick={onHideProject}
        >
          Hide on this device
        </button>
        <button
          type="button"
          className="flex w-full items-center rounded-[5px] px-2 py-1.5 text-left text-[var(--text-primary)] hover:bg-[var(--bg-hover)]"
          onClick={() => onOpenLinkDialog(primary)}
        >
          Link folder to project…
        </button>
        {localNonGitWithoutFile && (
          <button
            type="button"
            className="flex w-full items-center rounded-[5px] px-2 py-1.5 text-left text-[var(--text-primary)] hover:bg-[var(--bg-hover)]"
            onClick={() => onWriteAnchorFile(localNonGitWithoutFile)}
          >
            Write .switchboard-project ID file
          </button>
        )}
        {canKeepSeparate &&
          group.members.map((m) => (
            <button
              key={`sep:${m.machineId}\0${m.projectPath}`}
              type="button"
              className="flex w-full items-center rounded-[5px] px-2 py-1.5 text-left text-[var(--text-primary)] hover:bg-[var(--bg-hover)]"
              onClick={() => onKeepSeparate(m)}
            >
              Keep {m.machineLabel} separate
            </button>
          ))}
        {isKeptSeparate && (
          <button
            type="button"
            className="flex w-full items-center rounded-[5px] px-2 py-1.5 text-left text-[var(--text-primary)] hover:bg-[var(--bg-hover)]"
            onClick={() => onRestoreGrouping(primary)}
          >
            Restore auto-grouping
          </button>
        )}
        {isManual &&
          group.members.map((m) => (
            <button
              key={`unlink:${m.machineId}\0${m.projectPath}`}
              type="button"
              className="flex w-full items-center rounded-[5px] px-2 py-1.5 text-left text-[var(--text-primary)] hover:bg-[var(--bg-hover)]"
              onClick={() => onUnlink(m)}
            >
              Unlink {m.machineLabel}
            </button>
          ))}
      </PopoverContent>
    </Popover>
  )
}
