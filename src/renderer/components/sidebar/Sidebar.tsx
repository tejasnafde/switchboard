import { useState, useCallback, useEffect, useRef, useMemo } from 'react'
import { ChatTitleText } from '../chat/ChatTitleText'
import { DndContext, type DragEndEvent, PointerSensor, useSensor, useSensors } from '@dnd-kit/core'
import { SortableContext, useSortable, verticalListSortingStrategy, arrayMove } from '@dnd-kit/sortable'
import { CSS } from '@dnd-kit/utilities'
import { showArchiveRefusal } from '../hub/hub-actions'
import { restrictToVerticalAxis } from '@dnd-kit/modifiers'
import { openLocalPath, showInFolderLabel } from '../../services/chat-file-link'
import { useAgentStore } from '../../stores/agent-store'
import { holdsWholeHistory } from '../../services/history-window'
import { hasUnreconciledHistory } from '../../services/history-loader'
import { sidebarPrefetchProps } from '../../services/chat-prefetch'
import { coalescedRefresh } from '../../services/coalesced-refresh'
import { useMachineStore } from '../../stores/machine-store'
import { useBookmarkStore } from '../../stores/bookmark-store'
import { snoozePresets } from '../../stores/snooze-presets-store'
import { useLayoutStore } from '../../stores/layout-store'
import { useProjectSettingsStore } from '../../stores/project-settings-store'
import { onSessionRename, emitSessionRename, onSessionCreated, onSessionActivity } from '../../services/session-events'
import { bumpSessionActivity, patchSession, updateSessionsInTrees, type LocalTrees } from './session-activity'
import { InboxNotice } from './InboxNotice'
import { endTerminals } from '../../hooks/useTerminalLifecycle'
import {
  applySettledEvent,
  applySnoozedEvent,
  machineSupportsSnooze,
  onSettledChange,
  onSnoozeChange,
  settleChat,
  showInboxNotice,
  snoozeChat,
  titleMachineMismatch,
  wakeChat,
  type SnoozeChoice,
} from '../../services/chat-inbox'
import { useSnoozeStore } from '../../stores/snooze-store'
import { CHAT_SNOOZE_CAPABILITY, CHAT_SNOOZE_ENABLED, resolvePresets, wakeLabel } from '@shared/chat-snooze'
import { linkedSnoozePr } from './snooze-pr'
import type { SnoozePrChoice } from './SnoozeMenu'
import { openCustomSnooze } from './SnoozeCustomDialog'
import { focusRecentRow } from './recent-row-focus'
import { COMPOSER_SELECTOR } from '../ui/focus-return'
import type { RecentSessionItem } from './recent-sessions'
import { serializeConversationToMarkdown, suggestedExportFilename } from '../../services/export-markdown'
import { SidebarFilter } from './SidebarFilter'
import { MachineFilterChip, useSidebarMachineFilter } from './MachineFilterChip'
import { machineShown } from './machine-filter'
import { decideDragOutcome } from './drag-logic'
import { WorkspaceManager } from './WorkspaceManager'
import { PromptModal } from './PromptModal'
import { MachineLayer } from './MachineLayer'
import { ProjectAnchorView } from './ProjectAnchorView'
import { SETTINGS_CHANGED_ELSEWHERE } from '../../services/settings-file-sync'
import { hostCan } from '../../services/host-capabilities'
import { AddMachineModal } from './AddMachineModal'
import { ProjectFavicon } from './ProjectFavicon'
import { NativeSessionImportModal } from './NativeSessionImportModal'
import { RelativeTimeLabel } from './RelativeTimeLabel'
import {
  groupProjectsByWorkspace,
  applySidebarFilter,
  colorTokenForWorkspace,
  type WorkspaceGroup,
} from './sidebar-helpers'
import type { Workspace } from '@shared/types'
import { shortcutLabel } from '@shared/shortcuts'
import { openUsage } from '../usage/open-usage'
import { nestHubChildren } from '@shared/hub'
import { ChildStateDot, ChildStateWord, HubViewMount } from '../hub/SidebarChildState'
import { moveProjectToWorkspace, projectOrganizationItems, reorderWorkspacesById } from '@shared/workspace-organization'
import { createRendererLogger } from '../../logger'

const log = createRendererLogger('sidebar')
import type { Machine } from '@shared/machines'
import { UnreadBadge, GroupUnreadBadge } from './UnreadBadge'
import { RecentSessionsSection } from './RecentSessionsSection'
import { deriveRecentSessions, recentLiveSignal, recentSessionStatus, type RecentLiveSession } from './recent-sessions'
import { countLabel, localMachineSummary, recentGroupKey } from './recent-groups'
import {
  DEFAULT_RECENT_SESSION_LIMIT,
  RECENT_SESSION_LIMIT_CHANGED,
  RECENT_SESSION_LIMIT_SETTING,
  fillRecentLimit,
  projectsSectionOpen,
  parseRecentSessionLimit,
  type RecentSessionLimit,
} from './recent-session-limit'

import type { Project, SessionSummary, Bookmark, ChatMessage } from '@shared/types'
import { SessionAgentMark } from './SessionAgentMark'
import { confirm } from '../ui/confirm'
import { historyScanSummary, type PrHistoryScanResult } from '@shared/pull-request-links'
import { useRenderCount } from '../../services/render-counter'
import { OpenOnMachineDialog, type OpenOnMachineTarget } from './OpenOnMachineDialog'
import { MoveChatDialog, type MoveChatTarget } from '../chat/MoveChatDialog'
import { CHAT_MOVE_CHANGED_EVENT } from '../chat/MovedChatBanner'
import { CHAT_MOVE_CAPABILITY } from '@shared/chat-move'
import {
  useChatMoveEnabled,
  useMovedChatVisibility,
  useVisibleMachineProjects,
  withoutMovedRows,
} from '../../services/chat-move'

interface SidebarProps {
  onSessionSelect?: (session: SessionSummary, projectPath: string, machineId?: string) => void
  onNewChat?: (projectPath: string, machineId?: string) => void
  /** True while a New Chat create is in flight for that project + machine. */
  /** Opens the new-chat project picker (cmd+shift+O). */
  onPickNewChat?: () => void
}

// ── Sortable project wrapper ─────────────────────────────────────

function SortableProject({
  id,
  children,
}: {
  id: string
  children: (props: { isDragging: boolean; dragHandleProps: Record<string, unknown> }) => React.ReactNode
}) {
  const { attributes, listeners, setNodeRef, transform, transition, isDragging } = useSortable({ id })

  return (
    <div
      ref={setNodeRef}
      style={{
        transform: CSS.Translate.toString(transform),
        transition,
        opacity: isDragging ? 0.7 : 1,
        position: 'relative',
        zIndex: isDragging ? 10 : undefined,
      }}
    >
      {children({ isDragging, dragHandleProps: { ...attributes, ...listeners } })}
    </div>
  )
}

// ── Main Sidebar ─────────────────────────────────────────────────

export function Sidebar({ onSessionSelect, onNewChat, onPickNewChat }: SidebarProps) {
  useRenderCount('Sidebar')
  // `hidden` is the triage project: no tree row, but its chats show in Recents.
  const [localTrees, setLocalTrees] = useState<LocalTrees>({ projects: [], hidden: [] })
  const projects = localTrees.projects
  const hiddenProjects = localTrees.hidden
  /** Change the saved projects (order, workspace, add or remove a project). */
  const setProjects = useCallback((update: Project[] | ((prev: Project[]) => Project[])) => {
    setLocalTrees((trees) => {
      const next = typeof update === 'function' ? update(trees.projects) : update
      return next === trees.projects ? trees : { ...trees, projects: next }
    })
  }, [])
  /** Change a chat wherever it is listed, the hidden triage project included. */
  const updateSessions = useCallback((update: (prev: Project[]) => Project[]) => {
    setLocalTrees((trees) => updateSessionsInTrees(trees, update))
  }, [])
  /** Parents whose children the user folded away. */
  const [foldedHubs, setFoldedHubs] = useState<ReadonlySet<string>>(new Set())
  const [workspaces, setWorkspaces] = useState<Workspace[]>([])
  const [scanning, setScanning] = useState<string | null>(null)
  const [importProject, setImportProject] = useState<Project | null>(null)
  const [importCandidates, setImportCandidates] = useState<SessionSummary[]>([])
  const [importingId, setImportingId] = useState<string | null>(null)
  const [importError, setImportError] = useState<string | null>(null)
  const [editingId, setEditingId] = useState<string | null>(null)
  const [renamingProjectPath, setRenamingProjectPath] = useState<string | null>(null)
  // Remote session rename uses a modal (MachineLayer rows have no inline-edit anchor).
  const [remoteRename, setRemoteRename] = useState<{ machineId: string; session: SessionSummary } | null>(null)
  const [editValue, setEditValue] = useState('')
  const [filterQuery, setFilterQuery] = useState('')
  const [managerOpen, setManagerOpen] = useState(false)
  const [managerStartsCreating, setManagerStartsCreating] = useState(false)
  const [managerWorkspaceId, setManagerWorkspaceId] = useState<string | null | undefined>(undefined)
  const [createMenuOpen, setCreateMenuOpen] = useState(false)
  const [addMachineOpen, setAddMachineOpen] = useState(false)
  const [editMachine, setEditMachine] = useState<Machine | null>(null)
  const [projectAnchorOn, setProjectAnchorOn] = useState(false)
  const [sidebarView, setSidebarView] = useState<'threads' | 'saved'>('threads')
  const editRef = useRef<HTMLInputElement>(null)
  const createTriggerRef = useRef<HTMLButtonElement>(null)
  const activeSessionId = useLayoutStore((s) => s.primarySessionId)
  const displayedSessionIds = [activeSessionId]
  // Without chats hidden because they moved to another machine.
  const machineProjects = useVisibleMachineProjects()
  const machineSnapshots = useMachineStore((s) => s.snapshots)
  const hasRemoteProjects = useMemo(
    () =>
      Object.values(machineProjects).some((list) => list.length > 0) ||
      Object.values(machineSnapshots).some((snap) => (snap?.projects?.length ?? 0) > 0),
    [machineProjects, machineSnapshots],
  )
  const [recentLimit, setRecentLimit] = useState<RecentSessionLimit>(DEFAULT_RECENT_SESSION_LIMIT)
  const [recentLiveSessions, setRecentLiveSessions] = useState<RecentLiveSession[]>(() =>
    useAgentStore.getState().sessions.map(({ id, machineId, status, messages, unreadCount, pendingRequests }) => ({
      id,
      machineId,
      status,
      messages,
      unreadCount,
      pendingRequests,
    })),
  )
  const recentSignalRef = useRef('')

  // Agent sessions change identity on every streamed token. Subscribe outside
  // React and update the sidebar only when recents-relevant state changes, so
  // a streaming answer never re-renders the whole machine/workspace tree.
  useEffect(
    () =>
      useAgentStore.subscribe((state) => {
        const next = state.sessions.map(({ id, machineId, status, messages, unreadCount, pendingRequests, limit }) => ({
          id,
          machineId,
          status,
          messages,
          unreadCount,
          pendingRequests,
          limit,
        }))
        const signal = recentLiveSignal(next)
        if (signal === recentSignalRef.current) return
        recentSignalRef.current = signal
        setRecentLiveSessions(next)
      }),
    [],
  )

  useEffect(() => {
    void window.api.settings.get(RECENT_SESSION_LIMIT_SETTING).then((value) => {
      setRecentLimit(parseRecentSessionLimit(value))
    })
    const onChanged = (event: Event) => {
      setRecentLimit((event as CustomEvent<RecentSessionLimit>).detail)
    }
    window.addEventListener(RECENT_SESSION_LIMIT_CHANGED, onChanged)
    return () => window.removeEventListener(RECENT_SESSION_LIMIT_CHANGED, onChanged)
  }, [])

  useEffect(() => {
    let live = true
    const readFlag = () =>
      window.api.settings
        .labsState()
        .then((states) => {
          if (live) setProjectAnchorOn(states.some((s) => s.id === 'multi_device_projects' && s.on))
        })
        .catch((err) => log.warn('reading labs state failed', err))
    void readFlag()
    const onLabsChanged = (event: Event) => {
      const detail = (event as CustomEvent<{ id?: string; on?: boolean }>).detail
      if (detail?.id === 'multi_device_projects' && typeof detail.on === 'boolean') {
        setProjectAnchorOn(detail.on)
      } else {
        void readFlag()
      }
    }
    window.addEventListener('sb:labs-changed', onLabsChanged)
    window.addEventListener(SETTINGS_CHANGED_ELSEWHERE, readFlag)
    return () => {
      live = false
      window.removeEventListener('sb:labs-changed', onLabsChanged)
      window.removeEventListener(SETTINGS_CHANGED_ELSEWHERE, readFlag)
    }
  }, [])

  // Persisted collapse state - single source of truth lives in layout-store
  // so it survives reload (and the SidebarFilter's auto-expand only touches
  // the local view, never the persisted truth).
  const collapsedProjects = useLayoutStore((s) => s.sidebarCollapsedProjects)
  const collapsedWorkspaces = useLayoutStore((s) => s.sidebarCollapsedWorkspaces)
  const toggleSidebarProject = useLayoutStore((s) => s.toggleSidebarProject)
  const toggleSidebarWorkspace = useLayoutStore((s) => s.toggleSidebarWorkspace)
  const setSidebarCollapsedProjects = useLayoutStore((s) => s.setSidebarCollapsedProjects)
  const expandSidebarProject = useLayoutStore((s) => s.expandSidebarProject)
  const expandSidebarWorkspace = useLayoutStore((s) => s.expandSidebarWorkspace)
  const bookmarks = useBookmarkStore((s) => s.bookmarks)
  const removeBookmark = useBookmarkStore((s) => s.remove)

  // Right-click context menus (sessions and workspaces share the same menu shell).
  const [contextMenu, setContextMenu] = useState<{
    x: number
    y: number
    sessionId: string
    projectPath: string
    session: SessionSummary
  } | null>(null)
  const [openOnMachine, setOpenOnMachine] = useState<OpenOnMachineTarget | null>(null)
  const [moveChat, setMoveChat] = useState<MoveChatTarget | null>(null)
  const localMoveOn = useChatMoveEnabled('local')
  const showInFolder = showInFolderLabel()
  const [projectMenu, setProjectMenu] = useState<{
    x: number
    y: number
    project: Project
  } | null>(null)
  const [workspaceMenu, setWorkspaceMenu] = useState<{
    x: number
    y: number
    workspace: Workspace
  } | null>(null)
  // Remote (MachineLayer) session rows - actions route to the machine and
  // mutate the snapshot, not `projects`.
  const [remoteMenu, setRemoteMenu] = useState<{
    x: number
    y: number
    machineId: string
    projectPath: string
    session: SessionSummary
  } | null>(null)
  // One chat menu at a time: both read the same linked PR for Snooze.
  const openLocalMenu = (menu: NonNullable<typeof contextMenu>) => {
    setRemoteMenu(null)
    setContextMenu(menu)
  }
  const openRemoteMenu = (menu: NonNullable<typeof remoteMenu>) => {
    setContextMenu(null)
    setRemoteMenu(menu)
  }
  const [mergePickerFor, setMergePickerFor] = useState<{
    sessionId: string
    projectPath: string
    session: SessionSummary
  } | null>(null)

  const sensors = useSensors(useSensor(PointerSensor, { activationConstraint: { distance: 5 } }))

  useEffect(() => {
    if (!createMenuOpen) return
    const close = (event: MouseEvent) => {
      const target = event.target
      if (!(target instanceof Element) || !target.closest('.sidebar-create-wrap')) setCreateMenuOpen(false)
    }
    const closeOnEscape = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        setCreateMenuOpen(false)
        createTriggerRef.current?.focus()
      }
    }
    document.addEventListener('mousedown', close)
    document.addEventListener('keydown', closeOnEscape)
    return () => {
      document.removeEventListener('mousedown', close)
      document.removeEventListener('keydown', closeOnEscape)
    }
  }, [createMenuOpen])

  useEffect(() => {
    if (!createMenuOpen) return
    requestAnimationFrame(() => {
      document.querySelector<HTMLButtonElement>('.sidebar-create-menu [role="menuitem"]')?.focus()
    })
  }, [createMenuOpen])

  const refreshWorkspaces = useCallback(() => {
    window.api.app.workspaces
      .list()
      .then((list) => setWorkspaces(list ?? []))
      .catch((err) => {
        log.warn('workspaces.list failed', err)
      })
  }, [])

  const loadProjects = useCallback(
    async (firstRun = false): Promise<void> => {
      const all: Project[] = await window.api.app.getProjects({ includeHidden: true })
      const saved = all.filter((p) => !p.hidden)
      if (firstRun && useLayoutStore.getState().sidebarCollapsedProjects.length === 0) {
        setSidebarCollapsedProjects(saved.map((p) => p.path))
      }
      setLocalTrees({ projects: saved, hidden: all.filter((p) => p.hidden) })
      void useProjectSettingsStore.getState().load(saved.map((p) => p.path))
    },
    [setSidebarCollapsedProjects],
  )

  useEffect(() => {
    refreshWorkspaces()
    void loadProjects(true)
  }, [refreshWorkspaces, loadProjects])

  const handleAddProject = useCallback(async () => {
    const project = await window.api.app.openFolder()
    if (!project) return
    setProjects((prev) => {
      if (prev.find((p) => p.path === project.path)) return prev
      return [...prev, project]
    })
    // The new project would otherwise land inside the folded This Mac row.
    const layout = useLayoutStore.getState()
    if (!layout.sidebarLocalTreeExpanded) layout.toggleSidebarLocalTree()
    // The landing screen lists projects too.
    window.dispatchEvent(new CustomEvent('sidebar-refresh'))
  }, [])

  const handleScan = useCallback(
    async (projectPath: string) => {
      setScanning(projectPath)
      try {
        const sessions = await window.api.app.scanSessions(projectPath)
        const project = projects.find((item) => item.path === projectPath)
        if (project) setImportProject(project)
        setImportCandidates(sessions)
        setImportError(null)
      } finally {
        setScanning(null)
      }
    },
    [projects],
  )

  const handleImportNative = useCallback(
    async (session: SessionSummary) => {
      if (
        !importProject ||
        (session.source !== 'claude-code' && session.source !== 'codex' && session.source !== 'cursor')
      )
        return
      setImportingId(session.id)
      setImportError(null)
      try {
        const result = await window.api.app.importSession(importProject.path, session.id, session.source)
        if (!result?.ok) {
          setImportError(result?.error ?? 'Import failed')
          return
        }
        await loadProjects()
        setImportCandidates((current) => current.filter((item) => item.id !== session.id))
      } catch (error) {
        setImportError(error instanceof Error ? error.message : 'Import failed')
      } finally {
        setImportingId(null)
      }
    },
    [importProject, loadProjects],
  )

  const toggleCollapse = useCallback(
    (path: string) => {
      toggleSidebarProject(path)
    },
    [toggleSidebarProject],
  )

  const startRename = useCallback((session: SessionSummary) => {
    setRenamingProjectPath(null)
    setEditingId(session.id)
    setEditValue(session.title)
    setTimeout(() => editRef.current?.select(), 0)
  }, [])

  const cancelRename = useCallback(() => {
    setEditingId(null)
  }, [])

  const commitRename = useCallback(
    (projectPath: string, sessionId: string) => {
      const newTitle = editValue.trim()
      if (!newTitle) {
        setEditingId(null)
        return
      }
      updateSessions((prev) =>
        prev.map((p) => {
          if (p.path !== projectPath) return p
          return {
            ...p,
            sessions: p.sessions.map((s) => (s.id === sessionId ? { ...s, title: newTitle } : s)),
          }
        }),
      )
      window.api.app.renameConversation(sessionId, newTitle).catch((err) => {
        log.warn(`renameConversation failed for ${sessionId} - optimistic title may not persist`, err)
      })
      emitSessionRename(sessionId, newTitle)
      setEditingId(null)
    },
    [editValue],
  )

  // Listen for renames from other places (ChatPanel) and update local projects state
  useEffect(() => {
    return onSessionRename((sid, title) => {
      updateSessions((prev) =>
        prev.map((p) => ({
          ...p,
          sessions: p.sessions.map((s) => (s.id === sid ? { ...s, title } : s)),
        })),
      )
    })
  }, [])

  // Live activity: a sent message bumps its chat to the top with "now"
  // without waiting for a reload (the DB updated_at is already maintained).
  useEffect(() => {
    return onSessionActivity((sid, ts) => {
      updateSessions((prev) => bumpSessionActivity(prev, sid, ts))
      useMachineStore.getState().patchSnapshotSession(sid, { startedAt: ts, settledAt: null })
    })
  }, [])

  // Settle, its undo and a merged PR's settle, from this window or any client.
  useEffect(() => {
    const offLocal = onSettledChange((id, settledAt) => {
      updateSessions((prev) => patchSession(prev, id, { settledAt }))
      useMachineStore.getState().patchSnapshotSession(id, { settledAt })
    })
    const offBackend = window.api.app.onConversationSettled(applySettledEvent)
    const offSnoozeLocal = onSnoozeChange((id, fields) => {
      updateSessions((prev) => patchSession(prev, id, fields))
      useMachineStore.getState().patchSnapshotSession(id, fields)
    })
    const offSnoozeBackend = window.api.app.onConversationSnoozed(applySnoozedEvent)
    // A rename on any client, and a model-written title landing. Unlike the
    // title an accepted turn reports, this says what the chat is called now.
    const offTitled = window.api.app.onConversationTitled((event) => {
      // Two machines can hold a chat of the same id; only the one that owns
      // this chat may rename it here.
      if (titleMachineMismatch(event.machineId, event.conversationId)) return
      const fields = { title: event.title, titlePending: event.pending }
      updateSessions((prev) => patchSession(prev, event.conversationId, fields))
      useMachineStore.getState().patchSnapshotSession(event.conversationId, fields)
      useAgentStore.getState().setTitle(event.conversationId, event.title, event.pending)
    })
    return () => {
      offLocal()
      offBackend()
      offSnoozeLocal()
      offSnoozeBackend()
      offTitled()
    }
  }, [])

  // Refresh project list from disk (e.g., after unarchive)
  useEffect(() => {
    const reload = (reason: string) =>
      loadProjects().catch((err) => {
        log.warn(`loadProjects failed on ${reason}`, err)
      })
    const handler = () => void reload('sidebar-refresh event')
    window.addEventListener('sidebar-refresh', handler)
    // onSessionCreated is renderer-local, so another client's chat needs this.
    // Every turn end sends conversations-changed, so a burst of them (several
    // agents finishing together) is one full project read, not one each.
    const changed = coalescedRefresh(() => reload('conversations-changed'))
    const off = window.api.app.onConversationsChanged(() => changed.request())
    return () => {
      window.removeEventListener('sidebar-refresh', handler)
      off()
      changed.cancel()
    }
  }, [loadProjects])

  // Listen for newly-created sessions from ChatPanel (e.g. "+ New Chat")
  useEffect(() => {
    return onSessionCreated((newSession) => {
      updateSessions((prev) =>
        prev.map((p) => {
          if (p.path !== newSession.projectPath) return p
          // Skip if already present
          if (p.sessions.find((s) => s.id === newSession.id)) return p
          return {
            ...p,
            sessions: [
              {
                id: newSession.id,
                source: newSession.source,
                agentType: newSession.agentType ?? null,
                title: newSession.title,
                startedAt: newSession.startedAt,
                messageCount: 0,
                filePath: '',
              },
              ...p.sessions,
            ],
          }
        }),
      )
      // Auto-expand the project so the user sees the new chat
      expandSidebarProject(newSession.projectPath)
    })
  }, [expandSidebarProject])

  const handleExport = useCallback(async (session: SessionSummary, projectPath: string) => {
    // Use the most up-to-date messages from agent-store if the session is
    // already loaded. Otherwise, load from disk first so exports of
    // never-opened sessions still work.
    const stored = useAgentStore.getState().sessions.find((s) => s.id === session.id)
    // A windowed or still-reconciling chat holds only its newest rows and image references.
    let messages =
      stored && !hasUnreconciledHistory(stored.id) && holdsWholeHistory(stored) ? stored.messages : undefined
    if (!messages || messages.length === 0) {
      try {
        if (session.filePath) {
          const source = session.source === 'codex' ? 'codex' : 'claude-code'
          messages = await window.api.app.loadSession(session.filePath, session.id, source)
        } else {
          // No filePath means a db-only row, which is what every worktree-run
          // chat is. Exporting those wrote an empty file with the transcript
          // sitting on disk unread; loadSessionById finds it by session id.
          const resp = (await window.api.app.loadSessionById(session.id)) as { messages?: ChatMessage[] } | null
          messages = resp?.messages ?? []
        }
      } catch (err) {
        log.warn(`failed to load messages for export of ${session.id} - exporting whatever we have`, err)
      }
    }
    const content = serializeConversationToMarkdown({
      title: session.title ?? 'Conversation',
      projectPath,
      startedAt: session.startedAt,
      messages: messages ?? [],
      agentType: session.source === 'codex' ? 'codex' : 'claude-code',
    })
    await window.api.app.exportMarkdown({
      suggestedFilename: suggestedExportFilename(session.title ?? 'conversation'),
      content,
    })
  }, [])

  const handleFindLinkedPrs = useCallback(async (session: SessionSummary) => {
    let result: PrHistoryScanResult
    try {
      result = await window.api.pullRequests.scanHistory(session.id)
    } catch (err) {
      log.warn(`scanning ${session.id} for pull requests failed`, err)
      result = { ok: false, message: 'Could not scan this chat; see the log.' }
    }
    await confirm({ ...historyScanSummary(result), notice: true })
  }, [])

  const handleMerge = useCallback(
    async (fragment: { sessionId: string; projectPath: string; session: SessionSummary }, rootThreadId: string) => {
      try {
        await window.api.app.attachToThread(fragment.sessionId, rootThreadId)
        // Optimistic UI: remove the fragment from its project list in the sidebar
        updateSessions((prev) =>
          prev.map((p) =>
            p.path !== fragment.projectPath
              ? p
              : { ...p, sessions: p.sessions.filter((s) => s.id !== fragment.sessionId) },
          ),
        )
      } catch (err) {
        log.warn(
          `attachToThread(${fragment.sessionId}, ${rootThreadId}) failed - next getProjects refresh will correct state`,
          err,
        )
      }
    },
    [],
  )

  const handleArchive = useCallback((projectPath: string, session: SessionSummary) => {
    // Optimistically remove from sidebar
    updateSessions((prev) =>
      prev.map((p) => (p.path !== projectPath ? p : { ...p, sessions: p.sessions.filter((s) => s.id !== session.id) })),
    )
    const archived = window.api.app.archiveConversation(session.id, projectPath, session.title)
    archived
      .then(() => endTerminals(session.id))
      .catch((err) => {
        showArchiveRefusal(err)
        // Rollback on error
        updateSessions((prev) =>
          prev.map((p) =>
            p.path !== projectPath
              ? p
              : { ...p, sessions: [...p.sessions, session].sort((a, b) => b.startedAt - a.startedAt) },
          ),
        )
      })
  }, [])

  // Remote-session menu actions bind the session id to its machine first -
  // an unbound id silently routes local.
  /** Ask a model for this chat's title again. The title itself lands as a broadcast. */
  const regenerateTitle = useCallback(async (sessionId: string, machineId?: string) => {
    // A remote chat's call is routed to its own machine, as its export is.
    if (machineId && machineId !== 'local') window.api.routing.bind(sessionId, machineId)
    try {
      const result = await window.api.app.regenerateConversationTitle(sessionId)
      if (!result.ok && result.reason) showInboxNotice(result.reason)
    } catch (err) {
      log.warn(`asking for the title of ${sessionId} again failed`, err)
      showInboxNotice('That machine could not be reached.')
    }
  }, [])

  const commitRemoteRename = useCallback((menu: { machineId: string; session: SessionSummary }, title: string) => {
    if (title === menu.session.title) return
    window.api.routing.bind(menu.session.id, menu.machineId)
    window.api.app.renameConversation(menu.session.id, title).catch((err) => {
      // best-effort - next sync restores the real title
      log.warn(`remote renameConversation failed for ${menu.session.id}`, err)
    })
    emitSessionRename(menu.session.id, title)
  }, [])

  const handleRemoteExport = useCallback(
    async (menu: { machineId: string; projectPath: string; session: SessionSummary }) => {
      const stored = useAgentStore.getState().sessions.find((s) => s.id === menu.session.id)
      let messages =
        stored && !hasUnreconciledHistory(stored.id) && holdsWholeHistory(stored) ? stored.messages : undefined
      if (!messages || messages.length === 0) {
        try {
          // Remote rows carry no filePath - load by id, routed to the machine.
          window.api.routing.bind(menu.session.id, menu.machineId)
          const resp = (await window.api.app.loadSessionById(menu.session.id)) as { messages?: ChatMessage[] }
          messages = resp?.messages
        } catch (err) {
          log.warn(`failed to load remote messages for export of ${menu.session.id} - exporting whatever we have`, err)
        }
      }
      const content = serializeConversationToMarkdown({
        title: menu.session.title ?? 'Conversation',
        projectPath: menu.projectPath,
        startedAt: menu.session.startedAt,
        messages: messages ?? [],
        agentType: menu.session.source === 'codex' ? 'codex' : 'claude-code',
      })
      await window.api.app.exportMarkdown({
        suggestedFilename: suggestedExportFilename(menu.session.title ?? 'conversation'),
        content,
      })
    },
    [],
  )

  const handleRemoteArchive = useCallback(
    (menu: { machineId: string; projectPath: string; session: SessionSummary }) => {
      window.api.routing.bind(menu.session.id, menu.machineId)
      // Optimistic: drop from the snapshot; roll back if the routed archive fails.
      useMachineStore.getState().removeSnapshotSession(menu.machineId, menu.session.id)
      const archived = window.api.app.archiveConversation(menu.session.id, menu.projectPath, menu.session.title)
      archived
        .then(() => endTerminals(menu.session.id))
        .catch(() => {
          useMachineStore.getState().addSnapshotSession(menu.machineId, menu.projectPath, {
            id: menu.session.id,
            title: menu.session.title,
            agentType: menu.session.agentType ?? null,
          })
        })
    },
    [],
  )

  const handleAssignWorkspace = useCallback(
    (projectPath: string, workspaceId: string | null) => {
      setProjects((prev) => {
        const next = moveProjectToWorkspace(prev, projectPath, workspaceId)
        void window.api.app.organizeProjects(projectOrganizationItems(next)).catch(() => {
          void loadProjects()
        })
        return next
      })
    },
    [loadProjects],
  )

  // Inline edit, not window.prompt - Electron renderers don't implement
  // prompt() (returns null), so the prompt version silently did nothing.
  const handleRenameProject = useCallback((project: { path: string; name: string }) => {
    setEditingId(null)
    setRenamingProjectPath(project.path)
    setEditValue(project.name)
    setTimeout(() => editRef.current?.select(), 0)
  }, [])

  const commitProjectRename = useCallback(
    (projectPath: string) => {
      const name = editValue.trim()
      setRenamingProjectPath(null)
      if (!name) return
      setProjects((prev) => prev.map((p) => (p.path === projectPath ? { ...p, name } : p)))
      window.api.app.renameProject(projectPath, name).catch((err) => {
        // optimistic - next refresh will correct
        log.warn(`renameProject failed for ${projectPath}`, err)
      })
    },
    [editValue],
  )

  const handleRemoveProject = useCallback(async (project: { path: string; name: string }) => {
    if (
      !(await confirm({
        title: `Remove "${project.name}"?`,
        body: 'This also deletes its conversations from Switchboard (the folder on disk is untouched).',
        confirmLabel: 'Remove',
        destructive: true,
      }))
    )
      return
    setProjects((prev) => prev.filter((p) => p.path !== project.path))
    // Tear down any open sessions rooted in this project before the cascade
    // delete lands - otherwise activeSessionId points at a conversation row
    // that no longer exists and the next turn writes against a dead FK parent.
    const { sessions, removeSession } = useAgentStore.getState()
    for (const s of sessions.filter((s) => s.projectPath === project.path)) removeSession(s.id)
    try {
      await window.api.app.removeProject(project.path)
    } catch (err) {
      log.warn(`removeProject failed for ${project.path} - next refresh will restore if it failed`, err)
    }
  }, [])

  const handleCreateWorkspaceFromProject = useCallback(
    async (projectPath: string) => {
      // Default the workspace name to the project's folder name (no window.prompt
      // - Electron no-ops it). Rename later via Manage workspaces.
      const name = projectPath.split('/').filter(Boolean).pop() || 'New workspace'
      try {
        const w = await window.api.app.workspaces.create({ name })
        setWorkspaces((prev) => [...prev, w])
        await handleAssignWorkspace(projectPath, w.id)
      } catch (err) {
        log.warn(`failed to create workspace from project ${projectPath}`, err)
      }
    },
    [handleAssignWorkspace],
  )

  // Drives both same- and cross-workspace drops off the *rendered* flat
  // order (what SortableContext.items sees), not the raw `projects` array
  // - dnd-kit's drag indices are relative to that. Cross-workspace drops
  // also flip the dragged item's workspaceId so it lands in the target
  // bucket at the visual drop slot.
  const handleDragEnd = useCallback(
    (event: DragEndEvent) => {
      const { active, over } = event
      if (!over) return
      const renderedOrder = groupProjectsByWorkspace(projects, workspaces).flatMap((g) => g.projects.map((p) => p.path))
      const outcome = decideDragOutcome(projects, renderedOrder, String(active.id), String(over.id))
      if (outcome.type === 'noop') return

      const newRenderedOrder = arrayMove(renderedOrder, outcome.oldIndex, outcome.newIndex)

      setProjects((prev) => {
        const byPath = new Map(prev.map((p) => [p.path, p]))
        const reordered = newRenderedOrder
          .map((path) => byPath.get(path))
          .filter((project): project is Project => project !== undefined)
          .map((p) =>
            outcome.type === 'reassign' && p.path === outcome.projectPath
              ? { ...p, workspaceId: outcome.targetWorkspaceId }
              : p,
          )
        void window.api.app.organizeProjects(projectOrganizationItems(reordered)).catch(() => {
          void loadProjects()
        })
        return reordered
      })
    },
    [loadProjects, projects, workspaces],
  )

  // Compute the workspace-grouped tree, then apply the (debounced) filter.
  // The filter expansion sets are merged with the persisted collapse sets:
  // when filtering, matching ancestors auto-expand without clobbering the
  // user's saved collapse state - clearing the filter restores it.
  const moveVerdict = useMovedChatVisibility(projects)
  const shownProjects = useMemo(() => withoutMovedRows(projects, 'local', moveVerdict.hidden), [projects, moveVerdict])
  const groups: WorkspaceGroup[] = useMemo(
    () => groupProjectsByWorkspace(shownProjects, workspaces),
    [shownProjects, workspaces],
  )
  const filtered = useMemo(() => applySidebarFilter(filterQuery, groups), [filterQuery, groups])
  const recentSessions = useMemo(
    () =>
      deriveRecentSessions({
        localProjects: [...shownProjects, ...hiddenProjects],
        remoteProjects: machineProjects,
        liveSessions: recentLiveSessions,
      }),
    [shownProjects, hiddenProjects, machineProjects, recentLiveSessions],
  )
  const machineFilter = useSidebarMachineFilter()
  const shownRecentSessions = useMemo(
    () => recentSessions.filter((item) => machineShown(machineFilter, item.machineId)),
    [recentSessions, machineFilter],
  )
  // The composer line and the palette read each chat's snooze from this store.
  useEffect(() => {
    useSnoozeStore
      .getState()
      .seed(
        [projects, hiddenProjects, ...Object.values(machineProjects)].flatMap((tree) =>
          tree.flatMap((p) => p.sessions),
        ),
      )
  }, [projects, hiddenProjects, machineProjects])
  const snoozedCollapsed = useLayoutStore((s) => s.sidebarSnoozedCollapsed)
  const setSnoozedCollapsed = useLayoutStore((s) => s.setSidebarSnoozedCollapsed)
  const recentSnooze = useMemo(
    () =>
      CHAT_SNOOZE_ENABLED
        ? {
            available: (item: RecentSessionItem) => machineSupportsSnooze(item.machineId, CHAT_SNOOZE_CAPABILITY),
            onSnooze: (item: RecentSessionItem, choice: SnoozeChoice) =>
              snoozeChat({ id: item.session.id, title: item.session.title, machineId: item.machineId }, choice, 'row'),
            onWake: (item: RecentSessionItem) =>
              void wakeChat({ id: item.session.id, title: item.session.title, machineId: item.machineId }),
            loadPr: (item: RecentSessionItem) => linkedSnoozePr(item.session.id, item.machineId),
            collapsed: snoozedCollapsed,
            onSetCollapsed: setSnoozedCollapsed,
          }
        : undefined,
    [snoozedCollapsed, setSnoozedCollapsed],
  )
  // A context menu's Snooze items keep the instants of the moment it opened.
  const menuShownAt = useMemo(() => new Date(), [contextMenu, remoteMenu])
  const [menuPr, setMenuPr] = useState<SnoozePrChoice | null>(null)
  useEffect(() => {
    setMenuPr(null)
    const target = contextMenu
      ? { id: contextMenu.session.id, machineId: 'local' }
      : remoteMenu
        ? { id: remoteMenu.session.id, machineId: remoteMenu.machineId }
        : null
    if (!target || !CHAT_SNOOZE_ENABLED || !machineSupportsSnooze(target.machineId, CHAT_SNOOZE_CAPABILITY)) return
    let live = true
    linkedSnoozePr(target.id, target.machineId).then(
      (pr) => {
        if (live) setMenuPr(pr)
      },
      (err: unknown) => log.warn('reading the linked PRs for the context menu failed', err),
    )
    return () => {
      live = false
    }
  }, [contextMenu, remoteMenu])
  /** The Snooze submenu of a chat's context menu, or none for a chat that cannot be snoozed now. */
  const snoozeMenuItem = (
    machineId: string,
    session: SessionSummary,
    shownAt: Date,
    pr: SnoozePrChoice | null,
    close: () => void,
  ): ContextMenuItem[] => {
    if (!CHAT_SNOOZE_ENABLED || !machineSupportsSnooze(machineId, CHAT_SNOOZE_CAPABILITY)) return []
    const target = { id: session.id, title: session.title, machineId }
    if (session.snoozedAt != null) {
      const wake = () => {
        close()
        void wakeChat(target)
      }
      return [{ label: 'Wake', onClick: wake }]
    }
    const item = recentSessions.find((r) => r.session.id === session.id && r.machineId === machineId)
    // Recents leaves out child chats; their live state decides for them.
    const live = item
      ? undefined
      : recentLiveSessions.find((s) => s.id === session.id && (s.machineId ?? 'local') === machineId)
    if (recentGroupKey(item ? item.status : recentSessionStatus(session, live)) === 'needs-you') return []
    const snooze = (choice: SnoozeChoice) => {
      close()
      void snoozeChat(target, choice, 'context_menu')
    }
    return [
      {
        label: 'Snooze',
        onClick: () => {},
        submenu: [
          ...resolvePresets(shownAt, snoozePresets(machineId)).map((option) => ({
            label: option.label,
            hint: wakeLabel(option.at, null, shownAt),
            onClick: () => snooze({ option }),
          })),
          ...(pr ? [{ label: `Until PR #${pr.number} changes`, onClick: () => snooze({ pr: pr.key }) }] : []),
          {
            label: 'Custom date and time...',
            onClick: () => {
              close()
              openCustomSnooze({
                onSnooze: (at) => void snoozeChat(target, { at }, 'context_menu'),
                // A chat in the workspace tree has no Recents row: the composer takes focus then.
                returnFocus: () => focusRecentRow(session.id, COMPOSER_SELECTOR),
              })
            },
          },
        ],
      },
    ]
  }
  const isFiltering = filterQuery.trim().length > 0
  const projectsCollapsed = useLayoutStore((s) => s.sidebarProjectsCollapsed)
  const toggleSidebarProjects = useLayoutStore((s) => s.toggleSidebarProjects)
  const projectsOpen = projectsSectionOpen(projectsCollapsed, isFiltering)
  const [anchorGroupCount, setAnchorGroupCount] = useState(0)
  const projectCount = projectAnchorOn ? anchorGroupCount : projects.length
  const [listHeight, setListHeight] = useState(0)
  const listObserver = useRef<ResizeObserver | null>(null)
  const listRef = useCallback((el: HTMLDivElement | null) => {
    listObserver.current?.disconnect()
    listObserver.current = null
    if (!el) return
    listObserver.current = new ResizeObserver(() => setListHeight(el.clientHeight))
    listObserver.current.observe(el)
  }, [])
  const isProjectCollapsed = (path: string) => {
    if (isFiltering && filtered.expandProjects.has(path)) return false
    return collapsedProjects.includes(path)
  }
  const isWorkspaceCollapsed = (id: string) => {
    if (isFiltering && filtered.expandWorkspaces.has(id)) return false
    return collapsedWorkspaces.includes(id)
  }
  const ungroupedKey = '__ungrouped__'

  const renderProject = (project: Project, isDragging: boolean, dragHandleProps: Record<string, unknown>) => {
    const isCollapsed = isProjectCollapsed(project.path)
    return (
      <div className="sidebar-project">
        <div
          className="sidebar-project-header"
          onContextMenu={(e) => {
            e.preventDefault()
            e.stopPropagation()
            setProjectMenu({ x: e.clientX, y: e.clientY, project })
          }}
        >
          <span
            {...dragHandleProps}
            className="sidebar-drag-handle sb-tr-quick"
            style={{
              cursor: 'grab',
              display: 'flex',
              alignItems: 'center',
              padding: '0 2px',
              color: 'var(--text-muted)',
              opacity: 0,
            }}
            title="Drag to reorder"
          >
            <svg width="8" height="12" viewBox="0 0 8 12" fill="currentColor">
              <circle cx="2" cy="2" r="1.2" />
              <circle cx="6" cy="2" r="1.2" />
              <circle cx="2" cy="6" r="1.2" />
              <circle cx="6" cy="6" r="1.2" />
              <circle cx="2" cy="10" r="1.2" />
              <circle cx="6" cy="10" r="1.2" />
            </svg>
          </span>
          {renamingProjectPath === project.path ? (
            <>
              <button
                type="button"
                className="sidebar-project-toggle sidebar-project-toggle-compact"
                onClick={() => !isDragging && toggleCollapse(project.path)}
                aria-label={`${isCollapsed ? 'Expand' : 'Collapse'} ${project.name}`}
                aria-expanded={!isCollapsed}
              >
                <span className="sidebar-chevron">{isCollapsed ? '▶' : '▼'}</span>
                <ProjectFavicon projectPath={project.path} />
              </button>
              <input
                ref={editRef}
                value={editValue}
                onChange={(e) => setEditValue(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') commitProjectRename(project.path)
                  if (e.key === 'Escape') setRenamingProjectPath(null)
                }}
                onBlur={() => commitProjectRename(project.path)}
                className="sidebar-rename-input"
              />
            </>
          ) : (
            <button
              type="button"
              className="sidebar-project-toggle"
              onClick={() => !isDragging && toggleCollapse(project.path)}
              aria-expanded={!isCollapsed}
            >
              <span className="sidebar-chevron">{isCollapsed ? '▶' : '▼'}</span>
              <ProjectFavicon projectPath={project.path} />
              <span className="sidebar-project-name">{project.name}</span>
              <GroupUnreadBadge sessionIds={project.sessions.map((s) => s.id)} expanded={!isCollapsed} />
              <span className="sidebar-project-count">{project.sessions.length || ''}</span>
            </button>
          )}
          <button
            type="button"
            className="sidebar-project-compose"
            onClick={(e) => {
              e.stopPropagation()
              onNewChat?.(project.path)
            }}
            title="New thread in this project"
          >
            <svg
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
          </button>
        </div>

        {!isCollapsed && (
          <div className="sidebar-threads">
            {project.sessions.length > 0 ? (
              nestHubChildren(project.sessions).flatMap(({ session: hubRow, children }) => {
                const childActive = children.some((c) => c.id === activeSessionId)
                const folded = !childActive && foldedHubs.has(hubRow.id)
                return [hubRow, ...(folded ? [] : children)].map((s) => {
                  const isActive = activeSessionId === s.id
                  const isChild = s !== hubRow
                  const isDisplayed = displayedSessionIds.includes(s.id)
                  return (
                    <div
                      key={s.id}
                      className={`sidebar-thread ${isActive ? 'sidebar-thread-active' : ''} ${isDisplayed ? 'sidebar-thread-displayed' : ''} ${isChild ? 'sidebar-thread-child' : children.length > 0 ? 'sidebar-thread-hub' : ''}`}
                      onContextMenu={(e) => {
                        e.preventDefault()
                        e.stopPropagation()
                        openLocalMenu({
                          x: e.clientX,
                          y: e.clientY,
                          sessionId: s.id,
                          projectPath: project.path,
                          session: s,
                        })
                      }}
                    >
                      {editingId === s.id ? (
                        <div className="sidebar-rename-row">
                          <input
                            ref={editRef}
                            value={editValue}
                            onChange={(e) => setEditValue(e.target.value)}
                            onKeyDown={(e) => {
                              if (e.key === 'Enter') commitRename(project.path, s.id)
                              if (e.key === 'Escape') cancelRename()
                            }}
                            onBlur={() => commitRename(project.path, s.id)}
                            onClick={(e) => e.stopPropagation()}
                            className="sidebar-rename-input"
                          />
                          <button
                            className="sidebar-rename-cancel"
                            onMouseDown={(e) => {
                              e.preventDefault()
                              cancelRename()
                            }}
                            title="Cancel (Esc)"
                          >
                            &times;
                          </button>
                        </div>
                      ) : (
                        <>
                          {!isChild && children.length > 0 && !folded && <HubViewMount parentId={s.id} />}
                          {!isChild && children.length > 0 && (
                            <button
                              type="button"
                              className="sidebar-hub-caret"
                              aria-expanded={!folded}
                              aria-label={folded ? 'Show child chats' : 'Hide child chats'}
                              onClick={(e) => {
                                e.stopPropagation()
                                setFoldedHubs((prev) => {
                                  const next = new Set(prev)
                                  if (!next.delete(s.id)) next.add(s.id)
                                  return next
                                })
                              }}
                            />
                          )}
                          <button
                            type="button"
                            className="sidebar-thread-main"
                            aria-current={isActive ? 'page' : undefined}
                            {...sidebarPrefetchProps(s, 'local')}
                            onClick={() => onSessionSelect?.(s, project.path)}
                          >
                            {isChild && <ChildStateDot parentId={hubRow.id} childId={s.id} />}
                            <SessionAgentMark session={s} />
                            <span className="sidebar-thread-title">
                              <ChatTitleText title={s.title} pending={s.titlePending} />
                            </span>
                            {s.worktreeRecovery?.cleanupDisposition === 'retained' && (
                              <span
                                title="This worktree was retained and needs recovery before the conversation can start."
                                style={{ color: 'var(--text-warning)', fontSize: 10, flex: '0 0 auto' }}
                              >
                                Recovery
                              </span>
                            )}
                            <UnreadBadge sessionId={s.id} />
                            {isChild ? (
                              <ChildStateWord parentId={hubRow.id} childId={s.id} />
                            ) : children.length > 0 ? (
                              <span className="sidebar-thread-time" title="Open child chats">
                                {children.length}
                              </span>
                            ) : (
                              <RelativeTimeLabel className="sidebar-thread-time" timestamp={s.startedAt} />
                            )}
                          </button>
                          <button
                            className="sidebar-thread-archive"
                            onClick={(e) => {
                              e.stopPropagation()
                              handleArchive(project.path, s)
                            }}
                            title="Archive"
                          >
                            <svg
                              width="12"
                              height="12"
                              viewBox="0 0 24 24"
                              fill="none"
                              stroke="currentColor"
                              strokeWidth="2"
                              strokeLinecap="round"
                              strokeLinejoin="round"
                            >
                              <rect x="3" y="3" width="18" height="4" rx="1" />
                              <path d="M5 7v13a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1V7" />
                              <line x1="10" y1="12" x2="14" y2="12" />
                            </svg>
                          </button>
                        </>
                      )}
                    </div>
                  )
                })
              })
            ) : (
              <button
                onClick={(e) => {
                  e.stopPropagation()
                  handleScan(project.path)
                }}
                disabled={scanning === project.path}
                className="sidebar-scan-btn"
              >
                {scanning === project.path ? 'Scanning…' : 'Import conversations'}
              </button>
            )}
          </div>
        )}
      </div>
    )
  }

  const openSavedBookmark = (bookmark: Bookmark) => {
    const syntheticSession: SessionSummary = {
      id: bookmark.sessionId,
      source: (bookmark.agentType === 'codex' ? 'codex' : 'claude-code') as SessionSummary['source'],
      title: bookmark.sessionTitle,
      startedAt: bookmark.savedAt,
      messageCount: 0,
      filePath: '',
    }
    onSessionSelect?.(syntheticSession, bookmark.projectPath, bookmark.machineId ?? 'local')
    useAgentStore.getState().requestScrollToTimestamp(bookmark.sessionId, bookmark.messageTimestamp)
  }

  return (
    <div className="sidebar-root">
      {/* Header */}
      <div className="sidebar-header">
        {sidebarView === 'saved' ? (
          <div className="sidebar-saved-header">
            <button
              type="button"
              className="sidebar-header-icon"
              aria-label="Back to threads"
              title="Back to threads"
              onClick={() => setSidebarView('threads')}
            >
              <svg
                aria-hidden="true"
                width="14"
                height="14"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth="2"
                strokeLinecap="round"
                strokeLinejoin="round"
              >
                <path d="m15 18-6-6 6-6" />
              </svg>
            </button>
            <span className="sidebar-header-label">Saved</span>
            <span className="sidebar-saved-count">{bookmarks.length}</span>
          </div>
        ) : (
          <>
            <span className="sidebar-header-label">Threads</span>
            <div className="sidebar-header-actions">
              <button
                type="button"
                className="sidebar-header-icon"
                aria-label="Open saved messages"
                title="Saved messages"
                onClick={() => setSidebarView('saved')}
              >
                <svg
                  aria-hidden="true"
                  width="14"
                  height="14"
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="1.8"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                >
                  <path d="M19 21l-7-5-7 5V5a2 2 0 0 1 2-2h10a2 2 0 0 1 2 2z" />
                </svg>
              </button>
              <button
                type="button"
                className="sidebar-new-btn"
                onClick={() => onPickNewChat?.()}
                disabled={projects.length === 0}
                title="New thread (⌘⇧O)"
              >
                <svg
                  width="14"
                  height="14"
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="2"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                >
                  <path d="M12 20h9" />
                  <path d="M16.5 3.5a2.121 2.121 0 0 1 3 3L7 19l-4 1 1-4L16.5 3.5z" />
                </svg>
              </button>
            </div>
          </>
        )}
      </div>

      {sidebarView === 'saved' && (
        <div className="sidebar-list sidebar-saved-list">
          {bookmarks.length === 0 ? (
            <div className="sidebar-saved-empty">
              <svg
                aria-hidden="true"
                width="19"
                height="19"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth="1.5"
                strokeLinecap="round"
                strokeLinejoin="round"
              >
                <path d="M19 21l-7-5-7 5V5a2 2 0 0 1 2-2h10a2 2 0 0 1 2 2z" />
              </svg>
              <strong>No saved messages</strong>
              <span>Save a message to find it here.</span>
            </div>
          ) : (
            bookmarks.map((bookmark) => (
              <SavedItem
                key={bookmark.id}
                bookmark={bookmark}
                onNavigate={() => openSavedBookmark(bookmark)}
                onRemove={() => void removeBookmark(bookmark.id)}
              />
            ))
          )}
        </div>
      )}
      {sidebarView === 'threads' && <MachineFilterChip />}
      {/* Filter input - debounced 100ms, fuzzy substring on session titles */}
      {sidebarView === 'threads' && (projects.length > 0 || (projectAnchorOn && hasRemoteProjects)) && (
        <SidebarFilter onChange={setFilterQuery} />
      )}

      {/* Project + thread list */}
      {sidebarView === 'threads' && (
        <div className="sidebar-list" ref={listRef}>
          {!isFiltering && (
            <RecentSessionsSection
              items={shownRecentSessions}
              initialLimit={fillRecentLimit(recentLimit, listHeight, !projectsOpen)}
              activeSessionId={activeSessionId}
              displayedSessionIds={displayedSessionIds}
              onSelect={(item) =>
                onSessionSelect?.(
                  item.session,
                  item.projectPath,
                  item.machineId === 'local' ? undefined : item.machineId,
                )
              }
              onSettle={(item) =>
                settleChat({ id: item.session.id, title: item.session.title, machineId: item.machineId })
              }
              snooze={recentSnooze}
              onContextMenu={(item, e) =>
                item.machineId === 'local'
                  ? openLocalMenu({
                      x: e.clientX,
                      y: e.clientY,
                      sessionId: item.session.id,
                      projectPath: item.projectPath,
                      session: item.session,
                    })
                  : openRemoteMenu({
                      x: e.clientX,
                      y: e.clientY,
                      machineId: item.machineId,
                      projectPath: item.projectPath,
                      session: item.session,
                    })
              }
            />
          )}
          {(projectCount > 0 || hasRemoteProjects) && (
            <button
              type="button"
              className="sidebar-section-label sidebar-recent-group-toggle sidebar-projects-toggle"
              aria-expanded={projectsOpen}
              disabled={isFiltering}
              title={[projectsOpen ? 'Hide projects' : 'Show projects', shortcutLabel('app.toggle-sidebar-projects')]
                .filter(Boolean)
                .join(' ')}
              onClick={toggleSidebarProjects}
            >
              <span>
                <svg className="sidebar-recent-chevron" viewBox="0 0 8 8" aria-hidden="true">
                  <path d="M1.5 3l2.5 2.5L6.5 3" />
                </svg>
                Projects
              </span>
              <span className="sidebar-recent-count">{projectCount}</span>
            </button>
          )}
          {/* Hidden, not unmounted: the lists keep their own expand state and report counts while folded. */}
          <div hidden={!projectsOpen}>
            {projectAnchorOn ? (
              <ProjectAnchorView
                onGroupCount={setAnchorGroupCount}
                localProjects={shownProjects}
                filterQuery={filterQuery}
                onOpenSession={(session, projectPath, machineId) => onSessionSelect?.(session, projectPath, machineId)}
                onNewChat={(projectPath, machineId) => onNewChat?.(projectPath, machineId)}
                onEditMachine={(machine) => setEditMachine(machine)}
                onReloadLocalProjects={() => void loadProjects(false)}
                onSessionContextMenu={(e, machineId, projectPath, session) =>
                  machineId === 'local'
                    ? openLocalMenu({ x: e.clientX, y: e.clientY, sessionId: session.id, projectPath, session })
                    : openRemoteMenu({ x: e.clientX, y: e.clientY, machineId, projectPath, session })
                }
              />
            ) : (
              <MachineLayer
                localSummary={localMachineSummary(workspaces.length, projects.length)}
                forceLocalExpanded={isFiltering}
                onEditMachine={(machine) => setEditMachine(machine)}
                onOpenRemoteSession={(machineId, projectPath, session) =>
                  onSessionSelect?.(session, projectPath, machineId)
                }
                onNewRemoteChat={(machineId, projectPath) => onNewChat?.(projectPath, machineId)}
                onSessionContextMenu={(e, machineId, projectPath, session) =>
                  openRemoteMenu({ x: e.clientX, y: e.clientY, machineId, projectPath, session })
                }
              >
                <DndContext sensors={sensors} modifiers={[restrictToVerticalAxis]} onDragEnd={handleDragEnd}>
                  {/* Items must match rendered DOM order (grouped by workspace), not raw load order. */}
                  <SortableContext
                    items={filtered.groups.flatMap((g) => g.projects.map((p) => p.path))}
                    strategy={verticalListSortingStrategy}
                  >
                    {filtered.groups.map((group) => {
                      const workspace = group.workspace
                      const wsId = workspace?.id ?? ungroupedKey
                      const wsCollapsed = isWorkspaceCollapsed(wsId)
                      const sessionTotal = group.projects.reduce((acc, p) => acc + p.sessions.length, 0)
                      const spineColor = workspace ? colorTokenForWorkspace(workspace) : 'var(--text-muted)'
                      return (
                        <section
                          key={wsId}
                          className={`sidebar-workspace ${wsCollapsed ? 'collapsed' : ''} ${workspace ? '' : 'ungrouped'}`}
                          style={{ ['--spine' as string]: spineColor } as React.CSSProperties}
                        >
                          <div className="sidebar-workspace-header-row">
                            <button
                              type="button"
                              className="sidebar-workspace-header"
                              onClick={() => toggleSidebarWorkspace(wsId)}
                              aria-expanded={!wsCollapsed}
                              onContextMenu={(event) => {
                                event.preventDefault()
                                event.stopPropagation()
                                if (workspace) {
                                  setWorkspaceMenu({
                                    x: event.clientX,
                                    y: event.clientY,
                                    workspace,
                                  })
                                }
                              }}
                            >
                              <span className="sidebar-chevron">{wsCollapsed ? '▶' : '▼'}</span>
                              <span className="sidebar-workspace-name">{workspace?.name ?? 'Ungrouped'}</span>
                              <GroupUnreadBadge
                                sessionIds={group.projects.flatMap((p) => p.sessions.map((s) => s.id))}
                                expanded={!wsCollapsed}
                              />
                              <span className="sidebar-workspace-count" title={countLabel(sessionTotal, 'thread')}>
                                {countLabel(group.projects.length, 'project')}
                              </span>
                            </button>
                            {workspace && (
                              <button
                                type="button"
                                className="sidebar-workspace-actions"
                                aria-label={`Actions for ${workspace.name}`}
                                onClick={(event) => {
                                  event.stopPropagation()
                                  const rect = event.currentTarget.getBoundingClientRect()
                                  setWorkspaceMenu({
                                    x: rect.right,
                                    y: rect.bottom,
                                    workspace,
                                  })
                                }}
                              >
                                <svg aria-hidden="true" width="14" height="14" viewBox="0 0 24 24" fill="currentColor">
                                  <circle cx="5" cy="12" r="1.6" />
                                  <circle cx="12" cy="12" r="1.6" />
                                  <circle cx="19" cy="12" r="1.6" />
                                </svg>
                              </button>
                            )}
                          </div>
                          {!wsCollapsed && (
                            <div className="sidebar-workspace-body">
                              {group.projects.map((project) => (
                                <SortableProject key={project.path} id={project.path}>
                                  {({ isDragging, dragHandleProps }) =>
                                    renderProject(project, isDragging, dragHandleProps)
                                  }
                                </SortableProject>
                              ))}
                            </div>
                          )}
                        </section>
                      )
                    })}
                    {isFiltering && filtered.matchCount === 0 && (
                      <div className="sidebar-empty" style={{ padding: '14px', textAlign: 'center' }}>
                        No matches for "{filterQuery}"
                      </div>
                    )}
                  </SortableContext>
                </DndContext>
              </MachineLayer>
            )}
          </div>

          {projects.length === 0 && !(projectAnchorOn && hasRemoteProjects) && (
            <div className="sidebar-empty-state">
              <div className="sidebar-empty-icon">
                <svg
                  width="24"
                  height="24"
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="1.5"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  opacity="0.4"
                >
                  <path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z" />
                </svg>
              </div>
              <div>Add a project folder</div>
              <div style={{ fontSize: '11px', marginTop: '2px' }}>to see threads</div>
            </div>
          )}
        </div>
      )}

      {/* Footer */}
      {sidebarView === 'threads' && (
        <div className="sidebar-footer">
          <InboxNotice />
          <div className="sidebar-create-wrap">
            <button
              ref={createTriggerRef}
              type="button"
              className="sidebar-create-trigger"
              aria-haspopup="menu"
              aria-expanded={createMenuOpen}
              onClick={() => setCreateMenuOpen((open) => !open)}
            >
              <svg
                aria-hidden="true"
                width="12"
                height="12"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth="2.5"
                strokeLinecap="round"
              >
                <path d="M12 5v14M5 12h14" />
              </svg>
              Create
              <svg
                aria-hidden="true"
                className="sidebar-create-caret"
                width="10"
                height="10"
                viewBox="0 0 20 20"
                fill="currentColor"
              >
                <path d="m5 7.5 5 5 5-5Z" />
              </svg>
            </button>
            {createMenuOpen && (
              <div
                className="sidebar-create-menu sb-floating-surface"
                role="menu"
                onKeyDown={(event) => {
                  if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return
                  event.preventDefault()
                  const items = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>('[role="menuitem"]'))
                  const current = items.indexOf(document.activeElement as HTMLButtonElement)
                  const delta = event.key === 'ArrowDown' ? 1 : -1
                  items[(current + delta + items.length) % items.length]?.focus()
                }}
              >
                {hostCan('localMachine') && (
                  <button
                    type="button"
                    role="menuitem"
                    onClick={() => {
                      setCreateMenuOpen(false)
                      void handleAddProject()
                    }}
                  >
                    <svg
                      aria-hidden="true"
                      width="14"
                      height="14"
                      viewBox="0 0 24 24"
                      fill="none"
                      stroke="currentColor"
                      strokeWidth="1.8"
                    >
                      <path d="M3 7a2 2 0 0 1 2-2h5l2 2h7a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2Z" />
                      <path d="M12 10v6M9 13h6" />
                    </svg>
                    <span>
                      <strong>New project</strong>
                      <small>Add a folder from this Mac</small>
                    </span>
                  </button>
                )}
                <button
                  type="button"
                  role="menuitem"
                  onClick={() => {
                    setCreateMenuOpen(false)
                    setManagerWorkspaceId(undefined)
                    setManagerStartsCreating(true)
                    setManagerOpen(true)
                  }}
                >
                  <svg
                    aria-hidden="true"
                    width="14"
                    height="14"
                    viewBox="0 0 24 24"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="1.8"
                  >
                    <path d="M4 6h16M4 12h16M4 18h10" />
                  </svg>
                  <span>
                    <strong>New workspace</strong>
                    <small>Group related projects</small>
                  </span>
                </button>
                <button
                  type="button"
                  role="menuitem"
                  onClick={() => {
                    setCreateMenuOpen(false)
                    // The browser links machines on its machine list, with a code.
                    if (hostCan('machineAdmin')) setAddMachineOpen(true)
                    else window.location.hash = '#/machines'
                  }}
                >
                  <svg
                    aria-hidden="true"
                    width="14"
                    height="14"
                    viewBox="0 0 24 24"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="1.8"
                  >
                    <rect x="3" y="4" width="18" height="6" rx="1" />
                    <rect x="3" y="14" width="18" height="6" rx="1" />
                    <path d="M7 7h.01M7 17h.01" />
                  </svg>
                  <span>
                    <strong>New machine</strong>
                    <small>{hostCan('machineAdmin') ? 'Connect over SSH or IAP' : 'Link one with a code'}</small>
                  </span>
                </button>
              </div>
            )}
          </div>
          <button
            type="button"
            onClick={() => openUsage()}
            className="sidebar-organize-btn"
            aria-label="Usage"
            title={`Usage (${shortcutLabel('app.usage')})`}
            data-testid="sidebar-usage"
          >
            <svg
              aria-hidden="true"
              width="14"
              height="14"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="1.8"
              strokeLinecap="round"
            >
              <path d="M4 20V10M10 20V4M16 20v-7M22 20H2" />
            </svg>
          </button>
          <button
            type="button"
            onClick={() => {
              setManagerWorkspaceId(undefined)
              setManagerStartsCreating(false)
              setManagerOpen(true)
            }}
            className="sidebar-organize-btn"
            aria-label="Organize workspaces and projects"
            title="Organize sidebar"
          >
            <svg
              aria-hidden="true"
              width="14"
              height="14"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="1.8"
              strokeLinecap="round"
            >
              <path d="M4 6h16M4 12h16M4 18h16" />
              <circle cx="9" cy="6" r="1.7" fill="var(--bg-elevated)" />
              <circle cx="15" cy="12" r="1.7" fill="var(--bg-elevated)" />
              <circle cx="11" cy="18" r="1.7" fill="var(--bg-elevated)" />
            </svg>
          </button>
        </div>
      )}

      {/* Right-click context menu on sessions */}
      {contextMenu && (
        <SidebarContextMenu
          x={contextMenu.x}
          y={contextMenu.y}
          onClose={() => setContextMenu(null)}
          items={[
            {
              label: 'Rename',
              onClick: () => {
                startRename(contextMenu.session)
                setContextMenu(null)
              },
            },
            {
              label: 'Regenerate title',
              onClick: () => {
                void regenerateTitle(contextMenu.session.id)
                setContextMenu(null)
              },
            },
            {
              label: 'Export as Markdown',
              onClick: () => {
                void handleExport(contextMenu.session, contextMenu.projectPath)
                setContextMenu(null)
              },
            },
            {
              label: 'Find linked PRs in this chat',
              onClick: () => {
                void handleFindLinkedPrs(contextMenu.session)
                setContextMenu(null)
              },
            },
            {
              label: 'Merge into another chat…',
              onClick: () => {
                setMergePickerFor(contextMenu)
                setContextMenu(null)
              },
            },
            ...snoozeMenuItem('local', contextMenu.session, menuShownAt, menuPr, () => setContextMenu(null)),
            ...(localMoveOn && contextMenu.session.move?.state !== 'departed'
              ? [
                  {
                    label: 'Move to another machine…',
                    onClick: () => {
                      setMoveChat({
                        machineId: 'local',
                        conversationId: contextMenu.session.id,
                        title: contextMenu.session.title ?? 'Untitled chat',
                      })
                      setContextMenu(null)
                    },
                  },
                ]
              : []),
            {
              label: 'Archive',
              danger: true,
              onClick: () => {
                handleArchive(contextMenu.projectPath, contextMenu.session)
                setContextMenu(null)
              },
            },
          ]}
        />
      )}

      {/* Right-click menu on remote (MachineLayer) session rows */}
      {remoteMenu && (
        <SidebarContextMenu
          x={remoteMenu.x}
          y={remoteMenu.y}
          onClose={() => setRemoteMenu(null)}
          items={[
            {
              label: 'Rename',
              onClick: () => {
                setRemoteRename({ machineId: remoteMenu.machineId, session: remoteMenu.session })
                setRemoteMenu(null)
              },
            },
            {
              label: 'Regenerate title',
              onClick: () => {
                void regenerateTitle(remoteMenu.session.id, remoteMenu.machineId)
                setRemoteMenu(null)
              },
            },
            {
              label: 'Export as Markdown',
              onClick: () => {
                void handleRemoteExport(remoteMenu)
                setRemoteMenu(null)
              },
            },
            ...snoozeMenuItem(remoteMenu.machineId, remoteMenu.session, menuShownAt, menuPr, () => setRemoteMenu(null)),
            ...(window.api.routing.supportsCapability(remoteMenu.machineId, CHAT_MOVE_CAPABILITY) === true &&
            remoteMenu.session.move?.state !== 'departed'
              ? [
                  {
                    label: 'Move to another machine…',
                    onClick: () => {
                      setMoveChat({
                        machineId: remoteMenu.machineId,
                        conversationId: remoteMenu.session.id,
                        title: remoteMenu.session.title ?? 'Untitled chat',
                      })
                      setRemoteMenu(null)
                    },
                  },
                ]
              : []),
            {
              label: 'Archive',
              danger: true,
              onClick: () => {
                handleRemoteArchive(remoteMenu)
                setRemoteMenu(null)
              },
            },
          ]}
        />
      )}

      {remoteRename && (
        <PromptModal
          title="Rename chat"
          initialValue={remoteRename.session.title}
          submitLabel="Rename"
          onSubmit={(title) => {
            commitRemoteRename(remoteRename, title)
            setRemoteRename(null)
          }}
          onCancel={() => setRemoteRename(null)}
        />
      )}

      {workspaceMenu && (
        <SidebarContextMenu
          x={workspaceMenu.x}
          y={workspaceMenu.y}
          onClose={() => setWorkspaceMenu(null)}
          items={[
            {
              label: 'Organize workspace…',
              onClick: () => {
                setManagerWorkspaceId(workspaceMenu.workspace.id)
                setManagerStartsCreating(false)
                setManagerOpen(true)
                setWorkspaceMenu(null)
              },
            },
            ...(workspaces.findIndex((workspace) => workspace.id === workspaceMenu.workspace.id) > 0
              ? [
                  {
                    label: 'Move workspace up',
                    onClick: () => {
                      const index = workspaces.findIndex((workspace) => workspace.id === workspaceMenu.workspace.id)
                      const next = reorderWorkspacesById(
                        workspaces,
                        workspaceMenu.workspace.id,
                        workspaces[index - 1].id,
                      )
                      setWorkspaces(next)
                      void window.api.app.workspaces
                        .reorder(next.map((workspace) => workspace.id))
                        .catch(refreshWorkspaces)
                      setWorkspaceMenu(null)
                    },
                  },
                ]
              : []),
            ...(workspaces.findIndex((workspace) => workspace.id === workspaceMenu.workspace.id) < workspaces.length - 1
              ? [
                  {
                    label: 'Move workspace down',
                    onClick: () => {
                      const index = workspaces.findIndex((workspace) => workspace.id === workspaceMenu.workspace.id)
                      const next = reorderWorkspacesById(
                        workspaces,
                        workspaceMenu.workspace.id,
                        workspaces[index + 1].id,
                      )
                      setWorkspaces(next)
                      void window.api.app.workspaces
                        .reorder(next.map((workspace) => workspace.id))
                        .catch(refreshWorkspaces)
                      setWorkspaceMenu(null)
                    },
                  },
                ]
              : []),
          ]}
        />
      )}

      {/* Right-click on a project header - workspace assignment */}
      {projectMenu && (
        <SidebarContextMenu
          x={projectMenu.x}
          y={projectMenu.y}
          onClose={() => setProjectMenu(null)}
          items={[
            ...(workspaces.length > 0
              ? workspaces.map((w) => ({
                  label: `Move to: ${w.name}`,
                  onClick: () => {
                    void handleAssignWorkspace(projectMenu.project.path, w.id)
                    setProjectMenu(null)
                  },
                }))
              : []),
            ...(projectMenu.project.workspaceId
              ? [
                  {
                    label: 'Move to: Ungrouped',
                    onClick: () => {
                      void handleAssignWorkspace(projectMenu.project.path, null)
                      setProjectMenu(null)
                    },
                  },
                ]
              : []),
            {
              label: 'New workspace from this project…',
              onClick: () => {
                void handleCreateWorkspaceFromProject(projectMenu.project.path)
                setProjectMenu(null)
              },
            },
            {
              label: 'Manage workspaces…',
              onClick: () => {
                setManagerWorkspaceId(projectMenu.project.workspaceId ?? null)
                setManagerStartsCreating(false)
                setManagerOpen(true)
                setProjectMenu(null)
              },
            },
            ...(showInFolder
              ? [
                  {
                    label: showInFolder,
                    onClick: () => {
                      void openLocalPath(projectMenu.project.path, undefined, true)
                      setProjectMenu(null)
                    },
                  },
                ]
              : []),
            {
              label: 'Open on another machine…',
              onClick: () => {
                setOpenOnMachine({
                  machineId: 'local',
                  projectPath: projectMenu.project.path,
                  projectName: projectMenu.project.name,
                })
                setProjectMenu(null)
              },
            },
            {
              label: 'Import or recover conversations…',
              onClick: () => {
                void handleScan(projectMenu.project.path)
                setProjectMenu(null)
              },
            },
            {
              label: 'Rename project…',
              onClick: () => {
                void handleRenameProject(projectMenu.project)
                setProjectMenu(null)
              },
            },
            {
              label: 'Remove project',
              danger: true,
              onClick: () => {
                void handleRemoveProject(projectMenu.project)
                setProjectMenu(null)
              },
            },
          ]}
        />
      )}

      {openOnMachine && <OpenOnMachineDialog project={openOnMachine} onClose={() => setOpenOnMachine(null)} />}
      {moveChat && (
        <MoveChatDialog
          chat={moveChat}
          onClose={() => {
            setMoveChat(null)
            window.dispatchEvent(new Event(CHAT_MOVE_CHANGED_EVENT))
            void loadProjects(false)
          }}
        />
      )}

      {/* Workspace manager modal - rename / recolor / delete */}
      {managerOpen && (
        <WorkspaceManager
          workspaces={workspaces}
          projects={projects}
          startCreating={managerStartsCreating}
          initialWorkspaceId={managerWorkspaceId}
          onWorkspacesChanged={setWorkspaces}
          onProjectsChanged={setProjects}
          onClose={() => {
            setManagerOpen(false)
            setManagerStartsCreating(false)
            setManagerWorkspaceId(undefined)
          }}
          onMutated={() => {
            refreshWorkspaces()
            void loadProjects().catch((err) => {
              log.warn('loadProjects failed after workspace manager mutation', err)
            })
          }}
        />
      )}

      {(addMachineOpen || editMachine) && (
        <AddMachineModal
          editMachine={editMachine ?? undefined}
          onClose={() => {
            setAddMachineOpen(false)
            setEditMachine(null)
          }}
        />
      )}

      {/* Merge-fragment picker - lists sibling chats in the same project. */}
      {mergePickerFor && (
        <MergeIntoPicker
          fragment={mergePickerFor}
          candidates={
            projects
              .find((p) => p.path === mergePickerFor.projectPath)
              ?.sessions.filter((s) => s.id !== mergePickerFor.sessionId) ?? []
          }
          onClose={() => setMergePickerFor(null)}
          onPick={(rootId) => {
            void handleMerge(mergePickerFor, rootId)
            setMergePickerFor(null)
          }}
        />
      )}

      {importProject && (
        <NativeSessionImportModal
          projectName={importProject.name}
          candidates={importCandidates}
          importingId={importingId}
          error={importError}
          onImport={(session) => void handleImportNative(session)}
          onClose={() => {
            if (importingId) return
            setImportProject(null)
            setImportCandidates([])
            setImportError(null)
          }}
        />
      )}
    </div>
  )
}

/**
 * Modal picker for attaching a fragmented session into another thread.
 * Lists sibling chats in the same project - picking one re-parents the
 * fragment via `app:attach-to-thread`. Keyboard-first: ↑↓/Enter/Esc.
 */
function MergeIntoPicker({
  fragment,
  candidates,
  onClose,
  onPick,
}: {
  fragment: { sessionId: string; session: SessionSummary }
  candidates: SessionSummary[]
  onClose: () => void
  onPick: (rootId: string) => void
}) {
  const [idx, setIdx] = useState(0)
  useEffect(() => {
    const handler = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault()
        onClose()
      } else if (e.key === 'ArrowDown') {
        e.preventDefault()
        setIdx((i) => Math.min(i + 1, candidates.length - 1))
      } else if (e.key === 'ArrowUp') {
        e.preventDefault()
        setIdx((i) => Math.max(i - 1, 0))
      } else if (e.key === 'Enter') {
        e.preventDefault()
        const pick = candidates[idx]
        if (pick) onPick(pick.id)
      }
    }
    window.addEventListener('keydown', handler, true)
    return () => window.removeEventListener('keydown', handler, true)
  }, [idx, candidates, onPick, onClose])

  return (
    <div
      onClick={onClose}
      style={{
        position: 'fixed',
        inset: 0,
        zIndex: 1200,
        background: 'rgba(0, 0, 0, 0.5)',
        display: 'flex',
        alignItems: 'flex-start',
        justifyContent: 'center',
        paddingTop: '18vh',
      }}
    >
      <div
        className="sb-floating-surface"
        onClick={(e) => e.stopPropagation()}
        style={{
          width: 'min(560px, 92vw)',
          maxHeight: '60vh',
          display: 'flex',
          flexDirection: 'column',
          border: '1px solid var(--border)',
          borderRadius: 'var(--radius)',
          boxShadow: '0 10px 40px rgba(0, 0, 0, 0.4)',
          overflow: 'hidden',
        }}
      >
        <div
          style={{
            padding: '10px 14px',
            borderBottom: '1px solid var(--border)',
            fontSize: '11px',
            color: 'var(--text-muted)',
            textTransform: 'uppercase',
            letterSpacing: '0.8px',
            fontWeight: 600,
          }}
        >
          Merge "{fragment.session.title}" into
        </div>
        {candidates.length === 0 ? (
          <div style={{ padding: '16px', color: 'var(--text-muted)', fontSize: '12px', textAlign: 'center' }}>
            No sibling chats in this project yet.
          </div>
        ) : (
          <div style={{ overflowY: 'auto', padding: '4px 0' }}>
            {candidates.map((c, i) => {
              const selected = i === idx
              return (
                <button
                  key={c.id}
                  onClick={() => onPick(c.id)}
                  onMouseEnter={() => setIdx(i)}
                  style={{
                    display: 'flex',
                    width: '100%',
                    padding: '8px 14px',
                    gap: '8px',
                    alignItems: 'baseline',
                    border: 'none',
                    background: selected ? 'var(--bg-hover)' : 'transparent',
                    color: 'var(--text-primary)',
                    cursor: 'pointer',
                    textAlign: 'left',
                  }}
                >
                  <span
                    style={{
                      fontSize: '13px',
                      flex: 1,
                      overflow: 'hidden',
                      textOverflow: 'ellipsis',
                      whiteSpace: 'nowrap',
                    }}
                  >
                    {c.title}
                  </span>
                  <span style={{ fontSize: '10.5px', color: 'var(--text-muted)', fontFamily: 'var(--font-mono)' }}>
                    {c.id.slice(0, 8)}
                  </span>
                </button>
              )
            })}
          </div>
        )}
        <div
          style={{
            padding: '6px 14px',
            borderTop: '1px solid var(--border)',
            fontSize: '10.5px',
            color: 'var(--text-muted)',
          }}
        >
          ↑↓ navigate · Enter select · Esc dismiss · merging won't delete anything (hidden child can be re-surfaced via
          DB)
        </div>
      </div>
    </div>
  )
}

interface ContextMenuItem {
  label: string
  onClick: () => void
  danger?: boolean
  /** Muted text on the right, such as a time. */
  hint?: string
  /** Items of a submenu, opened by hover, a click or ArrowRight. */
  submenu?: ContextMenuItem[]
}

function ContextMenuButton({
  item,
  onEnter,
  onKeyDown,
}: {
  item: ContextMenuItem
  onEnter?: () => void
  onKeyDown?: (e: React.KeyboardEvent<HTMLButtonElement>) => void
}) {
  return (
    <button
      type="button"
      className="sidebar-context-item"
      data-danger={item.danger ? 'true' : undefined}
      aria-haspopup={item.submenu ? 'menu' : undefined}
      onClick={item.onClick}
      onMouseEnter={onEnter}
      onKeyDown={onKeyDown}
    >
      <span>{item.label}</span>
      {item.hint && <span className="sidebar-context-hint">{item.hint}</span>}
      {item.submenu && (
        <span className="sidebar-context-hint" aria-hidden="true">
          ›
        </span>
      )}
    </button>
  )
}

/**
 * Tiny positioned menu for right-click actions on a sidebar session.
 * Closes on outside click / Esc.
 */
function SidebarContextMenu({
  x,
  y,
  items,
  onClose,
}: {
  x: number
  y: number
  items: ContextMenuItem[]
  onClose: () => void
}) {
  const rootRef = useRef<HTMLDivElement>(null)
  const [openSub, setOpenSub] = useState<string | null>(null)
  useEffect(() => {
    const onDown = (e: MouseEvent) => {
      if (rootRef.current && !rootRef.current.contains(e.target as Node)) onClose()
    }
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose()
    }
    document.addEventListener('mousedown', onDown)
    document.addEventListener('keydown', onKey)
    return () => {
      document.removeEventListener('mousedown', onDown)
      document.removeEventListener('keydown', onKey)
    }
  }, [onClose])

  const focusSub = () =>
    requestAnimationFrame(() => rootRef.current?.querySelector<HTMLElement>('.sidebar-context-submenu button')?.focus())

  return (
    <div
      ref={rootRef}
      role="menu"
      className="sb-floating-surface sidebar-context-menu"
      style={{ position: 'fixed', top: y, left: x }}
    >
      {items.map((item) =>
        item.submenu ? (
          <div key={item.label} className="sidebar-context-parent">
            <ContextMenuButton
              item={{
                ...item,
                onClick: () => {
                  setOpenSub(openSub === item.label ? null : item.label)
                  focusSub()
                },
              }}
              onEnter={() => setOpenSub(item.label)}
              onKeyDown={(e) => {
                if (e.key !== 'ArrowRight') return
                e.preventDefault()
                setOpenSub(item.label)
                focusSub()
              }}
            />
            {openSub === item.label && (
              <div
                role="menu"
                aria-label={item.label}
                className="sb-floating-surface sidebar-context-menu sidebar-context-submenu"
              >
                {item.submenu.map((sub) => (
                  <ContextMenuButton
                    key={sub.label}
                    item={sub}
                    onKeyDown={(e) => {
                      if (e.key !== 'ArrowLeft') return
                      e.preventDefault()
                      setOpenSub(null)
                      ;(
                        e.currentTarget.closest('.sidebar-context-parent')?.firstElementChild as HTMLElement | null
                      )?.focus()
                    }}
                  />
                ))}
              </div>
            )}
          </div>
        ) : (
          <ContextMenuButton key={item.label} item={item} onEnter={() => setOpenSub(null)} />
        ),
      )}
    </div>
  )
}

// ── Saved item row ───────────────────────────────────────────────

function SavedItem({
  bookmark,
  onNavigate,
  onRemove,
}: {
  bookmark: Bookmark
  onNavigate: () => void
  onRemove: () => void
}) {
  const isUser = bookmark.messageRole === 'user'
  return (
    <div className={`sidebar-saved-item ${isUser ? 'is-user' : 'is-agent'}`}>
      <button type="button" className="sidebar-saved-main" onClick={onNavigate}>
        <span className="sidebar-saved-meta">
          <span className="sidebar-saved-role">{isUser ? 'You' : 'Agent'}</span>
          <span className="sidebar-saved-session">{bookmark.sessionTitle}</span>
        </span>
        <span className="sidebar-saved-excerpt">{bookmark.contentExcerpt}</span>
        <RelativeTimeLabel className="sidebar-saved-time" timestamp={bookmark.savedAt} />
      </button>
      <button
        type="button"
        className="sidebar-saved-remove"
        onClick={onRemove}
        aria-label={`Remove saved message from ${bookmark.sessionTitle}`}
        title="Remove saved message"
      >
        ×
      </button>
    </div>
  )
}
