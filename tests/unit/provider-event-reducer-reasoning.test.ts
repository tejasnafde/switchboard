import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { RuntimeEvent } from '@shared/provider-events'

vi.mock('../../src/renderer/services/notifications', () => ({
  notifyTurnCompleted: async () => {},
  notifyPeerLinkSpent: async () => {},
}))

import { reduceProviderEvent } from '../../src/renderer/components/chat/provider-event-reducer'
import { useAgentStore } from '../../src/renderer/stores/agent-store'
import { createContentCoalescer } from '../../src/renderer/services/content-coalescer'
import { upsertAssistantContent } from '../../src/renderer/components/chat/provider-event-reducer'

const T = 'thread-r'
const streaming = { streamingEnabled: true, coalescer: null }

function reduce(event: Record<string, unknown>, ctx: Parameters<typeof reduceProviderEvent>[1] = streaming): void {
  reduceProviderEvent({ threadId: T, ...event } as unknown as RuntimeEvent, ctx)
}
const messages = () => useAgentStore.getState().sessions.find((s) => s.id === T)!.messages

beforeEach(() => {
  vi.useRealTimers()
  ;(globalThis as unknown as { window: unknown }).window = { api: { settings: {}, app: {} } }
  useAgentStore.setState({ sessions: [], activeSessionId: null })
  useAgentStore.getState().addSession({ id: T, type: 'claude-code', status: 'running', title: 'c', projectPath: '/p' })
})

describe('reasoning in the desktop reducer', () => {
  it('keeps thinking out of the reply: its own row, marked as reasoning', () => {
    const coalescer = createContentCoalescer((p) => upsertAssistantContent(p.threadId, p.messageId, p))
    const ctx = { streamingEnabled: true, coalescer }
    reduce({ type: 'content', messageId: 'think_1', streamKind: 'reasoning', text: 'Weighing', append: true }, ctx)
    reduce({ type: 'content', messageId: 'think_1', streamKind: 'reasoning', text: ' options', append: true }, ctx)
    reduce({ type: 'content', messageId: 'a1', streamKind: 'assistant', text: 'Done.' }, ctx)
    coalescer.dispose()
    const [thinking, reply] = messages()
    expect(thinking).toMatchObject({ id: 'think_1', role: 'assistant', content: 'Weighing options' })
    expect(thinking.reasoning).toBeDefined()
    expect(reply).toMatchObject({ id: 'a1', content: 'Done.' })
    expect(reply.reasoning).toBeUndefined()
  })

  it('stamps how long the thinking took when the next step starts', () => {
    vi.useFakeTimers()
    vi.setSystemTime(10_000)
    reduce({ type: 'content', messageId: 'think_1', streamKind: 'reasoning', text: 'hmm' })
    expect(messages()[0].reasoning?.durationMs).toBeUndefined()
    vi.setSystemTime(16_000)
    reduce({ type: 'tool.started', toolId: 't1', toolName: 'Read', input: { file_path: 'a.ts' } })
    expect(messages()[0].reasoning?.durationMs).toBe(6_000)
  })

  it('closes open thinking at the end of the turn', () => {
    vi.useFakeTimers()
    vi.setSystemTime(1_000)
    reduce({ type: 'content', messageId: 'think_1', streamKind: 'reasoning', text: 'hmm' })
    vi.setSystemTime(4_000)
    reduce({ type: 'turn.completed', durationMs: 3_000 })
    expect(messages()[0].reasoning?.durationMs).toBe(3_000)
  })

  it('keeps a Switchboard notice on the reasoning stream as a notice, not thinking', () => {
    const off = { streamingEnabled: false, coalescer: null }
    reduce({ type: 'content', messageId: 'sys_retry_1', streamKind: 'reasoning', text: '(Retrying)' }, off)
    reduce({ type: 'turn.completed' }, off)
    expect(messages()[0].reasoning).toBeUndefined()
    expect(messages()[0].content).toBe('(Retrying)')
  })

  it('shows thinking live even with streaming off, and the reply after it', () => {
    const off = { streamingEnabled: false, coalescer: null }
    reduce({ type: 'content', messageId: 'think_1', streamKind: 'reasoning', text: 'hmm' }, off)
    reduce({ type: 'content', messageId: 'a1', streamKind: 'assistant', text: 'Done.' }, off)
    expect(messages().map((m) => m.id)).toEqual(['think_1'])
    reduce({ type: 'turn.completed' }, off)
    expect(messages().map((m) => m.id)).toEqual(['think_1', 'a1'])
  })

  it('commits pending reply text before a new thinking row, so the order holds', () => {
    const coalescer = createContentCoalescer((p) => upsertAssistantContent(p.threadId, p.messageId, p))
    const ctx = { streamingEnabled: true, coalescer }
    reduce({ type: 'content', messageId: 'a1', streamKind: 'assistant', text: 'First.' }, ctx)
    reduce({ type: 'content', messageId: 'think_2', streamKind: 'reasoning', text: 'hmm' }, ctx)
    coalescer.dispose()
    expect(messages().map((m) => m.id)).toEqual(['a1', 'think_2'])
    expect(messages()[1].reasoning).toBeDefined()
  })
})

describe('tool call status and duration', () => {
  it('records running, then completed with a duration, even for empty output', () => {
    vi.useFakeTimers()
    vi.setSystemTime(1_000)
    reduce({ type: 'tool.started', toolId: 't1', toolName: 'Bash', input: { command: 'true' } })
    expect(messages()[0].toolCalls?.[0]).toMatchObject({ status: 'running', startedAt: 1_000 })
    vi.setSystemTime(1_250)
    reduce({ type: 'tool.completed', toolId: 't1', output: '' })
    expect(messages()[0].toolCalls?.[0]).toMatchObject({ status: 'completed', durationMs: 250, output: '' })
  })

  it('records an error', () => {
    reduce({ type: 'tool.started', toolId: 't1', toolName: 'Bash', input: {} })
    reduce({ type: 'tool.completed', toolId: 't1', output: 'boom', isError: true })
    expect(messages()[0].toolCalls?.[0]).toMatchObject({ status: 'error', isError: true })
  })

  it('keeps the first start time when the input is updated', () => {
    vi.useFakeTimers()
    vi.setSystemTime(1_000)
    reduce({ type: 'tool.started', toolId: 't1', toolName: 'Bash', input: {} })
    vi.setSystemTime(2_000)
    reduce({ type: 'tool.started', toolId: 't1', toolName: 'Bash', input: { command: 'ls' } })
    expect(messages()[0].toolCalls?.[0]).toMatchObject({ startedAt: 1_000, status: 'running' })
  })
})
