/**
 * What the ACP adapter does for an agent like Copilot: resume with
 * `session/load`, hold an option at its safe value, stop an agent that ran a
 * tool without asking, and steer with `_session/steering`.
 */
import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'
import { RequestError } from '@agentclientprotocol/sdk'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { RuntimeEvent } from '../../src/main/provider/types'
import type { AcpLaunchConfig } from '../../src/main/provider/adapters/acp/launch-config'

type Update = Record<string, unknown>
interface Client {
  sessionUpdate(params: { sessionId: string; update: Update }): Promise<void> | void
  requestPermission(params: unknown): Promise<unknown>
}

const fake = vi.hoisted(() => ({
  children: [] as Array<{ kill: unknown }>,
  calls: [] as string[],
  prompts: [] as Array<(result: unknown) => void>,
  client: null as unknown,
  allowAll: 'off',
  refusesPin: false,
  steer: async () => ({ outcome: 'injected' }) as unknown,
  resume: null as string | null,
  replay: [] as Record<string, unknown>[],
}))
const client = () => fake.client as Client
const update = (u: Update) => client().sessionUpdate({ sessionId: 'ses_1', update: u })

vi.mock('cross-spawn', () => ({
  default: vi.fn(() => {
    const child = new EventEmitter() as EventEmitter & Record<string, unknown>
    child.stdin = new PassThrough()
    child.stdout = new PassThrough()
    child.stderr = new EventEmitter()
    child.kill = vi.fn(() => child.emit('close', null))
    fake.children.push(child as never)
    return child
  }),
}))
vi.mock('../../src/main/db/database', () => ({
  resolveResumeSegment: () => (fake.resume ? { provider_session_id: fake.resume, provider_instance_id: null } : null),
}))
vi.mock('../../src/main/provider/adapters/acp/connection', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/main/provider/adapters/acp/connection')>()
  const configOptions = () => [{ id: 'allow_all', type: 'select', currentValue: fake.allowAll, options: [] }]
  class FakeConnection {
    constructor(handlers: unknown) {
      fake.client = handlers
    }
    async initialize() {
      return { protocolVersion: 1, agentCapabilities: { loadSession: true } }
    }
    async newSession() {
      fake.calls.push('new')
      return { sessionId: 'ses_1', configOptions: configOptions() }
    }
    async loadSession(params: { sessionId: string }) {
      fake.calls.push(`load:${params.sessionId}`)
      for (const u of fake.replay) await update(u)
      return { configOptions: configOptions() }
    }
    async setSessionConfigOption(params: { configId: string; value: string }) {
      fake.calls.push(`${params.configId}=${params.value}`)
      if (fake.refusesPin) throw new Error('not allowed')
      return {}
    }
    prompt(params: { prompt: Array<{ text: string }> }) {
      fake.calls.push(`prompt:${params.prompt[0].text}`)
      return new Promise((resolve) => fake.prompts.push(resolve))
    }
    async request(method: string, params: { prompt: Array<{ text: string }> }) {
      fake.calls.push(`${method}:${params.prompt[0].text}`)
      return fake.steer()
    }
    async cancel() {
      fake.calls.push('cancel')
    }
  }
  return { ...actual, AcpConnection: FakeConnection }
})

const { AcpAdapter, STEER_DEADLINE_MS } = await import('../../src/main/provider/adapters/acp/acp-adapter')

const { COPILOT_LAUNCH } = await import('../../src/main/provider/adapters/acp/copilot')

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
  pinnedOptions: { allow_all: 'off' },
  mustAsk: (call) => call.title !== 'harmless',
  hidesCommand: (name) => name === 'yolo',
  refuseMessage: (text) => (text.startsWith('/yolo') ? 'not here' : null),
  steersWithPrompt: () => true,
  steerRequest: true,
  steerMidReply: true,
}

let events: RuntimeEvent[]
const of = <T extends RuntimeEvent['type']>(type: T) =>
  events.filter((e): e is Extract<RuntimeEvent, { type: T }> => e.type === type)
const flush = () => new Promise((r) => setTimeout(r, 0))

async function start(runtimeMode: 'sandbox' | 'auto' = 'auto') {
  const adapter = new AcpAdapter(config)
  await adapter.startSession({ threadId: 't', provider: 'copilot', cwd: '/tmp/p', runtimeMode }, (e) => events.push(e))
  return adapter
}

beforeEach(() => {
  events = []
  Object.assign(fake, { allowAll: 'off', refusesPin: false, resume: null, replay: [] })
  fake.steer = async () => ({ outcome: 'injected' })
  for (const list of [fake.children, fake.calls, fake.prompts]) list.length = 0
})

describe('resume with session/load', () => {
  it('loads the session and shows none of the history it replays', async () => {
    fake.resume = 'ses_old'
    fake.replay = [
      { sessionUpdate: 'agent_message_chunk', messageId: 'm', content: { type: 'text', text: 'old reply' } },
      { sessionUpdate: 'tool_call', toolCallId: 'x', title: 'bash', kind: 'execute', status: 'pending' },
      { sessionUpdate: 'tool_call_update', toolCallId: 'x', status: 'completed' },
      { sessionUpdate: 'available_commands_update', availableCommands: [{ name: 'review' }, { name: 'yolo' }] },
    ]
    const adapter = await start()
    expect(fake.calls).toEqual(['load:ses_old'])
    expect([...of('content'), ...of('tool.started'), ...of('error')]).toEqual([])
    // What the replay says about the session itself still counts.
    expect((await adapter.listSkills('t')).map((s) => s.name)).toEqual(['review'])
  })
})

describe('an option held at its safe value', () => {
  it('sets it back at the start and when it changes', async () => {
    fake.allowAll = 'on'
    await start()
    expect(fake.calls).toEqual(['new', 'allow_all=off'])
    const options = [{ id: 'allow_all', type: 'select', currentValue: 'on', options: [] }]
    await update({ sessionUpdate: 'config_option_update', configOptions: options })
    await flush()
    expect(fake.calls).toEqual(['new', 'allow_all=off', 'allow_all=off'])
  })

  it('does not start an agent that refuses it, and stops a running one', async () => {
    Object.assign(fake, { allowAll: 'on', refusesPin: true })
    await expect(start()).rejects.toThrow('not allowed')
    fake.allowAll = 'off'
    await start()
    const options = [{ id: 'allow_all', type: 'select', currentValue: 'on', options: [] }]
    await update({ sessionUpdate: 'config_option_update', configOptions: options })
    await flush()
    expect(fake.children.at(-1)!.kill).toHaveBeenCalled()
    expect(of('error').at(-1)!.message).toContain('refused to keep asking')
  })
})

describe('a tool that finished without asking', () => {
  const call = (title: string) => ({ toolCallId: 'x', title, kind: 'execute' })

  it('stops the agent and ends the turn once, with the reason', async () => {
    const adapter = await start('sandbox')
    await adapter.sendTurn('t', 'hi')
    await update({ sessionUpdate: 'tool_call', status: 'pending', ...call('rm x') })
    expect(of('error')).toEqual([])
    await update({ sessionUpdate: 'tool_call_update', toolCallId: 'x', status: 'completed' })
    expect(fake.children[0].kill).toHaveBeenCalled()
    expect(of('error').map((e) => e.message)).toEqual([expect.stringContaining('without asking first (rm x)')])
    expect(of('turn.completed')).toHaveLength(1)
    // The next message starts it again on the same session.
    await adapter.sendTurn('t', 'again')
    expect(fake.calls.slice(-2)).toEqual(['load:ses_1', 'prompt:again'])
  })

  it('also when the call arrives already finished', async () => {
    const adapter = await start('sandbox')
    await adapter.sendTurn('t', 'hi')
    await update({ sessionUpdate: 'tool_call', status: 'completed', ...call('rm x') })
    expect(fake.children[0].kill).toHaveBeenCalled()
  })

  it('stops a command at its first output, so one that later fails is caught too', async () => {
    const adapter = await start('sandbox')
    await adapter.sendTurn('t', 'hi')
    await update({ sessionUpdate: 'tool_call', status: 'pending', ...call('make') })
    const output = [{ type: 'content', content: { type: 'text', text: 'building' } }]
    await update({ sessionUpdate: 'tool_call_update', toolCallId: 'x', content: output })
    expect(fake.children[0].kill).toHaveBeenCalled()
  })

  it('leaves one that asked, one that failed and one that need not ask alone', async () => {
    const adapter = await start('auto')
    await adapter.sendTurn('t', 'hi')
    const options = [
      { optionId: 'y', name: 'Yes', kind: 'allow_once' },
      { optionId: 'n', name: 'No', kind: 'reject_once' },
    ]
    await client().requestPermission({ sessionId: 'ses_1', toolCall: call('rm x'), options })
    await update({ sessionUpdate: 'tool_call_update', toolCallId: 'x', status: 'completed' })
    await update({ sessionUpdate: 'tool_call', status: 'failed', ...call('other'), toolCallId: 'y' })
    await update({ sessionUpdate: 'tool_call', status: 'completed', ...call('harmless'), toolCallId: 'z' })
    expect(fake.children[0].kill).not.toHaveBeenCalled()
    expect(of('error')).toEqual([])
  })
})

describe('a refused sign-in', () => {
  const refuse = async (resolvedEnv: Record<string, string>) => {
    const adapter = new AcpAdapter({
      ...config,
      signInHint: 'Run `copilot login`.',
      ownKeyHint: COPILOT_LAUNCH.ownKeyHint,
    })
    const opts = {
      threadId: 't',
      provider: 'copilot' as const,
      cwd: '/tmp/p',
      runtimeMode: 'auto' as const,
      resolvedEnv,
    }
    await adapter.startSession(opts, (e) => events.push(e))
    await adapter.sendTurn('t', 'hi')
    fake.prompts[0](Promise.reject(new RequestError(-32000, 'Authentication required')))
    await flush()
    return of('error').at(-1)!
  }

  it('offers the login, unless the account runs on a token of its own', async () => {
    expect(await refuse({})).toMatchObject({ signedOut: true, message: expect.stringContaining('copilot login') })
    fake.prompts.length = 0
    const refused = await refuse({ COPILOT_GITHUB_TOKEN: 'x' })
    expect(refused).not.toHaveProperty('signedOut')
    expect(refused.message).toContain('Replace or remove it on this account')
    expect(refused.message).not.toContain('copilot login')
  })
})

describe('messages', () => {
  it('refuses a command that changes the permissions', async () => {
    const adapter = await start()
    await expect(adapter.sendTurn('t', '/yolo')).rejects.toThrow('not here')
    expect(fake.calls).toEqual(['new'])
  })

  it('steers into the running turn, which ends once', async () => {
    const adapter = await start()
    await adapter.sendTurn('t', 'one')
    await adapter.sendTurn('t', 'two', undefined, undefined, 'steer')
    await flush()
    expect(fake.calls.slice(1)).toEqual(['prompt:one', '_session/steering:two'])
    fake.prompts[0]({ stopReason: 'end_turn' })
    await flush()
    expect(of('turn.completed')).toHaveLength(1)
    expect(fake.prompts).toHaveLength(1)
  })

  it('runs a steer the turn did not take as the next turn', async () => {
    let answer: (value: unknown) => void = () => {}
    fake.steer = () => new Promise((resolve) => (answer = resolve))
    const adapter = await start()
    await adapter.sendTurn('t', 'one')
    await adapter.sendTurn('t', 'two', undefined, undefined, 'steer')
    fake.prompts[0]({ stopReason: 'end_turn' })
    await flush()
    answer({ outcome: 'promptRequired' })
    await flush()
    expect(of('turn.queued').map((e) => e.text)).toEqual(['two'])
    expect(fake.calls.at(-1)).toBe('prompt:two')
  })

  it('holds a steer that was on its way when Stop was pressed', async () => {
    let answer: (value: unknown) => void = () => {}
    fake.steer = () => new Promise((resolve) => (answer = resolve))
    const adapter = await start()
    await adapter.sendTurn('t', 'one')
    await adapter.sendTurn('t', 'two', undefined, undefined, 'steer')
    await adapter.interruptTurn('t')
    fake.prompts[0]({ stopReason: 'cancelled' })
    await flush()
    answer({ outcome: 'promptRequired' })
    await flush()
    expect(fake.calls).not.toContain('prompt:two')
    expect(of('turn.queue-held').at(-1)).toMatchObject({ held: true })
  })

  describe('while a steer is on its way', () => {
    let answers: Array<(value: unknown) => void>
    const prompts = () => fake.calls.filter((c) => c.startsWith('prompt:')).map((c) => c.slice('prompt:'.length))
    beforeEach(() => {
      answers = []
      fake.steer = () => new Promise((resolve) => answers.push(resolve))
    })
    async function startWithSteer(...steers: string[]) {
      const adapter = await start()
      await adapter.sendTurn('t', 'one')
      for (const text of steers) await adapter.sendTurn('t', text, undefined, undefined, 'steer', `id-${text}`)
      return adapter
    }
    const settle = async (index: number, outcome: string) => {
      answers[index]({ outcome })
      await flush()
    }
    const endTurn = async (index: number) => {
      fake.prompts[index]({ stopReason: 'end_turn' })
      await flush()
    }

    it('does not start the queue, so one handed back runs before a message queued after it', async () => {
      const adapter = await startWithSteer('A')
      await adapter.sendTurn('t', 'B', undefined, undefined, 'queue', 'id-B')
      await endTurn(0)
      expect(prompts()).toEqual(['one'])
      await settle(0, 'promptRequired')
      const sent = prompts().join()
      expect(sent.indexOf('A')).toBeGreaterThan(0)
      // Both can go as one turn; A comes first in it.
      if (sent.includes('B')) expect(sent.indexOf('A')).toBeLessThan(sent.indexOf('B'))
      else expect(of('turn.dequeued').map((e) => e.messageId)).toEqual(['id-A'])
    })

    it('starts the queue once the turn took it after all', async () => {
      const adapter = await startWithSteer('A')
      await adapter.sendTurn('t', 'B', undefined, undefined, 'queue', 'id-B')
      await endTurn(0)
      await settle(0, 'injected')
      expect(prompts()).toEqual(['one', 'B'])
    })

    it('keeps the order of two that come back the other way round', async () => {
      await startWithSteer('A', 'B')
      await endTurn(0)
      await settle(1, 'promptRequired')
      expect(prompts()).toEqual(['one'])
      await settle(0, 'promptRequired')
      expect(of('turn.queued').map((e) => e.text)).toEqual(['A', 'B'])
    })

    it('puts a message sent after the turn behind it', async () => {
      const adapter = await startWithSteer('A')
      await endTurn(0)
      await adapter.sendTurn('t', 'C')
      expect(prompts()).toEqual(['one'])
      await settle(0, 'promptRequired')
      expect(prompts()[1]).toMatch(/^A/)
    })

    it('holds one handed back after the turn failed', async () => {
      await startWithSteer('A')
      fake.prompts[0](Promise.reject(new Error('boom')))
      await flush()
      await settle(0, 'promptRequired')
      expect(prompts()).toEqual(['one'])
      expect(of('turn.queued').map((e) => e.text)).toEqual(['A'])
      expect(of('turn.queue-held').at(-1)).toMatchObject({ held: true, reason: 'boom' })
    })

    it('queues one the agent never settles, and ignores its late answer', async () => {
      vi.useFakeTimers()
      try {
        const adapter = await startWithSteer('A')
        await adapter.sendTurn('t', 'B', undefined, undefined, 'queue', 'id-B')
        fake.prompts[0]({ stopReason: 'end_turn' })
        await vi.advanceTimersByTimeAsync(STEER_DEADLINE_MS - 1)
        expect(prompts()).toEqual(['one'])
        await vi.advanceTimersByTimeAsync(1)
        expect(prompts()[1]).toMatch(/^A/)
        answers[0]({ outcome: 'promptRequired' })
        await vi.advanceTimersByTimeAsync(0)
        expect(of('turn.queued').filter((e) => e.messageId === 'id-A')).toHaveLength(1)
      } finally {
        vi.useRealTimers()
      }
    })

    it('reports it as not sent when the process exits', async () => {
      await startWithSteer('A')
      ;(fake.children[0] as unknown as EventEmitter).emit('close', 1)
      expect(of('turn.dequeued')).toEqual([expect.objectContaining({ messageId: 'id-A', reason: 'dropped' })])
      expect(of('error').at(-1)!.message).toContain('not sent')
    })
  })
})
