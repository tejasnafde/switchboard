/**
 * The chat workspace's side surfaces, as pure state: the per-chat tabbed
 * Context Panel on the right and the terminal drawer under the chat.
 *
 * Each chat remembers whether its panel is open and which tab it shows. A chat
 * with no entry yet shows the last tab picked anywhere, closed, unless the
 * panel is maximized (the panel then fills the chat column for every chat until
 * it is restored or closed). Terminals live in the drawer, or as the panel's
 * Terminal tab once moved there; the terminal store keeps one Row > Window >
 * Pane layout per chat wherever it is shown.
 */

export const CONTEXT_TABS = ['diff', 'files', 'preview', 'visual', 'hub', 'device', 'terminal'] as const
export type ContextTab = (typeof CONTEXT_TABS)[number]

export type TerminalDock = 'drawer' | 'panel'

export interface ChatPanelState {
  open: boolean
  tab: ContextTab
  /** While the Terminal tab shows: what the panel goes back to when the terminals close or move out. */
  beforeTerminal?: { open: boolean; tab: ContextTab }
}

export interface ContextLayout {
  panels: Readonly<Record<string, ChatPanelState>>
  /** The tab a chat with no panel entry opens on. */
  lastTab: ContextTab
  /** The panel fills the chat column (Cmd+Shift+J). */
  maximized: boolean
  drawerOpen: boolean
  terminalDock: TerminalDock
}

export const DEFAULT_CONTEXT_LAYOUT: ContextLayout = {
  panels: {},
  lastTab: 'diff',
  maximized: false,
  drawerOpen: false,
  terminalDock: 'drawer',
}

/** Tabs worth reopening after a restart: the rest need content (a file, a visual) or a docked terminal. */
const RESTORABLE_TABS: ReadonlySet<ContextTab> = new Set(['diff', 'files', 'hub'])

export function parseContextTab(value: unknown): ContextTab | null {
  return typeof value === 'string' && (CONTEXT_TABS as readonly string[]).includes(value) ? (value as ContextTab) : null
}

export function panelFor(layout: ContextLayout, sessionId: string | null): ChatPanelState {
  const entry = sessionId ? layout.panels[sessionId] : undefined
  return entry ?? { open: layout.maximized, tab: layout.lastTab }
}

/** The tabs the panel's tab bar lists: Terminal only while a terminal is docked there, Device only with its Labs switch. */
export function visibleTabs(dock: TerminalDock, deviceOn = false): ContextTab[] {
  return CONTEXT_TABS.filter((tab) => (tab !== 'terminal' || dock === 'panel') && (tab !== 'device' || deviceOn))
}

function withPanel(layout: ContextLayout, sessionId: string | null, next: ChatPanelState): ContextLayout {
  if (!sessionId) return layout
  return { ...layout, panels: { ...layout.panels, [sessionId]: next } }
}

/** Opens this chat's panel on `tab`. */
export function openTab(layout: ContextLayout, sessionId: string | null, tab: ContextTab): ContextLayout {
  if (tab !== 'terminal') return { ...withPanel(layout, sessionId, { open: true, tab }), lastTab: tab }
  const current = panelFor(layout, sessionId)
  const beforeTerminal =
    current.tab !== 'terminal'
      ? { open: current.open, tab: current.tab }
      : ((current.open ? current.beforeTerminal : undefined) ?? { open: current.open, tab: layout.lastTab })
  return withPanel(layout, sessionId, { open: true, tab, beforeTerminal })
}

/** The panel once the terminals leave it: back to the tab before them, closed when it opened only for them. */
function withoutTerminal(panel: ChatPanelState, lastTab: ContextTab): ChatPanelState {
  if (panel.tab !== 'terminal') return panel
  const before = panel.beforeTerminal ?? { open: true, tab: lastTab }
  return { open: panel.open && before.open, tab: before.tab }
}

/** Closes this chat's panel. A maximized panel is restored, so the next open is side by side. */
export function closePanel(layout: ContextLayout, sessionId: string | null): ContextLayout {
  const current = panelFor(layout, sessionId)
  return { ...withPanel(layout, sessionId, { open: false, tab: current.tab }), maximized: false }
}

export function togglePanel(layout: ContextLayout, sessionId: string | null): ContextLayout {
  const current = panelFor(layout, sessionId)
  if (current.open) return closePanel(layout, sessionId)
  if (current.tab !== 'terminal') return openTab(layout, sessionId, current.tab)
  // Opened as the panel, not for the terminals: closing those leaves it open.
  return withPanel(layout, sessionId, {
    open: true,
    tab: 'terminal',
    beforeTerminal: { open: true, tab: layout.lastTab },
  })
}

/** Cmd+Shift+J: maximize the panel (opening it first) or put it back beside the chat. */
export function toggleMaximized(layout: ContextLayout, sessionId: string | null): ContextLayout {
  const current = panelFor(layout, sessionId)
  if (layout.maximized && current.open) return { ...layout, maximized: false }
  return { ...openTab(layout, sessionId, current.tab), maximized: true }
}

/** Whether this chat's terminals are on screen. A maximized panel covers the drawer. */
export function terminalShown(layout: ContextLayout, sessionId: string | null): boolean {
  const current = panelFor(layout, sessionId)
  if (layout.terminalDock === 'drawer') return layout.drawerOpen && !(layout.maximized && current.open)
  return current.open && current.tab === 'terminal'
}

/** Closes the drawer, or puts the panel back to what it showed before the Terminal tab. */
export function hideTerminal(layout: ContextLayout, sessionId: string | null): ContextLayout {
  if (!terminalShown(layout, sessionId)) return layout
  if (layout.terminalDock === 'drawer') return { ...layout, drawerOpen: false }
  const next = withoutTerminal(panelFor(layout, sessionId), layout.lastTab)
  return { ...withPanel(layout, sessionId, next), maximized: layout.maximized && next.open }
}

/** Shows the terminals wherever they are docked (a new terminal, a terminal chip, the IDE's terminal key). */
export function revealTerminal(layout: ContextLayout, sessionId: string | null): ContextLayout {
  if (terminalShown(layout, sessionId)) return layout
  if (layout.terminalDock === 'panel') return openTab(layout, sessionId, 'terminal')
  return openDrawer(layout, sessionId)
}

/** The drawer sits under the chat, so a panel maximized over the chat goes back beside it. */
function openDrawer(layout: ContextLayout, sessionId: string | null): ContextLayout {
  const beside = layout.maximized ? withPanel(layout, sessionId, panelFor(layout, sessionId)) : layout
  return { ...beside, maximized: false, drawerOpen: true }
}

/** Moves the terminals between the drawer and the panel's Terminal tab, showing them in the new place. */
export function dockTerminal(layout: ContextLayout, sessionId: string | null, dock: TerminalDock): ContextLayout {
  if (dock === 'panel') return { ...openTab(layout, sessionId, 'terminal'), terminalDock: 'panel', drawerOpen: false }
  // No chat's panel can stay on the Terminal tab.
  const panels: Record<string, ChatPanelState> = {}
  for (const [id, panel] of Object.entries(layout.panels)) {
    panels[id] = withoutTerminal(panel, layout.lastTab)
  }
  return openDrawer({ ...layout, panels, terminalDock: 'drawer' }, sessionId)
}

/** A chat id rotated (a draft id became the agent's session id): its panel follows. */
export function renamePanelSession(layout: ContextLayout, fromId: string, toId: string): ContextLayout {
  const entry = layout.panels[fromId]
  if (!entry || fromId === toId) return layout
  const { [fromId]: _moved, ...rest } = layout.panels
  return { ...layout, panels: { ...rest, [toId]: entry } }
}

/** What the settings rows held, read raw. */
export interface SavedLayoutSettings {
  /** Written by builds before the Context Panel: 'terminal' | 'files' (or anything else). */
  rightPaneMode: string | null
  /** Written by builds before the Context Panel: 'true' put the IDE in the wide slot. */
  dataScienceMode: string | null
  contextTab: string | null
  contextMaximized: string | null
  terminalDock: string | null
}

/**
 * The layout a launch starts from. The Context Panel keys win; without them a
 * layout an older build saved is read: its IDE right pane opens the panel on
 * Files next time, data scientist mode becomes the maximized panel on Files,
 * and its terminal right pane leaves both surfaces closed (the drawer is a
 * Cmd+J away). Unknown values fall back to the defaults.
 */
export function restoreContextLayout(saved: SavedLayoutSettings): ContextLayout {
  const terminalDock: TerminalDock = saved.terminalDock === 'panel' ? 'panel' : 'drawer'
  const newTab = parseContextTab(saved.contextTab)
  if (newTab !== null || saved.contextMaximized !== null) {
    return {
      ...DEFAULT_CONTEXT_LAYOUT,
      lastTab: newTab && RESTORABLE_TABS.has(newTab) ? newTab : 'diff',
      maximized: saved.contextMaximized === 'true',
      terminalDock,
    }
  }
  const dataScience = saved.dataScienceMode === 'true'
  return {
    ...DEFAULT_CONTEXT_LAYOUT,
    lastTab: dataScience || saved.rightPaneMode === 'files' ? 'files' : 'diff',
    maximized: dataScience,
    terminalDock,
  }
}

/** The tab worth saving as the next launch's starting tab. */
export function persistableTab(tab: ContextTab): ContextTab {
  return RESTORABLE_TABS.has(tab) ? tab : 'diff'
}

/** The chat column width (px) from which the Context Summary card sits inline instead of behind Details. */
export const SUMMARY_INLINE_MIN_WIDTH = 960

export function summaryPlacement(chatWidth: number, panelOpen: boolean): 'inline' | 'popover' {
  return !panelOpen && chatWidth >= SUMMARY_INLINE_MIN_WIDTH ? 'inline' : 'popover'
}
