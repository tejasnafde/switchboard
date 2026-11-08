/**
 * The first turn of a chat, as the title generator reads it: what the user
 * asked for, and the agent's first words back.
 *
 * Stored rows hold more than a turn. A `[[sb:` row is a Switchboard notice
 * nobody typed, a task notice is a background report, and an assistant row can
 * be a tool call with no text. None of those name the chat, so they are
 * skipped and the next row is read instead.
 */

export interface FirstTurnRow {
  role: string
  content: string
}

export interface FirstTurn {
  firstMessage: string
  firstReply?: string
}

const SYSTEM_MARKER = '[[sb:'

export function firstTurnFromRows(rows: readonly FirstTurnRow[]): FirstTurn | null {
  const index = rows.findIndex((row) => row.role === 'user' && typed(row.content))
  if (index === -1) return null
  const firstReply = rows
    .slice(index + 1)
    .find((row) => row.role === 'assistant' && typed(row.content))
    ?.content.trim()
  return { firstMessage: rows[index].content.trim(), ...(firstReply ? { firstReply } : {}) }
}

function typed(content: string): boolean {
  const text = content.trim()
  return text !== '' && !text.startsWith(SYSTEM_MARKER)
}
