import { describe, expect, it } from 'vitest'
import type { ChatMessage } from '../../src/shared/types'
import { enrichMessagesWithDisplayBody } from '../../src/main/ipc/enrich-display-body'

const line = '[Attached file "Abundant Take Home.pdf" is saved at: /Users/me/attachments/a1/Abundant Take Home.pdf]'
const user = (content: string, extra: Partial<ChatMessage> = {}): ChatMessage => ({
  id: 'm1',
  role: 'user',
  content,
  timestamp: 1,
  ...extra,
})

describe('enrichMessagesWithDisplayBody: attachments stored without a display body', () => {
  it('shows the attachment lines of a stored row as file chips', () => {
    const [message] = enrichMessagesWithDisplayBody([user(`eli5 the report\n\n${line}`)], new Map())
    expect(message.content).toBe(`eli5 the report\n\n${line}`)
    expect(message.displayBody).toBe('eli5 the report\n\n[[pill:att_line_0]]')
    expect(message.pillsMeta).toEqual({ att_line_0: { label: 'Abundant Take Home.pdf', kind: 'file' } })
  })

  it('keeps a stored display body', () => {
    const stored = user(`x\n\n${line}`, {
      displayBody: 'x\n\n[[pill:att_9]]',
      pillsMeta: { att_9: { label: 'A', kind: 'file' } },
    })
    expect(enrichMessagesWithDisplayBody([stored], new Map())[0]).toBe(stored)
  })

  it('leaves assistant text and plain user text alone', () => {
    const assistant: ChatMessage = { id: 'a', role: 'assistant', content: `\n${line}`, timestamp: 2 }
    const plain = user('hello')
    const out = enrichMessagesWithDisplayBody([assistant, plain], new Map())
    expect(out[0]).toBe(assistant)
    expect(out[1]).toBe(plain)
  })
})
