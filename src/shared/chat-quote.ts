/**
 * A quote of a chat message, as the desktop's ⌘L and the phones' Quote send
 * it: the text the agent reads, and the label of its chip. Android's port is
 * `ChatQuote.kt`; both run tests/fixtures/chat-quote-cases.json.
 */
export interface ChatMessageCapture {
  agent: string
  selection: string
}

/** Markdown quote lines, the first naming who wrote it: `> from Claude: "…"`. */
export function formatChatMessageContext(cap: ChatMessageCapture): string {
  const agent = cap.agent || 'agent'
  const text = cap.selection.trim()
  const lines = text.split('\n')
  const head = `> from ${agent}: "${lines[0] ?? ''}"`
  const tail = lines
    .slice(1)
    .map((l) => `> ${l}`)
    .join('\n')
  return tail ? `${head}\n${tail}\n` : `${head}\n`
}

/** The chip's label: who wrote it and the first 40 characters of its first line. */
export function chatQuoteLabel(cap: ChatMessageCapture): string {
  const preview = cap.selection.trim().split('\n')[0].slice(0, 40)
  return `${cap.agent}: "${preview}${preview.length === 40 ? '…' : ''}"`
}
