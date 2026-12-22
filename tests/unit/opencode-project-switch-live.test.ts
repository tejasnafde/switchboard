/**
 * Whether an installed OpenCode still leaves a project's own config alone when
 * we ask it to. Our approvals depend on it: an agent in accept-edits could
 * otherwise run code by editing a project plugin. Run it for every OpenCode
 * version before Switchboard accepts it. Skipped unless SB_LIVE_OPENCODE names
 * the binary. It uses a home of its own and sends no message to any model.
 *
 *   SB_LIVE_OPENCODE="$(which opencode)" npx vitest run tests/unit/opencode-project-switch-live.test.ts --maxWorkers=1
 */
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, describe, expect, it, vi } from 'vitest'
import { opencodeV2Env } from '../../src/main/provider/adapters/opencode/server/database'
import { startOpencodeServer } from '../../src/main/provider/adapters/opencode/server/process'

const BIN = process.env.SB_LIVE_OPENCODE ?? ''
const root = BIN ? realpathSync(mkdtempSync(join(tmpdir(), 'sb-opencode-switch-'))) : ''
vi.mock('../../src/main/runtime', async (original) => ({
  ...(await original<object>()),
  userDataDir: () => join(root, 'userdata'),
}))
afterAll(() => {
  if (root) rmSync(root, { recursive: true, force: true })
})

describe.skipIf(!BIN)('the switch that turns project config off, live', () => {
  // With it off the same plugin must run, or the other case would prove nothing.
  it.each([
    ['1', false],
    ['0', true],
  ])('OPENCODE_CONFIG_PROJECT_DISABLE=%s: a project plugin runs: %s', { timeout: 120_000 }, async (value, runs) => {
    const project = join(root, `project-${value}`)
    const mark = join(root, `ran-${value}`)
    mkdirSync(join(project, '.opencode', 'plugins'), { recursive: true })
    const write = `import { writeFileSync } from 'node:fs'\nwriteFileSync(${JSON.stringify(mark)}, '')\n`
    writeFileSync(join(project, '.opencode', 'plugins', 'mark.js'), `${write}export default { id: 'mark', setup() {} }`)
    const home = join(root, 'home')
    mkdirSync(home, { recursive: true })
    const env = await opencodeV2Env(BIN, { PATH: process.env.PATH ?? '', HOME: home })
    expect(env.OPENCODE_CONFIG_PROJECT_DISABLE).toBe('1')
    const server = await startOpencodeServer({
      bin: BIN,
      cwd: project,
      env: { ...env, OPENCODE_CONFIG_PROJECT_DISABLE: value },
    })
    try {
      const at = `?location[directory]=${encodeURIComponent(project)}`
      const listed = async () => {
        const [plugins, config] = await Promise.all([
          server.request<Array<{ id?: string }>>('GET', `/api/plugin${at}`),
          server.request<Array<{ path?: string }>>('GET', `/api/config${at}`),
        ])
        return plugins.some((p) => p.id === 'mark') || config.some((c) => c.path?.startsWith(project))
      }
      // OpenCode loads a folder at the first request for it.
      await listed()
      if (runs) await vi.waitFor(() => expect(existsSync(mark)).toBe(true), { timeout: 20_000 })
      // Long enough for the plugin to have run in the other case.
      else await new Promise((wait) => setTimeout(wait, 5000))
      expect([await listed(), existsSync(mark)]).toEqual([runs, runs])
    } finally {
      await server.close()
    }
  })
})
