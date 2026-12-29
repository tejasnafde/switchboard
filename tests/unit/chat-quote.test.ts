import { describe, expect, it } from 'vitest'
import cases from '../fixtures/chat-quote-cases.json'
import { attachmentTurn } from '../../src/shared/attachments'
import { chatQuoteLabel, formatChatMessageContext } from '../../src/shared/chat-quote'
import { parseQueuedMessage, queuedTurnBody } from '../../src/shared/client/outbox-model'
import { parsePersistedPillsMeta } from '../../src/main/provider/pill-metadata'
import { pillContentInMessage } from '../../src/renderer/services/pill-chip-model'

describe('chat quotes', () => {
  it.each(cases)('$name', ({ agent, selection, content, label }) => {
    expect(formatChatMessageContext({ agent, selection })).toBe(content)
    expect(chatQuoteLabel({ agent, selection })).toBe(label)
  })

  const quote = {
    id: 'quote-1',
    name: 'quote',
    path: '',
    label: cases[1].label,
    quote: { content: cases[1].content, sourceConversationId: 'chat-1', sourceMessageId: 'm-1' },
  }
  const file = { id: 'file-1', name: 'a.txt', path: '/att/a.txt', label: 'a.txt' }

  it('puts quotes before the text and files after it', () => {
    const turn = attachmentTurn('go ahead', [file, quote])
    expect(turn.providerText).toBe(
      '> from Codex: "First line"\n> \n> - a point\n\ngo ahead\n\n[Attached file "a.txt" is saved at: "/att/a.txt"]',
    )
    expect(turn.displayBody).toBe('[[pill:quote-1]] go ahead\n\n[[pill:file-1]]')
    // The desktop finds the quote in the sent text, and the backend keeps its source.
    expect(pillContentInMessage('chat-message', quote.label, turn.providerText)?.trim()).toBe(cases[1].content.trim())
    expect(parsePersistedPillsMeta(JSON.stringify(turn.pillsMeta))).toEqual({
      'quote-1': {
        label: quote.label,
        kind: 'chat-message',
        sourceConversationId: 'chat-1',
        sourceMessageId: 'm-1',
      },
      'file-1': { label: 'a.txt', kind: 'file' },
    })
  })

  it('sends a quote with no text, and keeps it in the outbox across a restart', () => {
    const queued = { connectionId: 'c', threadId: 't', messageId: 'm', text: '', attachments: [quote] }
    const restored = parseQueuedMessage(JSON.parse(JSON.stringify(queued)))!
    expect(restored.attachments).toEqual([quote])
    expect(queuedTurnBody(restored)).toMatchObject({
      displayBody: '[[pill:quote-1]]',
      providerText: cases[1].content.trim(),
    })
  })
})
