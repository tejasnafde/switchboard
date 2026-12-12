import { usageAccessibilityLabel } from '../thread-chrome'

describe('usageAccessibilityLabel', () => {
  it('says the context as percent left, like the Usage view', () => {
    expect(usageAccessibilityLabel({ usedTokens: 580_000, maxTokens: 1_000_000 })).toMatch(/^context 42 percent left, /)
  })

  it('names no percent without a window size', () => {
    expect(usageAccessibilityLabel({ usedTokens: 1_000, maxTokens: null })).not.toContain('percent')
  })
})
