import { tmpdir } from 'node:os'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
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

/** The parent's `hub_wakes` rows: stored by `insertHubWake`, dropped once marked delivered. */
const store = vi.hoisted(() => ({
  wakes: [] as Array<{
    id: string
    parentId: string
    childId: string
    kind: string
    summary: string
    pointer: null
    createdAt: number
    deliveredRevision: number | null
    machineId: string | null
  }>,
}))

vi.mock('../../src/main/db/database', () => ({
  recordThreadSession: () => {},
  recordConversationSegment: () => {},
  updateConversationSessionId: () => {},
  saveMessageIfAbsent: () => true,
  getConversationById: (id: string) => ({ id, project_path: tmpdir(), worktree_path: null }),
  getConversationTitle: () => null,
  resolveRootThreadId: (id: string) => id,
  getConversationRuntimeMode: () => null,
  getConversationModel: () => null,
  getConversationReasoningEffort: () => null,
  getConversationAgentType: () => null,
  getConversationProviderInstanceId: () => null,
  getSetting: (key: string) => (key === 'labs.hub_children' ? 'true' : null),
  getConversationExecutionRoot: () => null,
  commitConversationExecutionRoot: () => {},
  commitConversationProviderSwitch: () => {},
  getDb: () => ({ transaction: (fn: () => void) => fn }),
  deleteUserMessage: () => {},
  isConversationArchived: () => false,
  openChildParentId: () => null,
  threadFamilyIds: (id: string) => [id],
  listHubChildren: () => [],
  lastHubWakes: () => new Map(),
  getHubChild: (id: string) => ({ childId: id, parentId: 'parent1', title: `Child ${id}`, phase: 'open' }),
  listPendingHubWakes: (parentId: string) =>
    store.wakes.filter((w) => w.parentId === parentId && w.deliveredRevision === null),
  listParentsWithPendingHubWakes: () => [],
  insertHubWake: (w: { id: string; parentId: string; childId: string; kind: string; summary: string }) => {
    store.wakes.push({ ...w, pointer: null, createdAt: Date.now(), deliveredRevision: null, machineId: null })
    return 'local'
  },
  markHubWakesDelivered: (ids: readonly string[], revision: number) => {
    for (const w of store.wakes) if (ids.includes(w.id)) w.deliveredRevision = revision
  },
  newHubRowId: (prefix: string) => `${prefix}_${store.wakes.length}`,
  getHubParent: () => null,
  getLimitResume: () => null,
}))

import { ProviderRegistry } from '../../src/main/provider/provider-registry'
import { HUB_WAKE_QUIET_MS } from '../../src/shared/hub'
import { ProviderChannels } from '../../src/shared/ipc-channels'
import type { BackendHost } from '../../src/main/backend/host'
import type { ProviderAdapter, ProviderSession, SessionStartOpts } from '../../src/main/provider/types'
import type { RuntimeEvent } from '../../src/shared/provider-events'
import type { SwitchboardMcpServer } from '../../src/main/mcp/switchboard-mcp-server'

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
  onEvent!: (e: RuntimeEvent) => void
  sends: string[] = []
  interrupts = 0
  async startSession(opts: SessionStartOpts, onEvent: (e: RuntimeEvent) => void): Promise<ProviderSession> {
    this.onEvent = onEvent
    return {
      threadId: opts.threadId,
      provider: 'claude',
      status: 'idle',
      runtimeMode: 'sandbox',
      cwd: opts.cwd,
      createdAt: 0,
    }
  }
  async sendTurn(_threadId: string, message: string): Promise<void> {
    this.sends.push(message)
  }
  async respondToRequest(): Promise<void> {}
  async interruptTurn(): Promise<void> {
    this.interrupts++
  }
  async stopSession(): Promise<void> {}
  async setRuntimeMode(): Promise<void> {}
  async isAvailable(): Promise<boolean> {
    return true
  }
}

const mcp = {
  async open() {
    return { command: 'node', args: [], env: {} }
  },
  close() {},
  agentPid: () => null,
} as unknown as SwitchboardMcpServer

async function parent() {
  const adapter = new Adapter()
  const host = new FakeHost()
  const registry = new ProviderRegistry(host, new Map([['claude', adapter]]), undefined, undefined, mcp)
  registry.registerIpcHandlers()
  await host.invoke(ProviderChannels.START_SESSION, { threadId: 'parent1', provider: 'claude', cwd: tmpdir() })
  adapter.onEvent({ type: 'status', threadId: 'parent1', status: 'idle' })
  const emit = (e: RuntimeEvent) => adapter.onEvent(e)
  const turnStarts = () => emit({ type: 'status', threadId: 'parent1', status: 'running', newTurn: true })
  const turnEnds = () => {
    emit({ type: 'turn.completed', threadId: 'parent1' })
    emit({ type: 'status', threadId: 'parent1', status: 'idle' })
  }
  const report = (childId: string) =>
    registry.hubWakes.record({
      parentId: 'parent1',
      childId,
      kind: 'report',
      summary: `${childId} is done`,
      pointer: null,
    })
  const updates = () => adapter.sends.filter((s) => s.includes('<switchboard-hub-update>'))
  return { adapter, registry, emit, turnStarts, turnEnds, report, updates }
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
})

afterEach(() => {
  vi.useRealTimers()
  store.wakes.length = 0
})

describe('hub updates at the end of the parent turn', () => {
  it('sends reports made during a turn as one update once the turn ends, never during it', async () => {
    const p = await parent()
    p.turnStarts()
    p.report('a')
    p.report('b')
    await vi.advanceTimersByTimeAsync(5 * HUB_WAKE_QUIET_MS)
    expect(p.updates()).toEqual([])
    expect(p.adapter.interrupts).toBe(0)
    p.turnEnds()
    await vi.advanceTimersByTimeAsync(0)
    expect(p.updates()).toHaveLength(1)
    expect(p.updates()[0]).toContain('a is done')
    expect(p.updates()[0]).toContain('b is done')
  })

  it('sends a report made between the turn end and the idle status', async () => {
    const p = await parent()
    p.turnStarts()
    p.emit({ type: 'turn.completed', threadId: 'parent1' })
    p.report('a')
    p.emit({ type: 'status', threadId: 'parent1', status: 'idle' })
    await vi.advanceTimersByTimeAsync(HUB_WAKE_QUIET_MS)
    expect(p.updates()).toHaveLength(1)
  })

  it('sends once when the turn end and the quiet timer both look', async () => {
    const p = await parent()
    p.turnStarts()
    p.report('a')
    p.turnEnds()
    p.turnEnds()
    await vi.advanceTimersByTimeAsync(HUB_WAKE_QUIET_MS)
    expect(p.updates()).toHaveLength(1)
    // The agent answers the update turn: its wakes are delivered.
    p.emit({ type: 'content', threadId: 'parent1', messageId: 'm1', text: 'Reading it.', streamKind: 'assistant' })
    p.turnEnds()
    await vi.advanceTimersByTimeAsync(5 * HUB_WAKE_QUIET_MS)
    expect(p.updates()).toHaveLength(1)
    expect(store.wakes.every((w) => w.deliveredRevision !== null)).toBe(true)
  })

  it('sends once a queued message held after the turn is taken back', async () => {
    const p = await parent()
    // What a dispatch with delivery 'queue' does: the message is counted as a turn of its own.
    const internals = p.registry as unknown as {
      queuedTurns: { expect(id: string, text: string, at: number): void }
      beginOutstandingTurn(threadId: string): void
    }
    p.turnStarts()
    internals.queuedTurns.expect('q1', 'later', Date.now())
    internals.beginOutstandingTurn('parent1')
    p.emit({ type: 'turn.queued', threadId: 'parent1', messageId: 'q1' })
    // Stop held the queue: the turn ended, the queued message still counts.
    p.turnEnds()
    p.report('a')
    await vi.advanceTimersByTimeAsync(5 * HUB_WAKE_QUIET_MS)
    expect(p.updates()).toEqual([])
    p.emit({ type: 'turn.dequeued', threadId: 'parent1', messageId: 'q1', reason: 'cancelled' })
    await vi.advanceTimersByTimeAsync(0)
    expect(p.updates()).toHaveLength(1)
  })

  it('still sees the parent idle after a background subagent works on past its turn', async () => {
    const p = await parent()
    p.turnStarts()
    p.turnEnds()
    // The subagent's tool call and text, after the turn that started it ended.
    p.emit({
      type: 'tool.started',
      threadId: 'parent1',
      toolId: 't1',
      toolName: 'Bash',
      input: { command: 'ls' },
      parentToolCallId: 'toolu_agent',
    })
    p.emit({
      type: 'content',
      threadId: 'parent1',
      messageId: 'sub_1',
      text: 'x',
      streamKind: 'assistant',
      parentToolCallId: 'toolu_agent',
    })
    p.report('a')
    await vi.advanceTimersByTimeAsync(HUB_WAKE_QUIET_MS)
    expect(p.updates()).toHaveLength(1)
  })

  it('does not count a background subagent step as the answer to an update turn', async () => {
    const p = await parent()
    p.report('a')
    await vi.advanceTimersByTimeAsync(HUB_WAKE_QUIET_MS)
    expect(p.updates()).toHaveLength(1)
    p.emit({
      type: 'tool.started',
      threadId: 'parent1',
      toolId: 't1',
      toolName: 'Bash',
      input: { command: 'ls' },
      parentToolCallId: 'toolu_agent',
    })
    expect(store.wakes[0].deliveredRevision).toBeNull()
    p.emit({ type: 'content', threadId: 'parent1', messageId: 'm1', text: 'Reading it.', streamKind: 'assistant' })
    expect(store.wakes[0].deliveredRevision).not.toBeNull()
  })
})
