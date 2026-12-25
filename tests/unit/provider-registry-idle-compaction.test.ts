/** Idle compaction through the registry: the policy RPC and 'Before the cache expires'. */
import { tmpdir } from 'node:os'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import './helpers/registry-session-mocks'

vi.mock('../../src/main/db/provider-instances', () => ({
  resolveProviderInstance: (agentType: string, id?: string) => ({
    id: id ?? `${agentType}-default`,
    agentType,
    displayName: id ?? `${agentType}-default`,
    enabled: true,
    env: {},
    oauthDir: null,
  }),
  getProviderInstanceFull: (id: string) => ({
    id,
    agentType: 'claude-code',
    displayName: id,
    enabled: true,
    env: {},
    oauthDir: null,
  }),
  listOauthDirsForAgent: () => [],
  listProviderInstances: () => [],
}))

vi.mock('../../src/main/provider/remote-gate', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/main/provider/remote-gate')>()
  return { ...actual, remoteProviderLoginPrompt: () => null }
})

// A reading the runner cannot use counts as open.
vi.mock('../../src/main/provider/usage', () => ({
  fetchInstanceUsage: async () => ({ status: 'error', windows: [], overage: [] }),
}))

const rows = vi.hoisted(() => new Map<string, Record<string, unknown>>())
const settings = vi.hoisted(() => new Map<string, string>())
const saved = vi.hoisted(() => [] as string[])

vi.mock('../../src/main/db/database', () => ({
  recordThreadSession: () => {},
  recordConversationSegment: () => {},
  updateConversationSessionId: () => {},
  saveMessageIfAbsent: (_id: string, _conv: string, role: string, content: string) => {
    saved.push(`${role}:${content}`)
    return true
  },
  getConversationById: (id: string) => ({ id }),
  getConversationTitle: () => null,
  resolveRootThreadId: (id: string) => id,
  getConversationRuntimeMode: () => null,
  getConversationModel: () => null,
  getConversationReasoningEffort: () => null,
  getConversationAgentType: () => null,
  getConversationProviderInstanceId: () => null,
  getSetting: (key: string) => settings.get(key) ?? null,
  getConversationSnooze: () => null,
  getHubChild: () => null,
  getConversationExecutionRoot: () => null,
  commitConversationExecutionRoot: () => {},
  commitConversationProviderSwitch: () => {},
  getDb: () => ({}),
  deleteUserMessage: () => {},
  isConversationArchived: () => false,
  // limit_resumes, in memory: the SQL is covered by hub-db.test.ts.
  getLimitResume: (id: string) => rows.get(id) ?? null,
  listArmedLimitResumes: () => [...rows.values()].filter((r) => r.state === 'armed'),
  armLimitResume: (a: Record<string, unknown>) =>
    rows.set(a.conversationId as string, { streak: 0, ...rows.get(a.conversationId as string), ...a, state: 'armed' }),
  disarmLimitResume: () => false,
  markLimitResumeFired: (id: string, requestId: string) => {
    const row = rows.get(id)
    if (row?.state !== 'armed' || row.requestId !== requestId) return false
    row.state = 'fired'
    row.lastFiredAt = 4242
    return true
  },
  setLimitResumeStreak: () => {},
}))

import { ProviderRegistry } from '../../src/main/provider/provider-registry'
import { ProviderChannels } from '../../src/shared/ipc-channels'
import type { BackendHost } from '../../src/main/backend/host'
import type { ProviderAdapter, ProviderSession, SessionStartOpts } from '../../src/main/provider/types'
import type { RuntimeEvent } from '../../src/shared/provider-events'

class FakeHost implements BackendHost {
  private readonly handlers = new Map<string, (...args: unknown[]) => unknown>()
  handle(channel: string, fn: (...args: unknown[]) => unknown): void {
    this.handlers.set(channel, fn)
  }
  on(): void {}
  emitted: unknown[][] = []
  emit(...args: unknown[]): void {
    this.emitted.push(args)
  }
  async invoke<T>(channel: string, ...args: unknown[]): Promise<T> {
    const fn = this.handlers.get(channel)
    if (!fn) throw new Error(`no handler registered for ${channel}`)
    return (await fn(...args)) as T
  }
}

class Adapter implements ProviderAdapter {
  readonly provider: ProviderAdapter['provider']
  onEvent!: (e: RuntimeEvent) => void
  calls: string[] = []
  constructor(provider: ProviderAdapter['provider'] = 'claude') {
    this.provider = provider
  }
  async startSession(opts: SessionStartOpts, onEvent: (e: RuntimeEvent) => void): Promise<ProviderSession> {
    this.onEvent = onEvent
    return {
      threadId: opts.threadId,
      provider: this.provider,
      status: 'idle',
      runtimeMode: 'sandbox',
      cwd: opts.cwd,
      createdAt: 0,
    }
  }
  async sendTurn(
    _threadId: string,
    message: string,
    _mode?: unknown,
    _images?: unknown,
    delivery?: string,
  ): Promise<void> {
    this.calls.push(`send:${delivery ?? 'turn'}:${message}`)
  }
  async respondToRequest(): Promise<void> {}
  async interruptTurn(): Promise<void> {}
  async stopSession(): Promise<void> {}
  async setRuntimeMode(): Promise<void> {}
  async isAvailable(): Promise<boolean> {
    return true
  }
  async resumeQueuedTurns(): Promise<boolean> {
    this.calls.push('resume-queue')
    return true
  }
}

function registryWith(adapter: Adapter, provider: string) {
  const host = new FakeHost()
  const registry = new ProviderRegistry(
    host,
    new Map([[provider, adapter]]) as never,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    true,
  )
  registry.registerIpcHandlers()
  return { host, registry }
}

beforeEach(() => {
  settings.clear()
  vi.useFakeTimers()
})
afterEach(() => vi.useRealTimers())

describe('idle compaction in the registry', () => {
  it('answers the policy: the default, then the account', async () => {
    const adapter = new Adapter()
    const { host, registry } = registryWith(adapter, 'claude')
    await host.invoke(ProviderChannels.START_SESSION, { threadId: 't1', provider: 'claude', cwd: tmpdir() })
    expect(await host.invoke(ProviderChannels.COMPACTION_POLICY, 't1')).toEqual({
      mode: 'on-return',
      cacheTtlMs: 3_600_000,
    })
    settings.set('compaction.idleDefault', 'never')
    expect(await host.invoke(ProviderChannels.COMPACTION_POLICY, 't1')).toMatchObject({ mode: 'never' })
    settings.set('compaction.account.claude-code-default', JSON.stringify({ idle: 'before-expiry' }))
    expect(await host.invoke(ProviderChannels.COMPACTION_POLICY, 't1')).toMatchObject({ mode: 'before-expiry' })
    registry.limitResumer?.dispose()
  })

  it('sends /compact before the cache expires, as a Switchboard turn', async () => {
    settings.set('compaction.idleDefault', 'before-expiry')
    const adapter = new Adapter()
    const { host, registry } = registryWith(adapter, 'claude')
    await host.invoke(ProviderChannels.START_SESSION, { threadId: 't1', provider: 'claude', cwd: tmpdir() })
    adapter.onEvent({ type: 'status', threadId: 't1', status: 'running', newTurn: true })
    adapter.onEvent({ type: 'turn.completed', threadId: 't1', usedTokens: 180_000 })
    adapter.onEvent({ type: 'status', threadId: 't1', status: 'idle' })
    await vi.advanceTimersByTimeAsync(55 * 60_000)
    expect(adapter.calls).toEqual(['send:turn:/compact'])
    registry.limitResumer?.dispose()
  })

  it('compacts a 317k chat whose turn end reported a tiny size', async () => {
    settings.set('compaction.idleDefault', 'before-expiry')
    const adapter = new Adapter()
    const { host, registry } = registryWith(adapter, 'claude')
    await host.invoke(ProviderChannels.START_SESSION, { threadId: 't1', provider: 'claude', cwd: tmpdir() })
    adapter.onEvent({ type: 'status', threadId: 't1', status: 'running', newTurn: true })
    adapter.onEvent({ type: 'turn.completed', threadId: 't1', usedTokens: 6 })
    adapter.onEvent({ type: 'status', threadId: 't1', status: 'idle' })
    adapter.onEvent({ type: 'context_window', threadId: 't1', usedTokens: 317_000, maxTokens: 1_000_000 })
    await vi.advanceTimersByTimeAsync(55 * 60_000)
    expect(adapter.calls).toEqual(['send:turn:/compact'])
    registry.limitResumer?.dispose()
  })

  it('compacts an OpenCode chat right after a turn past 65% of its compaction point', async () => {
    const adapter = new Adapter('opencode')
    const { host, registry } = registryWith(adapter, 'opencode')
    await host.invoke(ProviderChannels.START_SESSION, { threadId: 't1', provider: 'opencode', cwd: tmpdir() })
    adapter.onEvent({ type: 'status', threadId: 't1', status: 'running', newTurn: true })
    adapter.onEvent({ type: 'context_window', threadId: 't1', usedTokens: 120_000, maxTokens: 200_000 })
    adapter.onEvent({ type: 'turn.completed', threadId: 't1' })
    adapter.onEvent({ type: 'status', threadId: 't1', status: 'idle' })
    await vi.advanceTimersByTimeAsync(3_000)
    expect(adapter.calls).toEqual(['send:turn:/compact'])
    expect(await host.invoke(ProviderChannels.COMPACTION_POLICY, 't1')).toBeNull()
    registry.limitResumer?.dispose()
  })
})
