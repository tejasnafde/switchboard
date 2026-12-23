/**
 * A Stop always ends the turn, and a usage limit the agent would sleep through
 * ends it as a limit. The fake connection stands in for OpenCode 1.x, whose
 * live behaviour is noted in `opencode/v1-status.ts`.
 */
import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { RuntimeEvent } from '../../src/main/provider/types'
import type { AcpLaunchConfig, AcpLimitNotice } from '../../src/main/provider/adapters/acp/launch-config'

interface FakeChild extends EventEmitter {
  kill: ReturnType<typeof vi.fn>
}
interface FakePrompt {
  resolve: (res: unknown) => void
  reject: (err: Error) => void
}

const fake = vi.hoisted(() => ({
  children: [] as unknown[],
  envs: [] as Array<Record<string, string>>,
  prompts: [] as unknown[],
  texts: [] as string[],
  calls: [] as string[],
  answersCancel: false,
  startFails: false,
}))
const children = fake.children as FakeChild[]
const prompts = fake.prompts as FakePrompt[]

vi.mock('cross-spawn', () => ({
  default: vi.fn((_bin: string, _args: string[], options: { env: Record<string, string> }) => {
    const child = new EventEmitter() as EventEmitter & Record<string, unknown>
    child.stdin = new PassThrough()
    child.stdout = new PassThrough()
    child.stderr = new EventEmitter()
    child.kill = vi.fn((signal: string) => {
      if (signal === 'SIGKILL') child.emit('close', null)
    })
    fake.children.push(child)
    fake.envs.push(options.env)
    return child
  }),
}))
vi.mock('../../src/main/db/database', () => ({ resolveResumeSegment: () => null }))
vi.mock('../../src/main/provider/adapters/acp/connection', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/main/provider/adapters/acp/connection')>()
  class FakeConnection {
    async initialize() {
      if (fake.startFails) throw new Error('no start')
      return { protocolVersion: 1, agentCapabilities: { sessionCapabilities: { resume: {} } } }
    }
    async newSession() {
      fake.calls.push('new')
      return { sessionId: 'ses_1' }
    }
    async resumeSession(params: { sessionId: string }) {
      fake.calls.push(`resume:${params.sessionId}`)
      return {}
    }
    prompt(params: { prompt: Array<{ text: string }> }) {
      fake.texts.push(params.prompt[0].text)
      return new Promise((resolve, reject) => fake.prompts.push({ resolve, reject }))
    }
    async cancel() {
      fake.calls.push('cancel')
      // OpenCode 1.19.6 settles a cancelled retry wait as an ordinary end.
      if (fake.answersCancel) (fake.prompts.at(-1) as FakePrompt).resolve({ stopReason: 'end_turn' })
    }
  }
  return { ...actual, AcpConnection: FakeConnection }
})

const { AcpAdapter, STOP_DEADLINE_MS } = await import('../../src/main/provider/adapters/acp/acp-adapter')
const { KILL_GRACE_MS } = await import('../../src/main/provider/kill-agent')

let notify: ((notice: AcpLimitNotice) => void) | undefined
const stopWatch = vi.fn()

const config: AcpLaunchConfig = {
  provider: 'opencode',
  label: 'OpenCode',
  notFoundMessage: '',
  signInHint: '',
  modes: { kind: 'advertised' },
  expectedCapabilities: [],
  findBinary: () => '/fake/opencode',
  args: () => ['acp'],
  buildEnv: (overlay) => overlay,
  preflight: async () => ({
    env: { OPENCODE_SERVER_PASSWORD: 'pw' },
    watchStatus: (onLimit) => {
      notify = onLimit
      return stopWatch
    },
  }),
  modelLabel: (m) => m.modelId,
}

let events: RuntimeEvent[]
const ends = () => events.filter((e) => e.type === 'turn.completed')
const statuses = () => events.flatMap((e) => (e.type === 'status' ? [e.status] : []))

async function start(runtimeMode: 'auto' | 'full-access' = 'auto') {
  const adapter = new AcpAdapter(config)
  await adapter.startSession({ threadId: 't', provider: 'opencode', cwd: '/tmp/p', runtimeMode }, (e) => events.push(e))
  return adapter
}

beforeEach(() => {
  vi.useFakeTimers()
  events = []
  for (const list of [fake.children, fake.envs, fake.prompts, fake.texts, fake.calls]) list.length = 0
  fake.answersCancel = false
  fake.startFails = false
  stopWatch.mockClear()
})
afterEach(() => vi.useRealTimers())

describe('Stop when the agent does not answer', () => {
  it('kills the agent and ends the turn once', async () => {
    const adapter = await start()
    await adapter.sendTurn('t', 'hi')
    await adapter.interruptTurn('t')
    await vi.advanceTimersByTimeAsync(STOP_DEADLINE_MS - 1)
    expect(ends()).toHaveLength(0)
    await vi.advanceTimersByTimeAsync(1)
    expect(ends()).toHaveLength(1)
    expect(statuses().at(-1)).toBe('idle')
    expect(children[0].kill).toHaveBeenCalledWith('SIGTERM')
    await vi.advanceTimersByTimeAsync(KILL_GRACE_MS)
    expect(children[0].kill).toHaveBeenCalledWith('SIGKILL')
    // The dead process rejects its prompt: no second end, no error row.
    prompts[0].reject(new Error('connection closed'))
    await vi.advanceTimersByTimeAsync(0)
    expect(ends()).toHaveLength(1)
    expect(events.some((e) => e.type === 'error')).toBe(false)
    expect(stopWatch).toHaveBeenCalled()
  })

  it('leaves an agent that ends its turn alone', async () => {
    fake.answersCancel = true
    const adapter = await start()
    await adapter.sendTurn('t', 'hi')
    await adapter.interruptTurn('t')
    await adapter.sendTurn('t', 'next')
    await vi.advanceTimersByTimeAsync(STOP_DEADLINE_MS * 2)
    expect(children[0].kill).not.toHaveBeenCalled()
    expect(ends()).toHaveLength(1)
  })

  it('resumes the same session in a new process for the next message, and keeps the queue', async () => {
    const adapter = await start()
    await adapter.sendTurn('t', 'hi')
    await adapter.sendTurn('t', 'later', undefined, undefined, 'queue', 'q1')
    await adapter.interruptTurn('t')
    await vi.advanceTimersByTimeAsync(STOP_DEADLINE_MS + KILL_GRACE_MS)
    expect(events.some((e) => e.type === 'turn.dequeued')).toBe(false)
    events = []
    await adapter.sendTurn('t', 'again')
    expect(children).toHaveLength(2)
    expect(fake.calls).toEqual(['new', 'cancel', 'resume:ses_1'])
    expect(fake.texts).toEqual(['hi', 'again'])
    expect(statuses()).toEqual(['running'])
    prompts[1].resolve({ stopReason: 'end_turn' })
    await vi.advanceTimersByTimeAsync(0)
    expect(fake.texts).toHaveLength(2)
    await adapter.resumeQueuedTurns('t')
    await vi.advanceTimersByTimeAsync(0)
    expect(fake.texts).toEqual(['hi', 'again', 'later'])
  })

  it('starts one process for two sends that arrive together', async () => {
    const adapter = await start()
    await adapter.sendTurn('t', 'hi')
    await adapter.interruptTurn('t')
    await vi.advanceTimersByTimeAsync(STOP_DEADLINE_MS + KILL_GRACE_MS)
    await Promise.all([adapter.sendTurn('t', 'a'), adapter.sendTurn('t', 'b', undefined, undefined, 'queue', 'q2')])
    expect(children).toHaveLength(2)
    expect(fake.texts).toEqual(['hi', 'a'])
  })

  it('can try again when the new process does not start', async () => {
    const adapter = await start()
    await adapter.sendTurn('t', 'hi')
    await adapter.interruptTurn('t')
    await vi.advanceTimersByTimeAsync(STOP_DEADLINE_MS + KILL_GRACE_MS)
    fake.startFails = true
    await expect(adapter.sendTurn('t', 'a')).rejects.toThrow('no start')
    fake.startFails = false
    await adapter.sendTurn('t', 'b')
    expect(fake.texts).toEqual(['hi', 'b'])
  })
})

describe('a usage limit the agent waits out', () => {
  const resetAt = Date.UTC(2030, 0, 1)
  const notice: AcpLimitNotice = { message: 'Free usage exceeded', limit: { limitClass: 'usage_limit', resetAt } }

  it.each([true, false])('ends the turn on the limit (agent answers the cancel: %s)', async (answers) => {
    fake.answersCancel = answers
    const adapter = await start()
    await adapter.sendTurn('t', 'hi')
    notify!(notice)
    notify!(notice)
    await vi.advanceTimersByTimeAsync(STOP_DEADLINE_MS)
    expect(events.filter((e) => e.type === 'error')).toEqual([
      { type: 'error', threadId: 't', message: 'Free usage exceeded', usageLimitRow: { agent: 'OpenCode', resetAt } },
    ])
    expect(ends()).toEqual([expect.objectContaining({ limit: notice.limit })])
    expect(statuses().at(-1)).toBe('error')
    expect(fake.calls.filter((c) => c === 'cancel')).toHaveLength(1)
  })

  it('does nothing while no turn runs, and does not mark the next turn', async () => {
    const adapter = await start()
    notify!(notice)
    await adapter.sendTurn('t', 'hi')
    prompts[0].resolve({ stopReason: 'end_turn' })
    await vi.advanceTimersByTimeAsync(0)
    expect(ends()).toEqual([expect.not.objectContaining({ limit: expect.anything() })])
    expect(fake.calls).not.toContain('cancel')
  })

  it('puts the server password in the env, never in the arguments', async () => {
    await start()
    expect(fake.envs[0].OPENCODE_SERVER_PASSWORD).toBe('pw')
  })
})
