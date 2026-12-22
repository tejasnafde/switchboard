import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, describe, expect, it, vi } from 'vitest'

vi.mock('../../src/main/logger', () => ({
  createMainLogger: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }),
}))
vi.mock('../../src/main/db/database', () => ({ getSetting: vi.fn(), setSetting: vi.fn() }))
vi.mock('../../src/main/ipc/provider-instances', () => ({ agentCliInfo: vi.fn() }))

import { waitForCliUpdate } from '../../src/main/provider/cli-update-gate'
import {
  installMethod,
  newestInMajor,
  runCliUpdates,
  updateCommand,
  type CliUpdaterDeps,
  type UpdateCommand,
} from '../../src/main/provider/cli-updater'

const dir = mkdtempSync(join(tmpdir(), 'sb-cli-updater-'))
afterAll(() => rmSync(dir, { recursive: true, force: true }))
function bin(name: string): string {
  mkdirSync(join(dir, 'bin'), { recursive: true })
  const p = join(dir, 'bin', name)
  writeFileSync(p, '')
  return p
}

describe('installMethod and updateCommand', () => {
  const home = '/Users/u'
  it('reads the install method from the real path', () => {
    expect(installMethod('/opt/homebrew/Cellar/codex/1.0/bin/codex', home)).toBe('brew')
    expect(installMethod('/opt/homebrew/Caskroom/claude-code/2.1/claude', home)).toBe('brew')
    expect(installMethod('/usr/local/lib/node_modules/@openai/codex/bin/codex.js', home)).toBe('npm')
    expect(installMethod('/Users/u/.local/share/claude/versions/2.1.3', home)).toBe('local')
    expect(installMethod('/usr/bin/codex', home)).toBe('other')
    expect(installMethod('C:\\Users\\u\\.local\\bin\\claude.exe', 'C:\\Users\\u')).toBe('local')
  })
  it('picks an argument-array command per agent and method', () => {
    expect(updateCommand('claude-code', '/x/claude', '/Users/u/.local/share/claude/versions/2')).toEqual({
      file: '/x/claude',
      args: ['update'],
    })
    expect(updateCommand('codex', '/x/codex', '/opt/homebrew/Cellar/codex/1/bin/codex')).toEqual({
      file: '/opt/homebrew/bin/brew',
      args: ['upgrade', 'codex'],
    })
    expect(
      updateCommand('codex', '/x/codex', '/usr/local/lib/node_modules/@openai/codex/bin/codex.js', undefined, {
        platform: 'linux',
      }),
    ).toEqual({
      file: '/usr/local/bin/npm',
      args: ['install', '-g', '@openai/codex@latest'],
    })
    expect(updateCommand('codex', '/x/codex', '/usr/bin/codex')).toHaveProperty('skip')
    expect(updateCommand('opencode', '/x/opencode', '/Users/u/.opencode/bin/opencode', '1.19.2')).toEqual({
      file: '/x/opencode',
      args: ['upgrade', '1.19.2'],
    })
    expect(
      updateCommand('opencode', '/x/opencode', '/opt/homebrew/Cellar/opencode/1/bin/opencode', '1.2.0'),
    ).toHaveProperty('skip')
  })
  it('runs npm.cmd from PATH for a Windows npm install, where the prefix has no bin', () => {
    const real = 'C:\\Users\\u\\AppData\\Roaming\\npm\\node_modules\\@openai\\codex\\bin\\codex.js'
    const npm = 'C:\\Program Files\\nodejs\\npm.cmd'
    expect(
      updateCommand('codex', 'C:\\x\\codex.cmd', real, undefined, { platform: 'win32', lookup: () => npm }),
    ).toEqual({ file: npm, args: ['install', '-g', '@openai/codex@latest'] })
    expect(
      updateCommand('codex', 'C:\\x\\codex.cmd', real, undefined, { platform: 'win32', lookup: () => null }),
    ).toHaveProperty('skip')
  })
  it('never picks a release outside the installed major', () => {
    expect(newestInMajor(['1.18.33', '1.19.2', '2.0.29', '1.20.0-beta.1', '1.9.0'], 1)).toBe('1.19.2')
    expect(newestInMajor(['2.0.29'], 1)).toBeNull()
  })
})

describe('runCliUpdates', () => {
  function deps(over: Partial<CliUpdaterDeps> = {}) {
    const settings: Record<string, string> = {}
    const ran: UpdateCommand[] = []
    const d: CliUpdaterDeps = {
      getSetting: (k) => settings[k] ?? null,
      setSetting: (k, v) => void (settings[k] = v),
      agentBusy: () => false,
      findCli: (agent) => bin(agent === 'claude-code' ? 'claude' : agent),
      now: () => 1_000_000_000,
      versionOf: () => '1.18.0',
      runCommand: async (cmd) => {
        ran.push(cmd)
        return ''
      },
      releases: async () => ['1.18.0', '1.19.0', '2.0.1'],
      ...over,
    }
    return { d, settings, ran }
  }

  it('does nothing for an agent that is off (the default)', async () => {
    const { d, ran, settings } = deps()
    await runCliUpdates(d)
    expect(ran).toEqual([])
    expect(settings).toEqual({})
  })

  it('waits while a session of the agent runs, then runs once a day', async () => {
    let busy = true
    let now = 1_000_000_000
    const { d, ran, settings } = deps({ agentBusy: () => busy, now: () => now })
    settings['cliAutoUpdate.claude-code'] = 'true'
    await runCliUpdates(d)
    expect(ran).toEqual([])
    busy = false
    await runCliUpdates(d)
    expect(ran).toHaveLength(1)
    expect(JSON.parse(settings['cliAutoUpdate.last.claude-code'])).toMatchObject({ ok: true })
    now += 60 * 60 * 1000
    await runCliUpdates(d)
    expect(ran).toHaveLength(1)
    now += 24 * 60 * 60 * 1000
    await runCliUpdates(d)
    expect(ran).toHaveLength(2)
  })

  it('pins OpenCode to the newest release of its major and records a failure', async () => {
    const { d, ran, settings } = deps()
    settings['cliAutoUpdate.opencode'] = 'true'
    await runCliUpdates(d)
    expect(ran[0].args).toEqual(['upgrade', '1.19.0'])

    const failing = deps({ runCommand: async () => Promise.reject(new Error('network down')) })
    failing.settings['cliAutoUpdate.codex'] = 'true'
    await runCliUpdates(failing.d)
    // A plain path is not brew or npm: skipped with a reason, nothing run.
    expect(JSON.parse(failing.settings['cliAutoUpdate.last.codex'])).toMatchObject({ ok: false })
  })

  it('checks for a live session again right before the command, and records nothing when one started', async () => {
    let checks = 0
    const { d, ran, settings } = deps({ agentBusy: () => ++checks > 1 })
    settings['cliAutoUpdate.claude-code'] = 'true'
    await runCliUpdates(d)
    expect(checks).toBe(2)
    expect(ran).toEqual([])
    expect(settings['cliAutoUpdate.last.claude-code']).toBeUndefined()
  })

  it('makes a session of the agent wait while its update runs', async () => {
    let release!: () => void
    let waited = false
    const { d, settings } = deps({
      runCommand: () =>
        new Promise<string>((resolve) => {
          release = () => resolve('')
        }),
    })
    settings['cliAutoUpdate.claude-code'] = 'true'
    const pass = runCliUpdates(d)
    await vi.waitFor(() => expect(release).toBeTypeOf('function'))
    const session = waitForCliUpdate('claude-code').then(() => {
      waited = true
    })
    await Promise.resolve()
    expect(waited).toBe(false)
    release()
    await pass
    await session
    expect(waited).toBe(true)
    await waitForCliUpdate('codex', 1)
  })
})
