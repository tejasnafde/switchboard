/**
 * Live assistant replies must reach SQLite, not just the provider's own
 * transcript file. Claude Code prunes and rotates those files, so a reply that
 * lived only there could become unrecoverable. The registry folds `content`
 * deltas per turn and mirrors them on turn.completed (and on a mid-turn stop,
 * where no turn.completed is coming).
 */
import { describe, it, expect, beforeEach, vi } from 'vitest'

vi.mock('../../src/main/db/provider-instances', () => ({
  resolveProviderInstance: (agentType: string, id?: string) => ({
    id: id ?? `${agentType}-default`,
    env: {},
    oauthDir: null,
  }),
  listOauthDirsForAgent: () => [],
}))

const saved: Array<{ id: string; conversationId: string; role: string; content: string }> = []
const savedAt: Array<number | undefined> = []
const activity: Array<{
  id: string
  conversationId: string
  timestamp: number
  toolCalls?: unknown
  fileDiff?: { status: string }
}> = []
const statusLines: Array<{ id: string; line: string }> = []
const reasoningRows: Array<{
  id: string
  conversationId: string
  content: string
  timestamp: number
  durationMs?: number
}> = []
// The transaction each mirror write ran in (null: none).
let openTransaction: number | null = null
let transactionCount = 0
const writeTransactions: Array<number | null> = []
vi.mock('../../src/main/db/database', () => ({
  getDb: () => ({
    transaction: (write: () => void) => () => {
      openTransaction = ++transactionCount
      try {
        write()
      } finally {
        openTransaction = null
      }
    },
  }),
  // A rotated id `uuid-1` belongs to thread `t1`.
  threadFamilyIds: (id: string) => (id === 't1' || id === 'uuid-1' ? ['t1', 'uuid-1'] : [id]),
  setConversationStatusLine: (id: string, line: string) => {
    statusLines.push({ id, line })
  },
  saveActivityMessageIfAbsent: (row: (typeof activity)[number]) => {
    writeTransactions.push(openTransaction)
    activity.push(row)
    return true
  },
  saveReasoningMessageIfAbsent: (row: (typeof reasoningRows)[number]) => {
    reasoningRows.push(row)
    return true
  },
  recordThreadSession: () => {},
  // Claude rotated this thread's session id; the root conversation is t1.
  resolveRootThreadId: (id: string) => (id === 'rotated-session' ? 't1' : id),
  updateConversationSessionId: () => {},
  saveMessageIfAbsent: (
    id: string,
    conversationId: string,
    role: string,
    content: string,
    _images?: string,
    _displayBody?: string,
    timestamp?: number,
  ) => {
    writeTransactions.push(openTransaction)
    saved.push({ id, conversationId, role, content })
    savedAt.push(timestamp)
    return true
  },
  // The registry reads "Keep file diffs" before it publishes a card.
  getSetting: () => null,
}))

import { ProviderRegistry } from '../../src/main/provider/provider-registry'
import type { RuntimeEvent, RuntimeTaskNotificationEvent } from '../../src/shared/provider-events'
import { storedToolText, STORED_TOOL_TEXT_MAX_CHARS } from '../../src/shared/turn-activity'
import { storedTaskNoticeId } from '../../src/shared/synthetic-message'

/** Drives `publish` directly - the mirror is a property of the event stream. */
const emitted: string[] = []
const events: RuntimeEvent[] = []
function makeRegistry(): { publish: (e: RuntimeEvent) => void; registry: ProviderRegistry } {
  const host = {
    handle: () => {},
    emit: (channel: string, event: RuntimeEvent) => {
      emitted.push(channel)
      events.push(event)
    },
    on: () => {},
  }
  const registry = new ProviderRegistry(host as never)
  const publish = (e: RuntimeEvent) =>
    (
      registry as unknown as {
        publish: (e: RuntimeEvent) => void
      }
    ).publish(e)
  return { publish, registry }
}

const content = (threadId: string, messageId: string, text: string, append?: boolean): RuntimeEvent =>
  ({
    type: 'content',
    threadId,
    messageId,
    text,
    append,
    streamKind: 'assistant',
  }) as RuntimeEvent

const turnEnd = (threadId: string): RuntimeEvent => ({ type: 'turn.completed', threadId }) as RuntimeEvent

describe('live assistant mirror', () => {
  beforeEach(() => {
    saved.length = 0
    savedAt.length = 0
    activity.length = 0
    statusLines.length = 0
    emitted.length = 0
    reasoningRows.length = 0
    writeTransactions.length = 0
  })

  it('persists the folded reply once the turn completes', () => {
    const { publish } = makeRegistry()
    publish(content('t1', 'm1', 'Hello'))
    publish(content('t1', 'm1', ' world', true))
    expect(saved).toHaveLength(0)

    publish(turnEnd('t1'))
    expect(saved).toEqual([{ id: 'm1', conversationId: 't1', role: 'assistant', content: 'Hello world' }])
  })

  it('stores the turn digest as the status line, without the tags', () => {
    const { publish } = makeRegistry()
    publish(content('t1', 'm1', 'Done. <agent_digest>Tests pass, PR open</agent_digest>'))
    publish(content('t1', 'm2', 'Anything else?'))
    publish(turnEnd('t1'))
    expect(statusLines).toEqual([{ id: 't1', line: 'Tests pass, PR open' }])
    expect(emitted).toContain('app:conversations-changed')
  })

  it('reports a turn in flight under any id of the thread until it completes', () => {
    const { publish, registry } = makeRegistry()
    ;(registry as unknown as { beginOutstandingTurn: (id: string) => void }).beginOutstandingTurn('t1')
    expect(registry.isTurnInFlight('uuid-1')).toBe(true)
    expect(registry.isTurnInFlight('other')).toBe(false)
    publish(turnEnd('t1'))
    expect(registry.isTurnInFlight('uuid-1')).toBe(false)
  })

  it('keeps the stored status line when a stop flushes a half-finished turn', () => {
    const { publish, registry } = makeRegistry()
    publish(content('t1', 'm1', 'Halfway through the'))
    ;(registry as unknown as { flushTurnMirror: (id: string, end: 'stop') => void }).flushTurnMirror('t1', 'stop')
    expect(saved.map((m) => m.content)).toEqual(['Halfway through the'])
    expect(statusLines).toHaveLength(0)
    expect(emitted).not.toContain('app:conversations-changed')
  })

  it('stores a finished reply while its turn stays open, and its tool calls at the turn end', () => {
    const { publish } = makeRegistry()
    const usage = (replyEnded?: boolean) =>
      ({ type: 'context_window', threadId: 't1', usedTokens: 5, maxTokens: 10, replyEnded }) as RuntimeEvent
    publish({ type: 'tool.started', threadId: 't1', toolId: 'bg', toolName: 'run', input: null } as RuntimeEvent)
    publish(content('t1', 'm1', 'Started it'))
    publish(usage())
    expect(saved).toHaveLength(0)

    publish(usage(true))
    expect(saved.map((m) => m.content)).toEqual(['Started it'])
    expect(statusLines).toEqual([{ id: 't1', line: 'Started it' }])
    expect(activity).toHaveLength(0)

    publish({ type: 'tool.completed', threadId: 't1', toolId: 'bg', output: 'ok' } as RuntimeEvent)
    publish(turnEnd('t1'))
    expect(saved).toHaveLength(1)
    expect(activity).toMatchObject([{ toolCalls: [{ id: 'bg', status: 'completed' }] }])
  })

  it('falls back to the plain-text preview when the turn has no digest', () => {
    const { publish } = makeRegistry()
    publish(content('t1', 'm1', 'Fixed **the** `login` bug'))
    publish(turnEnd('t1'))
    expect(statusLines).toEqual([{ id: 't1', line: 'Fixed the login bug' }])
  })

  it('stores nothing for a turn with no assistant text', () => {
    const { publish } = makeRegistry()
    publish(turnEnd('t1'))
    expect(statusLines).toHaveLength(0)
  })

  it('does not mirror reasoning or plan streams', () => {
    const { publish } = makeRegistry()
    publish({
      type: 'content',
      threadId: 't1',
      messageId: 'r1',
      text: 'thinking',
      streamKind: 'reasoning',
    } as RuntimeEvent)
    publish(turnEnd('t1'))
    expect(saved).toHaveLength(0)
  })

  it('skips a message that streamed only whitespace', () => {
    const { publish } = makeRegistry()
    publish(content('t1', 'm1', '   '))
    publish(turnEnd('t1'))
    expect(saved).toHaveLength(0)
  })

  it('keeps threads separate so one turn end does not flush another', () => {
    const { publish } = makeRegistry()
    publish(content('t1', 'm1', 'from one'))
    publish(content('t2', 'm2', 'from two'))
    publish(turnEnd('t1'))
    expect(saved).toEqual([{ id: 'm1', conversationId: 't1', role: 'assistant', content: 'from one' }])
  })

  it('does not re-persist a flushed turn when a later turn ends', () => {
    const { publish } = makeRegistry()
    publish(content('t1', 'm1', 'first'))
    publish(turnEnd('t1'))
    publish(turnEnd('t1'))
    expect(saved).toHaveLength(1)
  })

  it('stamps each message with its last chunk, not the turn end', () => {
    // A reload sorts by this timestamp. Stamping the whole turn at its end put
    // interim text below the final answer after a chat switch.
    vi.useFakeTimers()
    try {
      const { publish } = makeRegistry()
      vi.setSystemTime(1_000)
      publish(content('t1', 'interim', 'Looking'))
      vi.setSystemTime(90_000)
      publish(content('t1', 'interim', ' around', true))
      vi.setSystemTime(200_000)
      publish(content('t1', 'final', 'Done'))
      vi.setSystemTime(300_000)
      publish(turnEnd('t1'))
      expect(saved.map((s) => s.id)).toEqual(['interim', 'final'])
      expect(savedAt).toEqual([90_000, 200_000])
    } finally {
      vi.useRealTimers()
    }
  })

  it('writes a turn with a reply and several tool calls in one commit', () => {
    const { publish } = makeRegistry()
    publish(content('t1', 'm1', 'Done', true))
    publish({ type: 'tool.started', threadId: 't1', toolId: 'a', toolName: 'Bash', input: { command: 'ls' } })
    publish({ type: 'tool.started', threadId: 't1', toolId: 'b', toolName: 'Bash', input: { command: 'pwd' } })
    publish(turnEnd('t1'))
    expect(saved).toHaveLength(1)
    expect(activity).toHaveLength(2)
    expect(writeTransactions).toHaveLength(3)
    expect(new Set(writeTransactions).size).toBe(1)
    expect(writeTransactions[0]).not.toBeNull()
  })

  it('mirrors each tool call with its input, output and start time', () => {
    // The renderer never saves tool rows, and only Claude's transcript keeps
    // them, so without this a reopened Codex or OpenCode turn lost them.
    vi.useFakeTimers()
    try {
      const { publish } = makeRegistry()
      vi.setSystemTime(1_000)
      publish({ type: 'tool.started', threadId: 't1', toolId: 'call_1', toolName: 'Bash', input: { command: 'ls' } })
      vi.setSystemTime(2_000)
      // Codex announces a file change on item/started and again on item/completed.
      publish({ type: 'tool.started', threadId: 't1', toolId: 'call_1', toolName: 'Bash', input: { command: 'ls' } })
      publish({ type: 'tool.completed', threadId: 't1', toolId: 'call_1', output: 'a.ts' })
      expect(activity).toHaveLength(0)
      publish(turnEnd('t1'))
      expect(activity).toEqual([
        {
          id: 'tool_t1:call_1',
          conversationId: 't1',
          timestamp: 1_000,
          toolCalls: [
            {
              id: 'call_1',
              name: 'Bash',
              input: '{\n  "command": "ls"\n}',
              output: 'a.ts',
              status: 'completed',
              startedAt: 1_000,
              durationMs: 1_000,
            },
          ],
        },
      ])
    } finally {
      vi.useRealTimers()
    }
  })

  it("does not store a subagent's text as the parent's reply", () => {
    const { publish } = makeRegistry()
    publish({ ...content('t1', 'sub_1', 'Checking the lockfile.'), parentToolCallId: 'agent_1' })
    publish(turnEnd('t1'))
    expect(saved).toEqual([])
  })

  it("keeps a subagent step's Agent call and an error result on the stored row", () => {
    const { publish } = makeRegistry()
    publish({
      type: 'tool.started',
      threadId: 't1',
      toolId: 'bash_1',
      toolName: 'Bash',
      input: { command: 'npx expo-doctor' },
      parentToolCallId: 'agent_1',
    })
    publish({ type: 'tool.completed', threadId: 't1', toolId: 'bash_1', output: 'Exit code 1', isError: true })
    publish(turnEnd('t1'))
    expect(activity[0].toolCalls).toMatchObject([
      {
        id: 'bash_1',
        status: 'error',
        name: 'Bash',
        input: '{\n  "command": "npx expo-doctor"\n}',
        parentToolCallId: 'agent_1',
        output: 'Exit code 1',
        isError: true,
      },
    ])
  })

  it('stores a capped copy of a long tool input, as with the output', () => {
    const { publish } = makeRegistry()
    const long = 'x'.repeat(STORED_TOOL_TEXT_MAX_CHARS * 4)
    publish({ type: 'tool.started', threadId: 't1', toolId: 'edit_1', toolName: 'Edit', input: long })
    publish({ type: 'tool.completed', threadId: 't1', toolId: 'edit_1', output: long })
    publish(turnEnd('t1'))
    const [call] = activity[0].toolCalls as Array<{ input: string; output: string }>
    expect(call.input).toBe(storedToolText(long))
    expect(call.output).toBe(storedToolText(long))
    expect(call.input.length).toBeLessThan(STORED_TOOL_TEXT_MAX_CHARS + 100)
  })

  it('mirrors a changed-file card as it is published, and skips an oversized one', async () => {
    const { publish, registry } = makeRegistry()
    const edit = (relPath: string, newContent: string) => ({
      type: 'file.edited' as const,
      threadId: 't1',
      turnId: 'ab-1',
      fileEditId: `ab-1:${relPath}`,
      repoRoot: '/repo',
      relPath,
      changeKind: 'modify' as const,
      oldContent: 'old',
      newContent,
    })
    ;(registry as unknown as { checkpoints: unknown }).checkpoints = {
      finishTurn: async () => [edit('a.ts', 'new'), edit('huge.bin', 'x'.repeat(3 * 1024 * 1024))],
      clear: () => {},
    }
    vi.useFakeTimers({ toFake: ['Date'] })
    try {
      vi.setSystemTime(5_000)
      publish(turnEnd('t1'))
      // The diff finishes later; a message sent meanwhile must still sort after the cards.
      vi.setSystemTime(9_000)
      await vi.waitFor(() => expect(activity).toHaveLength(1))
    } finally {
      vi.useRealTimers()
    }
    expect(activity[0]).toMatchObject({
      id: 'filediff_ab-1:a.ts',
      conversationId: 't1',
      timestamp: 5_000,
      fileDiff: { relPath: 'a.ts', oldContent: 'old', newContent: 'new', status: 'pending' },
    })
  })
})

describe('live task notice mirror', () => {
  beforeEach(() => {
    saved.length = 0
    savedAt.length = 0
  })

  const notice = (overrides: Partial<RuntimeTaskNotificationEvent> = {}): RuntimeEvent => ({
    type: 'task.notification',
    threadId: 't1',
    messageId: 'task_u1',
    taskId: 'b1',
    status: 'failed',
    summary: 'Build failed',
    outputFile: '/tmp/b1.output',
    at: 1_000,
    ...overrides,
  })

  it('stores the notice as its transcript text, at its own time', () => {
    const { publish } = makeRegistry()
    publish(notice())
    expect(saved).toEqual([
      {
        id: storedTaskNoticeId('t1', 'task_u1'),
        conversationId: 't1',
        role: 'user',
        content:
          '<task-notification>\n<task-id>b1</task-id>\n<output-file>/tmp/b1.output</output-file>\n<status>failed</status>\n<summary>Build failed</summary>\n</task-notification>',
      },
    ])
    expect(savedAt).toEqual([1_000])
  })

  it('keeps every notice one task reports, and one row per replayed notice', () => {
    const { publish } = makeRegistry()
    publish(notice({ messageId: 'task_u1', status: 'completed', summary: 'Monitor event: "deploy"' }))
    publish(notice({ messageId: 'task_u2', status: 'completed', summary: 'Monitor "deploy" stream ended', at: 2_000 }))
    publish(notice({ messageId: 'task_u2', status: 'completed', summary: 'Monitor "deploy" stream ended', at: 2_000 }))
    // The replay reaches the store under the same id, where INSERT OR IGNORE drops it.
    expect(saved.map((row) => row.id)).toEqual([
      storedTaskNoticeId('t1', 'task_u1'),
      storedTaskNoticeId('t1', 'task_u2'),
      storedTaskNoticeId('t1', 'task_u2'),
    ])
  })

  it('stores a notice from a rotated session id under the root conversation', () => {
    const { publish } = makeRegistry()
    publish(notice({ threadId: 'rotated-session' }))
    expect(saved).toEqual([expect.objectContaining({ id: storedTaskNoticeId('t1', 'task_u1'), conversationId: 't1' })])
  })
})

describe('reasoning mirror', () => {
  beforeEach(() => {
    saved.length = 0
    activity.length = 0
    statusLines.length = 0
    reasoningRows.length = 0
    vi.useRealTimers()
  })

  const thinking = (threadId: string, messageId: string, text: string, append?: boolean): RuntimeEvent =>
    ({ type: 'content', threadId, messageId, text, append, streamKind: 'reasoning' }) as RuntimeEvent

  it('stores thinking as its own row with how long it took, never as the reply', () => {
    vi.useFakeTimers()
    vi.setSystemTime(1_000)
    const { publish } = makeRegistry()
    publish(thinking('t1', 'think_1', 'Weighing'))
    publish(thinking('t1', 'think_1', ' options', true))
    vi.setSystemTime(7_000)
    publish(content('t1', 'm1', 'Done.'))
    publish(turnEnd('t1'))
    expect(reasoningRows).toEqual([
      { id: 'think_1', conversationId: 't1', content: 'Weighing options', timestamp: 1_000, durationMs: 6_000 },
    ])
    expect(saved.map((m) => m.id)).toEqual(['m1'])
    expect(statusLines).toEqual([{ id: 't1', line: 'Done.' }])
  })

  it('leaves Switchboard notices on the reasoning stream unstored, as before', () => {
    const { publish } = makeRegistry()
    publish(thinking('t1', 'sys_retry_1', '(Retrying)'))
    publish(turnEnd('t1'))
    expect(reasoningRows).toEqual([])
  })

  it('stores a tool call with its status and duration', () => {
    vi.useFakeTimers()
    vi.setSystemTime(1_000)
    const { publish } = makeRegistry()
    publish({ type: 'tool.started', threadId: 't1', toolId: 'c1', toolName: 'Bash', input: {} } as RuntimeEvent)
    vi.setSystemTime(1_400)
    publish({ type: 'tool.completed', threadId: 't1', toolId: 'c1', output: '' } as RuntimeEvent)
    publish(turnEnd('t1'))
    expect(activity[0].toolCalls).toMatchObject([{ id: 'c1', status: 'completed', startedAt: 1_000, durationMs: 400 }])
  })
})

describe('a long output of a running turn', () => {
  it('is sent with its tool name, and can be read before the turn is stored', () => {
    const { publish, registry } = makeRegistry()
    const output = 'x'.repeat(5_000)
    publish({ type: 'tool.started', threadId: 't1', toolId: 'live_1', toolName: 'Bash', input: { command: 'ls' } })
    expect(registry.pendingToolCall('t1', 'live_1')).toMatchObject({ name: 'Bash', status: 'running' })
    publish({ type: 'tool.completed', threadId: 't1', toolId: 'live_1', output })
    expect(events.findLast((e) => e?.type === 'tool.completed')).toMatchObject({ toolName: 'Bash', output })
    expect(registry.pendingToolCall('t1', 'live_1')).toMatchObject({ output, status: 'completed' })
    publish({ type: 'turn.completed', threadId: 't1' } as RuntimeEvent)
    expect(registry.pendingToolCall('t1', 'live_1')).toBeNull()
  })
})
