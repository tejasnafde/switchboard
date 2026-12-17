import type { FeedItem } from '@shared/client/feed-types'

/**
 * The one assistant message whose follow-up suggestions show: the newest
 * finished top-level reply, and only while no user message comes after it.
 * `items` are in chat order (oldest first).
 */
export function followUpMessageId(items: readonly FeedItem[]): string | undefined {
  for (let i = items.length - 1; i >= 0; i--) {
    const item = items[i]
    if (item.kind === 'user') return undefined
    if (item.kind === 'text' && item.stream === 'assistant' && !item.parentToolCallId) {
      return item.done ? item.id : undefined
    }
  }
  return undefined
}

/** The draft with a suggestion's prompt added after a blank line; the prompt alone when the draft is empty. */
export function draftWithFollowUp(draft: string, prompt: string): string {
  const kept = draft.trimEnd()
  return kept ? `${kept}\n\n${prompt}` : prompt
}
