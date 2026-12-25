/**
 * Steers over the real ACP connection: an agent that hangs is killed after
 * Stop, or dies by itself, while a steer request is still open. The message
 * must come back, never disappear with the process.
 */
import { EventEmitter } from 'node:events'
import { createInterface } from 'node:readline'
import { PassThrough } from 'node:stream'
import { beforeEach, expect, it, vi } from 'vitest'
import type { RuntimeEvent } from '../../src/main/provider/types'
import type { AcpLaunchConfig } from '../../src/main/provider/adapters/acp/launch-config'

const agents = vi.hoisted(() => ({ prompts: [] as string[], exits: [] as Array<() => void> }))

/** An agent whose first process is frozen, so only SIGKILL ends it; the next ones answer every prompt. */
vi.mock('cross-spawn', () => ({
  default: vi.fn(() => {
    const hangs = agents.exits.length === 0
    const child = new EventEmitter() as EventEmitter & Record<string, unknown>
    const stdin = new PassThrough()
    const stdout = new PassThrough()
    const exit = () => {
      stdout.end()
      child.emit('close', null)
    }
    Object.assign(child, {
      stdin,
      stdout,
      stderr: new EventEmitter(),
      kill: vi.fn((signal) => signal === 'SIGKILL' && exit()),
    })
    agents.exits.push(exit)
    createInterface({ input: stdin }).on('line', (line) => {
      const { id, method, params } = JSON.parse(line)
      const answer = (result: unknown) => stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id, result })}\n`)
      if (method === 'initialize') answer({ protocolVersion: 1, agentCapabilities: { loadSession: true } })
      else if (method === 'session/new') answer({ sessionId: 'ses_1' })
      else if (method === 'session/load') answer({})
      else if (method === 'session/prompt') {
        agents.prompts.push(params.prompt[0].text)
        if (!hangs) answer({ stopReason: 'end_turn' })
      }
    })
    return child
  }),
}))
vi.mock('../../src/main/db/database', () => ({ resolveResumeSegment: () => null }))

const { AcpAdapter } = await import('../../src/main/provider/adapters/acp/acp-adapter')

const config: AcpLaunchConfig = {
  provider: 'copilot',
  label: 'GitHub Copilot',
  notFoundMessage: '',
  signInHint: '',
  modes: { kind: 'advertised' },
  expectedCapabilities: [],
  findBinary: () => '/fake/copilot',
  args: () => ['--acp'],
  buildEnv: (overlay) => overlay,
  modelLabel: (m) => m.modelId,
  resumeWithLoad: true,
  steersWithPrompt: () => true,
  steerRequest: true,
  steerMidReply: true,
}

let events: RuntimeEvent[]
const of = <T extends RuntimeEvent['type']>(type: T) =>
  events.filter((e): e is Extract<RuntimeEvent, { type: T }> => e.type === type)

async function startWithOpenSteer() {
  const adapter = new AcpAdapter(config)
  const opts = { threadId: 't', provider: 'copilot' as const, cwd: '/tmp/p', runtimeMode: 'auto' as const }
  await adapter.startSession(opts, (e) => events.push(e))
  await adapter.sendTurn('t', 'one')
  await adapter.sendTurn('t', 'steer me', undefined, undefined, 'steer', 'id-steer')
  await vi.waitFor(() => expect(agents.prompts).toEqual(['one']))
  return adapter
}

beforeEach(() => {
  events = []
  agents.prompts.length = 0
  agents.exits.length = 0
})

it('keeps a steer that was open when Stop killed the agent, through the restart', { timeout: 15_000 }, async () => {
  const adapter = await startWithOpenSteer()
  await adapter.interruptTurn('t')
  await vi.waitFor(() => expect(of('turn.completed')).toHaveLength(1), 6_000)
  // At once: the next message restarts the agent before anything else settles.
  await adapter.sendTurn('t', 'two')
  await vi.waitFor(() => expect(of('turn.completed')).toHaveLength(2))
  expect(of('turn.queued').map((e) => e.messageId)).toEqual(['id-steer'])
  expect(of('turn.queue-held').at(-1)).toMatchObject({ held: true })
  expect(agents.prompts).toEqual(['one', 'two'])
  await adapter.resumeQueuedTurns('t')
  await vi.waitFor(() => expect(agents.prompts).toEqual(['one', 'two', 'steer me']))
})

it('says it was not sent when the agent dies by itself', async () => {
  await startWithOpenSteer()
  agents.exits[0]()
  await vi.waitFor(() => expect(of('turn.dequeued')).toHaveLength(1))
  expect(of('turn.dequeued')[0]).toMatchObject({ messageId: 'id-steer', reason: 'dropped' })
  expect(of('turn.queued')).toHaveLength(1)
})
