import { getSetting } from '../db/database'
import { PROMPT_SUGGESTIONS_SETTING, promptSuggestionsChoice } from '@shared/prompt-suggestion'
import { createMainLogger } from '../logger'

const log = createMainLogger('provider:prompt-suggestions')

/** Settings > Chat > Suggest next prompt, read when a query starts and when a suggestion arrives. */
export function promptSuggestionsEnabled(): boolean {
  try {
    return promptSuggestionsChoice(getSetting(PROMPT_SUGGESTIONS_SETTING))
  } catch (err) {
    log.warn('could not read the prompt suggestion setting; leaving it on', err)
    return true
  }
}
