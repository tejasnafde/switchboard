import { describe, expect, it } from 'vitest'
import type { SessionNotification } from '@agentclientprotocol/sdk'
import { mapSessionUpdate } from '../../src/main/provider/adapters/acp/acp-adapter'
import fixture from '../fixtures/antigravity-acp-thought-stream.json'

type Row = { kind: 'assistant' | 'reasoning' | 'tool'; id: string; text: string }

/** Replays a captured stream and folds it into the rows a client draws, in order. */
function replay(updates: unknown[]): Row[] {
  const acc = new Map<string, string>()
  const rows: Row[] = []
  for (const update of updates) {
    const notification = { sessionId: 's1', update } as SessionNotification
    for (const ev of mapSessionUpdate('t1', notification, acc)) {
      if (ev.type === 'tool.started') rows.push({ kind: 'tool', id: ev.toolId, text: '' })
      if (ev.type !== 'content' || ev.streamKind === 'plan') continue
      const row = rows.find((r) => r.id === ev.messageId)
      if (row) {
        expect(row.kind).toBe(ev.streamKind)
        row.text += ev.text
      } else rows.push({ kind: ev.streamKind, id: ev.messageId, text: ev.text })
    }
  }
  return rows
}

const shape = (rows: Row[]) => rows.map((r) => r.kind)

describe('ACP thought chunks with no message id (Antigravity)', () => {
  it('gives each run of thinking its own row, in stream order', () => {
    const rows = replay(fixture['thought-tool-thought-reply-tool'])
    expect(shape(rows)).toEqual(['reasoning', 'tool', 'reasoning', 'assistant', 'tool'])
    expect(rows[0].text).toBe('Thought summary 1.\n\n')
    expect(rows[2].text).toBe('Thought summary 2.\n\n')
  })

  it('never puts a thought summary into the reply text', () => {
    for (const updates of Object.values(fixture).filter(Array.isArray)) {
      for (const row of replay(updates)) {
        if (row.kind === 'assistant') expect(row.text).not.toContain('Thought summary')
        if (row.kind === 'reasoning') expect(row.text).not.toContain('Reply part')
      }
    }
  })

  it('starts a new reply row after a tool call, so later text sits below the tool', () => {
    const rows = replay(fixture['reply-tool-reply'])
    expect(shape(rows)).toEqual(['reasoning', 'tool', 'assistant', 'tool', 'assistant'])
    expect(rows[2].text).toBe('Reply part 1. Reply part 2. ')
    expect(rows[4].text).toBe('Reply part 3. Reply part 4. Reply part 5. ')
  })

  it('keeps one reply across usage updates', () => {
    const rows = replay([
      { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'a' } },
      { sessionUpdate: 'usage_update', used: 1, size: 10 },
      { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'b' } },
    ])
    expect(rows).toHaveLength(1)
    expect(rows[0].text).toBe('ab')
  })
})
