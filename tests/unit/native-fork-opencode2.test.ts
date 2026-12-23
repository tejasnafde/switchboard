import { afterEach, expect, it, vi } from 'vitest'

const calls = vi.hoisted(() => ({ asked: [] as string[], forked: [] as unknown[], closed: 0, pages: [] as object[] }))
vi.mock('../../src/main/logger', () => ({
  createMainLogger: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }),
}))
vi.mock('../../src/main/provider/adapters/opencode/version', async (original) => ({
  ...(await original<object>()),
  assertSupportedOpencode: async () => 2,
  opencodeV2ServerEnabled: () => true,
}))
vi.mock('../../src/main/provider/adapters/opencode/server/database', () => ({
  opencodeV2Env: async (_bin: string, env: object) => ({ ...env, OPENCODE_DB: '/own.db' }),
}))
vi.mock('../../src/main/provider/adapters/opencode/server/process', () => ({
  startOpencodeServer: async ({ env }: { env: Record<string, string> }) => {
    expect(env.OPENCODE_DB).toBe('/own.db')
    return {
      reply: async (_method: string, path: string) => {
        calls.asked.push(path)
        return calls.pages.shift()
      },
      request: async (_method: string, _path: string, body: unknown) => {
        calls.forked.push(body)
        return { id: 'ses_fork' }
      },
      close: async () => void calls.closed++,
    }
  },
}))
const { createNativeForkRunners } = await import('../../src/main/conversations/native-fork-runners')
const runners = createNativeForkRunners(
  { codex: () => null, opencode: () => '/bin/opencode' },
  () => ({}),
  () => ({}),
)
const fork = (messageId: string, latest = false) =>
  runners.forkOpencodeSession('i', { sessionId: 'ses_1', cwd: '/p', anchor: { messageId, latest } })
const reply = (id: string) => ({ id, type: 'assistant', content: [{ type: 'text' }] })

afterEach(() => {
  Object.assign(calls, { asked: [], forked: [], closed: 0, pages: [] })
})

it('looks for the reply page by page and cuts behind it', async () => {
  calls.pages = [
    { data: [reply('msg_b'), { id: 'msg_u', type: 'user' }], cursor: { next: 'a/b' } },
    { data: [reply('msg_a')], cursor: { next: 'c' } },
  ]
  await expect(fork('msg_a:0')).resolves.toBe('ses_fork')
  expect(calls.asked[1]).toMatch(/cursor=a%2Fb$/)
  expect(calls.asked).toHaveLength(2)
  expect(calls.forked).toEqual([{ before: 'msg_u' }])
  expect(calls.closed).toBe(1)
})

it('copies the whole session for a latest reply it knows by another id, and refuses an earlier one', async () => {
  calls.pages = [{ data: [reply('msg_a')], cursor: {} }]
  await expect(fork('old', true)).resolves.toBe('ses_fork')
  expect(calls.forked).toEqual([{}])
  calls.pages = [{ data: [reply('msg_a')], cursor: {} }]
  await expect(fork('old')).rejects.toThrow(/does not have the selected reply/)
  expect(calls.forked).toHaveLength(1)
  expect(calls.closed).toBe(2)
})
