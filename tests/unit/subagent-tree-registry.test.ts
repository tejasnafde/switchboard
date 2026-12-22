/**
 * The subagent tree against the real registry: a chat's own Claude tasks from
 * `subagent.tasks`, its hub children with their own tasks, and the chats its
 * agent started with start_chat, served on `provider:subagent-tree`.
 */
import { describe, expect, it, vi } from 'vitest'
import './helpers/registry-session-mocks'

vi.mock('../../src/main/db/provider-instances', () => ({
  resolveProviderInstance: (agentType: string, id?: string) => ({
    id: id ?? `${agentType}-default`,
    agentType,
    displayName: id ?? `${agentType}-default`,
    enabled: true,
    env: {},
    oauthDir: null,
  }),
  getProviderInstanceFull: () => null,
  listOauthDirsForAgent: () => [],
}))

vi.mock('../../src/main/provider/remote-gate', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/main/provider/remote-gate')>()
  return { ...actual, remoteProviderLoginPrompt: () => null }
})

const db = vi.hoisted(() => ({
  children: [] as Array<{
    childId: string
    parentId: string
    title: string
    phase: string
    grantedMode?: string
    createdAt?: number
    settledAt?: number | null
  }>,
  bridgeChildren: new Map<string, Array<{ conversationId: string; createdAt: number }>>(),
  wakes: [] as Array<Record<string, unknown>>,
  /** `lastHubWakes`: each child's last wake to its parent. */
  lastWakes: new Map<string, { kind: string; summary: string }>(),
  held: new Map<string, string | null>(),
  /** `conversations.session_id`, which a restart reads to resume a child. */
  sessionIds: new Map<string, string>(),
  /** `conversations.runtime_mode`, written even with no session. */
  modes: new Map<string, string>(),
  archived: new Set<string>(),
}))

vi.mock('../../src/main/db/database', () => ({
  recordThreadSession: () => {},
  recordConversationSegment: () => {},
  updateConversationSessionId: () => {},
  saveMessageIfAbsent: () => true,
  rewriteSystemMarker: () => null,
  getConversationById: (id: string) => ({
    id,
    project_path: process.cwd(),
    agent_type: 'claude-code',
    session_id: db.sessionIds.get(id) ?? null,
  }),
  getConversationTitle: () => null,
  resolveRootThreadId: (id: string) => id,
  getConversationRuntimeMode: (id: string) => db.modes.get(id) ?? null,
  getConversationModel: () => null,
  getConversationReasoningEffort: () => null,
  getConversationAgentType: () => null,
  getConversationProviderInstanceId: () => null,
  getSetting: (key: string) => (key === 'labs.hub_children' ? 'true' : null),
  getConversationExecutionRoot: () => null,
  commitConversationExecutionRoot: () => {},
  commitConversationProviderSwitch: () => {},
  getDb: () => ({}),
  deleteUserMessage: () => {},
  isConversationArchived: (id: string) => db.archived.has(id),
  openChildParentId: (id: string) => db.children.find((c) => c.childId === id)?.parentId ?? null,
  listHubChildrenInPhase: (phase: string) => db.children.filter((c) => c.phase === phase),
  listHubChildren: (parentId: string) => db.children.filter((c) => c.parentId === parentId && c.phase !== 'settled'),
  getHubChild: (id: string) => db.children.find((c) => c.childId === id) ?? null,
  threadFamilyIds: (id: string) => [id],
  lastHubWakes: () => new Map(db.lastWakes),
  listPendingHubWakes: () => [],
  listParentsWithPendingHubWakes: () => [],
  insertHubWake: (w: Record<string, unknown>) => db.wakes.push(w),
  newHubRowId: (prefix: string) => `${prefix}_${db.wakes.length}`,
  getHubParent: (id: string) =>
    db.held.has(id) ? { parentId: id, held: true, heldReason: db.held.get(id), heldAt: 0 } : null,
  setHubParentHeld: (id: string, held: boolean, reason: string | null = null) => {
    if (held) db.held.set(id, reason)
    else db.held.delete(id)
  },
}))

vi.mock('../../src/main/db/bridge', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/main/db/bridge')>()
  return { ...actual, listBridgeChildren: (id: string) => db.bridgeChildren.get(id) ?? [] }
})

import { ProviderRegistry } from '../../src/main/provider/provider-registry'
import { ProviderChannels } from '../../src/shared/ipc-channels'
import type { BackendHost } from '../../src/main/backend/host'
import type { ProviderAdapter, ProviderSession, SessionStartOpts } from '../../src/main/provider/types'
import type { RuntimeEvent, RuntimeMode } from '../../src/shared/provider-events'
import type { SwitchboardMcpServer } from '../../src/main/mcp/switchboard-mcp-server'
import type { McpTool } from '../../src/main/mcp/mcp-session'
import { runningSubagentCount, type SubagentTask, type SubagentTree } from '../../src/shared/subagent-tree'
import { childStateLabel, childStateWord, type ChildState } from '../../src/shared/hub'

class FakeHost implements BackendHost {
  private readonly handlers = new Map<string, (...args: unknown[]) => unknown>()
  handle(channel: string, fn: (...args: unknown[]) => unknown): void {
    this.handlers.set(channel, fn)
  }
  on(): void {}
  emit(): void {}
  async invoke<T>(channel: string, ...args: unknown[]): Promise<T> {
    const fn = this.handlers.get(channel)
    if (!fn) throw new Error(`no handler registered for ${channel}`)
    return (await fn(...args)) as T
  }
}

class Adapter implements ProviderAdapter {
  readonly provider = 'claude' as const
  emit = new Map<string, (e: RuntimeEvent) => void>()
  starts: SessionStartOpts[] = []
  interrupted: string[] = []
  mode: RuntimeMode = 'full-access'
  /** How long an interrupt takes, so a serial cascade would show. */
  interruptMs = 0
  async startSession(opts: SessionStartOpts, onEvent: (e: RuntimeEvent) => void): Promise<ProviderSession> {
    this.starts.push(opts)
    this.emit.set(opts.threadId, onEvent)
    return {
      threadId: opts.threadId,
      provider: 'claude',
      status: 'idle',
      runtimeMode: 'sandbox',
      cwd: opts.cwd,
      createdAt: 0,
    }
  }
  async sendTurn(): Promise<void> {}
  async respondToRequest(): Promise<void> {}
  async interruptTurn(threadId: string): Promise<void> {
    await new Promise((r) => setTimeout(r, this.interruptMs))
    this.interrupted.push(threadId)
    this.emit.get(threadId)?.({ type: 'turn.completed', threadId })
    this.emit.get(threadId)?.({ type: 'status', threadId, status: 'idle' })
  }
  async stopSession(): Promise<void> {}
  async setRuntimeMode(): Promise<void> {}
  runtimeModeOf(): RuntimeMode {
    return this.mode
  }
  async isAvailable(): Promise<boolean> {
    return true
  }
}

function fakeMcp() {
  const opened = new Map<string, McpTool[]>()
  const server = {
    async open(threadId: string, tools: () => McpTool[]) {
      opened.set(threadId, tools())
      return { command: 'node', args: [], env: {} }
    },
    close() {},
    agentPid: () => null,
  }
  return { opened, server: server as unknown as SwitchboardMcpServer }
}

async function setup(childCount = 2) {
  db.children = Array.from({ length: childCount }, (_, i) => ({
    childId: `child${i + 1}`,
    parentId: 'parent1',
    title: `Child ${i + 1}`,
    phase: 'open',
    createdAt: 1000 + i,
    settledAt: null,
  }))
  db.bridgeChildren.clear()
  db.wakes.length = 0
  db.lastWakes.clear()
  db.held.clear()
  db.sessionIds.clear()
  db.modes.clear()
  db.archived.clear()
  const host = new FakeHost()
  const adapter = new Adapter()
  const mcp = fakeMcp()
  const registry = new ProviderRegistry(host, new Map([['claude', adapter]]), undefined, undefined, mcp.server)
  registry.registerIpcHandlers()
  for (const threadId of ['parent1', ...db.children.map((c) => c.childId)])
    await host.invoke(ProviderChannels.START_SESSION, { threadId, provider: 'claude', cwd: process.cwd() })
  const busy = (threadId: string) =>
    adapter.emit.get(threadId)!({ type: 'status', threadId, status: 'running', newTurn: true })
  const event = (e: RuntimeEvent) => adapter.emit.get(e.threadId)!(e)
  /** The child got its brief, or a message from its parent. */
  const task = (childId: string) => registry['hubNotes'].task(childId)
  const tool = (threadId: string, name: string) => mcp.opened.get(threadId)!.find((t) => t.name === name)!
  return { host, adapter, registry, busy, event, task, tool }
}

const task = (taskId: string, over: Partial<SubagentTask> = {}): SubagentTask => ({
  taskId,
  description: `do ${taskId}`,
  status: 'running',
  background: false,
  startedAt: 5,
  ...over,
})

describe('provider:subagent-tree', () => {
  it('joins the chat own tasks, its hub children with their tasks, and the chats it started', async () => {
    const { host, event, busy } = await setup(1)
    await host.invoke(ProviderChannels.START_SESSION, { threadId: 'started1', provider: 'claude', cwd: process.cwd() })
    db.bridgeChildren.set('parent1', [{ conversationId: 'started1', createdAt: 2000 }])
    event({ type: 'subagent.tasks', threadId: 'parent1', tasks: [task('a'), task('b', { parentTaskId: 'a' })] })
    event({ type: 'subagent.tasks', threadId: 'child1', tasks: [task('c', { status: 'done', endedAt: 9 })] })
    busy('started1')

    const tree = await host.invoke<SubagentTree>(ProviderChannels.SUBAGENT_TREE, 'parent1')
    expect(tree.chatId).toBe('parent1')
    expect(tree.nodes.map((n) => [n.id, n.kind, n.status])).toEqual([
      ['task:parent1:a', 'claude_task', 'running'],
      ['hub:child1', 'hub_child', expect.any(String)],
      ['chat:started1', 'started_chat', 'running'],
    ])
    expect(tree.nodes[0].children.map((n) => n.taskId)).toEqual(['b'])
    const hub = tree.nodes[1]
    expect(hub).toMatchObject({ title: 'Child 1', startedAt: 1000, endedAt: null, chat: { id: 'child1' } })
    expect(hub.children).toEqual([expect.objectContaining({ id: 'task:child1:c', status: 'done', endedAt: 9 })])
    expect(tree.nodes[2]).toMatchObject({ label: 'Working', startedAt: 2000, chat: { id: 'started1' } })
  })

  it('replaces a thread task list on each event and keeps it after the session stops', async () => {
    const { host, event } = await setup(0)
    event({ type: 'subagent.tasks', threadId: 'parent1', tasks: [task('a'), task('b')] })
    event({ type: 'subagent.tasks', threadId: 'parent1', tasks: [task('a', { status: 'stopped', endedAt: 7 })] })
    await host.invoke(ProviderChannels.STOP_SESSION, 'parent1')
    const tree = await host.invoke<SubagentTree>(ProviderChannels.SUBAGENT_TREE, 'parent1')
    expect(tree.nodes).toEqual([expect.objectContaining({ taskId: 'a', status: 'stopped' })])
  })

  it('is empty for a chat with nothing under it, and never loops on chats that started each other', async () => {
    const { host } = await setup(0)
    expect(await host.invoke(ProviderChannels.SUBAGENT_TREE, 'lonely')).toEqual({ chatId: 'lonely', nodes: [] })
    db.bridgeChildren.set('x', [{ conversationId: 'y', createdAt: 1 }])
    db.bridgeChildren.set('y', [{ conversationId: 'x', createdAt: 2 }])
    const tree = await host.invoke<SubagentTree>(ProviderChannels.SUBAGENT_TREE, 'x')
    expect(tree.nodes.map((n) => n.id)).toEqual(['chat:y'])
    expect(tree.nodes[0].children).toEqual([])
  })

  it('refuses a call without a thread id', async () => {
    const { host } = await setup(0)
    await expect(host.invoke(ProviderChannels.SUBAGENT_TREE, '')).rejects.toThrow(/threadId required/)
  })

  it('has one node per unsettled hub child in every state, worded as the sidebar words it', async () => {
    const { host, registry, busy, event } = await setup(8)
    const phases: Record<string, string> = { child7: 'starting', child8: 'failed_start' }
    for (const c of db.children) c.phase = phases[c.childId] ?? 'open'
    db.children.push({ childId: 'child9', parentId: 'parent1', title: 'Child 9', phase: 'settled', settledAt: 50 })
    db.lastWakes.set('child2', { kind: 'question', summary: 'Which one?' })
    db.lastWakes.set('child3', { kind: 'report', summary: 'Done.' })
    db.lastWakes.set('child4', { kind: 'blocked', summary: 'Stuck.' })
    db.lastWakes.set('child5', { kind: 'failed', summary: 'Broke.' })
    busy('child1')
    event({
      type: 'request.opened',
      threadId: 'child6',
      requestId: 'r1',
      requestType: 'command',
      toolName: 'Bash',
      detail: 'ls',
    })

    const views = registry.hubView('parent1').children
    const tree = await host.invoke<SubagentTree>(ProviderChannels.SUBAGENT_TREE, 'parent1')
    const expected: Record<string, ChildState> = {
      child1: 'working',
      child2: 'asked_hub',
      child3: 'result_ready',
      child4: 'blocked',
      child5: 'failed',
      child6: 'needs_you',
      child7: 'starting',
      child8: 'failed',
    }
    expect(Object.fromEntries(views.map((v) => [v.chat.id, v.state]))).toEqual(expected)
    const hubNodes = tree.nodes.filter((n) => n.kind === 'hub_child')
    expect(hubNodes.map((n) => n.id)).toEqual(Object.keys(expected).map((id) => `hub:${id}`))
    for (const view of views) {
      const node = hubNodes.find((n) => n.id === `hub:${view.chat.id}`)!
      expect(node.label).toBe(childStateWord(view))
      expect(node.label).toBe(childStateLabel(view))
    }
    expect(runningSubagentCount(tree.nodes)).toBe(2)
  })

  it('shows a paused child as idle and a reported one as done, as the sidebar dots do', async () => {
    const { host } = await setup(2)
    db.lastWakes.set('child2', { kind: 'report', summary: 'Done.' })
    const tree = await host.invoke<SubagentTree>(ProviderChannels.SUBAGENT_TREE, 'parent1')
    expect(tree.nodes.map((n) => [n.label, n.status])).toEqual([
      ['Paused', 'idle'],
      ['Result ready', 'done'],
    ])
  })
})
