/**
 * A project's chat list groups into Needs you, Working and Done recently
 * while any chat needs you or works, each header with a plain count, and
 * stays one plain list otherwise. The rule itself is tested in
 * tests/unit/mobile-chat-activity.test.ts.
 */
import React from 'react'
import { act } from 'react-test-renderer'
import ConversationsScreen from '../ConversationsScreen'
import { useChatStore, threadKey, emptyThread, type ThreadPending, type ThreadState } from '../../stores/chat'
import { renderComponent } from '../../test/render'

jest.mock('@react-navigation/native', () => {
  const { useEffect } = jest.requireActual('react')
  return { useFocusEffect: (effect: () => void) => useEffect(effect, [effect]) }
})

const titles = ['Fix login', 'Add search', 'Ship docs', 'Tidy CSS']
const mockRows = titles.map((title, i) => ({
  id: `c${i}`,
  project_path: '/p',
  agent_type: 'claude-code',
  session_id: null,
  title,
  created_at: 0,
  updated_at: 1000 - i,
}))

jest.mock('../../stores/connections', () => ({
  getClient: () => ({
    getConversations: () => Promise.resolve(mockRows),
    supportsCapability: () => undefined,
    onChatMoveChanged: () => () => {},
  }),
  useConnectionsStore: (select: (s: unknown) => unknown) => select({ configs: [], status: {}, installIds: {} }),
}))

const navigation = { setOptions: jest.fn(), navigate: jest.fn() }
const route = { params: { connectionId: 'conn', projectPath: '/p', projectName: 'switchboard' } }

function setThreads(threads: Record<string, Partial<ThreadState>>, pending: Record<string, ThreadPending> = {}) {
  act(() => {
    useChatStore.setState({
      threads: Object.fromEntries(
        Object.entries(threads).map(([id, t]) => [threadKey('conn', id), { ...emptyThread(), ...t }]),
      ),
      pending: Object.fromEntries(Object.entries(pending).map(([id, p]) => [threadKey('conn', id), p])),
    })
  })
}

async function renderScreen() {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const view = renderComponent(<ConversationsScreen navigation={navigation as any} route={route as any} />)
  await act(async () => {
    await Promise.resolve()
  })
  return view
}

const HEADERS = ['Needs you', 'Working', 'Done recently']
const shown = (texts: string[]) => texts.filter((t) => titles.includes(t) || HEADERS.includes(t) || /^\d+$/.test(t))

afterEach(() => {
  act(() => {
    useChatStore.setState({ threads: {}, pending: {} })
  })
})

describe('ConversationsScreen groups', () => {
  it('puts an open card and an error under Needs you, a running chat under Working', async () => {
    setThreads(
      { c2: { status: 'running' }, c3: { status: 'error' } },
      {
        c1: {
          revision: 1,
          requests: [
            {
              type: 'request.opened',
              threadId: 'c1',
              requestId: 'r1',
              requestType: 'command',
              toolName: 'Bash',
              detail: 'ls',
            },
          ],
        },
      },
    )
    const view = await renderScreen()
    expect(shown(view.texts())).toEqual([
      'Needs you',
      '2',
      'Add search',
      'Tidy CSS',
      'Working',
      '1',
      'Ship docs',
      'Done recently',
      '1',
      'Fix login',
    ])
  })

  it('moves a chat when its card closes live', async () => {
    setThreads({ c0: { status: 'idle' } })
    const view = await renderScreen()
    act(() => {
      useChatStore.getState().ingestNow('conn', {
        type: 'request.opened',
        threadId: 'c0',
        requestId: 'r1',
        toolName: 'Bash',
        detail: 'ls',
      } as never)
    })
    expect(shown(view.texts()).slice(0, 3)).toEqual(['Needs you', '1', 'Fix login'])
    act(() => {
      useChatStore.getState().ingestNow('conn', { type: 'request.closed', threadId: 'c0', requestId: 'r1' } as never)
    })
    expect(view.texts()).not.toContain('Needs you')
  })

  it('marks each group label as a header', async () => {
    setThreads({ c2: { status: 'running' } })
    const view = await renderScreen()
    const headers = view.root.findAll((n) => typeof n.type === 'string' && n.props.accessibilityRole === 'header')
    expect(headers).toHaveLength(2)
  })

  it('stays one plain list when nothing needs you or works', async () => {
    setThreads({ c0: { status: 'idle' } })
    const view = await renderScreen()
    expect(shown(view.texts())).toEqual(titles)
  })
})
