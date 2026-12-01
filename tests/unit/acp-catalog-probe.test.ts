/**
 * The spawn half of the pre-session ACP catalog: it starts the agent, asks
 * for one session, kills the child, and never waits out its timeout when the
 * agent cannot start.
 */
import { EventEmitter } from 'events'
import { PassThrough } from 'stream'
import { afterEach, describe, expect, it, vi } from 'vitest'

const spawn = vi.fn()
const newSession = vi.fn()

vi.mock('cross-spawn', () => ({ default: (...args: unknown[]) => spawn(...args) }))
vi.mock('../../src/main/provider/adapters/acp/connection', () => ({
  ACP_PROTOCOL_VERSION: 1,
  AcpConnection: class {
    initialize = () => Promise.resolve({ protocolVersion: 1 })
    newSession = (...args: unknown[]) => newSession(...args)
  },
}))
vi.mock('../../src/main/logger', () => ({
  createMainLogger: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }),
}))

const { probeAcpCatalog } = await import('../../src/main/provider/adapters/acp/acp-catalog')

class FakeChild extends EventEmitter {
  stdin = new PassThrough()
  stdout = new PassThrough()
  stderr = new PassThrough()
  kill = vi.fn()
}

function fakeChild(): FakeChild {
  const child = new FakeChild()
  spawn.mockReturnValueOnce(child)
  return child
}

const config = {
  provider: 'gemini' as const,
  label: 'Gemini CLI',
  notFoundMessage: 'Gemini CLI not found',
  signInHint: '',
  modes: { kind: 'advertised' } as const,
  expectedCapabilities: [],
  findBinary: () => '/bin/gemini',
  args: () => ['--acp'],
  buildEnv: (overlay: Record<string, string>) => ({ PATH: '/bin', ...overlay }),
  modelLabel: (m: { modelId: string; name: string }) => m.name || m.modelId,
}

afterEach(() => {
  spawn.mockReset()
  newSession.mockReset()
})

describe('probeAcpCatalog', () => {
  it('starts the agent with the account overlay and returns its catalog', async () => {
    const child = fakeChild()
    newSession.mockResolvedValue({
      sessionId: 's1',
      models: { availableModels: [{ modelId: 'gemini-3.1-pro', name: 'Gemini 3.1 Pro' }] },
    })
    const models = await probeAcpCatalog(config, { instanceId: 'gemini-work', overlay: { KEY: 'v' }, timeoutMs: 5000 })
    expect(models).toEqual([{ id: 'gemini-3.1-pro', label: 'Gemini 3.1 Pro', tier: 'max' }])
    expect(spawn.mock.calls[0][0]).toBe('/bin/gemini')
    expect(spawn.mock.calls[0][2].env).toMatchObject({ KEY: 'v' })
    // No prompt was sent, and the child does not outlive the answer.
    expect(newSession).toHaveBeenCalledWith({ cwd: expect.any(String), mcpServers: [] })
    expect(child.kill).toHaveBeenCalledWith('SIGTERM')
  })

  it('refuses an agent that is not installed before spawning anything', async () => {
    await expect(
      probeAcpCatalog({ ...config, findBinary: () => null }, { overlay: {}, timeoutMs: 5000 }),
    ).rejects.toThrow('Gemini CLI not found')
    expect(spawn).not.toHaveBeenCalled()
  })

  it('gives up as soon as the child exits instead of waiting out the timeout', async () => {
    const child = fakeChild()
    newSession.mockReturnValue(new Promise(() => {}))
    const probe = probeAcpCatalog(config, { overlay: {}, timeoutMs: 60_000 })
    await vi.waitFor(() => expect(spawn).toHaveBeenCalled())
    child.emit('close', 1)
    await expect(probe).rejects.toThrow('Gemini CLI exited (code 1) before listing its models')
  })
})
