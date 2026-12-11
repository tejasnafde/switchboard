/**
 * The Context Panel and the terminal drawer: per-chat tab state, Cmd+J and
 * Cmd+Shift+J, moving the terminal between the drawer and the panel, and the
 * layouts older builds saved (a right pane in 'terminal' or 'files' mode, data
 * scientist mode) loading into a sensible state.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  DEFAULT_CONTEXT_LAYOUT,
  closePanel,
  dockTerminal,
  openTab,
  panelFor,
  renamePanelSession,
  restoreContextLayout,
  revealTerminal,
  summaryPlacement,
  toggleMaximized,
  togglePanel,
  toggleTerminal,
  visibleTabs,
  type SavedLayoutSettings,
} from '../../src/renderer/services/context-panel'
import { hydrateSidebarCollapse, useLayoutStore } from '../../src/renderer/stores/layout-store'

const NONE: SavedLayoutSettings = {
  rightPaneMode: null,
  dataScienceMode: null,
  contextTab: null,
  contextMaximized: null,
  terminalDock: null,
}

describe('context panel state', () => {
  it('starts closed with no terminal drawer', () => {
    expect(panelFor(DEFAULT_CONTEXT_LAYOUT, 'a')).toEqual({ open: false, tab: 'diff' })
    expect(DEFAULT_CONTEXT_LAYOUT.drawerOpen).toBe(false)
  })

  it('keeps each chat its own panel', () => {
    const l = openTab(DEFAULT_CONTEXT_LAYOUT, 'a', 'hub')
    expect(panelFor(l, 'a')).toEqual({ open: true, tab: 'hub' })
    // Another chat opens closed, on the last tab picked.
    expect(panelFor(l, 'b')).toEqual({ open: false, tab: 'hub' })
    const closed = closePanel(l, 'a')
    expect(panelFor(closed, 'a')).toEqual({ open: false, tab: 'hub' })
    expect(panelFor(togglePanel(closed, 'a'), 'a')).toEqual({ open: true, tab: 'hub' })
  })

  it('maximizes and restores, and a close restores too', () => {
    const max = toggleMaximized(DEFAULT_CONTEXT_LAYOUT, 'a')
    expect(max.maximized).toBe(true)
    expect(panelFor(max, 'a').open).toBe(true)
    expect(toggleMaximized(max, 'a').maximized).toBe(false)
    expect(closePanel(max, 'a').maximized).toBe(false)
  })

  it('Cmd+J toggles the drawer while terminals live there', () => {
    const open = toggleTerminal(DEFAULT_CONTEXT_LAYOUT, 'a')
    expect(open.drawerOpen).toBe(true)
    expect(toggleTerminal(open, 'a').drawerOpen).toBe(false)
    expect(revealTerminal(DEFAULT_CONTEXT_LAYOUT, 'a').drawerOpen).toBe(true)
  })

  it('moves the terminal into the panel and back', () => {
    const drawer = toggleTerminal(DEFAULT_CONTEXT_LAYOUT, 'a')
    const docked = dockTerminal(drawer, 'a', 'panel')
    expect(docked.terminalDock).toBe('panel')
    expect(docked.drawerOpen).toBe(false)
    expect(panelFor(docked, 'a')).toEqual({ open: true, tab: 'terminal' })
    expect(visibleTabs('panel')).toContain('terminal')
    expect(visibleTabs('drawer')).not.toContain('terminal')
    // Cmd+J now toggles the Terminal tab.
    expect(panelFor(toggleTerminal(docked, 'a'), 'a').open).toBe(false)
    const back = dockTerminal(docked, 'a', 'drawer')
    expect(back.drawerOpen).toBe(true)
    expect(panelFor(back, 'a').tab).toBe('diff')
  })

  it('a rotated chat id keeps its panel', () => {
    const l = renamePanelSession(openTab(DEFAULT_CONTEXT_LAYOUT, 'agent_1', 'files'), 'agent_1', 'uuid-1')
    expect(panelFor(l, 'uuid-1')).toEqual({ open: true, tab: 'files' })
    expect(l.panels.agent_1).toBeUndefined()
  })

  it('puts the summary card inline only on a wide chat with the panel closed', () => {
    expect(summaryPlacement(1200, false)).toBe('inline')
    expect(summaryPlacement(1200, true)).toBe('popover')
    expect(summaryPlacement(800, false)).toBe('popover')
  })
})

describe('layouts older builds saved', () => {
  it("a right pane in 'terminal' mode opens with both surfaces closed", () => {
    const l = restoreContextLayout({ ...NONE, rightPaneMode: 'terminal' })
    expect(l).toEqual(DEFAULT_CONTEXT_LAYOUT)
  })

  it("a right pane in 'files' mode opens the panel on Files next time", () => {
    const l = restoreContextLayout({ ...NONE, rightPaneMode: 'files' })
    expect(l.lastTab).toBe('files')
    expect(panelFor(l, 'a').open).toBe(false)
  })

  it('data scientist mode becomes the maximized panel on Files', () => {
    const l = restoreContextLayout({ ...NONE, rightPaneMode: 'terminal', dataScienceMode: 'true' })
    expect(l.maximized).toBe(true)
    expect(panelFor(l, 'a')).toEqual({ open: true, tab: 'files' })
  })

  it('unknown values fall back to the defaults', () => {
    expect(restoreContextLayout({ ...NONE, rightPaneMode: 'preview', dataScienceMode: 'yes' })).toEqual(
      DEFAULT_CONTEXT_LAYOUT,
    )
    expect(restoreContextLayout({ ...NONE, contextTab: 'kanban', terminalDock: 'side' })).toEqual(
      DEFAULT_CONTEXT_LAYOUT,
    )
  })

  it('the new keys win over the legacy ones, and a tab that needs content is not restored', () => {
    const l = restoreContextLayout({ ...NONE, rightPaneMode: 'files', contextTab: 'hub', terminalDock: 'panel' })
    expect(l.lastTab).toBe('hub')
    expect(l.terminalDock).toBe('panel')
    expect(restoreContextLayout({ ...NONE, contextTab: 'preview' }).lastTab).toBe('diff')
  })
})

describe('layout store hydration', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  async function hydrate(saved: Record<string, string>) {
    vi.stubGlobal('window', {
      api: { settings: { get: async (key: string) => saved[key] ?? null, set: async () => {} } },
    })
    await hydrateSidebarCollapse()
    return useLayoutStore.getState()
  }

  it("loads a saved 'terminal' right pane without errors", async () => {
    const s = await hydrate({ 'layout.rightPaneMode': 'terminal', 'layout.dataScienceMode': 'false' })
    expect(s.terminalDrawerOpen).toBe(false)
    expect(s.contextMaximized).toBe(false)
    expect(s.contextPanel('chat-a')).toEqual({ open: false, tab: 'diff' })
  })

  it('loads saved data scientist mode as the maximized Files tab', async () => {
    const s = await hydrate({ 'layout.rightPaneMode': 'files', 'layout.dataScienceMode': 'true' })
    expect(s.contextMaximized).toBe(true)
    expect(s.contextPanel('chat-a')).toEqual({ open: true, tab: 'files' })
  })

  it('store actions route through the pure state', async () => {
    await hydrate({})
    const store = useLayoutStore.getState()
    store.openContextTab('hub', 'chat-a')
    expect(useLayoutStore.getState().contextPanel('chat-a')).toEqual({ open: true, tab: 'hub' })
    store.toggleTerminalDrawer()
    expect(useLayoutStore.getState().terminalDrawerOpen).toBe(true)
    store.openInViewer('src/x.ts', null, 'chat-a')
    expect(useLayoutStore.getState().contextPanel('chat-a')).toEqual({ open: true, tab: 'files' })
    store.openPaneVisual({ kind: 'mermaid', source: 'graph TD' }, 'chat-a')
    expect(useLayoutStore.getState().contextPanel('chat-a').tab).toBe('visual')
  })
})
