import { describe, expect, it } from 'vitest'
import { JsonlParser } from '../../src/main/agent/jsonl-parser'
import { mergeConversationMessages } from '../../src/main/agent/dedupe-messages'
import { buildHandoffPreamble } from '../../src/shared/handoff'
import type { ChatMessage } from '../../src/shared/types'

function parse(lines: unknown[]): ChatMessage[] {
  const messages: ChatMessage[] = []
  const parser = new JsonlParser((message) => messages.push(message))
  parser.feed(lines.map((line) => JSON.stringify(line)).join('\n') + '\n')
  return messages
}

describe('thinking in Claude transcripts', () => {
  it('reads a thinking-only line as a thinking row, not a reply', () => {
    const [thinking, reply] = parse([
      {
        type: 'assistant',
        uuid: 'u-think',
        timestamp: '2026-12-11T10:00:00.000Z',
        message: { role: 'assistant', content: [{ type: 'thinking', thinking: 'Weighing options', signature: 's' }] },
      },
      {
        type: 'assistant',
        uuid: 'u-reply',
        timestamp: '2026-12-11T10:00:06.000Z',
        message: { role: 'assistant', content: [{ type: 'text', text: 'Done.' }] },
      },
    ])
    expect(thinking).toMatchObject({ id: 'u-think', role: 'assistant', content: 'Weighing options', reasoning: {} })
    expect(reply.reasoning).toBeUndefined()
  })

  it('skips thinking the model did not show (empty, redacted)', () => {
    expect(
      parse([
        {
          type: 'assistant',
          uuid: 'u1',
          message: { role: 'assistant', content: [{ type: 'thinking', thinking: '', signature: 's' }] },
        },
        { type: 'assistant', uuid: 'u2', message: { role: 'assistant', content: [{ type: 'redacted_thinking' }] } },
      ]),
    ).toEqual([])
  })
})

describe('merging stored thinking with the transcript', () => {
  const user: ChatMessage = { id: 'u', role: 'user', content: 'go', timestamp: 1_000 }
  const disk: ChatMessage = { id: 'u-think', role: 'assistant', content: 'hmm', reasoning: {}, timestamp: 2_000 }
  const stored: ChatMessage = {
    id: 'think_live',
    role: 'assistant',
    content: 'hmm',
    reasoning: { durationMs: 6_000 },
    timestamp: 1_900,
  }

  it('pairs the two copies by text and keeps the stored duration', () => {
    const merged = mergeConversationMessages([user, disk], [user, stored])
    expect(merged.filter((m) => m.reasoning)).toEqual([{ ...disk, reasoning: { durationMs: 6_000 } }])
  })

  it('never pairs thinking with a reply that has the same text', () => {
    const reply: ChatMessage = { id: 'r', role: 'assistant', content: 'hmm', timestamp: 2_000 }
    const merged = mergeConversationMessages([user, reply], [user, stored])
    expect(merged.map((m) => m.id)).toEqual(['u', 'think_live', 'r'])
  })
})

describe('thinking stays out of a handoff', () => {
  it('replays the reply but not the thinking', () => {
    const preamble = buildHandoffPreamble([
      { id: 'u', role: 'user', content: 'go', timestamp: 1 },
      { id: 't', role: 'assistant', content: 'secret musing', reasoning: {}, timestamp: 2 },
      { id: 'a', role: 'assistant', content: 'Done.', timestamp: 3 },
    ])
    expect(preamble).toContain('Done.')
    expect(preamble).not.toContain('secret musing')
  })
})
