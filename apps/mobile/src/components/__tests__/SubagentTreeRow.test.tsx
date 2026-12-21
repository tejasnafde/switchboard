/**
 * The phone's subagent tree renders the backend's nodes with the shared words
 * (`tests/fixtures/subagent-tree-cases.json`), opens a chat node, and offers
 * no Open for a task of the chat on screen.
 */
import React from 'react'
import { act } from 'react-test-renderer'
import type { RuntimeEvent } from '@shared/provider-events'
import type { SubagentChatRef, SubagentTree, SubagentTreeNode } from '@shared/subagent-tree'
import type { SwitchboardClient } from '../../lib/api'
import { renderComponent } from '../../test/render'
import { SubagentTreeRow } from '../SubagentTreeRow'

const chat = (id: string, title = id): SubagentChatRef => ({
  id,
  familyIds: [id],
  title,
  agentType: 'claude-code',
  projectPath: '/p',
  worktreePath: null,
  updatedAt: 0,
})

const node = (over: Partial<SubagentTreeNode> & { id: string }): SubagentTreeNode => ({
  kind: 'hub_child',
  title: over.id,
  label: 'Working',
  status: 'running',
  startedAt: null,
  endedAt: null,
  chat: null,
  children: [],
  ...over,
})

function fakeClient(initial: SubagentTree) {
  let tree = initial
  const handlers = new Set<(event: RuntimeEvent) => void>()
  const client = {
    subagentTree: jest.fn(async () => tree),
    onEvent: (handler: (event: RuntimeEvent) => void) => {
      handlers.add(handler)
      return () => handlers.delete(handler)
    },
  }
  const emit = (next: SubagentTree) => {
    tree = next
    for (const handler of handlers) handler({ type: 'subagent.tasks', threadId: 'p1', tasks: [] })
  }
  return { client, emit, asClient: client as unknown as SwitchboardClient }
}

const flush = () => act(async () => {})

async function renderRow(tree: SubagentTree, onOpenChat = jest.fn()) {
  const fake = fakeClient(tree)
  const root = renderComponent(<SubagentTreeRow client={fake.asClient} threadId="p1" onOpenChat={onOpenChat} />)
  await flush()
  return { ...fake, root, onOpenChat }
}

const sample: SubagentTree = {
  chatId: 'p1',
  nodes: [
    node({
      id: 'hub:c1',
      title: 'Child one',
      chat: chat('c1', 'Child one'),
      startedAt: 0,
      endedAt: 185_000,
      status: 'done',
      label: 'Settled',
      children: [
        node({ id: 'task:c1:t', kind: 'claude_task', title: 'Explore repo', label: 'Explore', chat: chat('c1') }),
      ],
    }),
    node({ id: 'task:p1:t2', kind: 'claude_task', title: 'Run tests', label: 'Shell, background', chat: chat('p1') }),
  ],
}

it('renders nothing for an empty tree', async () => {
  const { root } = await renderRow({ chatId: 'p1', nodes: [] })
  expect(root.texts()).toEqual([])
})

it('counts every node and opens to the nested rows with the shared words', async () => {
  const { root } = await renderRow(sample)
  expect(root.texts()).toContain('3 subagents · 2 running')
  await act(async () => root.byLabel('3 subagents · 2 running').props.onPress())
  const texts = root.texts()
  expect(texts).toContain('Done · Child chat · Settled')
  expect(texts).toContain('3m 05s')
  expect(texts).toContain('Running · Subagent · Explore')
  expect(texts).toContain('Running · Subagent · Shell, background')
})

it('opens a child chat and a task in another chat, but not a task of this chat', async () => {
  const { root, onOpenChat } = await renderRow(sample)
  await act(async () => root.byLabel('3 subagents · 2 running').props.onPress())
  await act(async () => root.byLabel('Open Child one').props.onPress())
  expect(onOpenChat).toHaveBeenCalledWith(chat('c1', 'Child one'))
  expect(() => root.byLabel('Open Explore repo')).not.toThrow()
  expect(() => root.byLabel('Open Run tests')).toThrow()
})

it('reads the tree again after a task change', async () => {
  jest.useFakeTimers()
  try {
    const { root, emit, client } = await renderRow({ chatId: 'p1', nodes: [] })
    emit(sample)
    await act(async () => {
      jest.advanceTimersByTime(500)
    })
    await flush()
    expect(client.subagentTree).toHaveBeenCalledTimes(2)
    expect(root.texts()).toContain('3 subagents · 2 running')
  } finally {
    jest.useRealTimers()
  }
})
