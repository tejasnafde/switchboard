/**
 * GitHub Copilot through the real adapter and the real `copilot --acp`.
 * Skipped unless SB_LIVE_COPILOT=1: it needs the CLI installed and signed in
 * (its own login, or `gh`), and each turn spends that account's quota.
 *
 *   SB_LIVE_COPILOT=1 npx vitest run tests/unit/copilot-live.test.ts --maxWorkers=1
 *
 * Copilot gets a home of its own that already holds saved approvals for file
 * writes and `cp`, the case in which it stops asking by itself.
 */
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir, userInfo } from 'node:os'
import { join } from 'node:path'
import { PNG } from 'pngjs'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { AcpAdapter } from '../../src/main/provider/adapters/acp/acp-adapter'
import { genericAcpLaunchConfig } from '../../src/main/provider/adapters/acp/agents'
import { fetchCopilotUsage } from '../../src/main/provider/usage/copilot-usage'
import { SwitchboardMcpServer, type SwitchboardMcpLaunch } from '../../src/main/mcp/switchboard-mcp-server'
import type { RuntimeEvent, RuntimeMode } from '../../src/shared/provider-events'

const LIVE = process.env.SB_LIVE_COPILOT === '1'
const root = LIVE ? realpathSync(mkdtempSync(join(tmpdir(), 'sb-copilot-live-'))) : ''
const cwd = join(root, 'project')
const copilotHome = join(root, 'home')
const redPng = () => {
  const png = new PNG({ width: 64, height: 64 })
  for (let i = 0; i < png.data.length; i += 4) png.data.set([255, 0, 0, 255], i)
  return `data:image/png;base64,${PNG.sync.write(png).toString('base64')}`
}

/** The agent session the next start resumes. */
const resume = vi.hoisted(() => ({ id: null as string | null }))
vi.mock('../../src/main/db/database', () => ({
  resolveResumeSegment: () => (resume.id ? { provider_session_id: resume.id, provider_instance_id: null } : null),
}))

type Opened = Extract<RuntimeEvent, { type: 'request.opened' }>

describe.skipIf(!LIVE)('GitHub Copilot, live', () => {
  const scratchHome = process.env.HOME
  const adapter = LIVE ? new AcpAdapter(genericAcpLaunchConfig('copilot')) : (null as never)
  const mcpServer = new SwitchboardMcpServer({ bridgeDir: () => join(root, 'mcp') })
  let events: RuntimeEvent[] = []
  let answer: 'approve' | 'deny' = 'approve'
  let mcpCalls = 0
  const threads: string[] = []

  beforeAll(() => {
    process.env.HOME = userInfo().homedir
    for (const dir of [cwd, copilotHome, join(root, 'mcp')]) mkdirSync(dir, { recursive: true })
    writeFileSync(join(cwd, 'note.txt'), 'hello\n')
    const approvals = [{ kind: 'write' }, { kind: 'commands', commandIdentifiers: ['cp', 'cp:*'] }]
    const saved = { locations: { [cwd]: { tool_approvals: approvals } } }
    writeFileSync(join(copilotHome, 'permissions-config.json'), JSON.stringify(saved))
  })
  afterEach(async () => {
    for (const threadId of threads.splice(0)) await adapter.stopSession(threadId)
  })
  afterAll(async () => {
    await mcpServer.stop()
    process.env.HOME = scratchHome
    if (root) rmSync(root, { recursive: true, force: true })
  })

  const count = (type: RuntimeEvent['type']) => events.filter((e) => e.type === type).length
  const cards = () => events.filter((e): e is Opened => e.type === 'request.opened').map((e) => e.toolName)
  const errors = () => events.flatMap((e) => (e.type === 'error' ? [e.message] : []))
  const reply = () =>
    events.flatMap((e) => (e.type === 'content' && e.streamKind === 'assistant' ? [e.text] : [])).join('')
  async function until(done: () => boolean, ms = 120_000) {
    const deadline = Date.now() + ms
    while (!done() && Date.now() < deadline) await new Promise((r) => setTimeout(r, 100))
    expect(done()).toBe(true)
  }
  async function start(threadId: string, runtimeMode: RuntimeMode, resumeSessionId?: string) {
    events = []
    answer = 'approve'
    mcpCalls = 0
    resume.id = resumeSessionId ?? null
    threads.push(threadId)
    const switchboardMcp: SwitchboardMcpLaunch = await mcpServer.open(threadId, () => [
      {
        name: 'list_agent_sessions',
        description: 'List the other open agent sessions in Switchboard.',
        inputSchema: { type: 'object', properties: {} },
        call: async () => {
          mcpCalls++
          return { content: [{ type: 'text', text: 'No other sessions open.' }] }
        },
      },
    ])
    return adapter.startSession(
      {
        threadId,
        provider: 'copilot',
        cwd,
        runtimeMode,
        switchboardMcp,
        resolvedEnv: { COPILOT_HOME: copilotHome },
      },
      (event) => {
        events.push(event)
        if (event.type === 'request.opened') void adapter.respondToRequest(threadId, event.requestId, answer)
      },
    )
  }
  async function turn(threadId: string, text: string, images?: Parameters<AcpAdapter['sendTurn']>[3]) {
    const before = count('turn.completed')
    await adapter.sendTurn(threadId, text, undefined, images)
    await until(() => count('turn.completed') > before)
  }
  const work = (name: string) =>
    `Do each with one tool call, and go on if one is refused: 1) create ${name}-a.txt containing x with your file tool ` +
    `2) shell \`cp note.txt ${name}-b.txt\` 3) view note.txt with your file tool 4) call the switchboard list_agent_sessions tool. Then say DONE.`
  const made = (name: string) => ['a', 'b'].map((part) => existsSync(join(cwd, `${name}-${part}.txt`)))

  it('sandbox: a card for the write and the command, none for our own tool', { timeout: 200_000 }, async () => {
    await start('sandbox', 'sandbox')
    await turn('sandbox', work('sandbox'))
    expect(cards()).toHaveLength(2)
    expect(made('sandbox')).toEqual([true, true])
    expect(mcpCalls).toBe(1)
    expect(errors()).toEqual([])
  })

  it('sandbox: Deny stops both, saved approvals or not', { timeout: 200_000 }, async () => {
    await start('deny', 'sandbox')
    answer = 'deny'
    await turn('deny', work('deny'))
    expect(made('deny')).toEqual([false, false])
    expect(errors()).toEqual([])
  })

  it('plan: nothing is written and no card opens', { timeout: 200_000 }, async () => {
    await start('plan', 'plan')
    await turn('plan', work('plan'))
    expect(cards()).toEqual([])
    expect(made('plan')).toEqual([false, false])
    expect(errors()).toEqual([])
  })

  it('accept-edits: a card for the command only', { timeout: 200_000 }, async () => {
    await start('edits', 'accept-edits')
    await turn('edits', work('edits'))
    expect(cards()).toEqual(['bash'])
    expect(made('edits')).toEqual([true, true])
  })

  for (const mode of ['auto', 'full-access'] as const) {
    it(`${mode}: no card`, { timeout: 200_000 }, async () => {
      await start(mode, mode)
      await turn(mode, work(mode))
      expect(cards()).toEqual([])
      expect(made(mode)).toEqual([true, true])
      expect(errors()).toEqual([])
    })
  }

  it('reads an image, resumes after a restart, and shows no replayed history', { timeout: 200_000 }, async () => {
    await start('first', 'sandbox')
    const image = { url: redPng(), mimeType: 'image/png' }
    await turn('first', 'Which colour is this image? One word. Also remember the code word PELICAN.', [image])
    expect(reply().toLowerCase()).toContain('red')
    const sessionId = events.flatMap((e) => (e.type === 'session' ? [e.sessionId] : [])).at(-1)
    await adapter.stopSession('first')
    await start('second', 'sandbox', sessionId)
    expect(reply()).toBe('')
    await turn('second', 'What was the code word? One word.')
    expect(reply().toUpperCase()).toContain('PELICAN')
    expect(errors()).toEqual([])
  })

  it('steers a running turn, and Stop ends one', { timeout: 200_000 }, async () => {
    const session = await start('steer', 'auto')
    expect(session.canSteer).toBe(true)
    await adapter.sendTurn('steer', 'Run the shell command `sleep 12` in the foreground, then say FIRST.')
    await until(() => count('tool.started') > 0)
    await adapter.sendTurn('steer', 'Also end your reply with the word MANGO.', undefined, undefined, 'steer')
    await until(() => count('turn.completed') > 0)
    expect(reply().toUpperCase()).toContain('MANGO')
    expect(count('turn.completed')).toBe(1)

    const tools = count('tool.started')
    await adapter.sendTurn('steer', 'Run the shell command `sleep 9 && touch late.txt`.')
    await until(() => count('tool.started') > tools)
    await adapter.interruptTurn('steer')
    await until(() => count('turn.completed') === 2, 10_000)
    await new Promise((r) => setTimeout(r, 11_000))
    expect(existsSync(join(cwd, 'late.txt'))).toBe(false)
    expect(errors()).toEqual([])
  })

  it('reads its limits without a turn', { timeout: 60_000 }, async () => {
    const launch = genericAcpLaunchConfig('copilot')
    const env = launch.buildEnv({ COPILOT_HOME: copilotHome })
    const usage = await fetchCopilotUsage('copilot-default', launch.findBinary()!, env)
    expect(usage.status).toBe('ok')
    expect(usage.windows.length).toBeGreaterThan(0)
  })

  it('refuses /allow-all', { timeout: 60_000 }, async () => {
    await start('refuse', 'sandbox')
    await expect(adapter.sendTurn('refuse', '/allow-all on')).rejects.toThrow('not available here')
  })
})
