import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ProviderUsage } from '../../src/shared/provider-usage'
import { reportsUsageLimits } from '../../src/shared/usage-view'

const state = vi.hoisted(() => ({
  dir: '',
  enabled: true,
  generation: 2,
  reply: null as unknown,
  starts: [] as Array<{ cwd: string; env: Record<string, string> }>,
  closed: 0,
  requests: [] as Array<{ path: string; timeoutMs?: number }>,
  /** How many reads of the plugin list find it still empty. */
  starting: 0,
}))
vi.mock('../../src/main/logger', () => ({
  createMainLogger: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }),
}))
vi.mock('../../src/main/runtime', async (original) => ({ ...(await original<object>()), userDataDir: () => state.dir }))
vi.mock('../../src/main/provider/adapters/opencode/env', () => ({
  findOpencodePath: () => '/bin/opencode',
  buildOpencodeEnv: (overlay: object) => ({ HOME: '/h', OPENCODE_CONFIG: '/h/mine.json', ...overlay }),
}))
vi.mock('../../src/main/provider/adapters/opencode/version', () => ({
  assertSupportedOpencode: async () => state.generation,
  opencodeV2ServerEnabled: () => state.enabled,
}))
vi.mock('../../src/main/provider/adapters/opencode/server/database', () => ({
  NO_AUTOMATIONS: { automations: false },
  opencodeSignInCommand: () => 'SIGN-IN',
  opencodeV2Env: async (_bin: string, env: object) => ({ ...env, OPENCODE_DB: '/own.db' }),
}))
vi.mock('../../src/main/provider/adapters/opencode/server/process', async (original) => ({
  ...(await original<object>()),
  startOpencodeServer: async (input: { cwd: string; env: Record<string, string> }) => {
    state.starts.push(input)
    return {
      request: async (_method: string, path: string, _body: unknown, timeoutMs?: number) => {
        state.requests.push({ path: path.split('?')[0], timeoutMs })
        if (path.startsWith('/api/plugin'))
          return state.starting-- > 0 ? [] : [{ id: 'opencode.provider.opencode', state: { status: 'active' } }]
        if (state.reply instanceof Error) throw state.reply
        return state.reply
      },
      close: async () => void state.closed++,
    }
  },
}))
const { fetchOpencodeUsage } = await import('../../src/main/provider/usage/opencode-usage')
const { OpencodeApiError } = await import('../../src/main/provider/adapters/opencode/server/process')

const meter = (percent: number, limited = false) => ({ percent, limited, resetsAt: 1_797_345_480_000 })
const budget = (over: object = {}) => ({
  id: 'b1',
  limit: 50,
  spent: 12.5,
  scope: 'each',
  per: 'set',
  coverage: 'all',
  models: [],
  vendors: [],
  picked: false,
  shared: false,
  resetsAt: 1_797_345_480_000,
  ...over,
})
const workspace = { id: 'wrk_1', name: 'Acme', usageURL: 'https://example.com' }

beforeEach(() => {
  Object.assign(state, { enabled: true, generation: 2, reply: null, starts: [], closed: 0, requests: [], starting: 0 })
  state.dir = mkdtempSync(join(tmpdir(), 'sb-oc-usage-'))
})
afterEach(() => rmSync(state.dir, { recursive: true, force: true }))

describe('OpenCode account usage', () => {
  it('reads the Go plan and the budgets of the workspace', async () => {
    state.reply = {
      workspace,
      go: { rolling: meter(40), weekly: meter(97, true), monthly: meter(10) },
      budgets: [
        budget(),
        budget({ id: 'b2', shared: true, coverage: 'models', models: [{ name: 'Big' }], per: 'model', limit: 0 }),
      ],
    }
    const usage = await fetchOpencodeUsage('i', { ACME_KEY: 'k' })
    expect(usage).toMatchObject({ status: 'ok', agentType: 'opencode', plan: 'go', account: 'Acme' })
    expect(usage.windows.map((w) => [w.label, w.usedPercent, w.reached ?? false, w.detail])).toEqual([
      ['5-hour session', 40, false, undefined],
      ['Weekly', 100, true, undefined],
      ['Monthly', 10, false, undefined],
      ['Budget', 25, false, '$12.50 of $50.00'],
      ['Shared budget per model (Big)', 100, false, '$12.50 of $0.00'],
    ])
    expect(state.closed).toBe(1)
  })

  it("reads them with the account's env, without the user's config, plugins and servers", async () => {
    await fetchOpencodeUsage('i', { ACME_KEY: 'k', OPENCODE_CONFIG_CONTENT: '{}' })
    const [{ cwd, env }] = state.starts
    expect(env).toMatchObject({ ACME_KEY: 'k', OPENCODE_DB: '/own.db', OPENCODE_CONFIG_DIR: cwd })
    expect(env).not.toHaveProperty('OPENCODE_CONFIG')
    expect(JSON.parse(env.OPENCODE_CONFIG_CONTENT)).toEqual({ automations: false, plugins: ['-*'] })
    expect(existsSync(cwd)).toBe(true)
  })

  it('waits for the plugin that renews the sign-in, and longer than a renewal takes', async () => {
    state.starting = 2
    await fetchOpencodeUsage('i', {})
    expect(state.requests.map((r) => r.path)).toEqual([
      '/api/plugin',
      '/api/plugin',
      '/api/plugin',
      '/api/experimental/usage/limits',
    ])
    // OpenCode gives the renewal 30 s and then its own requests 15 s. A token taken but not saved signs the user out.
    expect(state.requests.at(-1)?.timeoutMs).toBeGreaterThan(45_000)
  })

  it('says that an account is not signed in, and how to sign in', async () => {
    const usage = await fetchOpencodeUsage('i', {})
    expect(usage).toMatchObject({ status: 'not-applicable', message: expect.stringMatching(/^Not signed in.*SIGN-IN/) })
  })

  it.each([
    ['is not signed in', null],
    ['has neither a plan nor a budget', { workspace, budgets: [] }],
    ['runs an OpenCode without the route', new OpencodeApiError(404, 'no route')],
  ])('has none for an account that %s', async (_name, reply) => {
    state.reply = reply
    expect((await fetchOpencodeUsage('i', {})).status).toBe('not-applicable')
    expect(state.closed).toBe(1)
  })

  it('says why OpenCode could not read them', async () => {
    state.reply = new OpencodeApiError(503, 'Console usage limits timed out')
    expect(await fetchOpencodeUsage('i', {})).toMatchObject({ status: 'error', message: state.reply.message })
    expect(state.closed).toBe(1)
  })

  it.each([
    ['1.x', { generation: 1 }],
    ['the flag off', { enabled: false }],
  ])('starts nothing with %s', async (_name, change) => {
    Object.assign(state, change)
    expect((await fetchOpencodeUsage('i', {})).status).toBe('not-applicable')
    expect(state.starts).toEqual([])
  })

  it('is listed only once a reading found limits', async () => {
    state.reply = { workspace, budgets: [budget()] }
    const usage: ProviderUsage = await fetchOpencodeUsage('i', {})
    expect(reportsUsageLimits('opencode', usage)).toBe(true)
    expect(reportsUsageLimits('opencode')).toBe(false)
    expect(reportsUsageLimits('opencode', { ...usage, status: 'not-applicable' })).toBe(false)
  })
})
