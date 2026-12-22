import { shownPromptSuggestion } from '../prompt-suggestion'

describe('shownPromptSuggestion', () => {
  it('shows in an empty composer on a backend that sends suggestions', () => {
    expect(shownPromptSuggestion({ suggestion: 'run the tests', draft: ' ', supported: true })).toBe('run the tests')
  })

  it('stays hidden on a backend without prompt_suggestion_v1', () => {
    expect(shownPromptSuggestion({ suggestion: 'run the tests', draft: '', supported: false })).toBeNull()
  })

  it('stays hidden while the composer has text', () => {
    expect(shownPromptSuggestion({ suggestion: 'run the tests', draft: 'w', supported: true })).toBeNull()
  })

  it('shows nothing without a suggestion', () => {
    expect(shownPromptSuggestion({ suggestion: undefined, draft: '', supported: true })).toBeNull()
  })
})
