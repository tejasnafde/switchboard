/**
 * The search box at the top of a project's chat list ranks with the shared
 * Go to chat rules (`@shared/chat-search`); an empty box keeps today's list.
 */
import React from 'react'
import { act } from 'react-test-renderer'
import { TextInput } from 'react-native'
import ConversationsScreen from '../ConversationsScreen'
import { renderComponent } from '../../test/render'
import { useChatStore, threadKey, emptyThread } from '../../stores/chat'

jest.mock('@react-navigation/native', () => {
  const { useEffect } = jest.requireActual('react')
  return { useFocusEffect: (effect: () => void) => useEffect(effect, [effect]) }
})

const titles = [
  'Fix sync jitter',
  'Review #612',
  'Sync backoff cap',
  'Landing copy pass',
  'Android parity',
  'Notebook sync engine',
  'sync',
  'Docs pass',
  'Release notes',
]
const mockRows = titles.map((title, i) => ({
  id: `c${i}`,
  project_path: '/p',
  agent_type: 'claude-code',
  session_id: null,
  title,
  created_at: 0,
  updated_at: 1000 - i,
}))

// With `hub_children_v1`, 'sync' (c6) is an open child of 'Fix sync jitter' (c0).
let mockHubOn = false
let mockRowCount = titles.length
jest.mock('../../stores/connections', () => ({
  getClient: () => ({
    getConversations: () => {
      const rows = mockRows.slice(0, mockRowCount)
      return Promise.resolve(
        mockHubOn ? rows.map((r) => (r.id === 'c6' ? { ...r, hub: { parentId: 'c0' } } : r)) : rows,
      )
    },
    supportsCapability: (capability: string) => (mockHubOn && capability === 'hub_children_v1' ? true : undefined),
    onChatMoveChanged: () => () => {},
  }),
  useConnectionsStore: (select: (s: unknown) => unknown) => select({ configs: [], status: {}, installIds: {} }),
}))

const navigation = { setOptions: jest.fn(), navigate: jest.fn() }
const route = { params: { connectionId: 'conn', projectPath: '/p', projectName: 'switchboard' } }

async function renderScreen() {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const view = renderComponent(<ConversationsScreen navigation={navigation as any} route={route as any} />)
  await act(async () => {
    await Promise.resolve()
  })
  return view
}

const shownTitles = (texts: string[]) => texts.filter((t) => titles.includes(t))

describe('ConversationsScreen search', () => {
  it('lists every chat newest first with an empty box', async () => {
    const view = await renderScreen()
    expect(shownTitles(view.texts())).toEqual(titles)
  })

  it('ranks exact, then starts with, then contains', async () => {
    const view = await renderScreen()
    const input = view.root.findByType(TextInput)
    act(() => {
      input.props.onChangeText('SYNC')
    })
    expect(shownTitles(view.texts())).toEqual(['sync', 'Sync backoff cap', 'Fix sync jitter', 'Notebook sync engine'])
  })

  it('drops the Needs you, Working and Done recently groups while searching', async () => {
    act(() => {
      useChatStore.setState({ threads: { [threadKey('conn', 'c2')]: { ...emptyThread(), status: 'running' } } })
    })
    const view = await renderScreen()
    expect(view.texts()).toContain('Working')
    act(() => {
      view.root.findByType(TextInput).props.onChangeText('sync')
    })
    expect(view.texts()).not.toContain('Working')
    expect(view.texts()).not.toContain('Done recently')
    act(() => {
      useChatStore.setState({ threads: {} })
    })
  })

  it('says nothing matched', async () => {
    const view = await renderScreen()
    act(() => {
      view.root.findByType(TextInput).props.onChangeText('zzz')
    })
    expect(view.texts()).toContain('No matches')
  })
})

describe('ConversationsScreen with child chats', () => {
  beforeEach(() => {
    mockHubOn = true
  })
  afterEach(() => {
    mockHubOn = false
  })

  it('leaves an open child out of the list while its parent is listed, and a search still finds it', async () => {
    const view = await renderScreen()
    expect(shownTitles(view.texts())).toEqual(titles.filter((t) => t !== 'sync'))
    act(() => {
      view.root.findByType(TextInput).props.onChangeText('sync')
    })
    expect(shownTitles(view.texts())[0]).toBe('sync')
  })

  it('shows the search box in a short list that leaves a child out, and not without one', async () => {
    mockRowCount = 7
    try {
      expect((await renderScreen()).root.findAllByType(TextInput)).toHaveLength(1)
      mockHubOn = false
      expect((await renderScreen()).root.findAllByType(TextInput)).toHaveLength(0)
    } finally {
      mockRowCount = titles.length
    }
  })
})
