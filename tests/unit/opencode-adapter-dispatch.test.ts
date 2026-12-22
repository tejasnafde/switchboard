import { beforeEach, describe, expect, it, vi } from 'vitest'

const state = { flag: true, generation: 2 }
vi.mock('../../src/main/logger', () => ({
  createMainLogger: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }),
}))
vi.mock('../../src/main/provider/adapters/opencode-acp-adapter', () => ({ OpencodeAcpAdapter: class {} }))
vi.mock('../../src/main/provider/adapters/opencode/server/adapter', () => ({ OpencodeServerAdapter: class {} }))
vi.mock('../../src/main/provider/adapters/opencode/env', () => ({
  findOpencodePath: () => '/bin/opencode',
  buildOpencodeEnv: (env: unknown) => env,
}))
vi.mock('../../src/main/provider/adapters/opencode/version', () => ({
  opencodeV2ServerEnabled: () => state.flag,
  assertSupportedOpencode: async () => state.generation,
}))
const { OpencodeAdapter } = await import('../../src/main/provider/adapters/opencode/adapter')

const fake = () => ({
  provider: 'opencode' as const,
  startSession: vi.fn(async () => ({}) as never),
  sendTurn: vi.fn(async () => {}),
  interruptTurn: vi.fn(async () => {}),
  respondToRequest: vi.fn(async () => {}),
  stopSession: vi.fn(async () => {}),
  setRuntimeMode: vi.fn(async () => {}),
  isAvailable: vi.fn(async () => true),
})
const opts = { threadId: 't', provider: 'opencode' as const, cwd: '/p' }

describe('OpencodeAdapter', () => {
  beforeEach(() => Object.assign(state, { flag: true, generation: 2 }))

  it.each([
    [true, 2, 'server'],
    [true, 1, 'acp'],
    [false, 2, 'acp'],
  ])('with the flag %s and OpenCode %i.x it uses %s', async (flag, generation, expected) => {
    Object.assign(state, { flag, generation })
    const acp = fake()
    const server = fake()
    const adapter = new OpencodeAdapter(acp, server)
    await adapter.startSession(opts, () => {})
    await adapter.sendTurn('t', 'hi')
    expect(server.sendTurn).toHaveBeenCalledTimes(expected === 'server' ? 1 : 0)
    expect(acp.sendTurn).toHaveBeenCalledTimes(expected === 'acp' ? 1 : 0)
  })

  it('keeps a chat where it started, and stops it there before a restart moves it', async () => {
    const acp = fake()
    const server = fake()
    const adapter = new OpencodeAdapter(acp, server)
    await adapter.startSession(opts, () => {})
    state.generation = 1
    await adapter.interruptTurn('t')
    expect(server.interruptTurn).toHaveBeenCalled()
    await adapter.startSession(opts, () => {})
    expect(server.stopSession).toHaveBeenCalledWith('t')
    expect(acp.startSession).toHaveBeenCalled()
  })

  it('passes the idle check on, and says it cannot tell for an adapter without one', async () => {
    state.generation = 1
    const adapter = new OpencodeAdapter({ ...fake(), idleHolds: async () => ['turn'] }, fake())
    await adapter.startSession(opts, () => {})
    expect(await adapter.idleHolds('t')).toEqual(['turn'])
    state.generation = 2
    await adapter.startSession(opts, () => {})
    expect(await adapter.idleHolds('t')).toBeNull()
  })
})
