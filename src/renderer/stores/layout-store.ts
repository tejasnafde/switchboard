import { create } from 'zustand'
import { createRendererLogger } from '../logger'
import { ALL_MACHINES } from '../components/sidebar/machine-filter'
import { clearUnread, useAgentStore } from './agent-store'
import { SETTING_SHOW_FILE_DIFFS } from '@shared/project-settings'
import type { VisualKind } from '@shared/chat-visuals'
import { FOLLOW_UP_DEFAULT_KEY, parseFollowUpDefault, type TurnDelivery } from '@shared/turn-delivery'
import {
  companionWithLanding,
  displayedChatSessionIds,
  reconcileChatWorkspace,
  type ChatWorkspaceEvent,
  type ChatWorkspaceState,
} from '../services/chat-workspace'
import { publishChatWorkspace, registerChatWorkspaceController } from '../services/chat-workspace-runtime'
import {
  DEFAULT_CONTEXT_LAYOUT,
  closePanel,
  dockTerminal,
  hideTerminal,
  openTab,
  panelFor,
  persistableTab,
  renamePanelSession,
  restoreContextLayout,
  revealTerminal,
  terminalShown,
  toggleMaximized,
  togglePanel,
  type ChatPanelState,
  type ContextLayout,
  type ContextTab,
  type TerminalDock,
} from '../services/context-panel'

const log = createRendererLogger('store:layout')

/**
 * Fire-and-forget settings write. The promise is not awaited, so a rejection
 * must be caught here: a surrounding try/catch never sees it.
 */
function persistSetting(key: string, value: string): void {
  window.api?.settings?.set(key, value)?.catch?.((err: unknown) => log.warn('settings write failed', { key, err }))
}

const SIDEBAR_MIN = 140
const SIDEBAR_DEFAULT = 220
export const CONTEXT_PANEL_MIN = 280
const CONTEXT_PANEL_DEFAULT = 460
export const TERMINAL_DRAWER_MIN = 180
const TERMINAL_DRAWER_DEFAULT = 240

/**
 * Minimum breathing room (px) the center chat area keeps. There is no fixed
 * upper bound on a pane's width anymore - you can stretch either pane as far
 * as you like (⌘B and the panel's close button hide them) - but a pane can't grow so wide
 * that it would push the chat (and the opposite pane's own resize handle) off
 * screen. The cap is therefore relative to the viewport and the other pane's
 * current width rather than a hard-coded number.
 */
const MIN_CHAT_WIDTH = 240

/** Largest width a pane may take: viewport minus the other pane and the chat's
 *  minimum. Falls back to a huge value when `window` is unavailable (tests). */
export function paneMaxWidth(min: number, otherPaneWidth: number, viewportWidth?: number): number {
  const vw =
    viewportWidth ?? (typeof window !== 'undefined' && window.innerWidth ? window.innerWidth : Number.MAX_SAFE_INTEGER)
  return Math.max(min, vw - otherPaneWidth - MIN_CHAT_WIDTH)
}

export type { ChatPanelState, ContextTab, TerminalDock } from '../services/context-panel'

/** An HTML file opened in the preview pane from a chat. */
export interface HtmlPreviewTarget {
  /** The path as the chat named it: relative to `root`, or absolute. */
  path: string
  /** The chat's worktree or project folder. */
  root: string
  /** The remote machine that holds the file, or null for this desktop. */
  machineId: string | null
  sessionId: string | null
  /** An ```html-live page moved here from a message; `path` is then only its file name. */
  live?: { key: string; source: string; title: string | null }
}

export interface PaneVisual {
  kind: VisualKind
  source: string
}

/**
 * Top-level app view. `'chats'` is the default - sidebar + chat pane +
 * Context Panel + terminal drawer. `'reviews'` swaps the chat+right area for
 * pull requests. Persisted via settings DB; a stored `'kanban'` from a build
 * that had the board reads as `'chats'`.
 */
export type AppView = 'chats' | 'reviews'

interface LayoutStore {
  sidebarWidth: number
  sidebarVisible: boolean

  // ─── Context Panel (right) and terminal drawer (bottom) ────────
  // The state and its rules live in services/context-panel.ts; these fields
  // mirror a ContextLayout so components select them directly.
  contextPanels: Readonly<Record<string, ChatPanelState>>
  contextLastTab: ContextTab
  contextMaximized: boolean
  terminalDrawerOpen: boolean
  terminalDock: TerminalDock
  contextPanelWidth: number
  terminalDrawerHeight: number
  /** This chat's panel (the focused chat when `sessionId` is omitted). */
  contextPanel: (sessionId?: string | null) => ChatPanelState
  openContextTab: (tab: ContextTab, sessionId?: string | null) => void
  closeContextPanel: (sessionId?: string | null) => void
  toggleContextPanel: (sessionId?: string | null) => void
  /** Cmd+Shift+J: the panel fills the chat column, or goes back beside it. */
  toggleContextMaximized: (sessionId?: string | null) => void
  /** The focused chat's terminals are on screen, in the drawer or as the panel's Terminal tab. */
  terminalsShown: () => boolean
  // Layout only. Shortcuts and buttons go through services/terminal-dock.ts,
  // which also moves keyboard focus.
  revealTerminals: () => void
  hideTerminals: () => void
  setTerminalDock: (dock: TerminalDock) => void
  setContextPanelWidth: (width: number) => void
  setTerminalDrawerHeight: (height: number) => void

  /**
   * A chat diagram or chart opened at full size ("Open in pane"): the
   * panel's Visual tab shows it. Not persisted.
   */
  paneVisual: PaneVisual | null
  openPaneVisual: (visual: PaneVisual, sessionId?: string | null) => void
  closePaneVisual: () => void

  /**
   * The HTML file the Preview tab shows. Stays set while the tab is hidden
   * (the preview idles out on its own); Close clears it and returns the
   * panel to the tab it had before the preview opened.
   */
  htmlPreview: HtmlPreviewTarget | null
  htmlPreviewReturnTab: ContextTab
  openHtmlPreview: (target: HtmlPreviewTarget) => void
  closeHtmlPreview: () => void

  appView: AppView
  setAppView: (v: AppView) => void

  /** Open a file in the embedded IDE workbench, on the chat's Files tab. */
  openInViewer: (path: string, lineRange?: { start: number; end: number } | null, sessionId?: string | null) => void

  /** The chat the workspace shows. */
  primarySessionId: string | null
  selectChatSession: (sessionId: string) => void
  reconcileChatSessions: (availableSessionIds: readonly string[]) => void
  rotateChatSessionId: (fromSessionId: string, toSessionId: string) => void
  displayedChatSessionIds: () => string[]
  companionSessionId: () => string | null
  /** The draft the landing screen's composer writes to while it shows (`ChatLanding`). */
  landingDraftSessionId: string | null
  setLandingDraftSession: (sessionId: string | null) => void
  /** Show the landing screen, bound to this draft, in place of the chat. */
  showLanding: (draftSessionId: string) => void

  // ─── Persisted sidebar collapse state ────────────────────────
  // String[] (not Set) because settings are JSON-serialized via
  // window.api.settings. A project path is collapsed iff it's in the
  // array; same for workspace ids. Hydrated on store creation.
  sidebarCollapsedProjects: string[]
  sidebarCollapsedWorkspaces: string[]
  toggleSidebarProject: (path: string) => void
  toggleSidebarWorkspace: (id: string) => void
  setSidebarCollapsedProjects: (paths: string[]) => void
  expandSidebarProject: (path: string) => void
  expandSidebarWorkspace: (id: string) => void

  // DOM refs for direct manipulation (not serialized)
  sidebarEl: HTMLDivElement | null
  contextPanelEl: HTMLDivElement | null

  registerSidebarEl: (el: HTMLDivElement | null) => void
  registerContextPanelEl: (el: HTMLDivElement | null) => void

  toggleSidebar: () => void
  setSidebarWidth: (width: number) => void

  /**
   * Opt-in: render per-file diff cards (with per-hunk accept/reject) inline
   * in chat after a turn. Default OFF - most users review the diff via the
   * PR, not in chat. Off collapses a turn's changed-file group to a single
   * "Changed N files" button that expands the real cards for that turn only
   * (local state in MessageList, not persisted). Persisted via settings DB.
   */
  showFileDiffCards: boolean
  setShowFileDiffCards: (value: boolean) => void

  /**
   * What Enter (and the Send button) does while the agent works: steer into
   * the running turn (default, the old behaviour) or queue until it ends.
   * Alt/Option+Enter does the other. Persisted via settings DB.
   */
  followUpDefault: TurnDelivery
  setFollowUpDefault: (value: TurnDelivery) => void

  /**
   * Sidebar disclosure for the "This Mac" workspace tree and the folded
   * offline remote machines. Both default collapsed, so the sidebar opens on
   * Recents. Persisted via settings DB.
   */
  sidebarLocalTreeExpanded: boolean
  toggleSidebarLocalTree: () => void
  /** Recents' Snoozed group is shut; the default. */
  sidebarSnoozedCollapsed: boolean
  setSidebarSnoozedCollapsed: (collapsed: boolean) => void
  /** The whole Projects section is folded to its header line. Default open. */
  sidebarProjectsCollapsed: boolean
  toggleSidebarProjects: () => void
  sidebarOfflineMachinesExpanded: boolean
  toggleSidebarOfflineMachines: () => void
  /** The sidebar machine chip: 'all' (the default), 'local' or a machine id. Persisted via settings DB. */
  sidebarMachineFilter: string
  setSidebarMachineFilter: (machineId: string) => void
}

// Persistence keys for sidebar collapse state - kept tight so we don't
// accidentally collide with existing theme and provider preference keys.
const COLLAPSE_PROJECTS_KEY = 'sidebar.collapsed.projects'
const COLLAPSE_WORKSPACES_KEY = 'sidebar.collapsed.workspaces'
/** Written by builds before the Context Panel; read once to seed the new keys, never written. */
const LEGACY_RIGHT_PANE_MODE_KEY = 'layout.rightPaneMode'
const LEGACY_DATA_SCIENCE_MODE_KEY = 'layout.dataScienceMode'
const CONTEXT_TAB_KEY = 'layout.contextTab'
const CONTEXT_MAXIMIZED_KEY = 'layout.contextMaximized'
const TERMINAL_DOCK_KEY = 'layout.terminalDock'
const APP_VIEW_KEY = 'layout.appView'
const SHOW_FILE_DIFF_CARDS_KEY = SETTING_SHOW_FILE_DIFFS
const LOCAL_TREE_EXPANDED_KEY = 'sidebar.localTreeExpanded'
const SNOOZED_COLLAPSED_KEY = 'sidebar.snoozedCollapsed'
const PROJECTS_COLLAPSED_KEY = 'sidebar.projectsCollapsed'
const OFFLINE_MACHINES_EXPANDED_KEY = 'sidebar.offlineMachinesExpanded'
const MACHINE_FILTER_KEY = 'sidebar.machineFilter'

function currentChatWorkspace(): ChatWorkspaceState {
  const state = useLayoutStore.getState()
  return { primarySessionId: state.primarySessionId }
}

function canonicalSessionId(sessionId: string): string {
  const session = useAgentStore.getState().sessions.find((candidate) => candidate.id === sessionId)
  return session?.conversationId ?? sessionId
}

function currentContextLayout(): ContextLayout {
  const s = useLayoutStore.getState()
  return {
    panels: s.contextPanels,
    lastTab: s.contextLastTab,
    maximized: s.contextMaximized,
    drawerOpen: s.terminalDrawerOpen,
    terminalDock: s.terminalDock,
  }
}

function contextFields(layout: ContextLayout) {
  return {
    contextPanels: layout.panels,
    contextLastTab: layout.lastTab,
    contextMaximized: layout.maximized,
    terminalDrawerOpen: layout.drawerOpen,
    terminalDock: layout.terminalDock,
  }
}

/** Applies a pure context-layout change and saves what the next launch restores. */
function applyContextLayout(change: (layout: ContextLayout) => ContextLayout): void {
  const before = currentContextLayout()
  const after = change(before)
  if (after === before) return
  if (persistableTab(after.lastTab) !== persistableTab(before.lastTab)) {
    persistSetting(CONTEXT_TAB_KEY, persistableTab(after.lastTab))
  }
  if (after.maximized !== before.maximized) persistSetting(CONTEXT_MAXIMIZED_KEY, String(after.maximized))
  if (after.terminalDock !== before.terminalDock) persistSetting(TERMINAL_DOCK_KEY, after.terminalDock)
  useLayoutStore.setState(contextFields(after))
}

function focusedChatId(sessionId: string | null | undefined): string | null {
  return sessionId ?? useLayoutStore.getState().companionSessionId()
}

function applyChatWorkspaceEvent(event: ChatWorkspaceEvent): void {
  const next = reconcileChatWorkspace(currentChatWorkspace(), event, canonicalSessionId)
  publishChatWorkspace(next)
  useLayoutStore.setState({ primarySessionId: next.primarySessionId })
  useAgentStore.setState((state) => {
    const sessions = clearUnread(state.sessions, next.primarySessionId)
    return state.activeSessionId === next.primarySessionId && sessions === state.sessions
      ? state
      : { activeSessionId: next.primarySessionId, sessions }
  })
}

function persistList(key: string, list: string[]): void {
  try {
    persistSetting(key, JSON.stringify(list))
  } catch (err) {
    log.debug(`failed to persist setting ${key} - settings unavailable in tests / early boot`, err)
  }
}

// Panel width + visibility are driven from JSX in App.tsx - do NOT
// imperatively mutate `el.style.*` here on toggle. React's style
// reconciler skips writes when the JSX string is unchanged, so a
// hybrid imperative/JSX approach left DOM diverged from state after a
// hide/show cycle and broke both ResizeHandle drag handles. Pinned by
// tests/unit/resize-handle-wiring.test.ts.

/** `companionSessionId()` as a selector, for components that re-render on it. */
export function selectCompanionSessionId(
  s: Pick<LayoutStore, 'primarySessionId' | 'landingDraftSessionId'>,
): string | null {
  return companionWithLanding({ primarySessionId: s.primarySessionId }, s.landingDraftSessionId)
}

type ContextFieldsState = Pick<
  LayoutStore,
  'contextPanels' | 'contextLastTab' | 'contextMaximized' | 'primarySessionId' | 'landingDraftSessionId'
>

/** The focused chat's panel, read from store fields (for selectors: compare its fields, not the object). */
export function focusedPanelOf(s: ContextFieldsState, sessionId?: string | null): ChatPanelState {
  const sid = sessionId ?? selectCompanionSessionId(s)
  return (sid ? s.contextPanels[sid] : undefined) ?? { open: s.contextMaximized, tab: s.contextLastTab }
}

/** Selector: the focused chat's panel is open on `tab`. */
export function selectContextTabShown(tab: ContextTab) {
  return (s: ContextFieldsState): boolean => {
    const panel = focusedPanelOf(s)
    return panel.open && panel.tab === tab
  }
}

export const useLayoutStore = create<LayoutStore>((set, get) => ({
  sidebarWidth: SIDEBAR_DEFAULT,
  sidebarVisible: true,

  primarySessionId: null,
  selectChatSession: (sessionId) => applyChatWorkspaceEvent({ type: 'select', sessionId }),
  reconcileChatSessions: (availableSessionIds) => applyChatWorkspaceEvent({ type: 'restore', availableSessionIds }),
  rotateChatSessionId: (fromSessionId, toSessionId) => {
    applyContextLayout((layout) => renamePanelSession(layout, fromSessionId, toSessionId))
    applyChatWorkspaceEvent({ type: 'rotate', fromSessionId, toSessionId })
  },
  displayedChatSessionIds: () => displayedChatSessionIds(currentChatWorkspace()),
  companionSessionId: () => companionWithLanding(currentChatWorkspace(), get().landingDraftSessionId),
  landingDraftSessionId: null,
  setLandingDraftSession: (sessionId) => set({ landingDraftSessionId: sessionId }),
  showLanding: (draftSessionId) => applyChatWorkspaceEvent({ type: 'show-landing', sessionId: draftSessionId }),

  ...contextFields(DEFAULT_CONTEXT_LAYOUT),
  contextPanelWidth: CONTEXT_PANEL_DEFAULT,
  terminalDrawerHeight: TERMINAL_DRAWER_DEFAULT,
  contextPanel: (sessionId) => panelFor(currentContextLayout(), focusedChatId(sessionId)),
  openContextTab: (tab, sessionId) => applyContextLayout((l) => openTab(l, focusedChatId(sessionId), tab)),
  closeContextPanel: (sessionId) => applyContextLayout((l) => closePanel(l, focusedChatId(sessionId))),
  toggleContextPanel: (sessionId) => applyContextLayout((l) => togglePanel(l, focusedChatId(sessionId))),
  toggleContextMaximized: (sessionId) => applyContextLayout((l) => toggleMaximized(l, focusedChatId(sessionId))),
  terminalsShown: () => terminalShown(currentContextLayout(), focusedChatId(null)),
  hideTerminals: () => applyContextLayout((l) => hideTerminal(l, focusedChatId(null))),
  revealTerminals: () => applyContextLayout((l) => revealTerminal(l, focusedChatId(null))),
  setTerminalDock: (dock) => applyContextLayout((l) => dockTerminal(l, focusedChatId(null), dock)),
  setContextPanelWidth: (width) => {
    const { contextPanelEl, sidebarVisible, sidebarWidth } = get()
    const max = paneMaxWidth(CONTEXT_PANEL_MIN, sidebarVisible ? sidebarWidth : 0)
    const clamped = Math.max(CONTEXT_PANEL_MIN, Math.min(max, width))
    if (contextPanelEl) contextPanelEl.style.width = `${clamped}px`
    set({ contextPanelWidth: clamped })
  },
  setTerminalDrawerHeight: (height) => set({ terminalDrawerHeight: Math.max(TERMINAL_DRAWER_MIN, height) }),

  paneVisual: null,
  openPaneVisual: (visual, sessionId) => {
    set({ paneVisual: visual })
    get().openContextTab('visual', sessionId)
  },
  closePaneVisual: () => {
    set({ paneVisual: null })
    const panel = get().contextPanel()
    if (panel.open && panel.tab === 'visual') get().closeContextPanel()
  },

  htmlPreview: null,
  htmlPreviewReturnTab: 'diff',
  openHtmlPreview: (target) => {
    const sessionId = target.sessionId ?? get().companionSessionId()
    const panel = get().contextPanel(sessionId)
    set({
      htmlPreview: target,
      htmlPreviewReturnTab: panel.open && panel.tab !== 'preview' ? panel.tab : get().htmlPreviewReturnTab,
    })
    get().openContextTab('preview', sessionId)
  },
  closeHtmlPreview: () => {
    const sessionId = get().htmlPreview?.sessionId ?? get().companionSessionId()
    set({ htmlPreview: null })
    const panel = get().contextPanel(sessionId)
    if (panel.open && panel.tab === 'preview') get().openContextTab(get().htmlPreviewReturnTab, sessionId)
  },

  appView: 'chats',
  setAppView: (v) => {
    try {
      persistSetting(APP_VIEW_KEY, v)
    } catch (err) {
      log.debug(`failed to persist ${APP_VIEW_KEY}`, err)
    }
    set({ appView: v })
  },

  openInViewer: (path, lineRange = null, sessionId = null) => {
    // Show the chat's Files tab, then route the open to the workbench
    // serving the active session's repo. Fire-and-forget: if the ext host
    // isn't connected yet (workbench still booting), the click simply
    // focuses the pane.
    get().openContextTab('files', sessionId)
    try {
      const agent = useAgentStore.getState()
      const targetSessionId = sessionId ?? useLayoutStore.getState().companionSessionId()
      const session = agent.sessions.find((x) => x.id === targetSessionId)
      const folder = session?.worktreePath ?? session?.projectPath
      if (folder) {
        // A remote session's workbench (and the file) live on that machine;
        // `folder` is not a routing key, so name the backend explicitly.
        // The invoke rejects if that machine went offline between the click and
        // here, which the surrounding try cannot catch.
        window.api?.ide
          ?.open({ folder, path, line: lineRange?.start, endLine: lineRange?.end, machineId: session?.machineId })
          .catch((err) => log.warn('openInViewer open failed', err))
      }
    } catch (err) {
      log.warn('openInViewer routing failed', err)
    }
  },

  sidebarCollapsedProjects: [],
  sidebarCollapsedWorkspaces: [],

  toggleSidebarProject: (path) => {
    const cur = get().sidebarCollapsedProjects
    const next = cur.includes(path) ? cur.filter((p) => p !== path) : [...cur, path]
    persistList(COLLAPSE_PROJECTS_KEY, next)
    set({ sidebarCollapsedProjects: next })
  },
  toggleSidebarWorkspace: (id) => {
    const cur = get().sidebarCollapsedWorkspaces
    const next = cur.includes(id) ? cur.filter((x) => x !== id) : [...cur, id]
    persistList(COLLAPSE_WORKSPACES_KEY, next)
    set({ sidebarCollapsedWorkspaces: next })
  },
  setSidebarCollapsedProjects: (paths) => {
    persistList(COLLAPSE_PROJECTS_KEY, paths)
    set({ sidebarCollapsedProjects: paths })
  },
  expandSidebarProject: (path) => {
    const cur = get().sidebarCollapsedProjects
    if (!cur.includes(path)) return
    const next = cur.filter((p) => p !== path)
    persistList(COLLAPSE_PROJECTS_KEY, next)
    set({ sidebarCollapsedProjects: next })
  },
  expandSidebarWorkspace: (id) => {
    const cur = get().sidebarCollapsedWorkspaces
    if (!cur.includes(id)) return
    const next = cur.filter((x) => x !== id)
    persistList(COLLAPSE_WORKSPACES_KEY, next)
    set({ sidebarCollapsedWorkspaces: next })
  },

  sidebarEl: null,
  contextPanelEl: null,

  registerSidebarEl: (el) => set({ sidebarEl: el }),
  registerContextPanelEl: (el) => set({ contextPanelEl: el }),

  toggleSidebar: () => {
    set({ sidebarVisible: !get().sidebarVisible })
  },

  setSidebarWidth: (width) => {
    const { sidebarEl } = get()
    const panel = get().contextPanel()
    const max = paneMaxWidth(SIDEBAR_MIN, panel.open ? get().contextPanelWidth : 0)
    const clamped = Math.max(SIDEBAR_MIN, Math.min(max, width))
    if (sidebarEl) sidebarEl.style.width = `${clamped}px`
    set({ sidebarWidth: clamped })
  },

  showFileDiffCards: false,
  setShowFileDiffCards: (value) => {
    try {
      persistSetting(SHOW_FILE_DIFF_CARDS_KEY, String(value))
    } catch (err) {
      log.debug(`failed to persist ${SHOW_FILE_DIFF_CARDS_KEY}`, err)
    }
    set({ showFileDiffCards: value })
  },

  followUpDefault: 'steer',
  setFollowUpDefault: (value) => {
    persistSetting(FOLLOW_UP_DEFAULT_KEY, value)
    set({ followUpDefault: value })
  },

  sidebarLocalTreeExpanded: false,
  toggleSidebarLocalTree: () => {
    const next = !get().sidebarLocalTreeExpanded
    persistSetting(LOCAL_TREE_EXPANDED_KEY, String(next))
    set({ sidebarLocalTreeExpanded: next })
  },
  sidebarSnoozedCollapsed: true,
  setSidebarSnoozedCollapsed: (collapsed) => {
    persistSetting(SNOOZED_COLLAPSED_KEY, String(collapsed))
    set({ sidebarSnoozedCollapsed: collapsed })
  },
  sidebarProjectsCollapsed: false,
  toggleSidebarProjects: () => {
    const next = !get().sidebarProjectsCollapsed
    persistSetting(PROJECTS_COLLAPSED_KEY, String(next))
    set({ sidebarProjectsCollapsed: next })
  },
  sidebarOfflineMachinesExpanded: false,
  toggleSidebarOfflineMachines: () => {
    const next = !get().sidebarOfflineMachinesExpanded
    persistSetting(OFFLINE_MACHINES_EXPANDED_KEY, String(next))
    set({ sidebarOfflineMachinesExpanded: next })
  },
  sidebarMachineFilter: ALL_MACHINES,
  setSidebarMachineFilter: (machineId) => {
    const next = machineId || ALL_MACHINES
    persistSetting(MACHINE_FILTER_KEY, next)
    set({ sidebarMachineFilter: next })
  },
}))

registerChatWorkspaceController({
  selectSession: (sessionId) => applyChatWorkspaceEvent({ type: 'select', sessionId }),
  removeSession: (sessionId) => applyChatWorkspaceEvent({ type: 'remove', sessionId }),
})

/**
 * Hydrate sidebar collapse state from settings DB. Called once at app boot
 * (App.tsx). Failures are silent - the store keeps its empty defaults.
 */
export async function hydrateSidebarCollapse(): Promise<void> {
  if (typeof window === 'undefined' || !window.api?.settings) return
  try {
    const [
      projJson,
      wsJson,
      modeStr,
      appViewStr,
      dsModeStr,
      contextTabStr,
      contextMaximizedStr,
      terminalDockStr,
      showFileDiffsStr,
      localTreeStr,
      offlineMachinesStr,
      followUpStr,
      snoozedCollapsedStr,
      projectsCollapsedStr,
      machineFilterStr,
    ] = await Promise.all([
      window.api.settings.get(COLLAPSE_PROJECTS_KEY),
      window.api.settings.get(COLLAPSE_WORKSPACES_KEY),
      window.api.settings.get(LEGACY_RIGHT_PANE_MODE_KEY),
      window.api.settings.get(APP_VIEW_KEY),
      window.api.settings.get(LEGACY_DATA_SCIENCE_MODE_KEY),
      window.api.settings.get(CONTEXT_TAB_KEY),
      window.api.settings.get(CONTEXT_MAXIMIZED_KEY),
      window.api.settings.get(TERMINAL_DOCK_KEY),
      window.api.settings.get(SHOW_FILE_DIFF_CARDS_KEY),
      window.api.settings.get(LOCAL_TREE_EXPANDED_KEY),
      window.api.settings.get(OFFLINE_MACHINES_EXPANDED_KEY),
      window.api.settings.get(FOLLOW_UP_DEFAULT_KEY),
      window.api.settings.get(SNOOZED_COLLAPSED_KEY),
      window.api.settings.get(PROJECTS_COLLAPSED_KEY),
      window.api.settings.get(MACHINE_FILTER_KEY),
    ])
    const parse = (s: string | null): string[] => {
      if (!s) return []
      try {
        const v = JSON.parse(s)
        return Array.isArray(v) ? v.filter((x) => typeof x === 'string') : []
      } catch {
        return []
      }
    }
    const appView: AppView = appViewStr === 'reviews' ? 'reviews' : 'chats'
    const context = restoreContextLayout({
      rightPaneMode: modeStr,
      dataScienceMode: dsModeStr,
      contextTab: contextTabStr,
      contextMaximized: contextMaximizedStr,
      terminalDock: terminalDockStr,
    })
    useLayoutStore.setState({
      sidebarCollapsedProjects: parse(projJson),
      sidebarCollapsedWorkspaces: parse(wsJson),
      ...contextFields(context),
      appView,
      showFileDiffCards: showFileDiffsStr === 'true',
      sidebarLocalTreeExpanded: localTreeStr === 'true',
      sidebarSnoozedCollapsed: snoozedCollapsedStr !== 'false',
      sidebarProjectsCollapsed: projectsCollapsedStr === 'true',
      sidebarOfflineMachinesExpanded: offlineMachinesStr === 'true',
      followUpDefault: parseFollowUpDefault(followUpStr),
      sidebarMachineFilter: machineFilterStr || ALL_MACHINES,
    })
  } catch (err) {
    log.warn('failed to hydrate layout settings from disk - keeping in-memory defaults', err)
  }
}
