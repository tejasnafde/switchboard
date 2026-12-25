/**
 * A turn whose account is signed out: the login check stops it, the message
 * waits in the adapter, and it is sent once, after the sign-in.
 */
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const h = vi.hoisted(() => ({ bin: '', got: [] as string[] }))

vi.mock('@anthropic-ai/claude-agent-sdk', () => ({
  query: vi.fn((args: { prompt: AsyncIterable<{ message: { content: unknown } }> }) => ({
    async *[Symbol.asyncIterator]() {
      for await (const m of args.prompt) {
        const c = m.message.content
        h.got.push(typeof c === 'string' ? c : (c as Array<{ text: string }>).map((b) => b.text).join('|'))
        yield { type: 'result', subtype: 'success', is_error: false, result: 'ok' }
      }
    },
    interrupt: vi.fn(),
    setPermissionMode: vi.fn(),
    getContextUsage: vi.fn(async () => ({})),
    close: vi.fn(),
  })),
}))

vi.mock('../../src/main/provider/managed-bin', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/main/provider/managed-bin')>()),
  createExecutableCache: () => {
    const get = () => ({ path: h.bin, identity: 'test' })
    return { refresh: get, current: get }
  },
}))

import { ClaudeAdapter } from '../../src/main/provider/adapters/claude-adapter'
import { buildHandoffPreamble } from '../../src/shared/handoff'
import { withSenderLine } from '../../src/shared/sender-line'
import type { RuntimeEvent } from '../../src/shared/provider-events'

let dir: string
let adapter: ClaudeAdapter
let events: RuntimeEvent[]

/** A CLI that answers `auth status` as the real one does: JSON, and exit 1 when signed out. */
function setLogin(loggedIn: boolean): void {
  writeFileSync(h.bin, `#!/bin/sh\necho '{"loggedIn":${loggedIn}}'\nexit ${loggedIn ? 0 : 1}\n`)
  chmodSync(h.bin, 0o755)
}
const count = (type: RuntimeEvent['type']) => events.filter((e) => e.type === type).length

async function start(resolvedEnv: Record<string, string> = {}): Promise<void> {
  await adapter.startSession(
    {
      threadId: 't1',
      provider: 'claude',
      cwd: tmpdir(),
      runtimeMode: 'sandbox',
      resolvedEnv,
      resolvedOauthDir: dir,
      // The registry passes it on every start; only an unresumable session reads it.
      portableHistory: async () => null,
    },
    (e) => events.push(e),
  )
}

// The fake CLI is a shell script.
describe.skipIf(process.platform === 'win32')('a turn on a signed-out Claude account', () => {
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'sb-claude-out-'))
    h.bin = join(dir, 'claude')
    h.got = []
    events = []
    adapter = new ClaudeAdapter()
    for (const key of ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'CLAUDE_CODE_OAUTH_TOKEN']) vi.stubEnv(key, '')
  })
  afterEach(async () => {
    await adapter.stopSession('t1')
    rmSync(dir, { recursive: true, force: true })
    vi.unstubAllEnvs()
  })

  async function refusedTurn(): Promise<void> {
    setLogin(false)
    await start()
    await adapter.sendTurn('t1', 'whats next?', 'sandbox')
    await vi.waitFor(() => expect(count('turn.completed')).toBe(1))
    expect(events.find((e) => e.type === 'error')).toMatchObject({ signedOut: true })
    expect(h.got).toEqual([])
  }

  it('keeps the message and sends it once after the sign-in, as a counted turn', async () => {
    await refusedTurn()
    setLogin(true)
    expect(await adapter.resumeQueuedTurns('t1')).toBe(true)
    expect(events.some((e) => e.type === 'status' && e.newTurn === true)).toBe(true)
    await vi.waitFor(() => expect(count('turn.completed')).toBe(2))
    expect(h.got).toEqual(['whats next?'])
    expect(await adapter.resumeQueuedTurns('t1')).toBe(false)
  })

  it('stays kept when the account is still signed out', async () => {
    await refusedTurn()
    expect(await adapter.resumeQueuedTurns('t1')).toBe(true)
    await vi.waitFor(() => expect(count('turn.completed')).toBe(2))
    setLogin(true)
    await adapter.resumeQueuedTurns('t1')
    await vi.waitFor(() => expect(h.got).toEqual(['whats next?']))
  })

  it('goes with the next message in one turn', async () => {
    await refusedTurn()
    setLogin(true)
    await adapter.sendTurn('t1', '?', 'sandbox')
    await vi.waitFor(() => expect(count('turn.completed')).toBe(2))
    expect(h.got).toEqual(['whats next?|?'])
  })

  it('is still kept after a slash command, and goes with the next message', async () => {
    await refusedTurn()
    setLogin(true)
    await adapter.sendTurn('t1', '/context', 'sandbox')
    await vi.waitFor(() => expect(count('turn.completed')).toBe(2))
    await adapter.sendTurn('t1', 'go on', 'sandbox')
    await vi.waitFor(() => expect(count('turn.completed')).toBe(3))
    expect(h.got).toEqual(['/context', 'whats next?|go on'])
  })

  it('is kept with a slash command the signed-out account refused too', async () => {
    await refusedTurn()
    await adapter.sendTurn('t1', '/context', 'sandbox')
    await vi.waitFor(() => expect(count('turn.completed')).toBe(2))
    setLogin(true)
    await adapter.resumeQueuedTurns('t1')
    await vi.waitFor(() => expect(h.got).toEqual(['whats next?', '/context']))
  })

  it('goes with the next message after a switch to another account', async () => {
    await refusedTurn()
    await adapter.stopSession('t1')
    setLogin(true)
    await start()
    await adapter.sendTurn('t1', 'go on', 'sandbox')
    await vi.waitFor(() => expect(h.got).toEqual(['whats next?|go on']))
  })

  it('is not sent again when another agent answered it meanwhile', async () => {
    await refusedTurn()
    await adapter.stopSession('t1')
    setLogin(true)
    await start()
    const preamble = buildHandoffPreamble([
      { id: 'u1', role: 'user', content: 'whats next?', timestamp: 1 },
      { id: 'a1', role: 'assistant', content: 'the tests', timestamp: 2 },
    ] as never)
    expect(preamble).toBeTruthy()
    // As the registry sends it: a sender line, then the handoff.
    const turn = withSenderLine(`${preamble}\n\ngo on`, '<switchboard-sender>From: desktop app.</switchboard-sender>')
    await adapter.sendTurn('t1', turn, 'sandbox')
    await vi.waitFor(() => expect(h.got).toEqual([turn]))
  })

  it('is forgotten once another agent answered, whatever the next turn looks like', async () => {
    await refusedTurn()
    await adapter.stopSession('t1')
    adapter.forgetKeptMessages('t1')
    setLogin(true)
    await start()
    expect(await adapter.resumeQueuedTurns('t1')).toBe(false)
    await adapter.sendTurn('t1', 'a peer message', 'sandbox')
    await vi.waitFor(() => expect(h.got).toEqual(['a peer message']))
  })

  it('does not paste a refused slash command into the next message', async () => {
    await refusedTurn()
    await adapter.sendTurn('t1', '/context', 'sandbox')
    await vi.waitFor(() => expect(count('turn.completed')).toBe(2))
    setLogin(true)
    await adapter.sendTurn('t1', 'go on', 'sandbox')
    await vi.waitFor(() => expect(h.got).toEqual(['whats next?|go on']))
  })

  it('does not check the stored login of an account with its own key', async () => {
    setLogin(false)
    await start({ ANTHROPIC_API_KEY: 'k' })
    await adapter.sendTurn('t1', 'hi', 'sandbox')
    await vi.waitFor(() => expect(h.got).toEqual(['hi']))
  })
})
