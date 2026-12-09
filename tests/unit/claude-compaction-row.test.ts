import { beforeEach, describe, expect, it, vi } from 'vitest'
import { renderToStaticMarkup } from 'react-dom/server'
import { createElement } from 'react'
import { ClaudeAdapter } from '../../src/main/provider/adapters/claude-adapter'
import { reduceProviderEvent } from '../../src/renderer/components/chat/provider-event-reducer'
import { MessageBubble } from '../../src/renderer/components/chat/MessageBubble'
import { useAgentStore } from '../../src/renderer/stores/agent-store'
import { flushQueue, resetQueue, threadKey, useChatStore } from '../../apps/mobile/src/stores/chat'
import { isSwitchboardNotice, type RuntimeEvent } from '../../src/shared/provider-events'

vi.mock('../../src/renderer/services/notifications', () => ({ notifyTurnCompleted: async () => {} }))
// The phone store's debounced cache write fires after the test; keep it off the real AsyncStorage, which needs a window.
vi.mock('@react-native-async-storage/async-storage', () => ({
  default: { getItem: async () => null, setItem: async () => {}, removeItem: async () => {} },
}))

const T = 'thread-1'
let seq = 0
const status = (extra: object) => ({ type: 'system', subtype: 'status', uuid: `u${++seq}`, session_id: 's', ...extra })
// What the CLI sends for one /compact: `status: compacting` repeated, then the
// boundary and the result.
const COMPACT_SEQUENCE = [
  status({ status: 'compacting' }),
  status({ status: 'compacting' }),
  status({ status: 'compacting' }),
  status({ status: 'compacting' }),
  {
    type: 'system',
    subtype: 'compact_boundary',
    compact_metadata: { trigger: 'manual', pre_tokens: 150_000, post_tokens: 12_000 },
    uuid: 'b',
    session_id: 's',
  },
  status({ status: null, compact_result: 'success' }),
]

function run(messages: object[]): RuntimeEvent[] {
  const onEvent = vi.fn()
  const active = {
    session: { threadId: T, sessionId: 's' },
    query: null,
    onEvent,
    watchdog: { activity: () => {}, turnEnded: () => {} },
    // Read by a `result` message.
    partialMessageText: new Map(),
    prompt: { pendingMessages: () => [], answered: () => {} },
    queuedTurns: [],
  }
  const adapter = new ClaudeAdapter()
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  for (const m of messages) (adapter as any).handleSDKMessage(T, active, m)
  return onEvent.mock.calls.map((c) => c[0] as RuntimeEvent)
}

const contents = (events: RuntimeEvent[]) =>
  events.flatMap((e) => (e.type === 'content' ? [{ id: e.messageId, text: e.text }] : []))

describe('Claude compaction status row', () => {
  beforeEach(() => {
    useAgentStore.setState({ sessions: [], activeSessionId: null })
    useAgentStore.getState().addSession({ id: T, type: 'claude', status: 'running', title: 'c', projectPath: '/p' })
    resetQueue()
    useChatStore.setState({ threads: {}, activeKey: null })
  })

  it('updates one row in place and ends with the token counts', () => {
    const events = run(COMPACT_SEQUENCE)
    const rows = contents(events)
    expect(new Set(rows.map((r) => r.id)).size).toBe(1)
    expect(rows[0].text).toBe('Compacting context window...')
    expect(rows.at(-1)!.text).toBe('Context compacted (150.0k → 12.0k tokens)')
    // Switchboard's text, so it never reads as the agent working (auto-resume).
    expect(isSwitchboardNotice(rows[0].id)).toBe(true)
    const compacting = events.flatMap((e) => (e.type === 'status' && e.compacting !== undefined ? [e.compacting] : []))
    expect(compacting).toEqual([true, false])
  })

  it('desktop: one quiet system row with no message actions', () => {
    for (const e of run(COMPACT_SEQUENCE)) reduceProviderEvent(e, { streamingEnabled: true, coalescer: null })
    const messages = useAgentStore.getState().sessions[0].messages
    expect(messages).toHaveLength(1)
    expect(messages[0].role).toBe('system')
    const html = renderToStaticMarkup(createElement(MessageBubble, { message: messages[0], sessionId: T }))
    expect(html.replace(/<[^>]+>/g, '')).toBe('Context compacted (150.0k → 12.0k tokens)')
    expect(html).not.toContain('<button')
  })

  it('phone: one feed item updated in place', () => {
    for (const e of run(COMPACT_SEQUENCE)) useChatStore.getState().ingest('c1', e)
    flushQueue()
    const items = useChatStore.getState().threads[threadKey('c1', T)].items
    expect(items).toHaveLength(1)
    expect(items[0]).toMatchObject({ kind: 'text', text: 'Context compacted (150.0k → 12.0k tokens)' })
  })

  it('shows the reason when compaction fails, and a later compaction gets its own row', () => {
    const events = run([
      status({ status: 'compacting' }),
      status({ status: 'compacting' }),
      status({ status: null, compact_result: 'failed', compact_error: 'Not enough messages to compact.' }),
      status({ status: 'compacting' }),
      status({ status: null, compact_result: 'success' }),
    ])
    const rows = contents(events)
    const ids = [...new Set(rows.map((r) => r.id))]
    expect(ids).toHaveLength(2)
    const last = (id: string) => rows.filter((r) => r.id === id).at(-1)!.text
    expect(last(ids[0])).toBe('Compaction failed: Not enough messages to compact.')
    expect(last(ids[1])).toBe('Context compacted')
  })

  it('keeps one row when a compacting status repeats after the boundary', () => {
    const boundary = COMPACT_SEQUENCE[4]
    const rows = contents(
      run([
        status({ status: 'compacting' }),
        boundary,
        status({ status: 'compacting' }),
        status({ compact_result: 'success' }),
      ]),
    )
    expect(new Set(rows.map((r) => r.id)).size).toBe(1)
    expect(rows.at(-1)!.text).toBe('Context compacted (150.0k → 12.0k tokens)')
  })

  it('closes a compaction the turn ended, so the next one opens its own row', () => {
    const result = { type: 'result', subtype: 'error_during_execution', is_error: true, session_id: 's', uuid: 'r' }
    const events = run([status({ status: 'compacting' }), result, status({ status: 'compacting' })])
    const rows = contents(events)
    const ids = [...new Set(rows.map((r) => r.id))]
    expect(ids).toHaveLength(2)
    expect(rows.filter((r) => r.id === ids[0]).at(-1)!.text).toBe(
      'Compaction failed: the turn ended before it finished',
    )
    const compacting = events.flatMap((e) => (e.type === 'status' && e.compacting === true ? [true] : []))
    expect(compacting).toHaveLength(2)
  })
})
