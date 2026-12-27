/** What each adapter reports as holding an idle session's agent process. */
import { describe, expect, it, vi } from 'vitest'
import { ClaudeAdapter } from '../../src/main/provider/adapters/claude-adapter'
import { ClaudeTaskBook } from '../../src/main/provider/adapters/claude-task-book'
import { CodexAdapter } from '../../src/main/provider/adapters/codex-adapter'
import { OpencodeAcpAdapter } from '../../src/main/provider/adapters/opencode-acp-adapter'
import { StderrTail, TurnWatchdog } from '../../src/main/provider/turn-watchdog'

/* eslint-disable @typescript-eslint/no-explicit-any */

function claude(over: Record<string, unknown> = {}) {
  const adapter = new ClaudeAdapter()
  const active: any = {
    session: { threadId: 't', sessionId: 's1', runtimeMode: 'sandbox', status: 'idle' },
    query: {},
    onEvent: vi.fn(),
    pendingApprovals: new Map(),
    pendingQuestions: new Map(),
    queuedTurns: [],
    turnStartedAt: null,
    taskBook: new ClaudeTaskBook(),
    timers: 0,
    timerToolUsed: false,
    partialMessageText: new Map(),
    watchdog: new TurnWatchdog(180_000, () => {}),
    stderrTail: new StderrTail(100),
    ...over,
  }
  ;(adapter as any).sessions.set('t', active)
  const message = (msg: unknown) => (adapter as any).handleSDKMessage('t', active, msg)
  return { adapter, active, message }
}

describe('Claude', () => {
  it('holds nothing once a turn ended with nothing pending', async () => {
    expect(await claude().adapter.idleHolds('t')).toEqual([])
    expect(await new ClaudeAdapter().idleHolds('t')).toBeNull()
  })

  it.each([
    ['no_process', { query: null }],
    ['no_resume', { session: { threadId: 't' } }],
    ['turn', { turnStartedAt: 1 }],
    ['queued', { queuedTurns: [{}] }],
    ['signed_out', { signedOut: { messages: [], read: false } }],
    ['card', { pendingQuestions: new Map([['q', {}]]) }],
    ['compacting', { compaction: { id: 'c' } }],
    ['timer', { timers: 1 }],
  ])('holds for %s', async (why, over) => {
    expect(await claude(over).adapter.idleHolds('t')).toEqual([why])
  })

  it('counts a timer tool call as pending until a Stop hook lists the timers', async () => {
    const { adapter, message } = claude()
    message({
      type: 'assistant',
      parent_tool_use_id: 'sub',
      message: { content: [{ type: 'tool_use', id: 'x', name: 'ScheduleWakeup', input: {} }] },
    })
    expect(await adapter.idleHolds('t')).toEqual(['timer'])
  })

  it('holds for a background task, and for a live-update watcher the tree leaves out, not for housekeeping', async () => {
    const { adapter, message } = claude()
    const level = (tasks: unknown[]) => message({ type: 'system', subtype: 'background_tasks_changed', tasks })
    level([{ task_id: 'b1', task_type: 'local_bash', description: 'dev server' }])
    expect(await adapter.idleHolds('t')).toEqual(['background_task'])
    level([{ task_id: 'w1', task_type: 'watch', description: 'live', ambient: true }])
    expect(await adapter.idleHolds('t')).toEqual(['watcher'])
    message({ type: 'system', subtype: 'task_started', task_id: 'h1', ambient: true, skip_transcript: true })
    level([{ task_id: 'h1', task_type: 'x', description: 'tidy', ambient: true }])
    expect(await adapter.idleHolds('t')).toEqual([])
  })
})

function codex(answers: Record<string, unknown>) {
  const adapter = new CodexAdapter()
  const active: any = {
    session: { threadId: 't' },
    child: {},
    threadId: 'cx',
    turnStartedAt: null,
    activeTurnId: null,
    turnStartPromise: null,
    queuedTurns: [],
    pendingApprovals: new Map(),
    openItems: new Set(),
    agentThreads: new Set(),
    toolOutputText: new Map(),
    onEvent: vi.fn(),
  }
  ;(adapter as any).sessions.set('t', active)
  ;(adapter as any).sendRpc = async (_active: unknown, method: string) => {
    if (answers[method] instanceof Error) throw answers[method]
    return answers[method]
  }
  const item = (method: string, it: unknown) =>
    (adapter as any).handleItemLifecycle('t', active, { method, params: { item: it } })
  return { adapter, item }
}

describe('Codex', () => {
  const none = { 'thread/backgroundTerminals/list': { data: [], nextCursor: null } }

  it('holds for a command that has not completed', async () => {
    const { adapter, item } = codex(none)
    item('item/started', { type: 'commandExecution', id: 'c1', command: 'npm run dev' })
    expect(await adapter.idleHolds('t')).toEqual(['background_command'])
    item('item/completed', { type: 'commandExecution', id: 'c1', command: 'npm run dev' })
    expect(await adapter.idleHolds('t')).toEqual([])
  })

  it('holds for a background terminal, and when the app-server cannot say', async () => {
    const listed = codex({ 'thread/backgroundTerminals/list': { data: [{ processId: '1' }] } })
    expect(await listed.adapter.idleHolds('t')).toEqual(['background_command'])
    const old = codex({ 'thread/backgroundTerminals/list': new Error('unknown method') })
    expect(await old.adapter.idleHolds('t')).toBeNull()
  })

  it('holds while a spawned agent is active, not once it is idle or gone', async () => {
    const spawn = { type: 'collabAgentToolCall', id: 'a1', tool: 'spawnAgent', receiverThreadIds: ['cx2'] }
    const run = async (read: unknown) => {
      const { adapter, item } = codex({ ...none, 'thread/read': read })
      item('item/started', spawn)
      item('item/completed', spawn)
      return adapter.idleHolds('t')
    }
    expect(await run({ thread: { status: { type: 'active', activeFlags: [] } } })).toEqual(['subagent'])
    expect(await run({ thread: { status: { type: 'idle' } } })).toEqual([])
    expect(await run(new Error('thread not found'))).toEqual([])
    expect(await run(new Error('boom'))).toBeNull()
  })
})

describe('ACP agents', () => {
  const acp = (over: Record<string, unknown> = {}) => {
    const adapter = new OpencodeAcpAdapter()
    const active = {
      child: {},
      canResume: true,
      sessionId: 'ses',
      inFlightPrompt: null,
      startingPrompt: false,
      drainingQueue: false,
      turnStartedAt: null,
      queuedTurns: [],
      heldSteers: [],
      sentSteers: [],
      pendingPermissions: new Map(),
      openToolCalls: new Set(),
      ...over,
    }
    ;(adapter as any).sessions.set('t', active)
    return adapter.idleHolds('t')
  }

  it('holds for an open tool call and for an agent that cannot resume', async () => {
    expect(await acp()).toEqual([])
    expect(await acp({ openToolCalls: new Set(['c1']) })).toEqual(['background_command'])
    expect(await acp({ canResume: false })).toEqual(['no_resume'])
    expect(await acp({ queuedTurns: [{}] })).toEqual(['queued'])
    expect(await acp({ sentSteers: [{}] })).toEqual(['queued'])
  })
})
