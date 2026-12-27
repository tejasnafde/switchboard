import { describe, expect, it, vi } from 'vitest'

vi.mock('../../src/main/logger', () => ({
  createMainLogger: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }),
}))

import {
  copilotUsageFrom,
  frameReader,
  monthMinutesBefore,
  parseCopilotQuota,
} from '../../src/main/provider/usage/copilot-usage'

const RESET = '2027-01-01T00:00:00.000Z'
const quota = (entitlementRequests: number, remainingPercentage: number, extra = {}) => ({
  isUnlimitedEntitlement: false,
  entitlementRequests,
  remainingPercentage,
  resetDate: RESET,
  ...extra,
})
const signedIn = { result: { isAuthenticated: true, login: 'octo-dev' } }

describe('Copilot limits', () => {
  it('reads what a Free account sends: chat only, since it has no premium requests', () => {
    const windows = parseCopilotQuota({
      quotaSnapshots: { chat: quota(200, 96.4), completions: quota(2000, 100), premium_interactions: quota(0, 0) },
    })
    expect(windows).toEqual([
      expect.objectContaining({ id: 'chat', label: 'Chat', kind: 'monthly', resetsAtMs: Date.parse(RESET) }),
    ])
    expect(windows[0].usedPercent).toBeCloseTo(3.6)
  })

  it('leaves an unlimited quota out and puts premium requests first', () => {
    const paid = {
      quotaSnapshots: { chat: quota(1, 100, { isUnlimitedEntitlement: true }), premium_interactions: quota(300, 40) },
    }
    expect(parseCopilotQuota(paid).map((w) => [w.label, w.usedPercent])).toEqual([['Premium requests', 60]])
    expect(parseCopilotQuota(null)).toEqual([])
  })

  it('tells signed out, no limits and a failed read apart', () => {
    const out = copilotUsageFrom('c', { 'auth.getStatus': { result: { isAuthenticated: false } } })
    expect(out).toMatchObject({ status: 'unauthenticated', command: 'copilot login' })
    expect(
      copilotUsageFrom('c', { 'auth.getStatus': signedIn, 'account.getQuota': { result: { quotaSnapshots: {} } } }),
    ).toMatchObject({ status: 'not-applicable', account: 'octo-dev' })
    expect(copilotUsageFrom('c', { 'auth.getStatus': signedIn, 'account.getQuota': { error: {} } }).status).toBe(
      'error',
    )
  })

  it("reports an account's own token as refused when Copilot runs on another login", () => {
    const answers = (authType: string) => ({
      'auth.getStatus': { result: { isAuthenticated: true, login: 'octo-dev', authType } },
      'account.getQuota': { result: { quotaSnapshots: { chat: quota(200, 90) } } },
    })
    const refused = copilotUsageFrom('c', answers('gh-cli'), 'COPILOT_GITHUB_TOKEN')
    expect(refused).toMatchObject({ status: 'unauthenticated', windows: [], account: null })
    expect(refused.message).toContain('Replace or remove it')
    expect(refused).not.toHaveProperty('command')
    expect(copilotUsageFrom('c', answers('env'), 'COPILOT_GITHUB_TOKEN').status).toBe('ok')
    expect(copilotUsageFrom('c', answers('gh-cli')).status).toBe('ok')
  })

  it('measures the window by the calendar month that ends at the reset', () => {
    const days = (iso: string) => monthMinutesBefore(Date.parse(iso))! / 1440
    expect(days('2027-01-01T00:00:00Z')).toBe(31)
    expect(days('2027-03-01T00:00:00Z')).toBe(28)
    expect(days('2027-05-01T00:00:00Z')).toBe(30)
    expect(days('2027-03-31T00:00:00Z')).toBe(31)
    expect(monthMinutesBefore(null)).toBeNull()
  })

  it('reads frames split at any byte, several in one chunk', () => {
    const frame = (value: unknown) => {
      const body = JSON.stringify(value)
      return `Content-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`
    }
    const bytes = Buffer.from(frame({ id: 1, text: 'é' }) + frame({ id: 2 }))
    for (const size of [1, 7, bytes.length]) {
      const seen: unknown[] = []
      const read = frameReader((m) => seen.push(m))
      for (let i = 0; i < bytes.length; i += size) read(bytes.subarray(i, i + size))
      expect(seen).toEqual([{ id: 1, text: 'é' }, { id: 2 }])
    }
    expect(() => frameReader(() => {})(Buffer.from('nope\r\n\r\n'))).toThrow('no length')
  })
})
