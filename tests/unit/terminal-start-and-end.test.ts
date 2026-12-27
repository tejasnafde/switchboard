// @vitest-environment jsdom
/** When a chat's shells start (its terminals are shown) and end (it is settled). */
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const settled = vi.hoisted(() => ({ emit: (_id: string, _at: number | null) => {} }))
vi.mock('../../src/renderer/services/terminal-registry', () => ({
  focusTerminal: () => true,
  destroyTerminal: () => {},
  getRecentOutputPaneLabels: () => [],
  writeMachineNotice: () => {},
}))
vi.mock('../../src/renderer/services/chat-inbox', () => ({
  INBOX_UNDO_MS: 8000,
  onSettledChange: (cb: (id: string, at: number | null) => void) => {
    settled.emit = cb
    return () => {}
  },
}))

const kill = vi.fn()
const save = vi.fn(async (_id: string, _layout: string, _config: string | null) => {})
const saved = new Map<string, string>()
vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
Object.assign(window, {
  api: {
    terminal: { kill },
    app: {
      getSessionLayout: async (id: string) => (saved.has(id) ? { layoutJson: saved.get(id) } : null),
      saveSessionLayout: async (id: string, layout: string, config: string | null) => {
        saved.set(id, layout)
        return save(id, layout, config)
      },
      getLaunchConfig: async () => null,
    },
    settings: { set: async () => {} },
  },
})

const { useLayoutStore } = await import('../../src/renderer/stores/layout-store')
const { useTerminalStore } = await import('../../src/renderer/stores/terminal-store')
const { useAgentStore } = await import('../../src/renderer/stores/agent-store')
const { emitSessionActivity } = await import('../../src/renderer/services/session-events')
const { endTerminals, useTerminalLifecycle } = await import('../../src/renderer/hooks/useTerminalLifecycle')
const dock = await import('../../src/renderer/services/terminal-dock')

const panes = (id: string) => Object.values(useTerminalStore.getState().getLayout(id).panes)
const flush = () => act(async () => void (await vi.advanceTimersByTimeAsync(50)))
const twoPanes = JSON.stringify({
  rows: [{ windows: [{ panes: [{ label: 'dev' }] }, { panes: [{ label: 'logs' }] }] }],
})

let root: Root
beforeEach(async () => {
  vi.useFakeTimers()
  for (const id of ['a', 'b']) await endTerminals(id)
  saved.clear()
  vi.clearAllMocks()
  useTerminalStore.setState({ layouts: {} })
  useAgentStore.setState({
    sessions: ['a', 'b'].map((id) => ({ id, projectPath: '/repo', messages: [] })) as never,
  })
  useLayoutStore.setState({
    primarySessionId: 'a',
    appView: 'chats',
    contextPanels: {},
    contextMaximized: false,
    terminalDrawerOpen: false,
    terminalDock: 'drawer',
  })
  root = createRoot(document.createElement('div'))
  const Host = () => {
    useTerminalLifecycle()
    return null
  }
  act(() => root.render(createElement(Host)))
  await flush()
})
afterEach(() => {
  act(() => root.unmount())
  vi.useRealTimers()
})

describe('starting', () => {
  it('starts nothing for a chat opened with its terminals closed', async () => {
    act(() => useLayoutStore.setState({ primarySessionId: 'b' }))
    await flush()
    expect(panes('a')).toEqual([])
    expect(panes('b')).toEqual([])
  })

  it('starts one terminal when they are opened, and one for the next chat while they stay open', async () => {
    act(() => dock.toggleTerminals())
    await flush()
    expect(panes('a')).toHaveLength(1)
    act(() => useLayoutStore.setState({ primarySessionId: 'b' }))
    await flush()
    expect(panes('b')).toHaveLength(1)
    expect(panes('a')).toHaveLength(1)
  })

  it('starts nothing behind Reviews', async () => {
    act(() => useLayoutStore.setState({ appView: 'reviews', terminalDrawerOpen: true }))
    await flush()
    expect(panes('a')).toEqual([])
  })

  it('a new terminal joins the saved ones that were not loaded yet', async () => {
    saved.set('a', twoPanes)
    act(() => dock.newTerminalTab())
    await flush()
    expect(panes('a').map((p) => [p.label, p.stale])).toEqual([
      ['dev', true],
      ['logs', true],
      ['Terminal 3', false],
    ])
  })
})

describe('ending with a settle', () => {
  const openThenClose = async () => {
    act(() => dock.toggleTerminals())
    await flush()
    act(() => dock.closeTerminals())
  }

  it('ends the shells once Undo is over, and offers them again when opened', async () => {
    await openThenClose()
    const [pane] = panes('a')
    settled.emit('a', 1)
    await vi.advanceTimersByTimeAsync(7900)
    expect(kill).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(200)
    expect(kill).toHaveBeenCalledWith(pane!.id)
    expect(panes('a')).toEqual([])
    act(() => dock.toggleTerminals())
    await flush()
    expect(panes('a').map((p) => [p.label, p.stale])).toEqual([['Terminal 1', true]])
  })

  it.each([
    ['Undo', () => settled.emit('a', null)],
    ['a new message', () => emitSessionActivity('a')],
  ])('%s keeps them', async (_name, undo) => {
    await openThenClose()
    settled.emit('a', 1)
    undo()
    await vi.advanceTimersByTimeAsync(20_000)
    expect(panes('a')).toHaveLength(1)
    expect(kill).not.toHaveBeenCalled()
  })

  it('ends terminals that were still loading', async () => {
    saved.set('a', twoPanes)
    act(() => dock.toggleTerminals())
    act(() => dock.closeTerminals())
    await act(async () => void (await endTerminals('a')))
    await flush()
    expect(panes('a')).toEqual([])
  })

  it('opened while they end, brings the saved ones back', async () => {
    await openThenClose()
    act(() => void endTerminals('a'))
    act(() => dock.toggleTerminals())
    await flush()
    expect(panes('a').map((p) => [p.label, p.stale])).toEqual([['Terminal 1', true]])
  })

  it('keeps terminals that are on screen', async () => {
    act(() => dock.toggleTerminals())
    await flush()
    settled.emit('a', 1)
    await vi.advanceTimersByTimeAsync(20_000)
    expect(panes('a')).toHaveLength(1)
  })
})
