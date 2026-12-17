import { tmpdir } from 'node:os'
import { describe, expect, it, vi } from 'vitest'
import './helpers/registry-session-mocks'

const tracked = vi.hoisted(() => [] as { event: string; properties: Record<string, unknown> }[])
vi.mock('../../src/main/analytics', () => ({
  trackAnalyticsEvent: (event: string, properties: Record<string, unknown> = {}) => tracked.push({ event, properties }),
}))
vi.mock('../../src/main/db/turn-spend', () => ({ recordTurnSpend: () => {} }))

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
}))

vi.mock('../../src/main/provider/remote-gate', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/main/provider/remote-gate')>()
  return { ...actual, remoteProviderLoginPrompt: () => null }
})

vi.mock('../../src/main/db/database', () => ({
  recordThreadSession: () => {},
  recordConversationSegment: () => {},
  updateConversationSessionId: () => {},
  saveMessageIfAbsent: () => true,
  getConversationById: (id: string) => ({ id }),
  getConversationTitle: () => null,
  resolveRootThreadId: (id: string) => id,
  threadFamilyIds: (id: string) => [id],
  getConversationRuntimeMode: () => null,
  getConversationModel: () => null,
  getConversationReasoningEffort: () => null,
  getConversationAgentType: () => null,
  getConversationProviderInstanceId: () => null,
  getSetting: () => null,
  getConversationExecutionRoot: () => null,
  commitConversationExecutionRoot: () => {},
  commitConversationProviderSwitch: () => {},
  getDb: () => ({}),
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

/** The counts a session start and each finished turn send: closed lists only, never text. */
class Adapter implements ProviderAdapter {
  readonly provider = 'gemini' as const
  onEvent!: (e: RuntimeEvent) => void
  async startSession(opts: SessionStartOpts, onEvent: (e: RuntimeEvent) => void): Promise<ProviderSession> {
    this.onEvent = onEvent
    return {
      threadId: opts.threadId,
      provider: 'gemini',
      status: 'idle',
      runtimeMode: 'sandbox',
      cwd: opts.cwd,
      createdAt: 0,
      model: opts.model,
    }
  }
  async sendTurn(): Promise<void> {}
  async respondToRequest(): Promise<void> {}
  async interruptTurn(): Promise<void> {}
  async stopSession(): Promise<void> {}
  async setRuntimeMode(): Promise<void> {}
  async isAvailable(): Promise<boolean> {
    return true
  }
}

async function started(model?: string) {
  tracked.length = 0
  const host = new FakeHost()
  const adapter = new Adapter()
  const registry = new ProviderRegistry(host, new Map([['gemini', adapter]]))
  registry.registerIpcHandlers()
  await host.invoke(ProviderChannels.START_SESSION, { threadId: 't1', provider: 'gemini', cwd: tmpdir(), model })
  return { host, adapter }
}

const turns = () => tracked.filter((t) => t.event === 'turn_completed').map((t) => t.properties)

describe('analytics counts from the registry', () => {
  it('session_started names a generic ACP agent and buckets the model', async () => {
    await started('my-private-model')
    expect(tracked.find((t) => t.event === 'session_started')?.properties).toEqual({
      provider: 'gemini',
      model: 'other',
    })
  })

  it('turn_completed carries the catalog model, a token bucket and the outcome', async () => {
    const { adapter } = await started()
    adapter.onEvent({
      type: 'turn.completed',
      threadId: 't1',
      turnUsage: {
        inputTokens: 5_000,
        outputTokens: 1_000,
        cacheReadTokens: 40_000,
        cacheWriteTokens: 0,
        costUsd: 0.5,
        model: 'google/gemini-3.8-flash',
      },
    })
    expect(turns()).toEqual([
      { provider: 'gemini', model: 'google/gemini-3.8-flash', tokens_bucket: '10k-100k', outcome: 'ok' },
    ])
  })

  it('an error in the turn, a limit, and a Stop each set the outcome once', async () => {
    const { adapter, host } = await started()
    adapter.onEvent({ type: 'error', threadId: 't1', message: 'boom' })
    adapter.onEvent({ type: 'turn.completed', threadId: 't1' })
    adapter.onEvent({ type: 'turn.completed', threadId: 't1', limit: { limitClass: 'usage_limit', resetAt: null } })
    // The usage-limit error arrives after its turn ended and does not taint the next turn.
    adapter.onEvent({ type: 'error', threadId: 't1', message: 'limit', usageLimit: true })
    adapter.onEvent({ type: 'status', threadId: 't1', status: 'running' } as RuntimeEvent)
    await host.invoke(ProviderChannels.INTERRUPT, 't1')
    adapter.onEvent({ type: 'turn.completed', threadId: 't1' })
    adapter.onEvent({ type: 'turn.completed', threadId: 't1' })
    expect(turns().map((t) => t.outcome)).toEqual(['error', 'limit', 'interrupted', 'ok'])
    expect(turns()[0]).toEqual({ provider: 'gemini', model: 'default', outcome: 'error' })
  })
})
