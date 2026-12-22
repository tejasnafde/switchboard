import { tmpdir } from 'node:os'
import { beforeEach, describe, expect, it, vi } from 'vitest'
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
  deleteUserMessage: () => {},
  threadFamilyIds: (id: string) => [id],
  getDbPath: () => '/made-up/switchboard.db',
  holdDbClosed: () => {},
  releaseDb: () => electron.releaseDb(),
}))

const electron = vi.hoisted(() => ({
  handlers: new Map<string, () => unknown>(),
  relaunch: vi.fn(),
  quit: vi.fn(),
  requestReclaim: vi.fn(() => ({ ok: true as const })),
  releaseDb: vi.fn(),
  progress: { update: () => {}, close: () => {} },
}))
vi.mock('electron', () => ({
  app: { relaunch: electron.relaunch, quit: electron.quit, getPath: () => '/made-up', isPackaged: false, on: () => {} },
  ipcMain: {
    handle: (channel: string, run: () => unknown) => electron.handlers.set(channel, run),
    removeHandler: () => {},
  },
  utilityProcess: { fork: vi.fn() },
  BrowserWindow: class {},
}))
vi.mock('../../src/main/storage-reclaim/rewrite-process?modulePath', () => ({ default: '/made-up/worker.js' }))
vi.mock('../../src/main/storage-reclaim/run', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/main/storage-reclaim/run')>()),
  requestReclaim: electron.requestReclaim,
  // A disk that takes no write: neither the run nor its undo can record anything.
  pendingRequest: () => ({ action: 'reclaim', theme: 'dark' }),
  runPendingReclaim: () => Promise.reject(Object.assign(new Error('full'), { code: 'ENOSPC' })),
  cancelRequest: () => {
    throw Object.assign(new Error('full'), { code: 'ENOSPC' })
  },
}))
vi.mock('../../src/main/storage-reclaim/progress-window', () => ({ openProgressWindow: () => electron.progress }))
vi.mock('../../src/main/storage-reclaim/rewrite', () => ({
  assertRoom: () => {},
  freeBytesAt: () => 1,
  liveBytesOf: () => 1,
}))

import { ProviderRegistry } from '../../src/main/provider/provider-registry'
import { registerDatabaseStorageHandlers, runPendingReclaimOnDesktop } from '../../src/main/storage-reclaim/desktop'
import { DatabaseStorageChannels, ProviderChannels } from '../../src/shared/ipc-channels'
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
  readonly provider = 'claude' as const
  onEvent!: (e: RuntimeEvent) => void
  async startSession(opts: SessionStartOpts, onEvent: (e: RuntimeEvent) => void): Promise<ProviderSession> {
    this.onEvent = onEvent
    return {
      threadId: opts.threadId,
      provider: 'claude',
      status: 'idle',
      runtimeMode: 'sandbox',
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
    return true
  }
}

describe('reclaim and restore while an agent works', () => {
  beforeEach(() => vi.clearAllMocks())

  it.each([DatabaseStorageChannels.RECLAIM, DatabaseStorageChannels.RESTORE])(
    '%s waits for the turn',
    async (channel) => {
      const host = new FakeHost()
      const adapter = new Adapter()
      const registry = new ProviderRegistry(host, new Map([['claude', adapter]]))
      registry.registerIpcHandlers()
      registerDatabaseStorageHandlers({ runningTurns: () => registry.runningTurnCount() })
      const click = electron.handlers.get(channel)!
      await host.invoke(ProviderChannels.START_SESSION, { threadId: 't1', provider: 'claude', cwd: tmpdir() })

      adapter.onEvent({ type: 'status', threadId: 't1', status: 'running' })
      expect(click()).toMatchObject({ ok: false, error: expect.stringContaining('An agent is working') })
      expect(electron.requestReclaim).not.toHaveBeenCalled()
      expect(electron.quit).not.toHaveBeenCalled()

      adapter.onEvent({ type: 'status', threadId: 't1', status: 'idle' })
      expect(click()).toEqual({ ok: true })
      expect(electron.relaunch).toHaveBeenCalledOnce()
      expect(electron.quit).toHaveBeenCalledOnce()
    },
  )
})

it('the app goes on to open its window when nothing about the run can be written', async () => {
  electron.releaseDb.mockClear()
  await expect(runPendingReclaimOnDesktop(false)).resolves.toBe(electron.progress)
  expect(electron.releaseDb).toHaveBeenCalledOnce()
})
