/**
 * Settings > Usage on the phone: the shared grouped model plus the phone's
 * inputs (enabled accounts, default first, failed reads) and copy.
 */
import type { ProviderUsage, UsageWindow } from '@shared/provider-usage'
import type { ProviderInstance } from '@shared/types'
import {
  accountDetail,
  accountNote,
  buildUsageScreen,
  cellAccessibilityLabel,
  cellFigure,
  rowCells,
  USAGE_COPY,
  visibleGroups,
} from '../usage-screen'

const NOW = Date.UTC(2026, 11, 11, 16, 26)
const MIN = 60_000
const UK = { locale: 'en-GB', timeZone: 'UTC' }

function instance(id: string, overrides: Partial<ProviderInstance> = {}): ProviderInstance {
  return {
    id,
    agentType: 'claude-code',
    displayName: id,
    accentColor: null,
    authMode: 'oauth_dir',
    envKeys: [],
    oauthDir: null,
    effectiveOauthDir: null,
    effectiveOauthDirSource: 'default',
    enabled: true,
    createdAt: 0,
    updatedAt: 0,
    ...overrides,
  }
}

function win(label: string, usedPercent: number, resetsInMin: number, windowMinutes: number): UsageWindow {
  return {
    id: label,
    label,
    kind: windowMinutes === 300 ? 'session' : 'weekly',
    usedPercent,
    resetsAtMs: NOW + resetsInMin * MIN,
    windowMinutes,
    severity: 'ok',
  }
}

function usage(instanceId: string, windows: UsageWindow[], overrides: Partial<ProviderUsage> = {}): ProviderUsage {
  return {
    instanceId,
    agentType: 'claude-code',
    status: 'ok',
    plan: 'max',
    account: 'dev@example.com',
    windows,
    overage: [],
    fetchedAtMs: NOW - 2 * MIN,
    ...overrides,
  }
}

describe('Settings > Usage model', () => {
  it('groups accounts by agent, the default first, with % left, pace and reset', () => {
    const instances = [
      instance('acme', { displayName: 'acme' }),
      instance('claude-code-default', { displayName: 'Personal' }),
      instance('off', { enabled: false }),
    ]
    const model = buildUsageScreen(
      instances,
      {
        acme: usage('acme', [win('5-hour session', 92, 47, 300)], { plan: 'team', account: 'dev@acme.example' }),
        'claude-code-default': usage('claude-code-default', [
          win('5-hour session', 38, 134, 300),
          win('Weekly', 59, 5 * 24 * 60, 10080),
        ]),
      },
      NOW,
      UK,
    )
    expect(model.empty).toBeNull()
    expect(model.updated).toBe('Updated 2 min ago')
    const [claude] = model.groups
    expect(claude.name).toBe('Claude Code')
    expect(claude.accounts.map((a) => a.name)).toEqual(['Personal', 'acme'])
    const [personal, acme] = claude.accounts
    expect(accountDetail(personal)).toBe('Max · dev@example.com')
    expect(accountDetail(acme)).toBe('Team · dev@acme.example')
    const cells = rowCells(personal).map(({ cell }) => cell)
    expect(cells.map(cellFigure)).toEqual(['62% left', '41% left'])
    const [session] = cells
    expect(session.kind === 'limit' && session.paceLeft).toBe(45)
    expect(session.kind === 'limit' && session.reset).toBe('resets in 2h 14m')
    expect(cellAccessibilityLabel(cells[1])).toBe('Weekly, 41 percent left, resets Wed 16 Dec')
  })

  it('lists limits at 20% left or less as running low, least left first', () => {
    const model = buildUsageScreen(
      [instance('a', { displayName: 'acme' }), instance('b', { displayName: 'Spare' })],
      {
        a: usage('a', [win('5-hour session', 92, 47, 300)]),
        b: usage('b', [win('5-hour session', 81, 60, 300), win('Weekly', 50, 3000, 10080)]),
      },
      NOW,
      UK,
    )
    expect(model.low.map((l) => [l.left, l.tone, l.text, l.reset])).toEqual([
      [8, 'error', 'Claude Code · acme · 5-hour', 'resets in 47m'],
      [19, 'warning', 'Claude Code · Spare · 5-hour', 'resets in 1h'],
    ])
  })

  it('says why an account has no numbers', () => {
    const model = buildUsageScreen(
      [instance('a'), instance('b'), instance('c')],
      { a: undefined, b: usage('b', [], { status: 'unauthenticated' }), c: 'failed' },
      NOW,
    )
    expect(model.groups[0].accounts.map(accountNote)).toEqual([
      USAGE_COPY.loading,
      USAGE_COPY.signedOut,
      USAGE_COPY.error,
    ])
    // A failed read is not a fresh reading.
    expect(model.updated).toBe('Updated 2 min ago')
  })

  it('leaves out agents and accounts with no plan limits', () => {
    const model = buildUsageScreen(
      [instance('key', { displayName: 'API key' }), instance('oc', { agentType: 'opencode' })],
      { key: usage('key', [], { status: 'not-applicable' }) },
      NOW,
    )
    expect(model.groups).toEqual([])
    expect(model.empty).toBe(USAGE_COPY.noAccounts)
    expect(model.updated).toBeNull()
  })

  it('shows nothing before the account list arrives', () => {
    expect(buildUsageScreen(null, {}, NOW)).toEqual({ groups: [], low: [], updated: null, empty: null })
  })

  it('narrows the list to the running-low rows when that filter is on', () => {
    const model = buildUsageScreen(
      [instance('a', { displayName: 'acme' }), instance('b', { displayName: 'Spare' })],
      {
        a: usage('a', [win('5-hour session', 92, 47, 300), win('Weekly', 30, 3000, 10080)]),
        b: usage('b', [win('5-hour session', 10, 60, 300)]),
      },
      NOW,
      UK,
    )
    expect(visibleGroups(model.groups, false)).toBe(model.groups)
    const low = visibleGroups(model.groups, true)
    expect(low.map((g) => g.accounts.map((a) => a.name))).toEqual([['acme']])
    expect(rowCells(low[0].accounts[0]).map((c) => c.label)).toEqual(['5-hour'])
    expect(rowCells(model.groups[0].accounts[0]).map((c) => c.label)).toEqual(['5-hour', 'Weekly'])
  })

  it('labels Codex credits Spend balance and puts a reset credit by the tightest limit', () => {
    const model = buildUsageScreen(
      [instance('codex-default', { agentType: 'codex', displayName: 'Codex' })],
      {
        'codex-default': usage('codex-default', [win('5-hour session', 40, 60, 300), win('Weekly', 85, 3000, 10080)], {
          agentType: 'codex',
          overage: [{ id: 'credits', label: 'Credits', enabled: true, usedPercent: null, detail: '12 available' }],
          resetCredits: { availableCount: 2, credits: null },
        }),
      },
      NOW,
      UK,
    )
    const cells = rowCells(model.groups[0].accounts[0])
    expect(cells.map((c) => [c.label, c.note])).toEqual([
      ['5-hour', null],
      ['Weekly', '2 resets available'],
      ['Spend balance', null],
    ])
  })

  it('labels a grouped account with its group', () => {
    const model = buildUsageScreen(
      [instance('ag', { agentType: 'antigravity', displayName: 'Antigravity' })],
      {
        ag: usage('ag', [win('Claude and GPT models · 5-hour session', 20, 60, 300)], { agentType: 'antigravity' }),
      },
      NOW,
      UK,
    )
    expect(rowCells(model.groups[0].accounts[0]).map((c) => c.label)).toEqual(['Claude and GPT · 5-hour'])
  })
})
