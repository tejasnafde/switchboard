/** Claude queries carry the account's compaction choices as flag-tier settings. */
import { createMigratedDb } from './helpers/test-db'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { setSetting } from '../../src/main/db/database'
import { accountCompactionSettingKey } from '../../src/shared/compaction-offer'

let captured: { settings?: unknown } | null = null

vi.mock('@anthropic-ai/claude-agent-sdk', () => ({
  query: vi.fn((args: { options: typeof captured }) => {
    captured = args.options
    return {
      async *[Symbol.asyncIterator]() {
        await new Promise(() => {})
      },
      interrupt: vi.fn(),
      setPermissionMode: vi.fn(),
      close: vi.fn(),
    }
  }),
}))

vi.mock('../../src/main/provider/managed-bin', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/main/provider/managed-bin')>()
  return {
    ...actual,
    createExecutableCache: () => {
      const bin = { path: '/nonexistent/claude', identity: 'test' }
      return { refresh: () => bin, current: () => bin }
    },
  }
})

async function settingsFor(instanceId?: string) {
  const { ClaudeAdapter } = await import('../../src/main/provider/adapters/claude-adapter')
  const adapter = new ClaudeAdapter()
  await adapter.startSession({ threadId: 't1', provider: 'claude', cwd: '/tmp', instanceId }, vi.fn())
  await adapter.sendTurn('t1', 'hello')
  await vi.waitFor(() => expect(captured).not.toBeNull())
  await adapter.stopSession('t1')
  return captured!.settings
}

beforeEach(() => {
  createMigratedDb()
  captured = null
})
afterEach(() => vi.clearAllMocks())

describe('Claude compaction settings', () => {
  it('turns idle compaction and background summaries off by default', async () => {
    expect(await settingsFor()).toEqual({ idleCompaction: false, precomputeCompactionEnabled: false })
  })

  it("passes the account's window and background summaries", async () => {
    setSetting(
      accountCompactionSettingKey('claude-code-default'),
      JSON.stringify({ autoCompactWindow: 400_000, precompute: true }),
    )
    expect(await settingsFor()).toEqual({
      idleCompaction: false,
      precomputeCompactionEnabled: true,
      autoCompactWindow: 400_000,
    })
  })
})
