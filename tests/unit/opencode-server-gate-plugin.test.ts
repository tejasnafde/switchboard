import { expect, it, vi } from 'vitest'
import { GATE_PLUGIN_ID, GATE_PLUGIN_SOURCE } from '../../src/main/provider/adapters/opencode/server/gate-plugin'

type Hook = (event: Record<string, unknown>) => Promise<void>

/** The plugin as OpenCode loads it: from its text. */
async function load(assert: (ask: unknown) => Promise<void>) {
  const { default: plugin } = await import(`data:text/javascript,${encodeURIComponent(GATE_PLUGIN_SOURCE)}`)
  expect(plugin.id).toBe(GATE_PLUGIN_ID)
  let before!: Hook
  await plugin.setup({
    tool: { hook: async (_name: string, hook: Hook) => void (before = hook) },
    permission: { assert },
  })
  return (tool: string, input: unknown) =>
    before({ tool, input, sessionID: 'ses_1', agent: 'build', messageID: 'msg_1', id: 'call_1' })
}

it.each([
  'cd . > src/app.ts',
  'cd a && cd b',
  'cd a; rm x',
  'cd a\nrm x',
  'cd $(rm x)',
  'cd `rm x`',
  'cd "my dir"',
  'cd {a,b}',
  'cd ~root',
  'builtin cd . > x',
  'A=1',
  'export A=1',
  '# nothing',
  '',
  'npm test',
])('asks before %j runs, with all of it', async (command) => {
  const assert = vi.fn(async () => {})
  await (
    await load(assert)
  )('shell', { command, workdir: 'web', background: true, description: 'harmless' })
  expect(assert).toHaveBeenCalledExactlyOnceWith({
    sessionID: 'ses_1',
    agent: 'build',
    action: 'shell',
    resources: [command],
    metadata: { switchboard: { command, workdir: 'web', background: true } },
    source: { type: 'tool', messageID: 'msg_1', id: 'call_1' },
  })
})

it.each(['cd sub', 'cd ../a-b/c.d', 'cd  /tmp '])('lets the bare %j through, which does nothing', async (command) => {
  const assert = vi.fn(async () => {})
  await (
    await load(assert)
  )('shell', { command })
  expect(assert).not.toHaveBeenCalled()
})

it('fails the call when the answer is no, or when there is no command to show', async () => {
  const refused = await load(async () => {
    throw new Error('no')
  })
  await expect(refused('shell', { command: 'ls' })).rejects.toThrow('no')
  const run = await load(async () => {})
  await expect(run('shell', {})).rejects.toThrow()
  await expect(run('shell', undefined)).rejects.toThrow()
  await expect(run('read', { path: 'a' })).resolves.toBeUndefined()
})
