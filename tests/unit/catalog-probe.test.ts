import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { OPENCODE_MODELS } from '../../src/shared/models'

const execFile = vi.fn()
const resolveProviderInstance = vi.fn()
const probeAcpCatalog = vi.fn()

const dataDir = mkdtempSync(join(tmpdir(), 'sb-catalog-'))
const cacheFile = join(dataDir, 'data', 'model-catalog.json')
vi.mock('../../src/main/runtime', () => ({ userDataDir: () => dataDir }))
vi.mock('child_process', () => ({ execFile: (...args: unknown[]) => execFile(...args) }))
vi.mock('../../src/main/db/provider-instances', () => ({
  resolveProviderInstance: (...args: unknown[]) => resolveProviderInstance(...args),
}))
vi.mock('../../src/main/logger', () => ({
  createMainLogger: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }),
}))
vi.mock('../../src/main/provider/adapters/claude-adapter', () => ({
  findClaudeBin: () => undefined,
  buildClaudeCliEnv: () => ({}),
}))
vi.mock('../../src/main/provider/adapters/codex-adapter', () => ({
  findCodexPath: () => '/bin/codex',
  parseCodexModels: (r: { data: Array<{ id: string }> }) =>
    r.data.map((m) => ({ id: m.id, label: m.id, tier: 'balanced' })),
  buildCodexCliEnv: () => ({}),
}))
const applyCredentialHome = vi.fn((env: Record<string, string>, _agent: string, dir: string) => {
  env.CODEX_HOME = dir
})
vi.mock('../../src/main/provider/credential-home', () => ({
  applyCredentialHome: (...a: [Record<string, string>, string, string]) => applyCredentialHome(...a),
}))
vi.mock('../../src/main/provider/remote-gate', () => ({
  remoteProviderConfigDir: (_agent: string, seg: string) => `/home/vm/${seg}`,
}))
vi.mock('../../src/main/provider/adapters/opencode/env', () => ({
  findOpencodePath: () => '/bin/opencode',
  buildOpencodeEnv: () => ({}),
}))
vi.mock('../../src/main/provider/adapters/opencode/version', () => ({
  assertSupportedOpencode: async () => {},
  OpencodeUnsupportedVersionError: class extends Error {},
}))
vi.mock('../../src/main/provider/instance-env', () => ({ resolveInstanceEnv: () => ({}) }))
vi.mock('../../src/main/provider/adapters/acp/agents', () => ({
  genericAcpLaunchConfig: (agent: string) => ({ provider: agent }),
}))
vi.mock('../../src/main/provider/adapters/acp/acp-catalog', () => ({
  probeAcpCatalog: (...args: unknown[]) => probeAcpCatalog(...args),
}))
const codexEnvs: Array<Record<string, string>> = []
vi.mock('../../src/main/provider/usage/codex-usage', () => ({
  CodexProbeSession: class {
    constructor(_bin: string, env: Record<string, string>) {
      codexEnvs.push(env)
    }
    send(method: string) {
      return Promise.resolve(method === 'model/list' ? { data: [{ id: 'gpt-6-sol' }] } : {})
    }
    notify() {}
    dispose() {}
  },
}))

const {
  probeCatalog,
  peekCatalog,
  invalidateCatalog,
  knownModels,
  accountModels,
  unionModels,
  catalogInstanceId,
  _setProbeRetryDelayForTests,
} = await import('../../src/main/provider/catalog-probe')

function fail(message: string) {
  return (_b: string, _a: string[], _o: unknown, cb: (e: Error | null) => void) => cb(new Error(message))
}

function answer(stdout: string) {
  execFile.mockImplementationOnce(
    (_bin: string, _args: string[], _opts: unknown, cb: (e: Error | null, out: string) => void) => cb(null, stdout),
  )
}

afterAll(() => rmSync(dataDir, { recursive: true, force: true }))

beforeEach(() => {
  execFile.mockReset()
  // A probe nobody queued an answer for fails, as a missing CLI does.
  execFile.mockImplementation(fail('no answer queued'))
  _setProbeRetryDelayForTests(0)
  probeAcpCatalog.mockReset()
  resolveProviderInstance.mockReset()
  resolveProviderInstance.mockReturnValue({ id: 'opencode-default', env: {} })
  invalidateCatalog()
})

describe('probeCatalog', () => {
  it('turns `opencode models` output into labelled, tiered rows and skips non-id lines', async () => {
    answer('Loading...\ngoogle/gemini-2.5-pro\nnvidia-nim/z-ai/glm-5.1\n\n')
    const models = await probeCatalog('opencode', undefined)
    expect(models.map((m) => m.id)).toEqual(['google/gemini-2.5-pro', 'nvidia-nim/z-ai/glm-5.1'])
    expect(models[0].tier).toBe('max')
  })

  it('caches per instance, so a second ask does not spawn again', async () => {
    answer('google/gemini-2.5-flash\n')
    await probeCatalog('opencode', undefined)
    await probeCatalog('opencode', undefined)
    expect(execFile).toHaveBeenCalledTimes(1)
  })

  it('retries a probe that lists nothing and answers the list the retry finds', async () => {
    answer('')
    answer('google/gemini-2.5-flash\n')
    expect((await probeCatalog('opencode', undefined)).map((m) => m.id)).toEqual(['google/gemini-2.5-flash'])
    expect(execFile).toHaveBeenCalledTimes(2)
    expect(peekCatalog('opencode', undefined)?.length).toBe(1)
  })

  it('retries an agent that exits while it signs in, then stores its models', async () => {
    resolveProviderInstance.mockReturnValue({ id: 'antigravity-default', env: {} })
    probeAcpCatalog
      .mockRejectedValueOnce(new Error('Antigravity exited (code 0) before listing its models'))
      .mockResolvedValueOnce([{ id: 'neon', label: 'Neon', tier: 'max' }])
    expect((await probeCatalog('antigravity', 'antigravity-default')).map((m) => m.id)).toEqual(['neon'])
    expect(probeAcpCatalog).toHaveBeenCalledTimes(2)
  })

  it('gives up after two retries and caches nothing', async () => {
    expect(await probeCatalog('opencode', undefined)).toEqual([])
    expect(execFile).toHaveBeenCalledTimes(3)
    expect(peekCatalog('opencode', undefined, undefined, { stale: true })).toBeUndefined()
  })

  it('falls back to the default instance for an id this backend does not know', async () => {
    resolveProviderInstance.mockImplementationOnce(() => {
      throw new Error('Provider instance not found: desktop-only')
    })
    answer('google/gemini-2.5-flash\n')
    expect((await probeCatalog('opencode', 'desktop-only')).length).toBe(1)
    expect(resolveProviderInstance).toHaveBeenLastCalledWith('opencode', null)
  })

  it('refuses an account of another agent instead of probing the default one', async () => {
    resolveProviderInstance.mockImplementationOnce(() => {
      throw Object.assign(new Error('Provider instance claude-code-default is the wrong kind for opencode'), {
        code: 'WRONG_INSTANCE_KIND',
      })
    })
    expect(await probeCatalog('opencode', 'claude-code-default')).toEqual([])
    expect(execFile).not.toHaveBeenCalled()
    expect(resolveProviderInstance).toHaveBeenCalledTimes(1)
  })

  it("takes the chat's own account while the chat is on that agent, else the client's", () => {
    const onOpencode = { agentType: 'opencode', instanceId: 'opencode-work' }
    expect(catalogInstanceId('opencode', 'claude-code-default', onOpencode)).toBe('opencode-work')
    // Switch in flight: the chat is still stored on Claude, so the client's pair is checked by the probe.
    const onClaude = { agentType: 'claude-code', instanceId: 'claude-code-default' }
    expect(catalogInstanceId('opencode', 'claude-code-default', onClaude)).toBe('claude-code-default')
    expect(catalogInstanceId('opencode', 'opencode-default', null)).toBe('opencode-default')
  })

  it('returns [] instead of throwing when the probe fails', async () => {
    execFile.mockImplementation(fail('boom'))
    expect(await probeCatalog('opencode', undefined)).toEqual([])
  })

  it('peekCatalog answers only from the cache and never spawns', async () => {
    expect(peekCatalog('opencode', undefined)).toBeUndefined()
    expect(execFile).not.toHaveBeenCalled()
    answer('google/gemini-2.5-flash\n')
    await probeCatalog('opencode', undefined)
    expect(peekCatalog('opencode', undefined)?.length).toBe(1)
  })

  it('probes a remote profile with its own config dir, not the default account', async () => {
    codexEnvs.length = 0
    const models = await probeCatalog('codex', 'desktop-profile', '.codex-work')
    expect(models.map((m) => m.id)).toEqual(['gpt-6-sol'])
    expect(codexEnvs[0].CODEX_HOME).toBe('/home/vm/.codex-work')
    expect(resolveProviderInstance).not.toHaveBeenCalled()
  })

  it('answers from the disk cache after a restart without spawning', async () => {
    answer('google/gemini-2.5-flash\n')
    await probeCatalog('opencode', undefined)
    vi.resetModules()
    const fresh = await import('../../src/main/provider/catalog-probe')
    expect((await fresh.probeCatalog('opencode', undefined)).map((m) => m.id)).toEqual(['google/gemini-2.5-flash'])
    expect(execFile).toHaveBeenCalledTimes(1)
  })

  it('answers a stale catalog at once and refreshes it behind the reply', async () => {
    mkdirSync(join(dataDir, 'data'), { recursive: true })
    const old = { id: 'google/old', label: 'old', tier: 'balanced' }
    writeFileSync(cacheFile, JSON.stringify({ 'opencode:opencode-default': { models: [old], at: 0 } }))
    vi.resetModules()
    const fresh = await import('../../src/main/provider/catalog-probe')
    answer('google/new\n')
    expect((await fresh.probeCatalog('opencode', undefined)).map((m) => m.id)).toEqual(['google/old'])
    await vi.waitFor(() => expect(fresh.peekCatalog('opencode', undefined)?.[0].id).toBe('google/new'))
    expect(readFileSync(cacheFile, 'utf8')).toContain('google/new')
    fresh.invalidateCatalog()
  })

  it('keeps a stale catalog when its refresh finds no models', async () => {
    mkdirSync(join(dataDir, 'data'), { recursive: true })
    const old = { id: 'google/old', label: 'old', tier: 'balanced' }
    writeFileSync(cacheFile, JSON.stringify({ 'opencode:opencode-default': { models: [old], at: 0 } }))
    vi.resetModules()
    const fresh = await import('../../src/main/provider/catalog-probe')
    fresh._setProbeRetryDelayForTests(0)
    execFile.mockImplementation((_b: string, _a: string[], _o: unknown, cb: (e: Error | null, out: string) => void) =>
      cb(null, ''),
    )
    expect((await fresh.probeCatalog('opencode', undefined)).map((m) => m.id)).toEqual(['google/old'])
    await vi.waitFor(() => expect(execFile).toHaveBeenCalledTimes(3))
    await new Promise((r) => setImmediate(r))
    expect(fresh.knownModels('opencode').map((m) => m.id)).toEqual(['google/old'])
    expect(readFileSync(cacheFile, 'utf8')).toContain('google/old')
    fresh.invalidateCatalog()
  })

  it('asks a generic ACP agent for its models with the account it runs as', async () => {
    resolveProviderInstance.mockReturnValue({ id: 'gemini-work', env: { GEMINI_API_KEY: 'k' } })
    probeAcpCatalog.mockResolvedValue([{ id: 'gemini-3.1-pro', label: 'Gemini 3.1 Pro', tier: 'max' }])
    expect((await probeCatalog('gemini', 'gemini-work')).map((m) => m.id)).toEqual(['gemini-3.1-pro'])
    expect(probeAcpCatalog.mock.calls[0][0]).toEqual({ provider: 'gemini' })
    expect(probeAcpCatalog.mock.calls[0][1]).toMatchObject({
      instanceId: 'gemini-work',
      overlay: { GEMINI_API_KEY: 'k' },
    })
  })

  it('leaves a generic ACP agent on its shipped list when the probe fails', async () => {
    resolveProviderInstance.mockReturnValue({ id: 'cline-default', env: {} })
    probeAcpCatalog.mockRejectedValue(new Error('Cline not found'))
    expect(await probeCatalog('cline', 'cline-default')).toEqual([])
  })

  it('force asks the agent again instead of answering from a fresh cache', async () => {
    answer('google/one\n')
    await probeCatalog('opencode', undefined)
    answer('google/two\n')
    expect((await probeCatalog('opencode', undefined, undefined, { force: true })).map((m) => m.id)).toEqual([
      'google/two',
    ])
    expect(execFile).toHaveBeenCalledTimes(2)
  })

  it('invalidateCatalog forgets the disk cache too', async () => {
    answer('google/gemini-2.5-flash\n')
    await probeCatalog('opencode', undefined)
    expect(existsSync(cacheFile)).toBe(true)
    invalidateCatalog()
    expect(existsSync(cacheFile)).toBe(false)
  })
})

describe('knownModels', () => {
  it('answers the shipped list, and never starts an agent, with nothing cached', () => {
    expect(knownModels('opencode').map((m) => m.id)).toEqual(OPENCODE_MODELS.map((m) => m.id))
    expect(execFile).not.toHaveBeenCalled()
    expect(probeAcpCatalog).not.toHaveBeenCalled()
  })

  it('answers what the agent last reported, however old that read is', async () => {
    answer('google/one\n')
    await probeCatalog('opencode', undefined)
    expect(knownModels('opencode').map((m) => m.id)).toEqual(['google/one'])
    expect(execFile).toHaveBeenCalledTimes(1)
  })

  it('keeps the last catalog, marked stale, when a forced refresh fails or lists none', async () => {
    answer('google/one\n')
    await probeCatalog('opencode', undefined)
    execFile.mockImplementation(fail('opencode is busy'))
    expect((await probeCatalog('opencode', undefined, undefined, { force: true })).map((m) => m.id)).toEqual([
      'google/one',
    ])
    expect(knownModels('opencode').map((m) => m.id)).toEqual(['google/one'])
    expect(peekCatalog('opencode', undefined)).toBeUndefined()
    expect(peekCatalog('opencode', undefined, undefined, { stale: true })?.map((m) => m.id)).toEqual(['google/one'])

    execFile.mockImplementation((_b: string, _a: string[], _o: unknown, cb: (e: Error | null, out: string) => void) =>
      cb(null, ''),
    )
    expect((await probeCatalog('opencode', undefined, undefined, { force: true })).map((m) => m.id)).toEqual([
      'google/one',
    ])
    expect(knownModels('opencode').map((m) => m.id)).toEqual(['google/one'])
  })
})

describe('accountModels', () => {
  it('answers each account its own cached catalog', async () => {
    resolveProviderInstance.mockImplementation((_agent: string, id: string | null) => ({
      id: id ?? 'opencode-default',
      env: {},
    }))
    answer('google/old\n')
    await probeCatalog('opencode', null)
    answer('google/new\n')
    await probeCatalog('opencode', 'opencode-jdhs')
    expect(accountModels('opencode', null).map((m) => m.id)).toEqual(['google/old'])
    expect(accountModels('opencode', 'opencode-jdhs').map((m) => m.id)).toEqual(['google/new'])
    expect(execFile).toHaveBeenCalledTimes(2)
  })

  it('answers the shipped list at once for a never-probed account and probes it behind the answer', async () => {
    resolveProviderInstance.mockImplementation((_agent: string, id: string | null) => ({
      id: id ?? 'opencode-default',
      env: {},
    }))
    let finish: (out: string) => void = () => {}
    execFile.mockImplementationOnce(
      (_b: string, _a: string[], _o: unknown, cb: (e: Error | null, out: string) => void) => {
        finish = (out) => cb(null, out)
      },
    )
    expect(accountModels('opencode', 'opencode-jdhs').map((m) => m.id)).toEqual(OPENCODE_MODELS.map((m) => m.id))
    await vi.waitFor(() => expect(execFile).toHaveBeenCalledTimes(1))
    finish('google/new\n')
    await vi.waitFor(() => expect(peekCatalog('opencode', 'opencode-jdhs')?.map((m) => m.id)).toEqual(['google/new']))
    expect(accountModels('opencode', 'opencode-jdhs').map((m) => m.id)).toEqual(['google/new'])
    expect(execFile).toHaveBeenCalledTimes(1)
  })

  it('does not probe again soon after a background probe found no models', async () => {
    resolveProviderInstance.mockImplementation((_agent: string, id: string | null) => ({
      id: id ?? 'opencode-default',
      env: {},
    }))
    accountModels('opencode', 'opencode-signed-out')
    // One background probe: the first try and its two retries.
    await vi.waitFor(() => expect(execFile).toHaveBeenCalledTimes(3))
    await new Promise((r) => setImmediate(r))
    accountModels('opencode', 'opencode-signed-out')
    accountModels('opencode', 'opencode-signed-out')
    await new Promise((r) => setImmediate(r))
    expect(execFile).toHaveBeenCalledTimes(3)
  })

  it('warms an ACP agent catalog on a remote machine too', async () => {
    vi.stubEnv('SWITCHBOARD_REMOTE', '1')
    try {
      answer('openai/gpt-5')
      expect(accountModels('opencode', 'opencode-jdhs').map((m) => m.id)).toEqual(OPENCODE_MODELS.map((m) => m.id))
      await vi.waitFor(() => expect(execFile).toHaveBeenCalledTimes(1))
    } finally {
      vi.unstubAllEnvs()
    }
  })
})

describe('unionModels', () => {
  it('keeps the first list in order and adds each new id after it', () => {
    const ids = (xs: string[]) => xs.map((id) => ({ id }))
    expect(unionModels([ids(['a', 'b']), ids(['c', 'a']), ids(['b', 'd'])]).map((m) => m.id)).toEqual([
      'a',
      'b',
      'c',
      'd',
    ])
  })
})
