/**
 * Suggested next prompt: the agent's guess at the user's next message, sent as
 * `prompt.suggestion` after a turn. The desktop shows it as ghost text in the
 * empty composer (Tab takes it), the phones as a chip above the composer.
 */

/**
 * Settings > Chat: ask the agent for a suggestion after each turn. Off unless
 * stored `'true'`: each suggestion is one more background request per turn,
 * which counts toward the account's usage.
 */
export const PROMPT_SUGGESTIONS_SETTING = 'chat.promptSuggestions'

/** The backend sends `prompt.suggestion`; phones show the chip only when it advertises this. */
export const PROMPT_SUGGESTION_CAPABILITY = 'prompt_suggestion_v1'

/** Longest suggestion shown; anything longer is not a prompt guess. */
export const PROMPT_SUGGESTION_MAX_CHARS = 500

export function promptSuggestionsChoice(stored: string | null | undefined): boolean {
  return stored === 'true'
}

/** The text to show, trimmed, or null when there is nothing usable. */
export function cleanPromptSuggestion(text: unknown): string | null {
  if (typeof text !== 'string') return null
  const trimmed = text.trim()
  if (!trimmed || trimmed.length > PROMPT_SUGGESTION_MAX_CHARS) return null
  return trimmed
}
