/**
 * One usage reading per provider, fed through the chat Details card (desktop
 * `usageBars`, phone `detailsLimits`) and the Usage screen
 * (`buildUsageGroups`): both must show the same percent and reset text.
 *
 * Writes tests/fixtures/usage-parity-cases.json, which Android's
 * UsageParityFixtureTest reads. Regenerate with:
 *   SB_UPDATE_FIXTURES=1 npx vitest run tests/unit/usage-numbers-parity.test.ts
 */
import { readFileSync, writeFileSync } from 'fs'
import { join } from 'path'
import { describe, expect, it, vi } from 'vitest'
import type { ProviderUsage } from '@shared/provider-usage'
import { applyClaudeRateLimitEvent } from '@shared/claude-usage-parse'
import { parseCodexRateLimits } from '@shared/codex-usage-parse'
import { buildUsageGroups, chatAccountLabel, limitValueText, paceTickText } from '@shared/usage-view'

vi.mock('../../src/main/logger', () => ({
  createMainLogger: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }),
}))

const { claudeUsageFromSdk } = await import('../../src/main/provider/usage/claude-usage')
const { parseAntigravityUsage } = await import('../../src/main/provider/usage/antigravity-usage')
const { copilotUsageFrom } = await import('../../src/main/provider/usage/copilot-usage')
const { usageBars } = await import('../../src/renderer/components/chat/chat-details-model')
const { detailsLimits } = await import('../../apps/mobile/src/lib/chat-details')

const FIXTURE = join(__dirname, '../fixtures/usage-parity-cases.json')
const OPTS = { locale: 'en-GB', timeZone: 'UTC' }
/** Tue 15 Dec 2026, 10:00 UTC. */
const NOW = Date.UTC(2026, 11, 15, 10, 0)
const MIN = 60_000
const FIVE_HOUR_RESET = NOW + (4 * 60 + 38) * MIN
/** Sat 19 Dec 2026, 08:00 UTC. */
const WEEKLY_RESET = Date.UTC(2026, 11, 19, 8, 0)
/** Fri 1 Jan 2027, 00:00 UTC. */
const MONTHLY_RESET = Date.UTC(2027, 0, 1)
const iso = (ms: number) => new Date(ms).toISOString()
const sec = (ms: number) => ms / 1000

function claudeSdk(fiveHourUsed: number): ProviderUsage {
  return claudeUsageFromSdk(
    'claude-acme',
    {
      subscription_type: 'max',
      rate_limits_available: true,
      rate_limits: {
        five_hour: { utilization: fiveHourUsed, resets_at: iso(FIVE_HOUR_RESET) },
        seven_day: { utilization: 19, resets_at: iso(WEEKLY_RESET) },
      },
    } as never,
    NOW,
  )
}

function codexAppServer(): ProviderUsage {
  const parsed = parseCodexRateLimits({
    rateLimits: {
      primary: { usedPercent: 29, windowDurationMins: 300, resetsAt: sec(FIVE_HOUR_RESET) },
      secondary: { usedPercent: 19, windowDurationMins: 10080, resetsAt: sec(WEEKLY_RESET) },
      planType: 'pro',
    },
  })
  return {
    instanceId: 'codex-acme',
    agentType: 'codex',
    status: 'ok',
    plan: parsed.plan,
    account: null,
    windows: parsed.windows,
    overage: parsed.overage,
    fetchedAtMs: NOW,
  }
}

function antigravityAgy(): ProviderUsage {
  const windows = parseAntigravityUsage(
    JSON.stringify({
      status: 'SUCCESS',
      command: {
        data: {
          groups: [
            {
              name: 'Gemini models',
              buckets: [
                { id: 'gemini-weekly', window: 'weekly', remaining_fraction: 0.81, reset_time: iso(WEEKLY_RESET) },
                { id: 'gemini-5h', window: '5h', remaining_fraction: 0.71, reset_time: iso(FIVE_HOUR_RESET) },
              ],
            },
          ],
        },
      },
    }),
  )
  return {
    instanceId: 'antigravity-acme',
    agentType: 'antigravity',
    status: 'ok',
    plan: null,
    account: null,
    windows: windows ?? [],
    overage: [],
    fetchedAtMs: NOW,
  }
}

function copilotCli(): ProviderUsage {
  const quota = { entitlementRequests: 300, remainingPercentage: 71, resetDate: iso(MONTHLY_RESET) }
  const answers = { 'account.getQuota': { result: { quotaSnapshots: { premium_interactions: quota } } } }
  return { ...copilotUsageFrom('copilot-acme', answers), fetchedAtMs: NOW }
}

interface Row {
  label: string
  left: number | null
  leftText: string
  usedText: string
  reset: string | null
  paceLeft: number | null
}

/** The chat Details card (desktop). */
function detailsRows(usage: ProviderUsage): Row[] {
  return usageBars(usage.agentType, usage, false, null, NOW, OPTS).map((b) => ({
    label: b.label,
    left: b.left,
    leftText: limitValueText(b.left, false),
    usedText: limitValueText(b.left, true),
    reset: b.reset,
    paceLeft: b.paceLeft,
  }))
}

/** The chat Details sheet (Expo). */
function phoneDetailsRows(usage: ProviderUsage): Row[] {
  return detailsLimits(usage.agentType, usage, false, NOW, OPTS).rows.flatMap(({ label, cell }) =>
    cell.kind === 'limit'
      ? [
          {
            label,
            left: cell.left,
            leftText: limitValueText(cell.left, false),
            usedText: limitValueText(cell.left, true),
            reset: cell.reset,
            paceLeft: cell.paceLeft,
          },
        ]
      : [],
  )
}

/** The Usage screen (desktop and Expo share it; Android ports it). */
function usageScreenRows(usage: ProviderUsage): Row[] {
  const [group] = buildUsageGroups(
    [{ instanceId: usage.instanceId, agentType: usage.agentType, name: 'acme', isDefault: true, usage }],
    NOW,
    OPTS,
  )
  const account = group.accounts[0]
  const lines = [
    ...group.columns.map((column, i) => ({ label: column, cell: account.cells[i] })),
    ...account.buckets.flatMap((b) =>
      group.columns.map((column, i) => ({ label: `${b.name} · ${column}`, cell: b.cells[i] })),
    ),
  ]
  return lines.flatMap(({ label, cell }) =>
    cell?.kind === 'limit'
      ? [
          {
            label,
            left: cell.left,
            leftText: limitValueText(cell.left, false),
            usedText: limitValueText(cell.left, true),
            reset: cell.reset,
            paceLeft: cell.paceLeft,
          },
        ]
      : [],
  )
}

const FIVE_HOUR = { left: 71, leftText: '71% left', usedText: '29% used', reset: 'resets in 4h 38m', paceLeft: 93 }
const WEEKLY = { left: 81, leftText: '81% left', usedText: '19% used', reset: 'resets Sat 19 Dec', paceLeft: 56 }

const CASES: { id: string; usage: () => ProviderUsage; rows: Row[] }[] = [
  {
    id: 'claude-sdk-usage',
    usage: () => claudeSdk(29),
    rows: [
      { label: '5-hour', ...FIVE_HOUR },
      { label: 'Weekly', ...WEEKLY },
    ],
  },
  {
    // A stale probe (10% used) moved by a chat's rate_limit_event: a FRACTION, reset in unix seconds.
    id: 'claude-rate-limit-event',
    usage: () => {
      const read = claudeSdk(10)
      return {
        ...read,
        windows: applyClaudeRateLimitEvent(read.windows, {
          rateLimitType: 'five_hour',
          utilization: 0.29,
          resetsAt: sec(FIVE_HOUR_RESET),
        }),
      }
    },
    rows: [
      { label: '5-hour', ...FIVE_HOUR },
      { label: 'Weekly', ...WEEKLY },
    ],
  },
  {
    id: 'codex-app-server',
    usage: codexAppServer,
    rows: [
      { label: '5-hour', ...FIVE_HOUR },
      { label: 'Weekly', ...WEEKLY },
    ],
  },
  {
    id: 'antigravity-acp',
    usage: antigravityAgy,
    rows: [
      { label: 'Gemini models · 5-hour', ...FIVE_HOUR },
      { label: 'Gemini models · Weekly', ...WEEKLY },
    ],
  },
  {
    id: 'copilot-headless',
    usage: copilotCli,
    rows: [{ ...FIVE_HOUR, label: 'Premium requests', reset: 'resets Fri 1 Jan', paceLeft: 53 }],
  },
]

describe('one usage reading reads the same in chat Details and in Usage', () => {
  it.each(CASES)('$id', ({ usage, rows }) => {
    const reading = usage()
    expect(detailsRows(reading)).toEqual(rows)
    expect(phoneDetailsRows(reading)).toEqual(rows)
    expect(usageScreenRows(reading)).toEqual(rows)
  })

  it('an ACP agent with no quota shows no limit rows anywhere', () => {
    const reading: ProviderUsage = {
      instanceId: 'gemini-acme',
      agentType: 'gemini',
      status: 'not-applicable',
      plan: null,
      account: null,
      windows: [],
      overage: [],
      fetchedAtMs: NOW,
    }
    expect(detailsRows(reading)).toEqual([])
    expect(phoneDetailsRows(reading)).toEqual([])
    expect(buildUsageGroups([{ ...reading, name: 'acme', isDefault: true, usage: reading }], NOW, OPTS)).toEqual([])
  })

  it('keeps tests/fixtures/usage-parity-cases.json in step for Android', () => {
    const expected = `${JSON.stringify(
      {
        nowMs: NOW,
        ...OPTS,
        cases: CASES.map(({ id, usage, rows }) => ({ id, usage: usage(), rows })),
      },
      null,
      2,
    )}\n`
    if (process.env.SB_UPDATE_FIXTURES === '1') writeFileSync(FIXTURE, expected)
    expect(
      readFileSync(FIXTURE, 'utf8'),
      'tests/fixtures/usage-parity-cases.json is stale: run SB_UPDATE_FIXTURES=1 npx vitest run tests/unit/usage-numbers-parity.test.ts',
    ).toBe(expected)
  })
})

describe('shared limit text', () => {
  it('reads left or used with the same number, and says so when there is none', () => {
    expect(limitValueText(71, false)).toBe('71% left')
    expect(limitValueText(71, true)).toBe('29% used')
    expect(limitValueText(null, false)).toBe('No number reported')
  })

  it('explains the tick as an even pace, in the polarity shown', () => {
    expect(paceTickText(62, false)).toBe(
      "Tick: an even pace. 62% of the window's time is left; a bar shorter than the tick is running out early.",
    )
    expect(paceTickText(62, true)).toBe(
      "Tick: an even pace. 38% of the window's time has passed; a bar longer than the tick is running out early.",
    )
  })
})

describe('the chat account name', () => {
  const accounts = [
    { id: 'claude-code-default', agentType: 'claude-code' as const, displayName: 'Personal', enabled: true },
    { id: 'claude-acme', agentType: 'claude-code' as const, displayName: 'acme', enabled: true },
    { id: 'codex-default', agentType: 'codex' as const, displayName: 'Codex', enabled: true },
    { id: 'claude-old', agentType: 'claude-code' as const, displayName: 'old', enabled: false },
  ]

  it('names the account when the agent has more than one', () => {
    expect(chatAccountLabel(accounts, 'claude-code', 'claude-acme')).toBe('acme')
  })

  it('names none when the agent has one enabled account', () => {
    expect(chatAccountLabel(accounts, 'codex', 'codex-default')).toBeNull()
  })

  it('names none for an account it does not know', () => {
    expect(chatAccountLabel(accounts, 'claude-code', 'missing')).toBeNull()
  })
})

describe("the card's Open Usage target", () => {
  it("keeps the chat's machine, so Usage opens on the chat's account", async () => {
    const { usageTargetOf } = await import('../../src/renderer/components/usage/open-usage')
    const event = (detail: unknown) => new CustomEvent('sb:open-usage', { detail })
    expect(
      usageTargetOf(event({ agent: 'claude-code', instanceId: 'claude-acme', row: null, machineId: 'demo-vm-1' })),
    ).toEqual({ agent: 'claude-code', instanceId: 'claude-acme', row: null, machineId: 'demo-vm-1' })
    expect(usageTargetOf(event({ agent: 'codex', instanceId: 'codex-acme', row: null }))).toEqual({
      agent: 'codex',
      instanceId: 'codex-acme',
      row: null,
    })
  })
})
