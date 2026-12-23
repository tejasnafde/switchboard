// @vitest-environment jsdom
/** Opening, closing and moving the terminals, and where keyboard focus lands. */
import { beforeEach, describe, expect, it, vi } from 'vitest'

const registry = vi.hoisted(() => ({ focused: [] as string[], destroyed: [] as string[], notReady: 0 }))
vi.mock('../../src/renderer/services/terminal-registry', () => ({
  focusTerminal: (id: string) => {
    if (registry.notReady-- > 0) return false
    registry.focused.push(id)
    return true
  },
  destroyTerminal: (id: string) => registry.destroyed.push(id),
}))

const { useLayoutStore } = await import('../../src/renderer/stores/layout-store')
const { useTerminalStore } = await import('../../src/renderer/stores/terminal-store')
const { useAgentStore } = await import('../../src/renderer/stores/agent-store')
const { registerComposer, clearComposerRegistry } = await import('../../src/renderer/services/composer-registry')
const dock = await import('../../src/renderer/services/terminal-dock')

const CHAT = 'chat-a'
const composer = vi.fn()
const frames = async (n = 5) => {
  for (let i = 0; i < n; i++) await new Promise((done) => requestAnimationFrame(done))
}
const panes = () => useTerminalStore.getState().getAllPaneIds(CHAT)
const layout = () => useLayoutStore.getState()
/** Puts focus in the strip, or on a control outside it. */
const focusIn = (where: 'strip' | 'outside') => document.querySelector<HTMLElement>(`#${where}`)!.focus()

beforeEach(() => {
  document.body.innerHTML = '<div data-terminal-strip><button id="strip"></button></div><button id="outside"></button>'
  Object.assign(registry, { focused: [], destroyed: [], notReady: 0 })
  clearComposerRegistry()
  composer.mockClear()
  registerComposer(CHAT, { focus: composer })
  useAgentStore.setState({
    sessions: [{ id: CHAT, projectPath: '/repo', worktreePath: '/repo/.wt/x', messages: [] }] as never,
  })
  useTerminalStore.setState({ layouts: {} })
  useLayoutStore.setState({
    primarySessionId: CHAT,
    appView: 'chats',
    contextPanels: {},
    contextMaximized: false,
    terminalDrawerOpen: false,
    terminalDock: 'drawer',
  })
})

describe('opening', () => {
  it('starts the first terminal in the chat root and focuses it once it is mounted', async () => {
    registry.notReady = 2
    dock.toggleTerminals()
    expect(layout().terminalDrawerOpen).toBe(true)
    expect(panes()).toHaveLength(1)
    expect(useTerminalStore.getState().getLayout(CHAT).panes[panes()[0]]).toMatchObject({
      cwd: '/repo/.wt/x',
      stale: false,
    })
    await frames()
    expect(registry.focused).toEqual(panes())
  })

  it('keeps the terminals the chat has', () => {
    useTerminalStore.getState().addWindow(CHAT, { label: 'Saved', stale: true })
    dock.toggleTerminals()
    expect(panes()).toHaveLength(1)
    expect(useTerminalStore.getState().getLayout(CHAT).panes[panes()[0]].stale).toBe(true)
  })

  it('waits for saved terminals that are still loading instead of adding one', async () => {
    let loaded = () => {}
    dock.trackTerminalLoad(CHAT, new Promise<void>((done) => (loaded = done)))
    dock.toggleTerminals()
    expect(panes()).toHaveLength(0)
    useTerminalStore.getState().addWindow(CHAT, { label: 'Saved', stale: true })
    loaded()
    await frames()
    expect(panes()).toHaveLength(1)
  })

  it('goes to Chats from Reviews, even when the drawer was already open there', () => {
    useTerminalStore.getState().addWindow(CHAT, { label: 'One' })
    useLayoutStore.setState({ appView: 'reviews', terminalDrawerOpen: true })
    dock.toggleTerminals()
    expect(layout().appView).toBe('chats')
    expect(layout().terminalDrawerOpen).toBe(true)
  })

  it('a move keeps focus in the active terminal', async () => {
    dock.newTerminalWindow('row')
    dock.moveTerminals('panel')
    await frames()
    expect(registry.focused.at(-1)).toBe(panes()[0])
    expect(layout().contextPanel(CHAT).tab).toBe('terminal')
  })
})

describe('closing', () => {
  beforeEach(async () => {
    dock.newTerminalWindow('row')
    await frames()
    registry.focused = []
  })

  it('returns focus to the composer only when the terminals had it', () => {
    focusIn('outside')
    dock.toggleTerminals()
    expect(layout().terminalDrawerOpen).toBe(false)
    expect(composer).not.toHaveBeenCalled()
    dock.toggleTerminals()
    focusIn('strip')
    dock.closeTerminals()
    expect(composer).toHaveBeenCalledOnce()
  })

  it('drops a focus still waiting for its pane', async () => {
    dock.closeTerminals()
    registry.notReady = 3
    dock.openTerminals()
    await frames(1)
    focusIn('strip')
    dock.closeTerminals()
    await frames()
    expect(registry.focused).toEqual([])
    expect(composer).toHaveBeenCalledOnce()
  })

  it('focuses the next terminal, and closes the drawer after the last', async () => {
    dock.newTerminalTab()
    await frames()
    registry.focused = []
    const [first, second] = panes()
    dock.closeTerminalPane(CHAT, second)
    await frames()
    expect(registry.focused).toEqual([first])
    expect(layout().terminalDrawerOpen).toBe(true)
    dock.closeTerminalPane(CHAT, first)
    expect(registry.destroyed).toEqual([second, first])
    expect(layout().terminalDrawerOpen).toBe(false)
    expect(composer).toHaveBeenCalledOnce()
  })

  it('closes a window with all its tabs', () => {
    dock.newTerminalTab()
    const [win] = useTerminalStore.getState().getAllWindowIds(CHAT)
    dock.closeTerminalWindow(CHAT, win)
    expect(registry.destroyed).toHaveLength(2)
    expect(layout().terminalDrawerOpen).toBe(false)
  })
})
