/** The title a chat carries until a turn of its own names it. */
export const NEW_CONVERSATION_TITLE = 'New conversation'

/**
 * The title to show for a chat, given the title its list carries and a live
 * title the backend reported on an accepted turn.
 *
 * The live one replaces the placeholder only. The backend names a chat once,
 * as it accepts the chat's first turn, so a list that carries any other title
 * carries a later one: a rename, or the read that followed that turn.
 *
 * Native Android mirrors this in `BrowseParityDecisions.conversationTitle`.
 */
export function shownConversationTitle(listed: string, live: string | undefined): string {
  if (live === undefined || live === '') return listed
  return listed.trim() === '' || listed === NEW_CONVERSATION_TITLE ? live : listed
}

/**
 * Generate a conversation title from the first user message.
 * Truncates at word boundary, strips markdown/code artifacts.
 */
export function generateTitle(firstMessage: string, maxLength = 50): string {
  // Strip code blocks and inline code
  let cleaned = firstMessage
    .replace(/```[\s\S]*?```/g, '')
    .replace(/`[^`]+`/g, '')
    .replace(/\n+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()

  if (!cleaned) return NEW_CONVERSATION_TITLE

  // Truncate at word boundary
  if (cleaned.length <= maxLength) return cleaned

  const truncated = cleaned.slice(0, maxLength)
  const lastSpace = truncated.lastIndexOf(' ')
  if (lastSpace > maxLength * 0.5) {
    return truncated.slice(0, lastSpace) + '…'
  }
  return truncated + '…'
}
