import { tmpdir } from 'node:os'
import { describe, expect, it, vi } from 'vitest'
import './helpers/registry-session-mocks'

const tracked = vi.hoisted(() => [] as { event: string; properties: Record<string, unknown> }[])
const settings = vi.hoisted(() => new Map<string, string>())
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
  getSetting: (key: string) => settings.get(key) ?? null,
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

const suggestions = (host: FakeHost) =>
  host.emitted.flat().filter((e) => (e as RuntimeEvent | undefined)?.type === 'prompt.suggestion')

describe('prompt.suggestion in the registry', () => {
  it('drops a suggestion while the setting was never set (off by default)', async () => {
    settings.clear()
    const { host, adapter } = await started()
    adapter.onEvent({ type: 'prompt.suggestion', threadId: 't1', text: 'run the tests' })
    expect(suggestions(host)).toEqual([])
  })

  it('publishes a suggestion once the setting is on', async () => {
    settings.clear()
    settings.set('chat.promptSuggestions', 'true')
    const { host, adapter } = await started()
    adapter.onEvent({ type: 'prompt.suggestion', threadId: 't1', text: 'run the tests' })
    expect(suggestions(host)).toEqual([{ type: 'prompt.suggestion', threadId: 't1', text: 'run the tests' }])
  })

  it('drops it once Settings > Chat > Suggest next prompt is off, without a restart', async () => {
    settings.clear()
    settings.set('chat.promptSuggestions', 'true')
    const { host, adapter } = await started()
    settings.set('chat.promptSuggestions', 'false')
    adapter.onEvent({ type: 'prompt.suggestion', threadId: 't1', text: 'run the tests' })
    expect(suggestions(host)).toEqual([])
  })
})
