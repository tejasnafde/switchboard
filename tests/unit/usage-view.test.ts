import { formatTokens } from '../../src/shared/format'
import { describe, expect, it } from 'vitest'
import { formatTokens } from '../../src/shared/format'
import { offeredAccounts } from '../../src/renderer/services/acp-agent-availability'
import { buildWindow, type ProviderUsage, type UsageWindow } from '@shared/provider-usage'
import {
  accountsWithoutLimits,
  agentFilterOptions,
  buildUsageGroups,
  columnLabel,
  filterUsageGroups,
  reportsUsageLimits,
  runningLow,
  runningLowGroups,
  tightestWindow,
  usageCellsFor,
  usageAgentTabs,
  usageFreshness,
  type UsageAccountInput,
  type UsageCell,
} from '@shared/usage-view'

const NOW = Date.UTC(2026, 11, 11, 16, 26)
const MIN = 60_000
const OPTS = { locale: 'en-GB', timeZone: 'UTC' }

function win(
  id: string,
  label: string,
  used: number | null,
  minutes: number | null,
  resetIn: number | null,
): UsageWindow {
  return buildWindow({
    id,
    label,
    kind: minutes === null ? 'other' : minutes <= 720 ? 'session' : 'weekly',
    percent: used,
    resetsAtMs: resetIn === null ? null : NOW + resetIn * MIN,
    windowMinutes: minutes,
  })
}

function usage(instanceId: string, agentType: ProviderUsage['agentType'], over: Partial<ProviderUsage>): ProviderUsage {
  return {
    instanceId,
    agentType,
    status: 'ok',
    plan: null,
    account: null,
    windows: [],
    overage: [],
    fetchedAtMs: NOW - 2 * MIN,
    ...over,
  }
}

const claudePersonal: UsageAccountInput = {
  instanceId: 'claude-code-default',
  agentType: 'claude-code',
  name: 'Personal',
  isDefault: true,
  usage: usage('claude-code-default', 'claude-code', {
    plan: 'max',
    account: 'dev@example.com',
    windows: [
      win('opus', 'Weekly (Opus)', 82, 10080, 4 * 24 * 60),
      win('five_hour', '5-hour session', 38, 300, 134),
      win('seven_day', 'Weekly', 59, 10080, 4 * 24 * 60),
    ],
  }),
}

const claudeAcme: UsageAccountInput = {
  instanceId: 'claude-acme',
  agentType: 'claude-code',
  name: 'acme',
  isDefault: false,
  usage: usage('claude-acme', 'claude-code', {
    plan: 'team',
    account: 'dev@acme.example',
    fetchedAtMs: NOW - 9 * MIN,
    windows: [win('five_hour', '5-hour session', 92, 300, 47), win('seven_day', 'Weekly', 45, 10080, 3 * 24 * 60)],
  }),
}

const codex: UsageAccountInput = {
  instanceId: 'codex-default',
  agentType: 'codex',
  name: 'Personal',
  isDefault: true,
  usage: usage('codex-default', 'codex', {
    plan: 'plus',
    account: 'dev@example.com',
    windows: [win('p', '5-hour', 26, 300, 220), win('s', 'Weekly', 67, 10080, 2 * 24 * 60)],
    overage: [{ id: 'codex_credits', label: 'Credits', enabled: true, usedPercent: null, detail: '12 available' }],
    resetCredits: { availableCount: 1, credits: null },
  }),
}

const antigravity: UsageAccountInput = {
  instanceId: 'antigravity-default',
  agentType: 'antigravity',
  name: 'Personal',
  isDefault: true,
  usage: usage('antigravity-default', 'antigravity', {
    windows: [
      win('g5', 'Gemini models · 5-hour', 20, 300, 65),
      win('gw', 'Gemini models · Weekly', 36, 10080, 3 * 24 * 60),
      win('c5', 'Claude and GPT models · 5-hour', 85, 300, 65),
      win('cw', 'Claude and GPT models · Weekly', 54, 10080, 3 * 24 * 60),
    ],
  }),
}

const opencode: UsageAccountInput = {
  instanceId: 'opencode-default',
  agentType: 'opencode',
  name: 'Default',
  isDefault: true,
  usage: usage('opencode-default', 'opencode', { status: 'not-applicable' }),
}

const ALL = [antigravity, codex, claudePersonal, claudeAcme, opencode]

describe('column labels', () => {
  it('shortens the session window and turns a model scope into a comma', () => {
    expect(columnLabel('5-hour session')).toBe('5-hour')
    expect(columnLabel('Weekly (Opus)')).toBe('Weekly, Opus')
    expect(columnLabel('Weekly')).toBe('Weekly')
  })
})

describe('which agents are usage groups', () => {
  it('drops agents with no limits and accounts that report none', () => {
    expect(reportsUsageLimits('opencode')).toBe(false)
    expect(reportsUsageLimits('claude-code')).toBe(true)
    expect(reportsUsageLimits('claude-code', claudePersonal.usage)).toBe(true)
    expect(reportsUsageLimits('claude-code', { ...claudePersonal.usage!, status: 'not-applicable' })).toBe(false)
    const groups = buildUsageGroups(ALL, NOW, OPTS)
    expect(groups.map((g) => g.agentType)).toEqual(['claude-code', 'codex', 'antigravity'])
    expect(groups.map((g) => g.name)).toEqual(['Claude Code', 'Codex', 'Antigravity'])
  })
})

describe('buildUsageGroups', () => {
  const groups = buildUsageGroups(ALL, NOW, OPTS)
  const claude = groups[0]

  it('orders the columns 5-hour, Weekly, then model-scoped windows', () => {
    expect(claude.columns).toEqual(['5-hour', 'Weekly', 'Weekly, Opus'])
  })

  it('aligns each account cell to its column, empty where it has none', () => {
    const [personal, acme] = claude.accounts
    expect(personal.cells.map((c) => (c?.kind === 'limit' ? c.left : null))).toEqual([62, 41, 18])
    expect(acme.cells[2]).toBeNull()
  })

  it('fills a cell with left, tone, pace tick and reset labels', () => {
    const cell = claude.accounts[1].cells[0]
    expect(cell).toEqual({
      kind: 'limit',
      column: '5-hour',
      left: 8,
      tone: 'error',
      paceLeft: Math.round((47 / 300) * 100),
      reset: 'resets in 47m',
      resetExact: expect.any(String),
    })
    expect(claude.accounts[0].cells[2]).toMatchObject({ tone: 'warning', reset: 'resets Tue 15 Dec' })
  })

  it('names the plan and the email', () => {
    expect(claude.accounts[0]).toMatchObject({
      name: 'Personal',
      plan: 'Max',
      email: 'dev@example.com',
      isDefault: true,
    })
  })

  it('shows Codex credits as a Spend balance text cell after the limits, and counts reset credits', () => {
    const cx = groups[1]
    expect(cx.columns).toEqual(['5-hour', 'Weekly', 'Spend balance'])
    expect(cx.accounts[0].cells[2]).toEqual({ kind: 'text', column: 'Spend balance', text: '12 available' })
    expect(cx.accounts[0].resetCredits).toBe(1)
  })

  it('puts a banked Codex reset on the limit it frees: the tightest window', () => {
    const cells = groups[1].accounts[0].cells
    expect(cells[1]).toMatchObject({ column: 'Weekly', resetsHere: true })
    expect(cells[0]).not.toHaveProperty('resetsHere')
    const [none] = buildUsageGroups(
      [{ ...codex, usage: { ...codex.usage!, resetCredits: { availableCount: 0, credits: null } } }],
      NOW,
      OPTS,
    )
    expect(none.accounts[0].cells.some((c) => c?.kind === 'limit' && c.resetsHere)).toBe(false)
  })

  it('splits Antigravity buckets into child rows under one account', () => {
    const ag = groups[2]
    expect(ag.columns).toEqual(['5-hour', 'Weekly'])
    const account = ag.accounts[0]
    expect(account.cells).toEqual([null, null])
    expect(account.buckets.map((b) => b.name)).toEqual(['Gemini models', 'Claude and GPT models'])
    expect(account.buckets[1].cells.map((c) => (c?.kind === 'limit' ? c.left : null))).toEqual([15, 46])
  })

  it('marks a window the provider flagged reached as an error whatever its number', () => {
    const reached = { ...win('p', '5-hour', 50, 300, 30), reached: true, severity: 'critical' as const }
    const [g] = buildUsageGroups([{ ...codex, usage: { ...codex.usage!, windows: [reached], overage: [] } }], NOW, OPTS)
    expect(g.accounts[0].cells[0]).toMatchObject({ left: 50, tone: 'error' })
  })

  it('reads an unread, signed-out or failed account as its state, with no cells', () => {
    const groupsOf = (u: ProviderUsage | undefined) =>
      buildUsageGroups([{ ...claudeAcme, usage: u }], NOW, OPTS)[0].accounts[0]
    expect(groupsOf(undefined)).toMatchObject({ state: 'loading', cells: [] })
    expect(groupsOf({ ...claudeAcme.usage!, status: 'unauthenticated', windows: [] })).toMatchObject({
      state: 'signed-out',
    })
    expect(groupsOf({ ...claudeAcme.usage!, status: 'error', windows: [], message: 'Timed out.' })).toMatchObject({
      state: 'error',
      message: 'Timed out.',
    })
  })

  it('says not started for a window with no reset yet', () => {
    const [g] = buildUsageGroups(
      [{ ...claudeAcme, usage: { ...claudeAcme.usage!, windows: [win('five_hour', '5-hour session', 0, 300, null)] } }],
      NOW,
      OPTS,
    )
    expect(g.accounts[0].cells[0]).toMatchObject({ left: 100, reset: 'not started', paceLeft: null })
  })
})

describe('running low', () => {
  it('lists every limit at 20% left or less, lowest first', () => {
    const low = runningLow(buildUsageGroups(ALL, NOW, OPTS))
    expect(low.map((l) => [l.left, l.text])).toEqual([
      [8, 'Claude Code · acme · 5-hour'],
      [15, 'Antigravity · Personal, Claude and GPT models · 5-hour'],
      [18, 'Claude Code · Personal · Weekly, Opus'],
    ])
    expect(low[0]).toMatchObject({ tone: 'error', reset: 'resets in 47m' })
  })

  it('follows the agent filter', () => {
    const groups = buildUsageGroups(ALL, NOW, OPTS)
    expect(runningLow(filterUsageGroups(groups, 'antigravity')).map((l) => l.left)).toEqual([15])
  })

  it('narrows the grid to the rows and columns with a limit running low', () => {
    const narrowed = runningLowGroups(buildUsageGroups(ALL, NOW, OPTS))
    expect(narrowed.map((g) => g.agentType)).toEqual(['claude-code', 'antigravity'])
    const [claude, ag] = narrowed
    expect(claude.columns).toEqual(['5-hour', 'Weekly, Opus'])
    const left = (cells: readonly (UsageCell | null)[]) => cells.map((c) => (c?.kind === 'limit' ? c.left : null))
    expect(claude.accounts.map((a) => left(a.cells))).toEqual([
      [null, 18],
      [8, null],
    ])
    expect(ag.columns).toEqual(['5-hour'])
    expect(ag.accounts[0].buckets.map((b) => [b.name, left(b.cells)])).toEqual([['Claude and GPT models', [15]]])
  })
})

describe('agent filter', () => {
  it('offers All agents and each agent present', () => {
    expect(agentFilterOptions(buildUsageGroups(ALL, NOW, OPTS))).toEqual([
      { value: 'all', label: 'All agents' },
      { value: 'claude-code', label: 'Claude Code' },
      { value: 'codex', label: 'Codex' },
      { value: 'antigravity', label: 'Antigravity' },
    ])
  })
})

describe('tightest window', () => {
  it('is the limit with the least left, across buckets', () => {
    const [claude, cx, ag] = buildUsageGroups(ALL, NOW, OPTS)
    expect(tightestWindow(claude.accounts[0])).toMatchObject({ left: 18, column: 'Weekly, Opus' })
    expect(tightestWindow(cx.accounts[0])).toMatchObject({ left: 33, column: 'Weekly' })
    expect(tightestWindow(ag.accounts[0])).toMatchObject({ left: 15, column: '5-hour' })
  })

  it('names the bucket of a grouped account, and the row Usage should show', () => {
    const [claude, , ag] = buildUsageGroups(ALL, NOW, OPTS)
    expect(tightestWindow(ag.accounts[0])).toMatchObject({
      bucket: 'Claude and GPT models',
      label: 'Claude and GPT · 5-hour',
    })
    expect(tightestWindow(claude.accounts[0])).toMatchObject({ bucket: null, label: 'Weekly, Opus' })
  })

  it('is null for an account with no numbers', () => {
    const [g] = buildUsageGroups([{ ...claudeAcme, usage: undefined }], NOW, OPTS)
    expect(tightestWindow(g.accounts[0])).toBeNull()
  })
})

describe('one account, flat', () => {
  it('lists every window of one usage with its bucket in the label', () => {
    expect(usageCellsFor(antigravity.usage, NOW, OPTS).map((c) => [c.label, c.cell.kind])).toEqual([
      ['Gemini models · 5-hour', 'limit'],
      ['Gemini models · Weekly', 'limit'],
      ['Claude and GPT models · 5-hour', 'limit'],
      ['Claude and GPT models · Weekly', 'limit'],
    ])
    expect(usageCellsFor(codex.usage, NOW, OPTS).map((c) => c.label)).toEqual(['5-hour', 'Weekly', 'Spend balance'])
    expect(usageCellsFor(opencode.usage, NOW, OPTS)).toEqual([])
    expect(usageCellsFor(undefined, NOW, OPTS)).toEqual([])
  })
})

describe('freshness', () => {
  it('reports the newest and the oldest reading', () => {
    expect(usageFreshness(ALL)).toEqual({ newestMs: NOW - 2 * MIN, oldestMs: NOW - 9 * MIN })
    expect(usageFreshness([{ ...claudeAcme, usage: undefined }])).toEqual({ newestMs: null, oldestMs: null })
  })
})

describe('the Usage screen lists every added agent and account', () => {
  const account = (agentType: UsageAccountInput['agentType'], instanceId: string, name: string): UsageAccountInput => ({
    instanceId,
    agentType,
    name,
    isDefault: false,
    usage: undefined,
  })

  it('gives a tab to each agent with an account or stored turns, limit agents first', () => {
    const tabs = usageAgentTabs(['opencode', 'claude-code', 'vibe', 'claude-code'], ['codex', 'opencode'])
    expect(tabs.map((t) => t.label)).toEqual(['All agents', 'Claude Code', 'Codex', 'OpenCode', 'Mistral Vibe'])
  })

  it('leaves out an account row whose kind is not an agent', () => {
    expect(usageAgentTabs(['terminal' as never], [])).toEqual([{ value: 'all', label: 'All agents' }])
  })

  it('lists a newly added agent and account on both tabs: Spend by its turns, Limits as reporting none', () => {
    const accounts = [account('claude-code', 'claude-a', 'acme'), account('cline', 'cline-b', 'demo')]
    expect(
      usageAgentTabs(
        accounts.map((a) => a.agentType),
        [],
      ).map((t) => t.value),
    ).toContain('cline')
    expect(buildUsageGroups(accounts, NOW, OPTS).map((g) => g.agentType)).toEqual(['claude-code'])
    expect(accountsWithoutLimits(accounts)).toEqual([
      { agentType: 'cline', name: 'Cline', accounts: [{ instanceId: 'cline-b', name: 'demo' }] },
    ])
  })

  it('counts an account whose reading says no limits apply (an API key) as reporting none', () => {
    const apiKey = {
      ...account('claude-code', 'claude-k', 'key'),
      usage: { status: 'not-applicable' } as ProviderUsage,
    }
    expect(accountsWithoutLimits([apiKey])).toEqual([
      { agentType: 'claude-code', name: 'Claude Code', accounts: [{ instanceId: 'claude-k', name: 'key' }] },
    ])
  })
})

describe('offeredAccounts', () => {
  const row = (id: string, agentType: string, enabled = true) => ({ id, agentType, enabled }) as never
  const seeded = [
    row('claude-code-default', 'claude-code'),
    row('opencode-default', 'opencode'),
    row('cline-default', 'cline'),
    row('gemini-default', 'gemini'),
  ]

  it('leaves out the seeded default of an agent whose CLI is not installed, like Settings > Accounts', () => {
    const ids = (r: { id: string }[]) => r.map((i) => i.id)
    expect(ids(offeredAccounts(seeded, new Set()))).toEqual(['claude-code-default', 'opencode-default'])
    expect(ids(offeredAccounts(seeded, new Set(['cline'])))).toEqual([
      'claude-code-default',
      'opencode-default',
      'cline-default',
    ])
  })

  it('keeps an agent the user added an account for, and drops disabled accounts', () => {
    const rows = [...seeded, row('gemini-demo', 'gemini'), row('claude-code-off', 'claude-code', false)]
    expect(offeredAccounts(rows, new Set()).map((i) => i.id)).toEqual([
      'claude-code-default',
      'opencode-default',
      'gemini-default',
      'gemini-demo',
    ])
  })
})

describe('the last known plan', () => {
  const row = (input: UsageAccountInput) => buildUsageGroups([input], NOW, OPTS)[0].accounts[0]

  it('shows the kept plan before a reading arrives and until one names a plan', () => {
    expect(row({ ...claudePersonal, usage: undefined, lastPlan: 'pro' }).plan).toBe('Pro')
    expect(
      row({ ...claudePersonal, usage: usage('claude-code-default', 'claude-code', {}), lastPlan: 'pro' }).plan,
    ).toBe('Pro')
  })

  it('lets a reading that names a plan win, and shows none for a signed-out account', () => {
    expect(row({ ...claudePersonal, lastPlan: 'pro' }).plan).toBe('Max')
    const signedOut = usage('claude-code-default', 'claude-code', { status: 'unauthenticated' })
    expect(row({ ...claudePersonal, usage: signedOut, lastPlan: 'pro' }).plan).toBeNull()
  })
})

describe('formatTokens', () => {
  it('moves to billions before the millions round up to 1000.0M', () => {
    expect(formatTokens(721_900_000)).toBe('721.9M')
    expect(formatTokens(999_949_999)).toBe('999.9M')
    expect(formatTokens(999_950_000)).toBe('1.00B')
    expect(formatTokens(2_357_400_000)).toBe('2.36B')
  })
})
