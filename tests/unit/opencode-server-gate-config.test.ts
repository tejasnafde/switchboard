import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { withGateConfig } from '../../src/main/provider/adapters/opencode/server/gate-config'
import { GATE_PLUGIN_SOURCE, gatePluginDir } from '../../src/main/provider/adapters/opencode/server/gate-plugin'

const state = vi.hoisted(() => ({ dir: '' }))
vi.mock('../../src/main/runtime', async (original) => ({ ...(await original<object>()), userDataDir: () => state.dir }))
vi.mock('../../src/main/logger', () => ({
  createMainLogger: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }),
}))

beforeEach(() => (state.dir = mkdtempSync(join(tmpdir(), 'sb-gate-config-'))))
afterEach(() => rmSync(state.dir, { recursive: true, force: true }))

const read = (env: Record<string, string>) => JSON.parse(readFileSync(env.OPENCODE_CONFIG, 'utf8'))
const deny = (action: string) => ({ action, resource: '*', effect: 'deny' })

it('names a private file that makes every tool ask and ignores a saved "always allow"', () => {
  const env = withGateConfig({ PATH: '/bin' }, '/p')
  expect(env.PATH).toBe('/bin')
  expect(read(env)).toEqual({ policies: [deny('experimental.tool.auto'), deny('experimental.permission.save')] })
  expect(statSync(env.OPENCODE_CONFIG).mode & 0o777).toBe(0o600)
})

it("carries the user's own file, relative to the chat's folder, and leaves it unchanged", () => {
  const mine =
    '{ // mine\n "model": "a/b", "policies": [{ "action": "experimental.tool.auto", "resource": "*", "effect": "allow" }] }'
  writeFileSync(join(state.dir, 'mine.jsonc'), mine)
  const env = withGateConfig({ OPENCODE_CONFIG: 'mine.jsonc' }, state.dir)
  expect(read(env)).toMatchObject({ model: 'a/b' })
  expect(read(env).policies.at(-2)).toEqual(deny('experimental.tool.auto'))
  expect(readFileSync(join(state.dir, 'mine.jsonc'), 'utf8')).toBe(mine)
  expect(env.OPENCODE_CONFIG).not.toBe(withGateConfig({}, '/p').OPENCODE_CONFIG)
})

it("refuses to start on a user's file it cannot read", () => {
  writeFileSync(join(state.dir, 'mine.json'), '[]')
  expect(() => withGateConfig({ OPENCODE_CONFIG: 'mine.json' }, state.dir)).toThrow(/OPENCODE_CONFIG/)
  expect(() => withGateConfig({ OPENCODE_CONFIG: 'missing.json' }, state.dir)).toThrow()
})

it('loads our plugin after every other config, and leaves its file alone when nothing changed', () => {
  const mine = '{ "model": "a/b", // mine\n "plugins": ["-*", "x"] }'
  const env = withGateConfig({ OPENCODE_CONFIG_CONTENT: mine }, '/p')
  const dir = gatePluginDir()
  expect(dir.startsWith(state.dir)).toBe(true)
  expect(JSON.parse(env.OPENCODE_CONFIG_CONTENT)).toEqual({ model: 'a/b', plugins: ['-*', 'x', dir] })
  const file = join(dir, 'index.js')
  expect(readFileSync(file, 'utf8')).toBe(GATE_PLUGIN_SOURCE)
  // A change would reload it in every running server.
  const before = statSync(file, { bigint: true })
  withGateConfig({}, '/p')
  expect(statSync(file, { bigint: true }).mtimeNs).toBe(before.mtimeNs)
  writeFileSync(file, 'broken')
  withGateConfig({}, '/p')
  expect(readFileSync(file, 'utf8')).toBe(GATE_PLUGIN_SOURCE)
  expect(() => withGateConfig({ OPENCODE_CONFIG_CONTENT: '[' }, '/p')).toThrow(/OPENCODE_CONFIG_CONTENT/)
})

it('turns off what could run tools another way, whatever the user turned on', () => {
  const flags = withGateConfig({ OPENCODE_FLAGS: 'all,full_codemode' }, '/p').OPENCODE_FLAGS.split(',')
  expect(flags.slice(0, 2)).toEqual(['all', 'full_codemode'])
  expect(flags.slice(2)).toEqual(['-full_codemode', '-codemode_agents', '-machines'])
})
