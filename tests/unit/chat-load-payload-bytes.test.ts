/** The chat.load span carries the UTF-8 size of a window load-by-id returns, and never costs a full load its answer. */
import { beforeEach, expect, it, vi } from 'vitest'

const { end, history } = vi.hoisted(() => ({ end: vi.fn(), history: { messages: [] as unknown[] } }))
vi.mock('../../src/main/perf', () => ({ perfSpan: () => ({ end }) }))
vi.mock('../../src/main/db/database', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/main/db/database')>()),
  getConversationById: (id: string) => ({
    id,
    project_path: '/repo',
    agent_type: 'claude-code',
    title: 'Chat',
    status_line: 'x',
  }),
  resolveRootThreadId: (id: string) => id,
  getSessionLayout: () => null,
  getConversationForkMetadata: () => null,
}))
vi.mock('../../src/main/conversations/history', async (importOriginal) => {
  const load = async () => ({
    messages: history.messages,
    diskMessageCount: 1,
    databaseMessageCount: 0,
    familyIds: ['c1'],
  })
  return {
    ...(await importOriginal<typeof import('../../src/main/conversations/history')>()),
    loadConversationHistory: load,
    loadConversationHistoryWindow: async () => ({ ...(await load()), total: 1, truncated: false, nextBeforeId: null }),
  }
})

const { registerAppHandlers } = await import('../../src/main/ipc/app')
const { AppChannels } = await import('../../src/shared/ipc-channels')

const message = { id: 'a1', role: 'assistant', content: 'héllo', timestamp: 1 }

async function load(opts?: object) {
  const handlers = new Map<string, (...args: unknown[]) => unknown>()
  registerAppHandlers(
    { handle: (c: string, h: (...args: unknown[]) => unknown) => handlers.set(c, h), emit: () => {} } as never,
    {},
  )
  return (await handlers.get(AppChannels.LOAD_SESSION_BY_ID)!('c1', opts)) as {
    loadStatus: string
    messages: unknown[]
  }
}

beforeEach(() => {
  end.mockClear()
  history.messages = [message]
})

it('reports payloadBytes as the serialized size of a window', async () => {
  const response = await load({ window: true })
  expect(end).toHaveBeenCalledWith(
    expect.objectContaining({ payloadBytes: Buffer.byteLength(JSON.stringify(response)) }),
  )
})

it('answers a full load too long for one string', async () => {
  // What JSON.stringify does past the longest string V8 can hold.
  history.messages = [
    {
      ...message,
      toJSON() {
        throw new RangeError('Invalid string length')
      },
    },
  ]
  const response = await load({ reasoning: true })
  expect(response.loadStatus).toBe('loaded')
  expect(response.messages).toHaveLength(1)
})
