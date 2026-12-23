import { describe, expect, it } from 'vitest'
import { buildWindow, type ProviderUsage } from '@shared/provider-usage'
import { usageBars } from '../../src/renderer/components/chat/chat-details-model'

const NOW = Date.UTC(2026, 11, 11, 16, 26)
const MIN = 60_000

function usage(over: Partial<ProviderUsage>): ProviderUsage {
  return {
    instanceId: 'codex-default',
    agentType: 'codex',
    status: 'ok',
    plan: 'pro',
    account: null,
    windows: [],
    overage: [],
    fetchedAtMs: NOW,
    ...over,
  }
}

const reading = usage({
  windows: [
    buildWindow({
      id: 'weekly',
      label: 'Weekly',
      kind: 'weekly',
      percent: 40,
      resetsAtMs: NOW + 3 * 24 * 60 * MIN,
      windowMinutes: 10080,
    }),
    buildWindow({
      id: 'session',
      label: '5-hour session',
      kind: 'session',
      percent: 85,
      resetsAtMs: NOW + 47 * MIN,
      windowMinutes: 300,
    }),
  ],
})

describe('chat Details usage rows', () => {
  it('lists every window of the account, 5-hour first, filled to % left, with the reset', () => {
    const bars = usageBars('codex', reading, false, { usedTokens: 60_000, maxTokens: 200_000 }, NOW)
    expect(bars.map((b) => b.label)).toEqual(['5-hour', 'Weekly', 'Context'])
    expect(bars[0]).toMatchObject({ left: 15, tone: 'warning', reset: 'resets in 47m' })
    expect(bars[1]).toMatchObject({ left: 60, tone: 'neutral' })
    expect(bars[2]).toMatchObject({ left: 70, reset: '60K of 200K tokens used' })
  })

  it('hides limit rows for an agent with no usage limits', () => {
    const bars = usageBars('opencode', undefined, false, { usedTokens: 28_000, maxTokens: 200_000 }, NOW)
    expect(bars.map((b) => b.label)).toEqual(['Context'])
  })

  it('shows the limits of an OpenCode plan once a reading has them', () => {
    const bars = usageBars('opencode', { ...reading, agentType: 'opencode' }, false, null, NOW)
    expect(bars.map((b) => b.label)).toEqual(['5-hour', 'Weekly'])
  })

  it('hides limit rows for an account that reports none (an API key)', () => {
    const bars = usageBars(
      'claude-code',
      usage({ agentType: 'claude-code', status: 'not-applicable' }),
      false,
      { usedTokens: 1, maxTokens: 10 },
      NOW,
    )
    expect(bars.map((b) => b.label)).toEqual(['Context'])
  })

  it('shows one pending row while the first read is in flight', () => {
    const bars = usageBars('codex', undefined, true, null, NOW)
    expect(bars).toEqual([expect.objectContaining({ label: 'Usage limits', pending: true, left: null })])
  })

  it('names a signed-out account instead of an empty bar', () => {
    const bars = usageBars('codex', usage({ status: 'unauthenticated' }), false, null, NOW)
    expect(bars).toEqual([expect.objectContaining({ label: 'Usage limits', text: 'Signed out' })])
  })

  it('omits the context row until the context size is known', () => {
    expect(usageBars('codex', reading, false, null, NOW).map((b) => b.label)).toEqual(['5-hour', 'Weekly'])
    const noSize = usageBars('codex', reading, false, { usedTokens: 5, maxTokens: null }, NOW)
    expect(noSize.map((b) => b.label)).toEqual(['5-hour', 'Weekly'])
  })
})
