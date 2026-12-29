/**
 * `titleRunners` against a fake account list and usage cache: each agent's
 * account goes through the same sign-in rule, Codex included, and no usable
 * account means no runner at all.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { ProviderInstanceWire } from '../../src/main/db/provider-instances'
import type { ProviderUsage } from '../../src/shared/provider-usage'

let instances: ProviderInstanceWire[] = []
let cached: Record<string, ProviderUsage> = {}
let fetched: Record<string, ProviderUsage> = {}
const fetchCalls: string[] = []

vi.mock('../../src/main/db/provider-instances', () => ({
  listProviderInstances: () => instances,
  getProviderInstanceFull: () => null,
}))
vi.mock('../../src/main/provider/usage', () => ({
  cachedInstanceUsage: (id: string) => cached[id] ?? null,
  fetchInstanceUsage: async (id: string) => {
    fetchCalls.push(id)
    const usage = fetched[id]
    if (!usage) throw new Error('no reading')
    return usage
  },
}))
vi.mock('../../src/main/provider/adapters/claude-adapter', () => ({
  buildClaudeCliEnv: () => ({}),
  findClaudeBin: () => null,
}))
vi.mock('../../src/main/provider/adapters/codex-adapter', () => ({ CodexAdapter: class {} }))
vi.mock('../../src/main/provider/instance-env', () => ({ resolveInstanceEnv: () => ({}) }))

const { titleRunners, isSeededEmpty } = await import('../../src/main/conversations/title-runners')

function account(id: string, agentType: 'claude-code' | 'codex', over: Partial<ProviderInstanceWire> = {}) {
  return {
    id,
    agentType,
    displayName: id,
    accentColor: null,
    authMode: 'oauth_dir',
    envKeys: [],
    oauthDir: `/home/u/.${id}`,
    effectiveOauthDir: `/home/u/.${id}`,
    effectiveOauthDirSource: 'oauth_dir',
    enabled: true,
    createdAt: 0,
    updatedAt: 0,
    ...over,
  } satisfies ProviderInstanceWire
}

function seededDefault(agentType: 'claude-code' | 'codex'): ProviderInstanceWire {
  return account(`${agentType}-default`, agentType, {
    displayName: 'Default',
    authMode: 'env',
    oauthDir: null,
    effectiveOauthDirSource: 'default',
  })
}

function usage(id: string, status: ProviderUsage['status'], sessionUsedPercent?: number): ProviderUsage {
  return {
    instanceId: id,
    agentType: id.startsWith('codex') ? 'codex' : 'claude-code',
    status,
    plan: null,
    account: null,
    windows:
      sessionUsedPercent === undefined
        ? []
        : [
            {
              id: 'session',
              label: '5-hour session',
              kind: 'session',
              usedPercent: sessionUsedPercent,
              resetsAtMs: null,
              windowMinutes: 300,
              severity: 'ok',
            },
          ],
    overage: [],
    fetchedAtMs: Date.now(),
  }
}

const labels = async (model = 'auto') => (await titleRunners({ model })).map((r) => r.label)

beforeEach(() => {
  instances = []
  cached = {}
  fetched = {}
  fetchCalls.length = 0
})

describe('titleRunners', () => {
  it('skips a Claude account that reads as signed out', async () => {
    instances = [account('claude-a', 'claude-code'), account('claude-b', 'claude-code')]
    cached = { 'claude-a': usage('claude-a', 'unauthenticated') }
    expect(await labels('claude-haiku-5-5')).toEqual(['claude-haiku-5-5 on claude-b'])
  })

  it('skips the seeded Default only when its reading says signed out', async () => {
    instances = [seededDefault('claude-code')]
    fetched = { 'claude-code-default': usage('claude-code-default', 'unauthenticated') }
    expect(await labels('claude-haiku-5-5')).toEqual([])
    expect(fetchCalls).toEqual(['claude-code-default'])

    fetched = { 'claude-code-default': usage('claude-code-default', 'ok', 10) }
    expect(await labels('claude-haiku-5-5')).toEqual(['claude-haiku-5-5 on claude-code-default'])
  })

  it('keeps the seeded Default when usage cannot be read (headless, old CLI, failed probe)', async () => {
    instances = [seededDefault('claude-code')]
    fetched = { 'claude-code-default': usage('claude-code-default', 'unsupported') }
    expect(await labels('claude-haiku-5-5')).toEqual(['claude-haiku-5-5 on claude-code-default'])
    fetched = {}
    expect(await labels('claude-haiku-5-5')).toEqual(['claude-haiku-5-5 on claude-code-default'])
  })

  it('never reads usage for an account it can judge from the cache', async () => {
    instances = [account('claude-a', 'claude-code')]
    expect(await labels('claude-haiku-5-5')).toEqual(['claude-haiku-5-5 on claude-a'])
    expect(fetchCalls).toEqual([])
  })

  it('checks Codex accounts instead of taking the first one', async () => {
    instances = [seededDefault('codex'), account('codex-work', 'codex'), account('codex-spare', 'codex')]
    cached = {
      'codex-default': usage('codex-default', 'unauthenticated'),
      'codex-work': usage('codex-work', 'ok', 80),
      'codex-spare': usage('codex-spare', 'ok', 5),
    }
    expect(await labels('gpt-6-luna')).toEqual(['gpt-6-luna on codex-spare', 'gpt-6-luna on codex-work'])
  })

  it('offers the next account after a Default whose sign-in could not be read', async () => {
    instances = [seededDefault('codex'), account('codex-work', 'codex')]
    expect(await labels('gpt-6-luna')).toEqual(['gpt-6-luna on codex-default', 'gpt-6-luna on codex-work'])
  })

  it('falls back from Claude to Codex in order, and returns nothing when neither can answer', async () => {
    instances = [account('claude-a', 'claude-code'), account('codex-a', 'codex')]
    cached = { 'claude-a': usage('claude-a', 'unauthenticated') }
    expect(await labels()).toEqual(['gpt-6-luna on codex-a'])

    cached['codex-a'] = usage('codex-a', 'unauthenticated')
    expect(await labels()).toEqual([])
  })

  it('names a seeded row with a key or a folder a real account', () => {
    expect(isSeededEmpty(seededDefault('codex'))).toBe(true)
    expect(isSeededEmpty({ ...seededDefault('codex'), envKeys: ['OPENAI_API_KEY'] })).toBe(false)
    expect(isSeededEmpty({ ...seededDefault('codex'), oauthDir: '/home/u/.codex-x' })).toBe(false)
    expect(isSeededEmpty(account('codex-x', 'codex'))).toBe(false)
  })
})
