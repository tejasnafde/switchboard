import { describe, expect, it } from 'vitest'
import cases from '../fixtures/subagent-tree-cases.json'
import {
  capSubagentTree,
  flattenSubagentTree,
  formatSubagentRunningTime,
  hubChildNodeStatus,
  parseSubagentTree,
  splitHubNodes,
  runningSubagentCount,
  startedChatNodeStatus,
  subagentKindWord,
  subagentRunningMs,
  subagentStatusWord,
  taskNodes,
  type SubagentChatRef,
  type SubagentNodeKind,
  type SubagentNodeStatus,
  type SubagentTask,
  type SubagentTreeNode,
} from '../../src/shared/subagent-tree'

const owner: SubagentChatRef = {
  id: 'agent_1',
  familyIds: ['agent_1', 'uuid-1'],
  title: 'Parent',
  agentType: 'claude-code',
  projectPath: '/p',
  worktreePath: null,
  updatedAt: 1,
}

const task = (over: Partial<SubagentTask> & { taskId: string }): SubagentTask => ({
  description: over.taskId,
  status: 'running',
  background: false,
  startedAt: 1000,
  ...over,
})

describe('shared fixture (Android runs the same cases)', () => {
  it.each(cases.runningTime)('formats $ms ms as $text', ({ ms, text }) => {
    expect(formatSubagentRunningTime(ms)).toBe(text)
  })
  it.each(cases.statusWords)('names $status', ({ status, text }) => {
    expect(subagentStatusWord(status as SubagentNodeStatus)).toBe(text)
  })
  it.each(cases.kindWords)('names $kind', ({ kind, text }) => {
    expect(subagentKindWord(kind as SubagentNodeKind)).toBe(text)
  })
  it.each(cases.hubStatus)('maps hub state $state to $status', ({ state, status }) => {
    expect(hubChildNodeStatus(state)).toBe(status)
  })
})

describe('taskNodes', () => {
  it('nests a task under the subagent that launched it, and keeps an unknown parent at the top', () => {
    const nodes = taskNodes(owner, [
      task({ taskId: 'a', subagentType: 'Explore' }),
      task({ taskId: 'b', parentTaskId: 'a', taskType: 'local_bash', background: true }),
      task({ taskId: 'c', parentTaskId: 'gone' }),
    ])
    expect(nodes.map((n) => n.id)).toEqual(['task:agent_1:a', 'task:agent_1:c'])
    expect(nodes[0].children.map((n) => n.taskId)).toEqual(['b'])
    expect(nodes[0].label).toBe('Explore')
    expect(nodes[0].children[0].label).toBe('Shell, background')
    expect(nodes[0].children[0].background).toBe(true)
    expect(nodes[0].chat).toBe(owner)
  })

  it('never loops on tasks that name each other as parent', () => {
    const nodes = taskNodes(owner, [task({ taskId: 'a', parentTaskId: 'b' }), task({ taskId: 'b', parentTaskId: 'a' })])
    expect(flattenSubagentTree(nodes)).toHaveLength(2)
  })

  it('carries the end and status of an ended task', () => {
    const [n] = taskNodes(owner, [task({ taskId: 'a', status: 'failed', endedAt: 4000 })])
    expect(n.status).toBe('failed')
    expect(subagentRunningMs(n, 99_999)).toBe(3000)
  })
})

describe('statuses and counts', () => {
  it('a started chat waits on an open card before it counts as running', () => {
    expect(startedChatNodeStatus({ running: true, blockingRequest: true })).toBe('waiting')
    expect(startedChatNodeStatus({ running: true, blockingRequest: false })).toBe('running')
    expect(startedChatNodeStatus({ running: false, blockingRequest: false })).toBe('idle')
  })

  it('counts running nodes at every depth', () => {
    const nodes = taskNodes(owner, [
      task({ taskId: 'a' }),
      task({ taskId: 'b', parentTaskId: 'a' }),
      task({ taskId: 'c', status: 'done', endedAt: 2000 }),
    ])
    expect(runningSubagentCount(nodes)).toBe(2)
  })

  it('has no running time without a start', () => {
    expect(subagentRunningMs({ startedAt: null, endedAt: null }, 5)).toBeNull()
    expect(subagentRunningMs({ startedAt: 10, endedAt: null }, 25)).toBe(15)
  })
})

describe('capSubagentTree', () => {
  it('keeps the first nodes depth first', () => {
    const nodes = taskNodes(owner, [
      task({ taskId: 'a' }),
      task({ taskId: 'b', parentTaskId: 'a' }),
      task({ taskId: 'c' }),
    ])
    const capped = capSubagentTree(nodes, 2)
    expect(flattenSubagentTree(capped).map((n) => n.taskId)).toEqual(['a', 'b'])
  })
})

describe('parseSubagentTree', () => {
  const node: SubagentTreeNode = {
    id: 'hub:c1',
    kind: 'hub_child',
    title: 'Child',
    label: 'Working',
    status: 'running',
    startedAt: 5,
    endedAt: null,
    chat: owner,
    children: [],
  }

  it('reads what the backend sends', () => {
    expect(parseSubagentTree({ chatId: 'agent_1', nodes: [node] })).toEqual({ chatId: 'agent_1', nodes: [node] })
  })

  it('drops a node it cannot read and keeps the rest', () => {
    const tree = parseSubagentTree({
      chatId: 'x',
      nodes: [node, { id: 'bad', kind: 'nope', status: 'running' }, { ...node, id: 'n2', status: 'unknown' }],
    })
    expect(tree?.nodes.map((n) => n.id)).toEqual(['hub:c1'])
  })

  it('gives a chat ref with no family ids its own id', () => {
    const tree = parseSubagentTree({ chatId: 'x', nodes: [{ ...node, chat: { id: 'c9' } }] })
    expect(tree?.nodes[0].chat).toMatchObject({ id: 'c9', familyIds: ['c9'], agentType: 'claude-code' })
  })

  it('is null for anything that is not a tree', () => {
    expect(parseSubagentTree(null)).toBeNull()
    expect(parseSubagentTree({ nodes: [] })).toBeNull()
    expect(parseSubagentTree({ chatId: 'x', nodes: 'no' })).toBeNull()
  })
})

describe('splitHubNodes', () => {
  it('keys hub children by chat id and leaves started chats and tasks in order', () => {
    const chat = (id: string) => ({
      id,
      familyIds: [id],
      title: id,
      agentType: 'codex',
      projectPath: '/p',
      updatedAt: 0,
    })
    const node = (id: string, kind: SubagentTreeNode['kind']): SubagentTreeNode => ({
      id,
      kind,
      title: id,
      label: '',
      status: 'running',
      startedAt: 0,
      endedAt: null,
      chat: chat(id),
      children: [],
    })
    const { hub, rest } = splitHubNodes([node('t', 'claude_task'), node('h', 'hub_child'), node('s', 'started_chat')])
    expect([...hub.keys()]).toEqual(['h'])
    expect(rest.map((n) => n.id)).toEqual(['t', 's'])
  })
})
