/**
 * When the composer shows the suggested next prompt (`prompt.suggestion`):
 * only on a backend that advertises `prompt_suggestion_v1`, and only while the
 * composer is empty. Same rule as Android's composer chip.
 */
export function shownPromptSuggestion(input: {
  suggestion: string | undefined
  draft: string
  supported: boolean
}): string | null {
  if (!input.supported || !input.suggestion) return null
  return input.draft.trim().length === 0 ? input.suggestion : null
}
