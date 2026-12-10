/**
 * Gap 2: ACP agents (OpenCode, Antigravity, Gemini CLI, Mistral Vibe, Cline,
 * GitHub Copilot, local ACP commands) run on remote machines (SWITCHBOARD_REMOTE=1)
 * using per-machine CLI availability checks instead of a blanket `speaksAcp` block.
 */
import { tmpdir } from 'node:os'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import './helpers/registry-session-mocks'

const { probeCatalogMock } = vi.hoisted(() => ({
  probeCatalogMock: vi.fn(async () => [{ id: 'gemini-2.5-pro', label: 'Gemini 2.5 Pro', tier: 'balanced' as const }]),
}))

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
    agentType: 'antigravity',
    displayName: id,
    enabled: true,
    env: {},
    oauthDir: null,
  }),
  listOauthDirsForAgent: () => [],
}))

vi.mock('../../src/main/provider/catalog-probe', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/main/provider/catalog-probe')>()
  return {
    ...actual,
    probeCatalog: probeCatalogMock,
    peekCatalog: () => undefined,
  }
})

vi.mock('../../src/main/db/database', () => ({
  recordThreadSession: () => {},
  recordConversationSegment: () => {},
  updateConversationSessionId: () => {},
  saveMessageIfAbsent: () => true,
  getConversationById: (id: string) => ({ id }),
  getConversationTitle: () => null,
  resolveRootThreadId: (id: string) => id,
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
import { remoteBlockedProviderLabel } from '../../src/main/provider/remote-gate'
import { ProviderChannels } from '../../src/shared/ipc-channels'
import { GENERIC_ACP_AGENTS } from '../../src/shared/acp-agents'
import type { BackendHost } from '../../src/main/backend/host'
import type { ProviderAdapter, ProviderKind, ProviderSession, SessionStartOpts } from '../../src/main/provider/types'
import {
  _resetInstalledAcpAgentsForTests,
  cachedInstalledAcpAgents,
  probeInstalledAcpAgents,
} from '../../src/renderer/services/acp-agent-availability'

class FakeHost implements BackendHost {
  private readonly handlers = new Map<string, (...args: unknown[]) => unknown>()
  handle(channel: string, fn: (...args: unknown[]) => unknown): void {
    this.handlers.set(channel, fn)
  }
  on(): void {}
  emit(): void {}
  async invoke<T>(channel: string, ...args: unknown[]): Promise<T> {
    const fn = this.handlers.get(channel)
    if (!fn) throw new Error(`no handler registered for ${channel}`)
    return (await fn(...args)) as T
  }
}

class FakeAcpAdapter implements ProviderAdapter {
  started: SessionStartOpts[] = []
  constructor(
    readonly provider: ProviderKind,
    private available: boolean,
  ) {}

  async startSession(opts: SessionStartOpts): Promise<ProviderSession> {
    if (!this.available) throw new Error(`${this.provider} CLI not found on this machine`)
    this.started.push(opts)
    return {
      threadId: opts.threadId,
      provider: this.provider,
      status: 'idle',
      runtimeMode: opts.runtimeMode ?? 'sandbox',
      cwd: opts.cwd,
      createdAt: 0,
    }
  }
  async sendTurn(): Promise<void> {}
  async respondToRequest(): Promise<void> {}
  async interruptTurn(): Promise<void> {}
  async stopSession(): Promise<void> {}
  async setRuntimeMode(): Promise<void> {}
  async isAvailable(): Promise<boolean> {
    return this.available
  }
}

describe('Gap 2: ACP agents on remote machines', () => {
  beforeEach(() => {
    vi.stubEnv('SWITCHBOARD_REMOTE', '1')
    probeCatalogMock.mockClear()
    _resetInstalledAcpAgentsForTests()
  })

  afterEach(() => {
    vi.unstubAllEnvs()
  })

  it('does not blanket-block any ACP provider in remoteBlockedProviderLabel', () => {
    for (const provider of ['claude', 'codex', 'opencode', ...GENERIC_ACP_AGENTS] as const) {
      expect(remoteBlockedProviderLabel(provider)).toBeNull()
    }
  })

  it('uses per-machine CLI availability for IS_AVAILABLE under SWITCHBOARD_REMOTE', async () => {
    const host = new FakeHost()
    const registry = new ProviderRegistry(
      host,
      new Map<ProviderKind, ProviderAdapter>([
        ['opencode', new FakeAcpAdapter('opencode', true)],
        ['antigravity', new FakeAcpAdapter('antigravity', true)],
        ['gemini', new FakeAcpAdapter('gemini', false)],
      ]),
    )
    registry.registerIpcHandlers()

    expect(await host.invoke(ProviderChannels.IS_AVAILABLE, 'opencode')).toBe(true)
    expect(await host.invoke(ProviderChannels.IS_AVAILABLE, 'antigravity')).toBe(true)
    expect(await host.invoke(ProviderChannels.IS_AVAILABLE, 'gemini')).toBe(false)
  })

  it('starts installed ACP sessions on remote and reports missing CLI when absent', async () => {
    const host = new FakeHost()
    const agy = new FakeAcpAdapter('antigravity', true)
    const opencode = new FakeAcpAdapter('opencode', true)
    const gemini = new FakeAcpAdapter('gemini', false)
    const registry = new ProviderRegistry(
      host,
      new Map<ProviderKind, ProviderAdapter>([
        ['antigravity', agy],
        ['opencode', opencode],
        ['gemini', gemini],
      ]),
    )
    registry.registerIpcHandlers()

    await host.invoke(ProviderChannels.START_SESSION, {
      threadId: 'remote-agy-1',
      provider: 'antigravity',
      cwd: tmpdir(),
    })
    expect(agy.started).toHaveLength(1)

    await host.invoke(ProviderChannels.START_SESSION, {
      threadId: 'remote-oc-1',
      provider: 'opencode',
      cwd: tmpdir(),
    })
    expect(opencode.started).toHaveLength(1)

    await expect(
      host.invoke(ProviderChannels.START_SESSION, {
        threadId: 'remote-gem-1',
        provider: 'gemini',
        cwd: tmpdir(),
      }),
    ).rejects.toThrow('gemini CLI not found')
  })

  it('probes ACP model catalogs on remote machines instead of short-circuiting to empty', async () => {
    const host = new FakeHost()
    const registry = new ProviderRegistry(
      host,
      new Map<ProviderKind, ProviderAdapter>([['gemini', new FakeAcpAdapter('gemini', true)]]),
    )
    registry.registerIpcHandlers()

    const models = await host.invoke(ProviderChannels.LIST_CATALOG, { agentType: 'gemini' })
    expect(probeCatalogMock).toHaveBeenCalledWith('gemini', undefined, undefined, { force: false })
    expect(models).toEqual([{ id: 'gemini-2.5-pro', label: 'Gemini 2.5 Pro', tier: 'balanced' }])
  })

  it('caches installed ACP agents separately per machineId in the renderer helper', async () => {
    const localSet = await probeInstalledAcpAgents(async (agent) => agent === 'gemini', 'local')
    const vmSet = await probeInstalledAcpAgents(async (agent) => agent === 'antigravity', 'vm-1')

    expect([...localSet]).toEqual(['gemini'])
    expect([...vmSet]).toEqual(['antigravity'])
    expect([...cachedInstalledAcpAgents('local')]).toEqual(['gemini'])
    expect([...cachedInstalledAcpAgents('vm-1')]).toEqual(['antigravity'])
  })
})
