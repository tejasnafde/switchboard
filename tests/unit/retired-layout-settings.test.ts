/**
 * Settings a build with the kanban board and the split chat view wrote must
 * load cleanly: a saved `layout.appView = 'kanban'` opens Chats, and the
 * workspace holds one chat, so opening a second replaces the first.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { hydrateSidebarCollapse, useLayoutStore } from '../../src/renderer/stores/layout-store'

const saved: Record<string, string> = {
  'layout.appView': 'kanban',
  'layout.kanbanWorkspaceFilter': 'ws-1',
  'layout.kanbanProjectFilter': '/repo/demo',
}

describe('layout written by a build with kanban and split view', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('opens Chats instead of the removed board', async () => {
    vi.stubGlobal('window', {
      api: { settings: { get: async (key: string) => saved[key] ?? null, set: async () => {} } },
    })
    await hydrateSidebarCollapse()
    expect(useLayoutStore.getState().appView).toBe('chats')
  })

  it('shows one chat at a time', () => {
    const store = useLayoutStore.getState()
    store.selectChatSession('chat-a')
    store.selectChatSession('chat-b')
    const state = useLayoutStore.getState()
    expect(state.primarySessionId).toBe('chat-b')
    expect(state.displayedChatSessionIds()).toEqual(['chat-b'])
    expect('secondarySessionId' in state).toBe(false)
    expect('openChatBeside' in state).toBe(false)
  })
})
