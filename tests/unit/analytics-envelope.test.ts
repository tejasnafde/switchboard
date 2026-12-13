import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, it, expect } from 'vitest'
import {
  ANALYTICS_ENDPOINT,
  RENDERER_ANALYTICS_EVENTS,
  analyticsPlatformFor,
  buildAnalyticsEnvelope,
  isAnalyticsEventName,
  whitelistAnalyticsProperties,
  analyticsModel,
  analyticsProvider,
  analyticsSchema,
  tokensBucket,
  turnOutcome,
  turnTokensBucket,
  ANALYTICS_EVENT_NAMES,
  type AnalyticsContext,
  type AnalyticsEventName,
} from '@shared/analytics-envelope'
import { AGENT_PROVIDERS } from '@shared/types'
import { secretAnswerSecondsBucket, secretExtendCountBucket } from '@shared/agent-secret-request'

const ctx: AnalyticsContext = {
  enabled: true,
  environment: 'production',
  surface: 'desktop',
  platform: 'macos',
  installId: '4f1c2d3e-0000-4000-8000-000000000001',
}

describe('buildAnalyticsEnvelope', () => {
  it('produces the exact envelope the worker validates', () => {
    expect(
      buildAnalyticsEnvelope(ctx, 'app_launched', {
        arch: 'arm64',
        translated: 'false',
        app_version: '0.8.55',
      }),
    ).toEqual({
      event: 'app_launched',
      event_version: 1,
      product: 'switchboard',
      surface: 'desktop',
      environment: 'production',
      authority: 'client',
      platform: 'macos',
      install_id: '4f1c2d3e-0000-4000-8000-000000000001',
      properties: { arch: 'arm64', translated: 'false', app_version: '0.8.55' },
    })
  })

  it('returns null when the user turned analytics off', () => {
    expect(buildAnalyticsEnvelope({ ...ctx, enabled: false }, 'session_started', { provider: 'claude' })).toBeNull()
  })

  it('returns null outside production, mirroring the browser client', () => {
    expect(buildAnalyticsEnvelope({ ...ctx, environment: 'development' }, 'app_launched')).toBeNull()
  })

  it('returns null on a platform the worker does not list', () => {
    expect(buildAnalyticsEnvelope({ ...ctx, platform: null }, 'app_launched')).toBeNull()
  })

  it('sends only the install id as identifier - no other top-level keys', () => {
    const envelope = buildAnalyticsEnvelope(ctx, 'tour_completed')!
    expect(Object.keys(envelope).sort()).toEqual([
      'authority',
      'environment',
      'event',
      'event_version',
      'install_id',
      'platform',
      'product',
      'properties',
      'surface',
    ])
    expect(envelope.properties).toEqual({})
  })
})

describe('whitelistAnalyticsProperties', () => {
  it('drops properties the event does not declare', () => {
    expect(
      whitelistAnalyticsProperties('session_started', {
        provider: 'codex',
        hostname: 'my-mac',
        cwd: '/Users/me/project',
        arch: 'arm64',
      }),
    ).toEqual({ provider: 'codex' })
  })

  it('drops enum values the worker would reject', () => {
    expect(whitelistAnalyticsProperties('session_started', { provider: 'claude-code' })).toEqual({})
    expect(whitelistAnalyticsProperties('crash_reported', { kind: 'oom' })).toEqual({})
    expect(whitelistAnalyticsProperties('app_launched', { arch: 'ia32', translated: 'yes' })).toEqual({})
  })

  it('drops non-string values', () => {
    expect(whitelistAnalyticsProperties('app_launched', { translated: false, arch: ['arm64'] })).toEqual({})
  })

  it('accepts app_version only as a dotted semver-looking string within the length cap', () => {
    expect(whitelistAnalyticsProperties('app_launched', { app_version: '0.8.55' })).toEqual({ app_version: '0.8.55' })
    expect(whitelistAnalyticsProperties('app_launched', { app_version: '1.2.3-beta.1' })).toEqual({
      app_version: '1.2.3-beta.1',
    })
    expect(whitelistAnalyticsProperties('app_launched', { app_version: 'dev' })).toEqual({})
    expect(whitelistAnalyticsProperties('app_launched', { app_version: '1.2.3' + 'x'.repeat(40) })).toEqual({})
  })

  it('keeps every declared crash kind', () => {
    for (const kind of ['renderer_gone', 'child_process_gone', 'uncaught']) {
      expect(whitelistAnalyticsProperties('crash_reported', { kind })).toEqual({ kind })
    }
  })
})

describe('secret request events', () => {
  it.each([
    ['secret_request.opened', { agentKind: 'gemini', ttlBucket: '4h', remote: 'true' }],
    ['secret_request.extended', { count: 'more' }],
    ['secret_request.answered', { outcome: 'declined', secondsBucket: '2m_10m' }],
    ['secret_request.closed', { outcome: 'withdrawn' }],
    ['secret_request.refused', { reason: 'cap' }],
    ['secret_request.masked', { where: 'diff' }],
  ] as const)('%s keeps its closed-list properties', (event, properties) => {
    expect(isAnalyticsEventName(event)).toBe(true)
    expect(whitelistAnalyticsProperties(event, properties)).toEqual(properties)
  })

  it('drops values off the closed list and any name, title, instructions, value or length', () => {
    expect(
      whitelistAnalyticsProperties('secret_request.opened', {
        agentKind: 'claude',
        ttlBucket: '48h',
        remote: true,
        name: 'TAILSCALE_AUTHKEY',
        title: 'Tailscale auth key',
        instructions: 'Make a key',
        value: 'tskey-123',
        length: '9',
      }),
    ).toEqual({ agentKind: 'claude' })
    expect(whitelistAnalyticsProperties('secret_request.extended', { count: '4' })).toEqual({})
    expect(
      whitelistAnalyticsProperties('secret_request.answered', { outcome: 'expired', secondsBucket: '42' }),
    ).toEqual({})
    expect(whitelistAnalyticsProperties('secret_request.closed', { outcome: 'saved' })).toEqual({})
    expect(whitelistAnalyticsProperties('secret_request.refused', { reason: 'archived' })).toEqual({})
    expect(whitelistAnalyticsProperties('secret_request.masked', { where: 'log' })).toEqual({})
  })

  it('buckets the answer time and the extend count', () => {
    expect(
      [0, 29_999, 30_000, 119_999, 120_000, 599_999, 600_000, 3_599_999, 3_600_000].map(secretAnswerSecondsBucket),
    ).toEqual(['under_30s', 'under_30s', '30s_2m', '30s_2m', '2m_10m', '2m_10m', '10m_1h', '10m_1h', 'over_1h'])
    expect([1, 2, 3, 4, 40].map(secretExtendCountBucket)).toEqual(['1', '2', '3', 'more', 'more'])
  })

  it('the renderer cannot report them', () => {
    for (const event of RENDERER_ANALYTICS_EVENTS) expect(event.startsWith('secret_request.')).toBe(false)
  })
})

describe('event name guards', () => {
  it('only the tour outcomes, a snooze undo and a Run on pick may come from the renderer', () => {
    expect([...RENDERER_ANALYTICS_EVENTS].sort()).toEqual([
      'run_on_chosen',
      'snooze_undone',
      'tour_completed',
      'tour_skipped',
    ])
  })

  it('isAnalyticsEventName rejects unknown names and prototype keys', () => {
    expect(isAnalyticsEventName('app_launched')).toBe(true)
    expect(isAnalyticsEventName('page_view')).toBe(false)
    expect(isAnalyticsEventName('toString')).toBe(false)
    expect(isAnalyticsEventName(42)).toBe(false)
  })

  it('maps process.platform to the worker platform names', () => {
    expect(analyticsPlatformFor('darwin')).toBe('macos')
    expect(analyticsPlatformFor('win32')).toBe('windows')
    expect(analyticsPlatformFor('linux')).toBeNull()
  })

  it('targets the tn07 collector', () => {
    expect(ANALYTICS_ENDPOINT).toBe('https://analytics.tn07.dev/v1/events')
  })
})

describe('snooze events', () => {
  it('keeps the preset and the surface as kind and target', () => {
    expect(whitelistAnalyticsProperties('chat_snoozed', { kind: 'tomorrow_morning', target: 'row' })).toEqual({
      kind: 'tomorrow_morning',
      target: 'row',
    })
    expect(whitelistAnalyticsProperties('chat_snoozed', { kind: 'custom', target: 'phone' })).toEqual({
      kind: 'custom',
      target: 'phone',
    })
  })

  it("takes each event's own kinds, never another event's", () => {
    // A crash kind is not a snooze kind, and the reverse.
    expect(whitelistAnalyticsProperties('chat_snoozed', { kind: 'uncaught', target: 'palette' })).toEqual({
      target: 'palette',
    })
    expect(whitelistAnalyticsProperties('crash_reported', { kind: 'tonight' })).toEqual({})
    expect(whitelistAnalyticsProperties('chat_woke', { kind: 'snooze' })).toEqual({})
    expect(whitelistAnalyticsProperties('snooze_undone', { kind: 'wake_now' })).toEqual({})
    expect(whitelistAnalyticsProperties('crash_reported', { kind: 'uncaught' })).toEqual({ kind: 'uncaught' })
  })

  it('counts the wakes a user sees and drops the silent ones', () => {
    for (const kind of ['time', 'needs_you', 'error', 'message', 'pr', 'wake_now'])
      expect(whitelistAnalyticsProperties('chat_woke', { kind })).toEqual({ kind })
    for (const kind of ['undo', 'turn', 'settle', 'archive'])
      expect(whitelistAnalyticsProperties('chat_woke', { kind })).toEqual({})
  })

  it('never sends a time or a title', () => {
    expect(
      whitelistAnalyticsProperties('chat_snoozed', { kind: 'pr', target: 'row', until: 1, title: 'Secret' }),
    ).toEqual({ kind: 'pr', target: 'row' })
    expect(whitelistAnalyticsProperties('snooze_undone', { kind: 'wake' })).toEqual({ kind: 'wake' })
  })
})

interface Cases {
  envelopes: {
    id: string
    context: AnalyticsContext
    event: string
    properties: Record<string, unknown>
    expected: unknown
  }[]
  models: { input: string | null; expected: string }[]
  tokens: { input: number; expected: string }[]
  providers: { input: string | null; expected: string | null }[]
}

const cases = JSON.parse(readFileSync(join(__dirname, '../fixtures/analytics-cases.json'), 'utf8')) as Cases

describe('tests/fixtures/analytics-cases.json (shared with the Android port)', () => {
  it.each(cases.envelopes.map((c) => [c.id, c] as const))('%s', (_id, c) => {
    const built = isAnalyticsEventName(c.event)
      ? buildAnalyticsEnvelope(c.context, c.event as AnalyticsEventName, c.properties)
      : null
    expect(built).toEqual(c.expected)
  })

  it('normalises models to the catalog', () => {
    for (const c of cases.models) expect(analyticsModel(c.input), String(c.input)).toBe(c.expected)
  })

  it('buckets tokens', () => {
    for (const c of cases.tokens) expect(tokensBucket(c.input), String(c.input)).toBe(c.expected)
  })

  it('maps agents to wire providers', () => {
    for (const c of cases.providers) expect(analyticsProvider(c.input), String(c.input)).toBe(c.expected)
  })
})

describe('provider list', () => {
  it('accepts every agent Switchboard runs, generic ACP agents included', () => {
    for (const agent of AGENT_PROVIDERS) {
      const provider = analyticsProvider(agent)
      expect(provider, agent).not.toBeNull()
      expect(whitelistAnalyticsProperties('session_started', { provider })).toEqual({ provider })
    }
  })
})

describe('model and token buckets', () => {
  it('session_started and turn_completed carry only closed-list values', () => {
    expect(
      whitelistAnalyticsProperties('turn_completed', {
        provider: 'codex',
        model: analyticsModel('gpt-6-luna'),
        tokens_bucket: tokensBucket(123_456),
        outcome: 'interrupted',
        input_tokens: '123456',
        prompt: 'fix the bug',
        cwd: '/Users/me/project',
      }),
    ).toEqual({ provider: 'codex', model: 'gpt-6-luna', tokens_bucket: '100k-1m', outcome: 'interrupted' })
    expect(whitelistAnalyticsProperties('session_started', { provider: 'gemini', model: 'my-model' })).toEqual({
      provider: 'gemini',
    })
  })
})

describe('multi-device events', () => {
  it.each([
    ['chat_moved', { outcome: 'moved' }],
    ['pairing', { kind: 'laptop', outcome: 'rejected' }],
    ['web_signed_in', {}],
    ['machine_linked', { kind: 'iap' }],
    ['agent_switched', { from: 'claude', to: 'antigravity' }],
    ['run_on_chosen', { target: 'server' }],
  ] as const)('%s keeps its closed-list properties', (event, properties) => {
    expect(whitelistAnalyticsProperties(event, properties)).toEqual(properties)
  })

  it('drops anything off the lists', () => {
    expect(whitelistAnalyticsProperties('pairing', { kind: 'tablet', outcome: 'ok' })).toEqual({})
    expect(whitelistAnalyticsProperties('run_on_chosen', { target: 'my-vm-1' })).toEqual({})
    expect(whitelistAnalyticsProperties('agent_switched', { from: 'claude-code', to: 'cursor' })).toEqual({})
  })
})

describe('analytics schema fixture (the Worker loads the same file)', () => {
  it('matches the closed lists', () => {
    const file = join(__dirname, '../fixtures/analytics-schema.json')
    const expected = `${JSON.stringify(analyticsSchema(), null, 2)}\n`
    if (process.env.SB_UPDATE_FIXTURES === '1') writeFileSync(file, expected)
    expect(
      readFileSync(file, 'utf8').replace(/\r\n/g, '\n'),
      'stale: run SB_UPDATE_FIXTURES=1 npx vitest run tests/unit/analytics-envelope.test.ts, then copy the file to tn07-site/config/switchboard-analytics.json',
    ).toBe(expected)
  })

  it('lists every event', () => {
    expect(Object.keys(analyticsSchema().events).sort()).toEqual([...ANALYTICS_EVENT_NAMES].sort())
  })
})

describe('turn_completed inputs', () => {
  it('ranks a limit over a stop over an error', () => {
    expect(turnOutcome({ limit: true, interrupted: true, errored: true })).toBe('limit')
    expect(turnOutcome({ limit: false, interrupted: true, errored: true })).toBe('interrupted')
    expect(turnOutcome({ limit: false, interrupted: false, errored: true })).toBe('error')
    expect(turnOutcome({ limit: false, interrupted: false, errored: false })).toBe('ok')
  })

  it('counts cached input with input and output, and nothing when the agent reported no usage', () => {
    expect(
      turnTokensBucket({ inputTokens: 1_000, outputTokens: 2_000, cacheReadTokens: 90_000, cacheWriteTokens: 7_000 }),
    ).toBe('100k-1m')
    expect(turnTokensBucket({ inputTokens: 10, outputTokens: 20, cacheReadTokens: 0, cacheWriteTokens: 0 })).toBe(
      '<10k',
    )
    expect(turnTokensBucket(undefined)).toBeUndefined()
  })
})
