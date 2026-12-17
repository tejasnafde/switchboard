/**
 * codex-adapter spawns `codex app-server` with the resolved provider-instance
 * env merged in, and CODEX_HOME set when auth_mode='oauth_dir'.
 */

import { EventEmitter } from 'events'
import { mkdtempSync, rmSync, writeFileSync } from 'fs'
import { homedir, tmpdir } from 'os'
import { join } from 'path'
import { PassThrough } from 'stream'
import { describe, it, expect, vi, beforeEach } from 'vitest'

const spawnCalls: Array<{ bin: string; args: string[]; opts: { env?: Record<string, string>; cwd?: string } }> = []

type MockChild = EventEmitter & {
  stdout: PassThrough
  stderr: EventEmitter
  stdin: { writable: boolean; write: (chunk: string) => void }
  kill: ReturnType<typeof vi.fn>
}

function makeChild(): MockChild {
  const stdout = new PassThrough()
  const child = new EventEmitter() as MockChild
  child.stdout = stdout
  child.stderr = new EventEmitter()
  child.stdin = {
    writable: true,
    write: vi.fn((chunk: string) => {
      const message = JSON.parse(chunk)
      if (message.method === 'initialize') {
        queueMicrotask(() => {
          stdout.write(
            JSON.stringify({
              jsonrpc: '2.0',
              id: message.id,
              result: { sessionId: 'sess', model: 'gpt-5', capabilities: {} },
            }) + '\n',
          )
        })
      }
    }),
  }
  child.kill = vi.fn()
  return child
}

vi.mock('child_process', () => ({
  execSync: vi.fn(() => '/usr/local/bin/codex\n'),
  spawnSync: vi.fn(() => ({ status: 0, stdout: '/usr/local/bin/codex\n', stderr: '', error: undefined })),
  spawn: vi.fn((bin: string, args: string[], opts: { env?: Record<string, string>; cwd?: string }) => {
    spawnCalls.push({ bin, args, opts })
    return makeChild()
  }),
}))

vi.mock('electron', () => ({
  app: { getPath: vi.fn(() => '/tmp/switchboard-vitest') },
}))

// Without these, adapter.startSession's resume-lookup path
// (resolveResumeSegment/conversationSessionHints) calls the REAL
// db/database.ts, which opens and migrates the actual on-disk
// ~/.switchboard/data/switchboard.db - not a fixture. This file's mocks were
// missing them even though every other codex-adapter-exercising test file
// added since (e.g. codex-default-home-ambient-env.test.ts) includes them.
vi.mock('../../src/main/db/database', () => ({
  recordThreadSession: vi.fn(),
  listSessionIdsForThread: vi.fn(() => []),
  resolveResumeSegment: vi.fn(() => null),
  resolveRootThreadId: (id: string) => id,
  conversationSessionHints: vi.fn(() => []),
}))

vi.mock('../../src/main/projects/session-scanner', () => ({
  scanCodexSessionCopies: vi.fn(() => []),
}))

vi.mock('../../src/main/provider/codex-session-dirs', () => ({
  codexCandidateDirs: () => [],
}))

describe('CodexAdapter - provider-instance env overlay', () => {
  beforeEach(() => {
    spawnCalls.length = 0
    vi.clearAllMocks()
  })

  it('merges resolvedEnv into the spawn env without dropping process env', async () => {
    const { CodexAdapter } = await import('../../src/main/provider/adapters/codex-adapter')
    const adapter = new CodexAdapter()

    process.env.PRE_EXISTING_PROBE = 'keep-me'
    await adapter.startSession(
      {
        threadId: 't1',
        provider: 'codex',
        cwd: '/tmp/p',
        resolvedEnv: { OPENAI_API_KEY: 'sk-instance-xyz' },
      },
      vi.fn(),
    )

    expect(spawnCalls.length).toBe(1)
    const env = spawnCalls[0].opts.env!
    expect(env.OPENAI_API_KEY).toBe('sk-instance-xyz')
    expect(env.PRE_EXISTING_PROBE).toBe('keep-me')
    delete process.env.PRE_EXISTING_PROBE
  })

  // canonicalizeOauthPath runs every home through node:path's normalize(),
  // which is platform-native by design; this fixture asserts an exact
  // POSIX-literal string round-trip, which only holds on a POSIX host - skip
  // on win32 rather than assert a separator style no real Windows install
  // would produce either (see oauth-path.ts).
  it.skipIf(process.platform === 'win32')(
    'sets CODEX_HOME from resolvedOauthDir for oauth-dir multi-account',
    async () => {
      const { CodexAdapter } = await import('../../src/main/provider/adapters/codex-adapter')
      const adapter = new CodexAdapter()

      await adapter.startSession(
        {
          threadId: 't2',
          provider: 'codex',
          cwd: '/tmp/p',
          resolvedOauthDir: '/tmp/codex-work',
        },
        vi.fn(),
      )

      const env = spawnCalls[0].opts.env!
      expect(env.CODEX_HOME).toBe('/tmp/codex-work')
    },
  )

  // Was: "does not override CODEX_HOME when oauthDir is empty/null", asserting
  // the ambient process CODEX_HOME reached the spawn env untouched. That is the
  // profile-isolation bug, not a contract: the ambient value belongs to the
  // launching shell (or to whichever profile last exported it), so honoring it
  // made every no-oauth_dir session run under someone else's account. The
  // test's real intent - a null oauthDir must not pin a PER-INSTANCE dir - is
  // preserved by asserting the canonical default home instead.
  it('pins the canonical default home, ignoring ambient CODEX_HOME, when oauthDir is empty/null', async () => {
    const { CodexAdapter } = await import('../../src/main/provider/adapters/codex-adapter')
    const adapter = new CodexAdapter()

    process.env.CODEX_HOME = '/users/me/.codex-ambient-leftover'
    await adapter.startSession(
      {
        threadId: 't3',
        provider: 'codex',
        cwd: '/tmp/p',
        resolvedOauthDir: null,
      },
      vi.fn(),
    )

    const env = spawnCalls[0].opts.env!
    expect(env.CODEX_HOME).toBe(join(homedir(), '.codex'))
    delete process.env.CODEX_HOME
  })

  // A bridge start_chat runs in the project folder at the bridge's mode cap; a
  // hub child in its worktree, often in full access. Both must hand codex the
  // same env and the same CODEX_CLI_PATH repair, or a plugin works in one only.
  it.skipIf(process.platform === 'win32')(
    'gives a bridge-started chat and a hub child the same env and CLI path repair',
    async () => {
      const home = mkdtempSync(join(tmpdir(), 'sb-codex-home-'))
      try {
        writeFileSync(
          join(home, 'config.toml'),
          '[mcp_servers.node_repl.env]\nCODEX_CLI_PATH = "/nowhere/ChatGPT.app/Contents/Resources/codex"\n',
        )
        const { CodexAdapter } = await import('../../src/main/provider/adapters/codex-adapter')
        const adapter = new CodexAdapter()
        await adapter.startSession(
          { threadId: 'bridge', provider: 'codex', cwd: '/tmp/p', runtimeMode: 'auto', resolvedOauthDir: home },
          vi.fn(),
        )
        await adapter.startSession(
          {
            threadId: 'child',
            provider: 'codex',
            cwd: '/tmp/p/.switchboard/worktrees/c',
            runtimeMode: 'full-access',
            resolvedOauthDir: home,
          },
          vi.fn(),
        )
        const [bridge, child] = spawnCalls
        expect(bridge.opts.env).toEqual(child.opts.env)
        expect(bridge.opts.env!.CODEX_HOME).toBe(home)
        const repair = `mcp_servers.node_repl.env.CODEX_CLI_PATH=${JSON.stringify(bridge.bin)}`
        expect(bridge.args).toEqual(['app-server', '-c', repair])
        expect(child.args).toEqual(bridge.args)
      } finally {
        rmSync(home, { recursive: true, force: true })
      }
    },
  )

  it('skips empty-string env values from resolvedEnv', async () => {
    const { CodexAdapter } = await import('../../src/main/provider/adapters/codex-adapter')
    const adapter = new CodexAdapter()

    await adapter.startSession(
      {
        threadId: 't4',
        provider: 'codex',
        cwd: '/tmp/p',
        resolvedEnv: { OPENAI_API_KEY: '' },
      },
      vi.fn(),
    )

    const env = spawnCalls[0].opts.env!
    expect(env.OPENAI_API_KEY).toBeUndefined()
  })
})

// The resolver checks the file exists and reads its version; no real codex here.
vi.mock('../../src/main/provider/cli-resolve', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/main/provider/cli-resolve')>()),
  findUserCli: () => ({ path: '/usr/local/bin/codex', version: null }),
}))
