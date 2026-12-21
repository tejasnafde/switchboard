import { usageAccessibilityLabel, usageLine } from '../thread-chrome'

describe('last turn tokens on the usage line', () => {
  const usage = { costUsd: 1.25, lastTurnDurationMs: 1_300, lastTurnInputTokens: 12_345, lastTurnOutputTokens: 1_234 }

  it('follows the cost and the duration', () => {
    expect(usageLine(usage)).toBe('$1.25 · last turn 1.3s · 12.3k in · 1.2k out')
  })

  it('reads as input and output tokens', () => {
    expect(usageAccessibilityLabel(usage)).toBe(
      'cost 1.25 dollars, last turn 1.3s, 12.3k input tokens, 1.2k output tokens',
    )
  })

  it('shows the tokens without a duration', () => {
    expect(usageLine({ lastTurnInputTokens: 900, lastTurnOutputTokens: 40 })).toBe('last turn 900 in · 40 out')
  })

  it('leaves them out when an older backend does not send both', () => {
    expect(usageLine({ costUsd: 1.25, lastTurnDurationMs: 1_300 })).toBe('$1.25 · last turn 1.3s')
    expect(usageLine({ costUsd: 1.25, lastTurnDurationMs: 1_300, lastTurnInputTokens: 10 })).toBe(
      '$1.25 · last turn 1.3s',
    )
    expect(usageAccessibilityLabel({ lastTurnDurationMs: 1_300 })).toBe('last turn 1.3s')
  })
})
