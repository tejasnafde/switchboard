/**
 * First tests for the mobile chat store. Covers the two device-found bugs
 * (streamed text duplicating, tool spinners never settling) and the event
 * coalescing that keeps a phone from rendering once per token.
 */
import { formatApprovalResultMarker } from '../../src/shared/agent-approval-cards'
import { formatMergeBackMarker, type MergeBackRow } from '../../src/shared/merge-back'
import { echoMessageId } from '../../src/shared/provider-events'
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import {
  useChatStore,
  flushQueue,
  resetQueue,
  statusMark,
  threadKey,
  type FeedItem,
} from '../../apps/mobile/src/stores/chat'
import { historyToItems, mergeHistoryItems } from '../../apps/mobile/src/lib/thread-history'
import type { RuntimeEvent } from '../../src/shared/provider-events'

const CONN = 'conn-1'
const THREAD = 'thread-1'
const KEY = threadKey(CONN, THREAD)

function content(text: string, messageId = 'msg-1'): RuntimeEvent {
  return { type: 'content', threadId: THREAD, messageId, streamKind: 'assistant', text } as RuntimeEvent
}

function items(): FeedItem[] {
  return useChatStore.getState().threads[KEY]?.items ?? []
}

function ingest(e: RuntimeEvent): void {
  useChatStore.getState().ingest(CONN, e)
}

beforeEach(() => {
  vi.useFakeTimers()
  resetQueue()
  useChatStore.setState({ threads: {}, activeKey: KEY })
})

afterEach(() => {
  resetQueue()
  vi.useRealTimers()
})

describe('content events replace rather than append', () => {
  it('keeps the latest accumulated text instead of concatenating deltas', () => {
    // Adapters emit the FULL accumulated text per delta, so appending produced
    // "HeHelHello" on the device.
    ingest(content('He'))
    ingest(content('Hel'))
    ingest(content('Hello'))
    flushQueue()

    const text = items().filter((i) => i.kind === 'text')
    expect(text).toHaveLength(1)
    expect(text[0]).toMatchObject({ text: 'Hello' })
  })

  it('keeps separate messages separate', () => {
    ingest(content('first', 'msg-1'))
    ingest(content('second', 'msg-2'))
    flushQueue()

    expect(
      items()
        .filter((i) => i.kind === 'text')
        .map((i) => (i as { text: string }).text),
    ).toEqual(['first', 'second'])
  })
})

describe('coalescing', () => {
  it('applies a burst of deltas in a single store write', () => {
    let writes = 0
    const unsub = useChatStore.subscribe(() => {
      writes++
    })
    for (let i = 0; i < 50; i++) ingest(content('x'.repeat(i + 1)))
    expect(writes).toBe(0) // nothing applied yet - still queued

    vi.advanceTimersByTime(60)
    unsub()

    expect(writes).toBe(1)
    expect((items()[0] as { text: string }).text).toBe('x'.repeat(50))
  })

  it('preserves order when tool events interleave with deltas', () => {
    ingest(content('thinking'))
    ingest({ type: 'tool.started', threadId: THREAD, toolId: 'a', toolName: 'Bash', input: {} } as RuntimeEvent)
    ingest(content('thinking more')) // collapses into the earlier delta in place
    flushQueue()

    expect(items().map((i) => i.kind)).toEqual(['text', 'tool'])
    expect((items()[0] as { text: string }).text).toBe('thinking more')
  })

  it('flushes immediately for events a human is waiting on', () => {
    ingest(content('partial'))
    ingest({
      type: 'request.opened',
      threadId: THREAD,
      requestId: 'r1',
      toolName: 'Write',
      detail: 'file.ts',
      requestType: 'tool',
    } as RuntimeEvent)

    // No timer advance: the approval must already be on screen, and the text
    // queued ahead of it must not have been reordered behind it.
    expect(items().map((i) => i.kind)).toEqual(['text', 'approval'])
  })
})

describe('a tool output sent as a preview', () => {
  it('is marked, so the row can load the rest', () => {
    ingest({ type: 'tool.started', threadId: THREAD, toolId: 'a', toolName: 'Bash', input: {} } as RuntimeEvent)
    ingest({ type: 'tool.completed', threadId: THREAD, toolId: 'a', output: 'start', preview: true } as RuntimeEvent)
    flushQueue()
    expect(items()[0]).toMatchObject({ id: 't-a', output: 'start', preview: true, state: 'done' })
  })
})

describe('turn.completed settles in-flight cards', () => {
  it('stops a tool spinner even when tool.completed never arrived', () => {
    ingest({ type: 'tool.started', threadId: THREAD, toolId: 'a', toolName: 'Bash', input: {} } as RuntimeEvent)
    flushQueue()
    expect((items()[0] as { state: string }).state).toBe('running')

    ingest({ type: 'turn.completed', threadId: THREAD, durationMs: 1200 } as RuntimeEvent)
    flushQueue()

    expect((items()[0] as { state: string }).state).toBe('done')
    expect(useChatStore.getState().threads[KEY].status).toBe('idle')
  })

  it('marks streamed text done and stamps duration on the last assistant text', () => {
    ingest(content('done text'))
    ingest({ type: 'turn.completed', threadId: THREAD, durationMs: 950 } as RuntimeEvent)
    flushQueue()

    expect(items()[0]).toMatchObject({ kind: 'text', done: true, durationMs: 950 })
  })
})

describe('unread counting', () => {
  it('does not bump unread for the thread on screen', () => {
    ingest(content('hi'))
    flushQueue()
    expect(useChatStore.getState().threads[KEY].unread).toBe(0)
  })

  it('bumps once per assistant message for a background thread', () => {
    useChatStore.setState({ activeKey: 'other' })
    ingest(content('a', 'msg-1'))
    ingest(content('aa', 'msg-1')) // same message, still one unread
    ingest(content('b', 'msg-2'))
    flushQueue()

    expect(useChatStore.getState().threads[KEY].unread).toBe(2)
  })
})

/**
 * A user turn is appended optimistically by the sender AND broadcast back by
 * the backend. Both must land on one bubble.
 *
 * The old defence was a set of "origins I sent", consulted on arrival. It broke
 * whenever that set and the arriving event were not in the same place: a hot
 * reload, a remount, a second panel claiming the event, or a restart with the
 * message still queued. Deriving the id from the origin makes the collapse a
 * property of the data instead.
 */
describe('user.message echo', () => {
  const KEY = threadKey('c1', 't1')

  beforeEach(() => {
    resetQueue()
    useChatStore.setState({ threads: {}, activeKey: null })
  })

  it('collapses the echo onto the optimistic bubble', () => {
    const origin = 'm-123'
    useChatStore.getState().addUserMessage(KEY, 'hello', undefined, echoMessageId(origin))
    useChatStore.getState().ingestNow('c1', {
      type: 'user.message',
      threadId: 't1',
      text: 'hello',
      origin,
      at: Date.now(),
    })
    const users = useChatStore.getState().threads[KEY].items.filter((i) => i.kind === 'user')
    expect(users).toHaveLength(1)
  })

  it('shows the backend handoff marker before the turn, once, for its own send too', () => {
    const origin = 'm-789'
    useChatStore.getState().addUserMessage(KEY, 'next', undefined, echoMessageId(origin))
    const event = {
      type: 'user.message' as const,
      threadId: 't1',
      text: 'Conversation so far:\nuser: q\n\nRespond to the latest user message, using the conversation above as context.\n\nnext',
      displayBody: 'next',
      origin,
      at: 2,
      handoffMarker: { id: `handoff_${origin}`, text: '[[sb:context-handoff]] Claude Code → Codex' },
    }
    useChatStore.getState().ingestNow('c1', event)
    useChatStore.getState().ingestNow('c1', event)
    const items = useChatStore.getState().threads[KEY].items
    expect(items.map((i) => i.kind)).toEqual(['notice', 'user'])
    expect(items[0]).toMatchObject({ id: `h-handoff_${origin}`, text: 'Context handoff: Claude Code → Codex' })
  })

  it('is idempotent if the echo arrives twice', () => {
    const origin = 'm-456'
    const event = { type: 'user.message' as const, threadId: 't1', text: 'hi', origin, at: 1 }
    useChatStore.getState().ingestNow('c1', event)
    useChatStore.getState().ingestNow('c1', event)
    expect(useChatStore.getState().threads[KEY].items.filter((i) => i.kind === 'user')).toHaveLength(1)
  })

  it('keeps the images of a context-only turn, with empty text', () => {
    useChatStore.getState().ingestNow('c1', {
      type: 'user.message',
      threadId: 't1',
      text: '<environment_context>\n<cwd>/repo</cwd>\n</environment_context>',
      images: [{ url: 'data:image/png;base64,AAA' }],
      origin: 'other',
      at: 1,
    })
    const users = useChatStore.getState().threads[KEY].items.filter((i) => i.kind === 'user')
    expect(users).toEqual([expect.objectContaining({ text: '', images: ['data:image/png;base64,AAA'] })])
  })

  it('still shows a turn sent from another device', () => {
    useChatStore.getState().ingestNow('c1', {
      type: 'user.message',
      threadId: 't1',
      text: 'from the phone',
      origin: 'someone-else',
      at: 1,
    })
    const users = useChatStore.getState().threads[KEY].items.filter((i) => i.kind === 'user')
    expect(users).toHaveLength(1)
    expect((users[0] as { text: string }).text).toBe('from the phone')
  })

  it('uses displayBody and images from another device while preserving origin dedupe', () => {
    const origin = 'phone-image'
    useChatStore.getState().addUserMessage(KEY, 'visible', ['data:image/png;base64,AAA'], echoMessageId(origin))
    useChatStore.getState().ingestNow('c1', {
      type: 'user.message',
      threadId: 't1',
      text: 'injected context\n\nvisible',
      displayBody: 'visible',
      images: [{ url: 'data:image/png;base64,AAA', mimeType: 'image/png' }],
      origin,
      at: 1,
    })

    const users = useChatStore.getState().threads[KEY].items.filter((i) => i.kind === 'user')
    expect(users).toHaveLength(1)
    expect(users[0]).toMatchObject({ text: 'visible', images: ['data:image/png;base64,AAA'] })
  })

  it('renders another device image event without an optimistic bubble', () => {
    useChatStore.getState().ingestNow('c1', {
      type: 'user.message',
      threadId: 't1',
      text: 'wire body',
      displayBody: 'visible body',
      images: [{ url: 'data:image/jpeg;base64,BBB', mimeType: 'image/jpeg' }],
      origin: 'desktop-image',
      at: 1,
    })
    expect(useChatStore.getState().threads[KEY].items[0]).toMatchObject({
      kind: 'user',
      text: 'visible body',
      images: ['data:image/jpeg;base64,BBB'],
    })
  })

  it('does not render a recognized synthetic context event', () => {
    useChatStore.getState().ingestNow('c1', {
      type: 'user.message',
      threadId: 't1',
      text: '<environment_context>\n<cwd>/repo</cwd>\n</environment_context>',
      at: 1,
    })
    expect(useChatStore.getState().threads[KEY]?.items ?? []).toHaveLength(0)
  })
})

describe('messages the backend holds', () => {
  const held = { threadId: THREAD, messageId: 'remote_q', text: 'later', queuedAt: 1 }
  const heldTurns = () => useChatStore.getState().threads[KEY]?.heldTurns ?? {}

  it('marks a queued message and unmarks it when it runs', () => {
    useChatStore.getState().addUserMessage(KEY, 'later', [], 'remote_q')
    ingest({ type: 'turn.queued', ...held })
    expect(heldTurns()).toEqual({ remote_q: held })
    ingest({ type: 'turn.dequeued', threadId: THREAD, messageId: 'remote_q', reason: 'started' })
    expect(heldTurns()).toEqual({})
    expect(items().map((i) => i.id)).toEqual(['remote_q'])
  })

  it('drops the bubble of a cancelled message, live or from history', () => {
    useChatStore.getState().addUserMessage(KEY, 'later', [], 'h-remote_q')
    ingest({ type: 'turn.queued', ...held })
    ingest({ type: 'turn.dequeued', threadId: THREAD, messageId: 'remote_q', reason: 'cancelled' })
    expect(items()).toEqual([])
  })

  it('drops the bubble of a queued message that never ran', () => {
    useChatStore.getState().addUserMessage(KEY, 'later', [], 'h-remote_q')
    ingest({ type: 'turn.queued', ...held })
    ingest({ type: 'turn.dequeued', threadId: THREAD, messageId: 'remote_q', reason: 'dropped' })
    expect(items()).toEqual([])
  })

  it('re-lists from the backend and never caches what it holds', async () => {
    useChatStore.getState().setHeldTurns(KEY, [held])
    expect(Object.keys(heldTurns())).toEqual(['remote_q'])
    const { prunePersistedThreads } = await import('../../apps/mobile/src/stores/chat')
    expect(prunePersistedThreads(useChatStore.getState().threads)[KEY]).not.toHaveProperty('heldTurns')
  })
})

describe('an approval card that closed later', () => {
  it('shows what happened as a notice, once, even when the event is replayed', () => {
    const content = formatApprovalResultMarker({
      requestId: 'sbmcp_9',
      title: 'Re-run a failed check',
      outcome: 'done',
      text: 'Re-running integration.',
      delivery: 'turn',
    })
    const event: RuntimeEvent = {
      type: 'approval.result',
      threadId: THREAD,
      messageId: 'apr_sbmcp_9',
      requestId: 'sbmcp_9',
      content,
      at: 1,
    }
    ingest(event)
    ingest(event)
    flushQueue()
    expect(items().filter((i) => i.kind === 'notice')).toEqual([
      {
        kind: 'notice',
        // The id a reload gives the stored row, so the two never both show.
        id: 'h-apr_sbmcp_9',
        text: 'Re-run a failed check · Done: Re-running integration.',
      },
    ])
  })
})

describe('an agent card and its result', () => {
  it('leaves one line: the result row replaces the open card', () => {
    ingest({
      type: 'request.opened',
      threadId: THREAD,
      requestId: 'sbmcp_4',
      toolName: 'mcp__switchboard__rerun_check',
      detail: 'integration',
      requestType: 'tool',
    } as RuntimeEvent)
    flushQueue()
    expect(items().map((i) => i.id)).toEqual(['a-sbmcp_4'])
    ingest({
      type: 'approval.result',
      threadId: THREAD,
      messageId: 'apr_sbmcp_4',
      requestId: 'sbmcp_4',
      content: formatApprovalResultMarker({
        requestId: 'sbmcp_4',
        title: 'Re-run a failed check',
        outcome: 'done',
        text: 'Re-running integration.',
        delivery: 'turn',
      }),
      at: 1,
    })
    flushQueue()
    expect(items()).toEqual([
      { kind: 'notice', id: 'h-apr_sbmcp_4', text: 'Re-run a failed check · Done: Re-running integration.' },
    ])
  })

  it('hides the row an older build wrote after children started without a card', () => {
    const row = formatApprovalResultMarker({
      requestId: 'hb_1',
      title: 'Start child chats',
      outcome: 'done',
      text: 'Starting 1 child chat. Each starts in its own worktree (or the project folder) and gets its brief as its first turn:\n- Docs: agent_1_a',
      delivery: 'turn',
    })
    expect(historyToItems([{ id: 'apr_hb_1', role: 'system', content: row, timestamp: 1 }])).toEqual([])
  })
})

describe('a fork summary waiting in this chat', () => {
  const row: MergeBackRow = {
    id: 'mb1',
    fork: 'f',
    forkTitle: 'paging',
    state: 'pending',
    turns: 2,
    omittedTurns: 0,
    files: ['a.ts'],
    moreFiles: 0,
    text: 'summary',
  }
  const event = (content: string | null): RuntimeEvent => ({
    type: 'merge-back.row',
    threadId: THREAD,
    messageId: 'mergeback_mb1',
    content,
    at: 1,
  })
  const cards = () => items().filter((i) => i.kind === 'mergeBack')

  it('shows the card, turns it delivered in place and removes it once discarded', () => {
    ingest(event(formatMergeBackMarker(row)))
    flushQueue()
    expect(cards()).toEqual([{ kind: 'mergeBack', id: 'h-mergeback_mb1', messageId: 'mergeback_mb1', row }])
    ingest(event(formatMergeBackMarker({ ...row, state: 'delivered' })))
    flushQueue()
    expect(cards()).toEqual([
      { kind: 'mergeBack', id: 'h-mergeback_mb1', messageId: 'mergeback_mb1', row: { ...row, state: 'delivered' } },
    ])
    ingest(event(null))
    flushQueue()
    expect(cards()).toEqual([])
  })

  it('lands the history row and the live event on one card', () => {
    const history = historyToItems([
      { id: 'mergeback_mb1', role: 'system', content: formatMergeBackMarker(row), timestamp: 1 },
    ])
    expect(history).toEqual([{ kind: 'mergeBack', id: 'h-mergeback_mb1', messageId: 'mergeback_mb1', row }])
    useChatStore.getState().seedItems(KEY, history)
    ingest(event(formatMergeBackMarker({ ...row, state: 'delivered' })))
    flushQueue()
    expect(cards()).toEqual([
      { kind: 'mergeBack', id: 'h-mergeback_mb1', messageId: 'mergeback_mb1', row: { ...row, state: 'delivered' } },
    ])
  })
})

describe('an approval the backend refused', () => {
  const opened: RuntimeEvent = {
    type: 'request.opened',
    threadId: THREAD,
    requestId: 'sbmcp_1',
    requestType: 'tool',
    toolName: 'mcp__switchboard__reply_to_conversation',
    detail: 'Reply',
  }
  const approval = () => items().find((i) => i.kind === 'approval') as Extract<FeedItem, { kind: 'approval' }>

  it('keeps an agent pull request write card on the row, so the phone can render its buttons', () => {
    const hostWrite = {
      action: 'resolve',
      agentLabel: 'Codex',
      host: 'github',
      prLabel: 'app #1',
      url: null,
      location: null,
      quote: null,
      maxChars: 8000,
    } as const
    ingest({ ...opened, hostWrite })
    flushQueue()
    expect(approval()).toMatchObject({ state: 'pending', hostWrite })
    expect(approval()).not.toHaveProperty('desktopOnly')
  })

  it('reopens a card that is still open', () => {
    ingest(opened)
    flushQueue()
    useChatStore.getState().markApprovalResolved(KEY, 'sbmcp_1', 'approve')
    useChatStore.getState().reopenApproval(KEY, 'sbmcp_1')
    expect(approval().state).toBe('pending')
  })

  it('does not reopen a card whose close arrived while the phone re-checked', () => {
    ingest(opened)
    flushQueue()
    useChatStore.getState().markApprovalResolved(KEY, 'sbmcp_1', 'approve')
    ingest({ type: 'request.closed', threadId: THREAD, requestId: 'sbmcp_1', decision: 'deny' })
    flushQueue()
    useChatStore.getState().reopenApproval(KEY, 'sbmcp_1')
    expect(approval().state).toBe('deny')
  })

  it('reports the failure as a notice that leaves the thread status alone', () => {
    ingest({ type: 'status', threadId: THREAD, status: 'running' } as RuntimeEvent)
    flushQueue()
    useChatStore.getState().addNotice(KEY, 'Could not answer the approval: needs the desktop')
    const thread = useChatStore.getState().threads[KEY]
    expect(thread.status).toBe('running')
    expect(thread.items.at(-1)).toMatchObject({
      kind: 'notice',
      text: 'Could not answer the approval: needs the desktop',
    })
  })
})

describe('a message a session link refused', () => {
  const refused: RuntimeEvent = {
    type: 'peer.undelivered',
    threadId: THREAD,
    messageId: 'pu_1',
    peerThreadId: 'agent_2',
    peerLabel: 'Roadmap',
    fromLabel: 'Docs',
    reason: 'link-expired',
    text: 'Found it',
    sent: false,
    notify: true,
    at: 1,
  }

  it('adds one row, and the sent update replaces it on the history row id', () => {
    ingest(refused)
    ingest({ ...refused, sent: true, notify: false })
    flushQueue()
    expect(items()).toEqual([
      {
        kind: 'undelivered',
        id: 'h-pu_1',
        messageId: 'pu_1',
        row: { to: 'agent_2', toLabel: 'Roadmap', reason: 'link-expired', text: 'Found it', sent: true },
      },
    ])
  })
})

describe('question answer refused', () => {
  it('reopens the card so the answer can be sent again', () => {
    const question = { kind: 'question', id: 'q-1', requestId: 'req-1', questions: [] } as FeedItem
    useChatStore.getState().seedItems(KEY, [question])
    useChatStore.getState().markQuestionAnswered(KEY, 'req-1', [['Yes']])
    expect(items()[0]).toMatchObject({ answers: [['Yes']] })
    useChatStore.getState().reopenQuestion(KEY, 'req-1')
    expect(items()[0]).toMatchObject({ kind: 'question', answers: undefined })
  })
})

describe('request.expired', () => {
  it('turns an open approval (even one approved optimistically) and an open question into notices', () => {
    ingest({
      type: 'request.opened',
      threadId: THREAD,
      requestId: 'r1',
      requestType: 'command',
      toolName: 'Bash',
      detail: 'ls',
    })
    ingest({ type: 'question.asked', threadId: THREAD, requestId: 'q1', questions: [] })
    ingest({
      type: 'request.opened',
      threadId: THREAD,
      requestId: 'r2',
      requestType: 'command',
      toolName: 'Read',
      detail: 'x',
    })
    ingest({ type: 'request.closed', threadId: THREAD, requestId: 'r2', decision: 'approve' })
    flushQueue()
    useChatStore.getState().markApprovalResolved(KEY, 'r1', 'approve')

    ingest({
      type: 'request.expired',
      threadId: THREAD,
      requestId: 'r1',
      reason: 'The agent session ended before it was answered.',
    })
    ingest({ type: 'request.expired', threadId: THREAD, requestId: 'q1', reason: 'Gone.' })
    ingest({ type: 'request.expired', threadId: THREAD, requestId: 'r2', reason: 'Gone.' })
    flushQueue()

    expect(items()).toEqual([
      {
        kind: 'notice',
        id: 'a-r1',
        text: 'Approval expired, nothing was approved. The agent session ended before it was answered.',
      },
      { kind: 'notice', id: 'q-q1', text: 'Question expired, no answer was sent. Gone.' },
      expect.objectContaining({ kind: 'approval', requestId: 'r2', closed: true }),
    ])
  })
})

describe('runtime event rows', () => {
  it('shows a retry row that stops when the turn ends', () => {
    ingest({ type: 'turn.retrying', threadId: THREAD, turnId: 't1', message: 'Overloaded, retry 1 of 3' })
    ingest({ type: 'turn.retrying', threadId: THREAD, turnId: 't1', message: 'Overloaded, retry 2 of 3' })
    flushQueue()
    expect(items()).toEqual([
      { kind: 'retry', id: 'r-t1', turnId: 't1', message: 'Overloaded, retry 2 of 3', active: true },
    ])
    ingest({ type: 'turn.completed', threadId: THREAD, turnId: 't1', durationMs: 10 } as RuntimeEvent)
    flushQueue()
    expect(items()[0]).toMatchObject({ kind: 'retry', active: false })
  })

  it('stops a retry when the session leaves running', () => {
    ingest({ type: 'turn.retrying', threadId: THREAD, turnId: 't1', message: 'retry' })
    ingest({ type: 'status', threadId: THREAD, status: 'running' })
    flushQueue()
    expect(items()[0]).toMatchObject({ active: true })
    ingest({ type: 'status', threadId: THREAD, status: 'error' })
    flushQueue()
    expect(items()[0]).toMatchObject({ active: false })
  })

  it('keeps one drift row and updates it in place', () => {
    ingest({ type: 'worktree.drift', threadId: THREAD, worktreePath: '/r/a', branch: 'a' })
    ingest({ type: 'tool.started', threadId: THREAD, toolId: 'x', toolName: 'Bash', input: {} } as RuntimeEvent)
    ingest({ type: 'worktree.drift', threadId: THREAD, worktreePath: '/r/b', branch: 'b' })
    flushQueue()
    expect(items().map((i) => i.id)).toEqual(['drift', 't-x'])
    expect(items()[0]).toEqual({ kind: 'drift', id: 'drift', worktreePath: '/r/b', branch: 'b' })
  })

  it('keeps one spend row per instance and model', () => {
    const blocked = {
      type: 'spend.blocked',
      threadId: THREAD,
      instanceId: 'work',
      model: 'claude-fable-5',
      reason: 'org_level_disabled',
      scope: 'org',
      resetsAtMs: null,
    } as const
    ingest(blocked)
    ingest({ ...blocked, reason: 'again' })
    ingest({ ...blocked, model: 'claude-opus-5' })
    flushQueue()
    expect(items().map((i) => i.id)).toEqual(['spend:work:claude-fable-5', 'spend:work:claude-opus-5'])
    expect(items()[0]).toMatchObject({ kind: 'spendBlocked', reason: 'again', scope: 'org' })
  })

  it('files a peer message under its stored row id, so a history merge lands on it', () => {
    const peer = {
      type: 'peer.message',
      threadId: THREAD,
      initiator: 'agent',
      messageId: 'pm_1',
      peerThreadId: 'agent_2',
      peerLabel: 'Roadmap',
      text: 'Found it',
      at: 5,
    } as const
    ingest({ ...peer, direction: 'received' })
    ingest({ ...peer, direction: 'sent', messageId: 'pm_2' })
    flushQueue()
    expect(items()).toEqual([
      {
        kind: 'peer',
        id: 'h-pm_1',
        direction: 'received',
        initiator: 'agent',
        peerThreadId: 'agent_2',
        peerLabel: 'Roadmap',
        text: 'Found it',
        at: 5,
      },
      expect.objectContaining({ kind: 'peer', id: 'h-peer_pm_2', direction: 'sent' }),
    ])
    const history = historyToItems([
      { id: 'pm_1', role: 'user', content: 'wrapped', displayBody: 'From "Roadmap": Found it', timestamp: 5 },
    ])
    expect(mergeHistoryItems(history, items()).map((i) => [i.id, i.kind])).toEqual([
      ['h-pm_1', 'peer'],
      ['h-peer_pm_2', 'peer'],
    ])
  })

  it('replaces a todo list by its id', () => {
    ingest({ type: 'todo.updated', threadId: THREAD, todoId: 'plan', items: [{ text: 'a', status: 'pending' }] })
    ingest({ type: 'todo.updated', threadId: THREAD, todoId: 'plan', items: [{ text: 'a', status: 'completed' }] })
    flushQueue()
    expect(items()).toEqual([
      { kind: 'todo', id: 'todo-plan', todoId: 'plan', items: [{ text: 'a', status: 'completed' }] },
    ])
  })
})

describe('live status clock', () => {
  it('stamps each live status change after the mark taken before it', () => {
    const mark = statusMark()
    useChatStore.getState().ingestNow(CONN, { type: 'status', threadId: THREAD, status: 'running' } as RuntimeEvent)
    const running = useChatStore.getState().threads[KEY].statusAt ?? 0
    expect(running).toBeGreaterThan(mark)
    useChatStore.getState().ingestNow(CONN, { type: 'turn.completed', threadId: THREAD } as RuntimeEvent)
    expect(useChatStore.getState().threads[KEY].statusAt ?? 0).toBeGreaterThan(running)
    expect(statusMark()).toBe(useChatStore.getState().threads[KEY].statusAt)
  })
})
