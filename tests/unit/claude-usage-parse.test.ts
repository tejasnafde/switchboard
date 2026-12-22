import { readdirSync, readFileSync, statSync } from 'fs'
import { join } from 'path'
import { describe, it, expect, vi } from 'vitest'
import { applyClaudeRateLimitEvent } from '../../src/shared/claude-usage-parse'

vi.mock('../../src/main/logger', () => ({
  createMainLogger: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }),
}))
vi.mock('../../src/main/provider/adapters/claude-adapter', () => ({ findClaudeBin: () => undefined }))

const { claudeUsageFromSdk, fetchClaudeUsage } = await import('../../src/main/provider/usage/claude-usage')

const NOW = 1_800_000_000_000

/** The `rate_limits` part of an SDK `usage_EXPERIMENTAL...` answer. */
const SDK_RESPONSE = {
  subscription_type: 'max',
  rate_limits_available: true,
  rate_limits: {
    five_hour: { utilization: 12, resets_at: '2026-07-28T00:40:00Z' },
    seven_day: { utilization: 40, resets_at: '2026-07-29T22:00:00Z' },
    seven_day_opus: null,
    model_scoped: [{ display_name: 'Fable', utilization: 55, resets_at: '2026-07-29T22:00:00Z' }],
    extra_usage: { is_enabled: true, monthly_limit: 50, used_credits: 5, utilization: 10 },
  },
}

describe('Claude usage from the SDK usage request', () => {
  it('maps the five-hour, weekly and per-model windows and extra usage', () => {
    const usage = claudeUsageFromSdk('a', SDK_RESPONSE, NOW)
    expect(usage.status).toBe('ok')
    expect(usage.plan).toBe('max')
    expect(usage.windows.map((w) => [w.id, w.label, w.kind, w.usedPercent, w.resetsAtMs])).toEqual([
      ['five_hour', '5-hour session', 'session', 12, Date.parse('2026-07-28T00:40:00Z')],
      ['seven_day', 'Weekly', 'weekly', 40, Date.parse('2026-07-29T22:00:00Z')],
      ['weekly_scoped_0', 'Weekly (Fable)', 'model', 55, Date.parse('2026-07-29T22:00:00Z')],
    ])
    expect(usage.overage).toEqual([
      { id: 'extra_usage', label: 'Extra usage', enabled: true, usedPercent: 10, detail: '5 of 50 credits' },
    ])
  })

  it('reads an account without plan limits as not applicable', () => {
    const usage = claudeUsageFromSdk(
      'a',
      { subscription_type: null, rate_limits_available: false, rate_limits: null },
      NOW,
    )
    expect(usage.status).toBe('not-applicable')
  })

  it('reads a CLI without the usage request as unavailable, not an error', () => {
    expect(claudeUsageFromSdk('a', null, NOW)).toMatchObject({ status: 'unsupported', message: 'Usage unavailable.' })
  })

  it('reads a failed probe as unavailable', async () => {
    const usage = await fetchClaudeUsage('a', {}, () => Promise.reject(new Error('spawn ENOENT')))
    expect(usage).toMatchObject({ status: 'unsupported', message: 'Usage unavailable.' })
  })

  it('reads no limits as signed out only when the CLI says so', async () => {
    const none = { subscription_type: null, rate_limits_available: false, rate_limits: null }
    const status = async (answer: typeof none | typeof SDK_RESPONSE, signedOut: boolean) =>
      (
        await fetchClaudeUsage(
          'a',
          {},
          () => Promise.resolve(answer),
          () => Promise.resolve(signedOut),
        )
      ).status
    expect(await status(none, true)).toBe('unauthenticated')
    expect(await status(none, false)).toBe('not-applicable')
    expect(await status(SDK_RESPONSE, true)).toBe('ok')
  })

  it('starts the probe with the account env', async () => {
    const read = vi.fn().mockResolvedValue(SDK_RESPONSE)
    await fetchClaudeUsage('a', { CLAUDE_CONFIG_DIR: '/x/.claude-work' }, read)
    expect(read).toHaveBeenCalledWith({ CLAUDE_CONFIG_DIR: '/x/.claude-work' })
  })
})

describe('Claude usage from a rate_limit_event', () => {
  const windows = claudeUsageFromSdk('a', SDK_RESPONSE, NOW).windows

  it('moves the matching window: a fraction to percent, seconds to ms', () => {
    const next = applyClaudeRateLimitEvent(windows, {
      rateLimitType: 'five_hour',
      utilization: 0.63,
      resetsAt: 1_800_000,
    })
    expect(next[0]).toMatchObject({ id: 'five_hour', usedPercent: 63, resetsAtMs: 1_800_000_000 })
    expect(next.slice(1)).toEqual(windows.slice(1))
  })

  it('ignores an event with no utilization or a type with no window', () => {
    expect(applyClaudeRateLimitEvent(windows, { rateLimitType: 'seven_day' })).toBe(windows)
    expect(applyClaudeRateLimitEvent(windows, { rateLimitType: 'overage', utilization: 1 })).toBe(windows)
  })
})

describe('no Switchboard source reads the Claude login', () => {
  function files(dir: string): string[] {
    return readdirSync(dir).flatMap((name) => {
      const path = join(dir, name)
      if (statSync(path).isDirectory()) return files(path)
      return /\.(ts|tsx|mjs|cjs|js)$/.test(name) ? [path] : []
    })
  }

  it('names neither the Keychain item nor the OAuth usage endpoint', () => {
    const banned = ['Claude Code-credentials', 'find-generic-password', 'api/oauth/usage']
    const hits = files(join(__dirname, '../../src')).flatMap((file) => {
      const text = readFileSync(file, 'utf8')
      return banned.filter((term) => text.includes(term)).map((term) => `${file}: ${term}`)
    })
    expect(hits).toEqual([])
  })
})
