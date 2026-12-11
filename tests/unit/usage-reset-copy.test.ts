import { describe, expect, it } from 'vitest'
import { buildWindow, type ProviderUsage } from '@shared/provider-usage'
import { canOfferReset, resetConfirmRows, resetResultBanner, resetsExpiryNote } from '@shared/codex-reset'
import { describeSpendBlock } from '@shared/spend-block'

const NOW = Date.UTC(2026, 11, 11, 16, 26)
const MIN = 60_000

function codex(used: number, resetIn: number): ProviderUsage {
  return {
    instanceId: 'codex-default',
    agentType: 'codex',
    status: 'ok',
    plan: 'plus',
    account: null,
    windows: [
      buildWindow({
        id: 'w',
        label: 'Weekly',
        kind: 'weekly',
        percent: used,
        resetsAtMs: NOW + resetIn * MIN,
        windowMinutes: 10080,
      }),
    ],
    overage: [],
    resetCredits: {
      availableCount: 2,
      credits: [{ id: 'c1', expiresAtMs: NOW + 190 * MIN, status: 'available', title: null }],
    },
    fetchedAtMs: NOW,
  }
}

describe('codex reset copy uses the shared reset format', () => {
  it('names the expiry like every other reset', () => {
    expect(resetsExpiryNote(codex(95, 60), NOW)).toBe('next expires in 3h 10m')
    expect(resetConfirmRows(codex(95, 60), NOW).at(-1)).toEqual({ key: 'Uses', value: 'The reset expiring in 3h 10m' })
  })

  it('says when the limit resets after no credit was left', () => {
    expect(resetResultBanner('noCredit', codex(95, 47), NOW).text).toBe(
      'No resets available. The weekly limit resets in 47m.',
    )
  })

  it('offers a reset on the shared scale: 10% left or less', () => {
    expect(canOfferReset(codex(89, 60))).toBe(false)
    expect(canOfferReset(codex(90, 60))).toBe(true)
  })
})

describe('spend block warning', () => {
  it('says when extra usage resets', () => {
    const block = { instanceId: null, model: 'opus', reason: null, scope: 'account' as const, recordedAtMs: NOW }
    expect(describeSpendBlock({ ...block, resetsAtMs: NOW + 134 * MIN }, NOW)).toMatch(
      /switch to another profile\. Extra usage resets in 2h 14m\.$/,
    )
    expect(describeSpendBlock({ ...block, resetsAtMs: null }, NOW)).not.toMatch(/resets/)
  })
})
