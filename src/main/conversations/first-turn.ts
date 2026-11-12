/**
 * The first turn of a chat, as the title generator reads it: what the user
 * asked for, and the agent's first words back.
 *
 * Stored rows hold more than a turn. A `[[sb:` row is a Switchboard notice
 * nobody typed, a task notice is a background report, and an assistant row can
 * be a tool call with no text. None of those name the chat, so they are
 * skipped and the next row is read instead.
 *
 * A turn that carried a context handoff is stored with the preamble the
 * backend put in front of it. `splitSyntheticUserText` peels that off, so the
 * title names what the user asked for and not the chat it was handed from.
 */

export interface FirstTurnRow {
  role: string
  content: string
}

export interface FirstTurn {
  firstMessage: string
  firstReply?: string
}

import type { TitleContextRow } from '@shared/chat-titles'
import { HANDOFF_PREAMBLE_FOOTER } from '@shared/handoff'
import { splitSyntheticUserText } from '@shared/synthetic-message'

const SYSTEM_MARKER = '[[sb:'

export function firstTurnFromRows(rows: readonly FirstTurnRow[]): FirstTurn | null {
  const index = rows.findIndex((row) => row.role === 'user' && typed(row.content))
  if (index === -1) return null
  const firstReply = rows
    .slice(index + 1)
    .find((row) => row.role === 'assistant' && typed(row.content))
    ?.content.trim()
  return { firstMessage: typedText(rows[index].content), ...(firstReply ? { firstReply } : {}) }
}

/**
 * What the user typed, without what the backend put in front of it: a
 * Switchboard block (`splitSyntheticUserText`), then a context handoff, whose
 * preamble ends with a line of its own (`HANDOFF_PREAMBLE_FOOTER`).
 */
function typedText(content: string): string {
  const withoutBlocks = (splitSyntheticUserText(content)?.userText ?? content).trim()
  const footer = withoutBlocks.lastIndexOf(HANDOFF_PREAMBLE_FOOTER)
  return footer === -1 ? withoutBlocks : withoutBlocks.slice(footer + HANDOFF_PREAMBLE_FOOTER.length).trim()
}

function typed(content: string): boolean {
  return typedText(content) !== '' && !content.trim().startsWith(SYSTEM_MARKER)
}

/**
 * The chat as a model reads it when the user asks for its title again: who
 * said what, oldest first, with the Switchboard notices and the preambles
 * taken out. `titleContextRows` then cuts it to its budget.
 */
export function titleRowsFromMessages(rows: readonly FirstTurnRow[]): TitleContextRow[] {
  return rows.flatMap((row) => {
    if (row.role !== 'user' && row.role !== 'assistant') return []
    const text = typedText(row.content)
    return text === '' || row.content.trim().startsWith(SYSTEM_MARKER) ? [] : [{ role: row.role, text }]
  })
}
