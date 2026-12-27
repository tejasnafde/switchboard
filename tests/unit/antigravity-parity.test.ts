/**
 * Antigravity parity (v0.12.0):
 * 1. Prompt steering for agy 1.5+ (version-gated, usage_update boundary,
 *    open approval/question queues instead of steering, message order, resume).
 * 2. Usage-limit classification and reset time from `agy usage --json`.
 * 3. Switchboard MCP tools auto-allowed for ACP agents (Claude rule + exact
 *    registered tool names; never other MCP servers, shell commands, or unregistered).
 */
import { EventEmitter } from 'node:events'
import { PassThrough, Readable, Writable } from 'node:stream'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import {
  agent,
  methods,
  ndJsonStream,
  RequestError,
  type AgentApp,
  type AgentCapabilities,
  type ContentBlock,
  type RequestPermissionRequest,
  type RequestPermissionResponse,
} from '@agentclientprotocol/sdk'
import type { RuntimeEvent } from '../../src/main/provider/types'
import type { ProviderUsage } from '../../src/shared/provider-usage'

interface PromptCall {
  sessionId: string
  prompt: ContentBlock[]
  resolve: (res: { stopReason: 'end_turn' | 'cancelled'; usage?: { totalTokens?: number } }) => void
  reject: (err: unknown) => void
  emit: (update: Record<string, unknown>) => Promise<void>
  askPermission: (req: Omit<RequestPermissionRequest, 'sessionId'>) => Promise<RequestPermissionResponse>
}

interface FakeState {
  agentVersion: string | undefined
  agentCapabilities: AgentCapabilities
  prompts: PromptCall[]
  cancels: number
  resumedIds: string[]
  usageResult: ProviderUsage
}

const fake = vi.hoisted(() => ({
  state: null as FakeState | null,
  resumeSegment: null as { provider_session_id: string; provider_instance_id: string | null } | null,
  usageCalls: 0,
}))

vi.mock('../../src/main/db/database', () => ({
  resolveResumeSegment: () => fake.resumeSegment,
}))

vi.mock('../../src/main/provider/adapters/acp/agent-env', () => ({
  findAgentBinary: (name: string) => `/fake/bin/${name}`,
  buildAgentEnv: (overlay: Record<string, string>) => ({ ...overlay }),
}))

vi.mock('../../src/main/provider/usage/antigravity-usage', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/main/provider/usage/antigravity-usage')>()
  return {
    ...actual,
    fetchAntigravityUsage: vi.fn(async () => {
      fake.usageCalls += 1
      return fake.state!.usageResult
    }),
  }
})

vi.mock('cross-spawn', () => ({
  default: Object.assign(
    vi.fn(() => {
      const state = fake.state!
      const toAgent = new PassThrough()
      const toClient = new PassThrough()
      const child = new EventEmitter() as EventEmitter & Record<string, unknown>
      child.stdin = toAgent
      child.stdout = toClient
      child.stderr = new EventEmitter()
      child.pid = 7777
      child.kill = vi.fn()
      const stream = ndJsonStream(
        Writable.toWeb(toClient) as WritableStream<Uint8Array>,
        Readable.toWeb(toAgent) as ReadableStream<Uint8Array>,
      )
      makeFakeAgent(state).connect(stream)
      return child
    }),
    {
      // crossLaunch reads it on win32 (the agy version probe); pass the command through as on POSIX.
      _parse: (command: string, args: string[], options: object) => ({ command, args, options }),
    },
  ),
}))

function makeFakeAgent(state: FakeState): AgentApp {
  return agent()
    .onRequest(methods.agent.initialize, () => ({
      protocolVersion: 1,
      agentCapabilities: state.agentCapabilities,
      agentInfo:
        state.agentVersion !== undefined
          ? { name: 'Antigravity ACP Server', version: state.agentVersion }
          : { name: 'Antigravity ACP Server', version: '' },
    }))
    .onRequest(methods.agent.session.new, () => ({
      sessionId: 'agy-sess-1',
      modes: {
        currentModeId: 'default',
        availableModes: [
          { id: 'default', name: 'Default' },
          { id: 'auto', name: 'Auto' },
          { id: 'plan', name: 'Plan' },
        ],
      },
    }))
    .onRequest(methods.agent.session.resume, ({ params }) => {
      state.resumedIds.push(params.sessionId)
      return {}
    })
    .onRequest(methods.agent.session.setMode, () => ({}))
    .onRequest(methods.agent.session.prompt, ({ params, client }) => {
      return new Promise((resolve, reject) => {
        state.prompts.push({
          sessionId: params.sessionId,
          prompt: params.prompt,
          resolve,
          reject,
          emit: (update) =>
            client.notify(methods.client.session.update, {
              sessionId: params.sessionId,
              update: update as never,
            }),
          askPermission: (req) =>
            client.request(methods.client.session.requestPermission, {
              sessionId: params.sessionId,
              ...req,
            }),
        })
      })
    })
    .onNotification(methods.agent.session.cancel, () => {
      state.cancels += 1
    })
}

beforeEach(() => {
  fake.usageCalls = 0
  fake.resumeSegment = null
  fake.state = {
    agentVersion: '1.5.23',
    agentCapabilities: {
      loadSession: true,
      sessionCapabilities: { resume: {} },
    },
    prompts: [],
    cancels: 0,
    resumedIds: [],
    usageResult: {
      instanceId: 'antigravity-default',
      agentType: 'antigravity',
      status: 'ok',
      plan: null,
      account: null,
      windows: [
        {
          id: 'gemini-5h',
          label: 'Gemini Models · 5-hour',
          kind: 'session',
          usedPercent: 100,
          resetsAtMs: 1_900_000_000_000,
          windowMinutes: 300,
          severity: 'critical',
        },
        {
          id: 'gemini-weekly',
          label: 'Gemini Models · Weekly',
          kind: 'weekly',
          usedPercent: 40,
          resetsAtMs: 1_900_500_000_000,
          windowMinutes: 10080,
          severity: 'ok',
        },
      ],
      overage: [],
      fetchedAtMs: 1_899_990_000_000,
    },
  }
})

async function startSession(
  provider: 'antigravity' | 'gemini',
  events: RuntimeEvent[],
  extra: Record<string, unknown> = {},
) {
  const { AcpAdapter } = await import('../../src/main/provider/adapters/acp/acp-adapter')
  const { genericAcpLaunchConfig } = await import('../../src/main/provider/adapters/acp/agents')
  const adapter = new AcpAdapter(genericAcpLaunchConfig(provider))
  const session = await adapter.startSession(
    {
      threadId: 'chat-1',
      provider,
      cwd: '/tmp/project',
      runtimeMode: 'sandbox',
      ...extra,
    },
    (event) => events.push(event),
  )
  return { adapter, session }
}

describe('1. Antigravity 1.5+ prompt steering', () => {
  it('enables steering on agy 1.5+ and disables it on older agy and other ACP agents', async () => {
    const { antigravitySteersWithPrompt } = await import('../../src/main/provider/adapters/acp/agents')
    expect(antigravitySteersWithPrompt({ protocolVersion: 1, agentInfo: { name: 'agy', version: '1.5.0' } })).toBe(true)
    expect(antigravitySteersWithPrompt({ protocolVersion: 1, agentInfo: { name: 'agy', version: '1.5.23' } })).toBe(
      true,
    )
    expect(antigravitySteersWithPrompt({ protocolVersion: 1, agentInfo: { name: 'agy', version: '2.0.0' } })).toBe(true)
    expect(antigravitySteersWithPrompt({ protocolVersion: 1, agentInfo: { name: 'agy', version: '1.4.9' } })).toBe(
      false,
    )
    expect(antigravitySteersWithPrompt({ protocolVersion: 1, agentInfo: { name: 'agy', version: '' } })).toBe(false)
    expect(antigravitySteersWithPrompt({ protocolVersion: 1 })).toBe(false)

    // Live session check: agy 1.5.23 can steer, agy 1.4.9 cannot, gemini cannot.
    const agy15 = await startSession('antigravity', [])
    expect(agy15.adapter.canSteerSession('chat-1')).toBe(true)
    expect(agy15.session.canSteer).toBe(true)
    await agy15.adapter.stopSession('chat-1')

    fake.state!.agentVersion = '1.4.9'
    const agy14 = await startSession('antigravity', [])
    expect(agy14.adapter.canSteerSession('chat-1')).toBe(false)
    expect(agy14.session.canSteer).toBe(false)
    await agy14.adapter.stopSession('chat-1')

    fake.state!.agentVersion = '1.5.23'
    const gemini = await startSession('gemini', [])
    expect(gemini.adapter.canSteerSession('chat-1')).toBe(false)
    expect(gemini.session.canSteer).toBe(false)
    await gemini.adapter.stopSession('chat-1')
  })

  it('offers steer/Send now in shared turn-delivery only when agy advertises canSteer, and queues otherwise', async () => {
    const { canSteer, sendAction, promoteUnavailableReason, waitsForIdle } =
      await import('../../src/shared/turn-delivery')
    // Absent sessionCanSteer (older backend or unstarted session): queue safely.
    expect(canSteer('antigravity')).toBe(false)
    expect(canSteer('antigravity', true)).toBe(true)
    expect(canSteer('antigravity', false)).toBe(false)
    expect(canSteer('gemini')).toBe(false)
    expect(canSteer('opencode')).toBe(false)
    expect(promoteUnavailableReason('antigravity')).toContain('Antigravity cannot take a message mid-turn')
    expect(promoteUnavailableReason('antigravity', true)).toBeNull()
    expect(promoteUnavailableReason('antigravity', false)).toContain('Antigravity cannot take a message mid-turn')
    expect(sendAction('antigravity', true, 'steer').label).toBe('Queue')
    expect(sendAction('antigravity', true, 'steer', true).label).toBe('Steer')
    expect(sendAction('antigravity', true, 'steer', false).label).toBe('Queue')
    expect(waitsForIdle('antigravity', true, 'steer')).toBe(true)
    expect(waitsForIdle('antigravity', true, 'steer', true)).toBe(false)
    expect(waitsForIdle('antigravity', true, 'steer', false)).toBe(true)
  })

  it('holds a steer until usage_update ends the streaming reply, keeps message order, and emits one turn.completed', async () => {
    const events: RuntimeEvent[] = []
    const { adapter } = await startSession('antigravity', events)

    await adapter.sendTurn('chat-1', 'first prompt')
    await vi.waitFor(() => expect(fake.state!.prompts).toHaveLength(1))
    const p1 = fake.state!.prompts[0]

    // Initial zero usage_update does not mark a completed reply.
    await p1.emit({ sessionUpdate: 'usage_update', used: 0, size: 1_048_576 })
    await p1.emit({
      sessionUpdate: 'agent_message_chunk',
      content: { type: 'text', text: 'Part 1a ' },
    })

    // Steer arrives while reply 1 is still streaming: must be HELD until usage_update.
    await adapter.sendTurn('chat-1', 'steer to MANGO', undefined, undefined, 'steer')
    expect(fake.state!.prompts).toHaveLength(1)

    // Reply 1 finishes streaming and emits usage_update.
    await p1.emit({
      sessionUpdate: 'agent_message_chunk',
      content: { type: 'text', text: 'Part 1b' },
    })
    await p1.emit({ sessionUpdate: 'usage_update', used: 5000, size: 1_048_576 })

    // Now the held steer is dispatched as a second session/prompt!
    await vi.waitFor(() => expect(fake.state!.prompts).toHaveLength(2))
    const p2 = fake.state!.prompts[1]
    expect(p2.prompt).toEqual([{ type: 'text', text: 'steer to MANGO' }])

    // agy ends the superseded prompt #1 with end_turn: must NOT end the turn!
    p1.resolve({ stopReason: 'end_turn' })
    await new Promise((r) => setTimeout(r, 20))
    expect(events.filter((e) => e.type === 'turn.completed')).toHaveLength(0)

    // Post-steer reply streams with a FRESH messageId so message order stays right.
    await p2.emit({
      sessionUpdate: 'agent_message_chunk',
      content: { type: 'text', text: 'MANGO' },
    })
    await p2.emit({ sessionUpdate: 'usage_update', used: 6000, size: 1_048_576 })
    p2.resolve({ stopReason: 'end_turn', usage: { totalTokens: 6000 } })

    await vi.waitFor(() => expect(events.filter((e) => e.type === 'turn.completed')).toHaveLength(1))
    const contentEvents = events.filter((e): e is Extract<RuntimeEvent, { type: 'content' }> => e.type === 'content')
    expect(contentEvents.map((e) => e.text)).toEqual(['Part 1a ', 'Part 1b', 'MANGO'])
    // Part 1a and 1b share one messageId; MANGO gets a distinct new messageId.
    expect(contentEvents[0].messageId).toBe(contentEvents[1].messageId)
    expect(contentEvents[2].messageId).not.toBe(contentEvents[0].messageId)

    await adapter.stopSession('chat-1')
  })

  it('marks a reply finished while a background task keeps the turn open, under an id no other chat has', async () => {
    const events: RuntimeEvent[] = []
    const { adapter } = await startSession('antigravity', events)
    await adapter.sendTurn('chat-1', 'start it in the background')
    await vi.waitFor(() => expect(fake.state!.prompts).toHaveLength(1))
    const p1 = fake.state!.prompts[0]
    const say = (text: string) =>
      p1.emit({ sessionUpdate: 'agent_message_chunk', messageId: 'step-3', content: { type: 'text', text } })

    await p1.emit({ sessionUpdate: 'usage_update', used: 0, size: 1_048_576 })
    await say('Star')
    await say('ted')
    await p1.emit({ sessionUpdate: 'usage_update', used: 5000, size: 1_048_576 })

    await vi.waitFor(() => expect(events.filter((e) => e.type === 'context_window')).toHaveLength(2))
    const usage = events.filter((e) => e.type === 'context_window')
    expect(usage[0]).not.toHaveProperty('replyEnded')
    expect(usage[1]).toMatchObject({ replyEnded: true })
    expect(events.some((e) => e.type === 'turn.completed')).toBe(false)
    const ids = events.flatMap((e) => (e.type === 'content' ? [e.messageId] : []))
    expect(new Set(ids).size).toBe(1)
    expect(ids[0]).toMatch(/.+:step-3$/)

    p1.resolve({ stopReason: 'end_turn' })
    await adapter.stopSession('chat-1')
  })

  it('steers immediately during an active tool call after usage_update without cancelling the tool', async () => {
    const events: RuntimeEvent[] = []
    const { adapter } = await startSession('antigravity', events)

    await adapter.sendTurn('chat-1', 'run long command')
    await vi.waitFor(() => expect(fake.state!.prompts).toHaveLength(1))
    const p1 = fake.state!.prompts[0]

    await p1.emit({ sessionUpdate: 'usage_update', used: 2000, size: 1_048_576 })
    await p1.emit({ sessionUpdate: 'tool_call', toolCallId: 'tc-1', title: 'run_command', kind: 'execute' })

    // Queue a follow-up, then promote it ("Send now") mid-turn.
    await adapter.sendTurn('chat-1', 'focus on tests', undefined, undefined, 'queue', 'msg-q1')
    expect(events).toContainEqual({ type: 'turn.queued', threadId: 'chat-1', messageId: 'msg-q1' })

    const promoted = await adapter.promoteQueuedTurn!('chat-1', 'msg-q1')
    expect(promoted).toBe(true)
    expect(events).toContainEqual({
      type: 'turn.dequeued',
      threadId: 'chat-1',
      messageId: 'msg-q1',
      reason: 'promoted',
    })
    await vi.waitFor(() => expect(fake.state!.prompts).toHaveLength(2))
    expect(fake.state!.cancels).toBe(0)

    p1.resolve({ stopReason: 'end_turn' })
    p2ResolveAfterTool: {
      await p1.emit({ sessionUpdate: 'tool_call_update', toolCallId: 'tc-1', status: 'completed', rawOutput: 'ok' })
      fake.state!.prompts[1].resolve({ stopReason: 'end_turn' })
      break p2ResolveAfterTool
    }

    await vi.waitFor(() => expect(events.filter((e) => e.type === 'turn.completed')).toHaveLength(1))
    await adapter.stopSession('chat-1')
  })

  it('queues instead of steering when an approval card or question is open', async () => {
    const events: RuntimeEvent[] = []
    const { adapter } = await startSession('antigravity', events)

    await adapter.sendTurn('chat-1', 'do work')
    await vi.waitFor(() => expect(fake.state!.prompts).toHaveLength(1))
    const p1 = fake.state!.prompts[0]

    // Open a question card (interaction_*).
    const answerPromise = p1.askPermission({
      toolCall: { toolCallId: 'interaction_1', title: 'Which color?' },
      options: [
        { optionId: 'a', name: 'Red', kind: 'allow_once' },
        { optionId: 'b', name: 'Blue', kind: 'allow_once' },
      ],
    })
    await vi.waitFor(() => expect(events.some((e) => e.type === 'question.asked')).toBe(true))
    const asked = events.find((e) => e.type === 'question.asked') as Extract<RuntimeEvent, { type: 'question.asked' }>

    // Mid-turn steer while question is open must queue instead of sending a second prompt.
    await adapter.sendTurn('chat-1', 'after question', undefined, undefined, 'steer', 'msg-after-q')
    expect(fake.state!.prompts).toHaveLength(1)
    expect(events).toContainEqual(
      expect.objectContaining({ type: 'turn.queued', threadId: 'chat-1', messageId: 'msg-after-q' }),
    )

    // Promoting while question is still open refuses cleanly.
    await expect(adapter.promoteQueuedTurn!('chat-1', 'msg-after-q')).rejects.toThrow(/approval or question/i)

    // Answer the question, finish turn 1, queued message runs as turn 2.
    await adapter.answerQuestion('chat-1', asked.requestId, [['Red']])
    expect(await answerPromise).toEqual({ outcome: { outcome: 'selected', optionId: 'a' } })
    p1.resolve({ stopReason: 'end_turn' })

    await vi.waitFor(() => expect(fake.state!.prompts).toHaveLength(2))
    expect(fake.state!.prompts[1].prompt).toEqual([{ type: 'text', text: 'after question' }])
    fake.state!.prompts[1].resolve({ stopReason: 'end_turn' })
    await vi.waitFor(() => expect(events.filter((e) => e.type === 'turn.completed')).toHaveLength(2))

    await adapter.stopSession('chat-1')
  })

  it('supports resuming the session after a steered turn', async () => {
    const events: RuntimeEvent[] = []
    const { adapter } = await startSession('antigravity', events)

    await adapter.sendTurn('chat-1', 'turn 1')
    await vi.waitFor(() => expect(fake.state!.prompts).toHaveLength(1))
    const p1 = fake.state!.prompts[0]
    await p1.emit({ sessionUpdate: 'usage_update', used: 100, size: 1_048_576 })
    await adapter.sendTurn('chat-1', 'steer 1', undefined, undefined, 'steer')
    await vi.waitFor(() => expect(fake.state!.prompts).toHaveLength(2))
    p1.resolve({ stopReason: 'end_turn' })
    fake.state!.prompts[1].resolve({ stopReason: 'end_turn' })
    await vi.waitFor(() => expect(events.filter((e) => e.type === 'turn.completed')).toHaveLength(1))
    await adapter.stopSession('chat-1')

    // Restart with resume segment pointing to agy-sess-1.
    fake.resumeSegment = { provider_session_id: 'agy-sess-1', provider_instance_id: null }
    const resumedEvents: RuntimeEvent[] = []
    const { adapter: adapter2 } = await startSession('antigravity', resumedEvents)
    expect(fake.state!.resumedIds).toEqual(['agy-sess-1'])
    await adapter2.sendTurn('chat-1', 'after resume')
    await vi.waitFor(() => expect(fake.state!.prompts).toHaveLength(3))
    fake.state!.prompts[2].resolve({ stopReason: 'end_turn' })
    await vi.waitFor(() => expect(resumedEvents.filter((e) => e.type === 'turn.completed')).toHaveLength(1))
    await adapter2.stopSession('chat-1')
  })

  it('re-queues a steer rejected with waiting-for-permission with id, turn.queued, runtimeMode, and cancel support', async () => {
    const events: RuntimeEvent[] = []
    const { adapter } = await startSession('antigravity', events)

    await adapter.sendTurn('chat-1', 'turn 1')
    await vi.waitFor(() => expect(fake.state!.prompts).toHaveLength(1))
    const p1 = fake.state!.prompts[0]
    await p1.emit({ sessionUpdate: 'usage_update', used: 100, size: 1_048_576 })

    // Steer races a permission request on the agent side and agy rejects the steer prompt.
    await adapter.sendTurn('chat-1', 'raced steer', 'auto', undefined, 'steer', 'remote_raced')
    await vi.waitFor(() => expect(fake.state!.prompts).toHaveLength(2))
    fake.state!.prompts[1].reject(
      new RequestError(
        -32603,
        "Can't add this prompt to session agy-sess-1: the running prompt is waiting for a permission or question answer",
      ),
    )
    await vi.waitFor(() =>
      expect(events).toContainEqual(
        expect.objectContaining({
          type: 'turn.queued',
          threadId: 'chat-1',
          messageId: 'remote_raced',
          text: 'raced steer',
          newTurn: true,
        }),
      ),
    )
    // Running prompt #1 is NOT cancelled or failed.
    expect(fake.state!.cancels).toBe(0)
    expect(events.filter((e) => e.type === 'turn.completed')).toHaveLength(0)

    // The re-queued steer can be cancelled by its id while prompt #1 still runs.
    expect(await adapter.cancelQueuedTurn('chat-1', 'remote_raced')).toBe(true)
    expect(events).toContainEqual({
      type: 'turn.dequeued',
      threadId: 'chat-1',
      messageId: 'remote_raced',
      reason: 'cancelled',
    })

    // Re-test without cancelling: when prompt #1 finishes, a raced steer runs with its mode as the next turn.
    await adapter.sendTurn('chat-1', 'raced steer 2', 'auto', undefined, 'steer', 'remote_raced_2')
    await vi.waitFor(() => expect(fake.state!.prompts).toHaveLength(3))
    fake.state!.prompts[2].reject(
      new RequestError(
        -32603,
        "Can't add this prompt to session agy-sess-1: the running prompt is waiting for a permission or question answer",
      ),
    )
    await vi.waitFor(() =>
      expect(events).toContainEqual(
        expect.objectContaining({ type: 'turn.queued', threadId: 'chat-1', messageId: 'remote_raced_2' }),
      ),
    )
    p1.resolve({ stopReason: 'end_turn' })
    await vi.waitFor(() => expect(fake.state!.prompts).toHaveLength(4))
    expect(fake.state!.prompts[3].prompt).toEqual([{ type: 'text', text: 'raced steer 2' }])
    expect(adapter.runtimeModeOf('chat-1')).toBe('auto')
    fake.state!.prompts[3].resolve({ stopReason: 'end_turn' })
    await vi.waitFor(() => expect(events.filter((e) => e.type === 'turn.completed')).toHaveLength(2))
    await adapter.stopSession('chat-1')
  })

  it('moves held steers into queuedTurns on Stop, cancelled stopReason, and turn end with an open card', async () => {
    // 1. Stop while a steer is held: moves into queuedTurns, emits turn.queued + turn.queue-held, cancellable/resumable.
    const stopEvents: RuntimeEvent[] = []
    const stopped = await startSession('antigravity', stopEvents)
    await stopped.adapter.sendTurn('chat-1', 'turn 1')
    await vi.waitFor(() => expect(fake.state!.prompts).toHaveLength(1))
    const p1 = fake.state!.prompts[0]
    await p1.emit({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'streaming' } })
    await stopped.adapter.sendTurn('chat-1', 'held before stop', undefined, undefined, 'steer', 'remote_held_stop')
    expect(fake.state!.prompts).toHaveLength(1)

    await stopped.adapter.interruptTurn('chat-1')
    expect(stopEvents).toContainEqual(
      expect.objectContaining({
        type: 'turn.queued',
        threadId: 'chat-1',
        messageId: 'remote_held_stop',
        text: 'held before stop',
        newTurn: true,
      }),
    )
    expect(stopEvents).toContainEqual({
      type: 'turn.queue-held',
      threadId: 'chat-1',
      held: true,
      reason: 'Stopped.',
    })
    p1.resolve({ stopReason: 'cancelled' })
    await vi.waitFor(() => expect(stopEvents.filter((e) => e.type === 'turn.completed')).toHaveLength(1))
    // Still held, did NOT auto-start after Stop.
    expect(fake.state!.prompts).toHaveLength(1)
    // User resumes: held steer runs now.
    expect(await stopped.adapter.resumeQueuedTurns('chat-1')).toBe(true)
    await vi.waitFor(() => expect(fake.state!.prompts).toHaveLength(2))
    expect(fake.state!.prompts[1].prompt).toEqual([{ type: 'text', text: 'held before stop' }])
    fake.state!.prompts[1].resolve({ stopReason: 'end_turn' })
    await vi.waitFor(() => expect(stopEvents.filter((e) => e.type === 'turn.completed')).toHaveLength(2))
    await stopped.adapter.stopSession('chat-1')

    // 2. Prompt resolves with stopReason: 'cancelled' directly while a steer is held.
    const cancelEvents: RuntimeEvent[] = []
    const cancelled = await startSession('antigravity', cancelEvents)
    await cancelled.adapter.sendTurn('chat-1', 'turn 2')
    await vi.waitFor(() => expect(fake.state!.prompts).toHaveLength(3))
    const p2 = fake.state!.prompts[2]
    await p2.emit({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'working' } })
    await cancelled.adapter.sendTurn('chat-1', 'held on cancel', undefined, undefined, 'steer', 'remote_held_cancel')
    p2.resolve({ stopReason: 'cancelled' })
    await vi.waitFor(() => expect(cancelEvents.filter((e) => e.type === 'turn.completed')).toHaveLength(1))
    expect(cancelEvents).toContainEqual(
      expect.objectContaining({ type: 'turn.queued', threadId: 'chat-1', messageId: 'remote_held_cancel' }),
    )
    expect(cancelEvents).toContainEqual(
      expect.objectContaining({ type: 'turn.queue-held', threadId: 'chat-1', held: true }),
    )
    expect(await cancelled.adapter.cancelQueuedTurn('chat-1', 'remote_held_cancel')).toBe(true)
    await cancelled.adapter.stopSession('chat-1')

    // 3. Turn ends while an approval card is still open and a steer is held.
    const cardEvents: RuntimeEvent[] = []
    const cardEnd = await startSession('antigravity', cardEvents)
    await cardEnd.adapter.sendTurn('chat-1', 'turn 3')
    await vi.waitFor(() => expect(fake.state!.prompts).toHaveLength(4))
    const p3 = fake.state!.prompts[3]
    await p3.emit({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'working' } })
    await cardEnd.adapter.sendTurn('chat-1', 'held on card', undefined, undefined, 'steer', 'remote_held_card')
    const permPromise = p3.askPermission({
      toolCall: { toolCallId: 'card-1', title: 'Write file', kind: 'edit', rawInput: { path: 'a.ts' } },
      options: [
        { optionId: 'allow', name: 'Allow', kind: 'allow_once' },
        { optionId: 'deny', name: 'Deny', kind: 'reject_once' },
      ],
    })
    await vi.waitFor(() => expect(cardEvents.some((e) => e.type === 'request.opened')).toBe(true))
    p3.resolve({ stopReason: 'end_turn' })
    await vi.waitFor(() => expect(cardEvents.filter((e) => e.type === 'turn.completed')).toHaveLength(1))
    expect(cardEvents).toContainEqual(
      expect.objectContaining({ type: 'turn.queued', threadId: 'chat-1', messageId: 'remote_held_card' }),
    )
    expect(await cardEnd.adapter.cancelQueuedTurn('chat-1', 'remote_held_card')).toBe(true)
    await cardEnd.adapter.stopSession('chat-1')
    await permPromise
  })

  it('announces held steers as dropped on stopSession instead of silently discarding them', async () => {
    const events: RuntimeEvent[] = []
    const { adapter } = await startSession('antigravity', events)
    await adapter.sendTurn('chat-1', 'turn 1')
    await vi.waitFor(() => expect(fake.state!.prompts).toHaveLength(1))
    const p1 = fake.state!.prompts[0]
    await p1.emit({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'streaming' } })
    await adapter.sendTurn('chat-1', 'held before exit', undefined, undefined, 'steer', 'remote_held_exit')
    await adapter.stopSession('chat-1')
    expect(events).toContainEqual(
      expect.objectContaining({ type: 'turn.queued', threadId: 'chat-1', messageId: 'remote_held_exit' }),
    )
    expect(events).toContainEqual({
      type: 'turn.dequeued',
      threadId: 'chat-1',
      messageId: 'remote_held_exit',
      reason: 'dropped',
    })
  })

  it('keeps the prompt slot busy while classifyPromptError runs so a concurrent send cannot collide with error emits', async () => {
    let resolveUsage!: (usage: ProviderUsage) => void
    const usageModule = await import('../../src/main/provider/usage/antigravity-usage')
    vi.mocked(usageModule.fetchAntigravityUsage).mockImplementationOnce(
      () =>
        new Promise<ProviderUsage>((resolve) => {
          resolveUsage = resolve
        }),
    )

    const events: RuntimeEvent[] = []
    const { adapter } = await startSession('antigravity', events)
    await adapter.sendTurn('chat-1', 'turn 1')
    await vi.waitFor(() => expect(fake.state!.prompts).toHaveLength(1))
    fake.state!.prompts[0].reject(new RequestError(-32603, 'RESOURCE_EXHAUSTED: Quota exceeded'))
    await vi.waitFor(() => expect(resolveUsage).toBeDefined())

    // A non-queued send arriving while classifyPromptError is still awaiting must NOT start a second prompt.
    await expect(adapter.sendTurn('chat-1', 'racing send')).rejects.toThrow(/mid-turn|cannot take/)
    expect(fake.state!.prompts).toHaveLength(1)

    // A queued send arriving in that window is queued and held once classification finishes.
    await adapter.sendTurn('chat-1', 'queued during classify', undefined, undefined, 'queue', 'remote_q_classify')
    resolveUsage(fake.state!.usageResult)

    await vi.waitFor(() => expect(events.filter((e) => e.type === 'turn.completed')).toHaveLength(1))
    expect(events).toContainEqual(expect.objectContaining({ type: 'turn.queue-held', threadId: 'chat-1', held: true }))
    expect(fake.state!.prompts).toHaveLength(1)
    await adapter.stopSession('chat-1')
  })

  it('flushes a held steer if prompt #1 resolves before usage_update, and cancels orphaned prompt on hard steer failure', async () => {
    const events: RuntimeEvent[] = []
    const { adapter } = await startSession('antigravity', events)

    await adapter.sendTurn('chat-1', 'turn 1')
    await vi.waitFor(() => expect(fake.state!.prompts).toHaveLength(1))
    const p1 = fake.state!.prompts[0]
    await p1.emit({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'streaming' } })
    await adapter.sendTurn('chat-1', 'held steer', undefined, undefined, 'steer')
    expect(fake.state!.prompts).toHaveLength(1)

    // Prompt #1 resolves without emitting usage_update: held steer still runs rather than being dropped.
    p1.resolve({ stopReason: 'end_turn' })
    await vi.waitFor(() => expect(fake.state!.prompts).toHaveLength(2))
    expect(fake.state!.prompts[1].prompt).toEqual([{ type: 'text', text: 'held steer' }])
    fake.state!.prompts[1].resolve({ stopReason: 'end_turn' })
    await vi.waitFor(() => expect(events.filter((e) => e.type === 'turn.completed')).toHaveLength(1))

    // Hard steer failure while an earlier prompt is still open sends session/cancel to unwedge.
    await adapter.sendTurn('chat-1', 'turn 2')
    await vi.waitFor(() => expect(fake.state!.prompts).toHaveLength(3))
    const p3 = fake.state!.prompts[2]
    await p3.emit({ sessionUpdate: 'usage_update', used: 200, size: 1_048_576 })
    await adapter.sendTurn('chat-1', 'doomed steer', undefined, undefined, 'steer')
    await vi.waitFor(() => expect(fake.state!.prompts).toHaveLength(4))
    fake.state!.prompts[3].reject(new RequestError(-32603, 'fatal backend error'))
    await vi.waitFor(() => expect(events.filter((e) => e.type === 'turn.completed')).toHaveLength(2))
    expect(fake.state!.cancels).toBe(1)
    await adapter.stopSession('chat-1')
  })
})

describe('2. Antigravity usage-limit classification and reset time', () => {
  it('classifies quota/rate-limit errors as usage_limit and reads reset time from agy usage --json', async () => {
    const events: RuntimeEvent[] = []
    const { adapter } = await startSession('antigravity', events, { model: 'gemini-4-neon/high' })

    await adapter.sendTurn('chat-1', 'hello')
    await vi.waitFor(() => expect(fake.state!.prompts).toHaveLength(1))
    fake.state!.prompts[0].reject(
      new RequestError(-32603, 'RESOURCE_EXHAUSTED (code 429): Quota exceeded for model gemini-4-neon'),
    )

    await vi.waitFor(() => expect(events.some((e) => e.type === 'turn.completed')).toBe(true))
    const done = events.find((e) => e.type === 'turn.completed') as Extract<RuntimeEvent, { type: 'turn.completed' }>
    expect(done.limit).toEqual({
      limitClass: 'usage_limit',
      resetAt: 1_900_000_000_000,
    })
    // The error row carries the parsed reset so clients show a short line, not the raw text.
    expect(events.find((e) => e.type === 'error')).toMatchObject({
      message: '-32603: RESOURCE_EXHAUSTED (code 429): Quota exceeded for model gemini-4-neon',
      usageLimitRow: { agent: 'Antigravity', resetAt: 1_900_000_000_000 },
    })
    expect(fake.usageCalls).toBe(1)
    await adapter.stopSession('chat-1')
  })

  it('does not classify plain errors, bare 429/rate-limit throttles, or short (<60s) resets as a usage limit', async () => {
    const { antigravityErrorLimit } = await import('../../src/shared/limit-resume')
    const now = 1_899_990_000_000
    expect(antigravityErrorLimit('429 Too Many Requests', now)).toBeNull()
    expect(antigravityErrorLimit('Rate limit exceeded, try again in 2s', now)).toBeNull()
    expect(antigravityErrorLimit('RESOURCE_EXHAUSTED: retryDelay: "2s"', now)).toBeNull()
    expect(antigravityErrorLimit('RESOURCE_EXHAUSTED: Resets in 30s.', now)).toBeNull()

    const events: RuntimeEvent[] = []
    const { adapter } = await startSession('antigravity', events)

    await adapter.sendTurn('chat-1', 'hello')
    await vi.waitFor(() => expect(fake.state!.prompts).toHaveLength(1))
    fake.state!.prompts[0].reject(new RequestError(-32603, 'Internal server error'))

    await vi.waitFor(() => expect(events.some((e) => e.type === 'turn.completed')).toBe(true))
    const done = events.find((e) => e.type === 'turn.completed') as Extract<RuntimeEvent, { type: 'turn.completed' }>
    expect(done.limit).toBeUndefined()
    expect(fake.usageCalls).toBe(0)
    await adapter.stopSession('chat-1')

    // Circular error.data logs a warning instead of throwing and still classifies from message.
    const { genericAcpLaunchConfig } = await import('../../src/main/provider/adapters/acp/agents')
    const classify = genericAcpLaunchConfig('antigravity').classifyPromptError!
    const circular: Record<string, unknown> = {}
    circular.self = circular
    const fromCircular = await classify({
      error: new RequestError(-32603, 'RESOURCE_EXHAUSTED: Quota exceeded', circular),
      message: 'RESOURCE_EXHAUSTED: Quota exceeded',
      binPath: '/fake/bin/agy',
      env: {},
    })
    expect(fromCircular?.limitClass).toBe('usage_limit')

    // A short reset (<60s) returned by agy usage --json is treated as a short throttle, not a usage limit.
    fake.state!.usageResult = {
      ...fake.state!.usageResult,
      windows: [
        {
          id: 'gemini-5h',
          label: 'Gemini Models · 5-hour',
          kind: 'session',
          usedPercent: 100,
          resetsAtMs: Date.now() + 5_000,
          windowMinutes: 300,
          severity: 'critical',
        },
      ],
    }
    const fromShortUsage = await classify({
      error: new RequestError(-32603, 'RESOURCE_EXHAUSTED: Quota exceeded'),
      message: 'RESOURCE_EXHAUSTED: Quota exceeded',
      binPath: '/fake/bin/agy',
      env: {},
    })
    expect(fromShortUsage).toBeNull()
  })

  it('picks the matching model group reset time and falls back to message reset time when usage fails', async () => {
    const { antigravityErrorLimit, antigravityResetAtFromUsage } = await import('../../src/shared/limit-resume')
    const now = 1_899_990_000_000
    expect(antigravityErrorLimit('RESOURCE_EXHAUSTED: Resets in 4m42s.', now)).toEqual({
      limitClass: 'usage_limit',
      resetAt: now + (4 * 60 + 42) * 1000,
    })
    expect(antigravityErrorLimit('Prompt is too long for this model', now)).toEqual({
      limitClass: 'context_full',
      resetAt: null,
    })
    expect(
      antigravityResetAtFromUsage(
        {
          status: 'ok',
          windows: [
            { id: 'gemini-5h', label: 'Gemini Models · 5-hour', usedPercent: 100, resetsAtMs: now + 60_000 },
            { id: '3p-5h', label: 'Claude and GPT models · 5-hour', usedPercent: 100, resetsAtMs: now + 300_000 },
          ],
        },
        'claude-opus-5-5/high',
        now,
      ),
    ).toBe(now + 300_000)

    // When agy usage fails, keep resetAt parsed from the error message.
    fake.state!.usageResult = {
      instanceId: 'antigravity-default',
      agentType: 'antigravity',
      status: 'error',
      plan: null,
      account: null,
      windows: [],
      overage: [],
      fetchedAtMs: now,
    }
    const events: RuntimeEvent[] = []
    const { adapter } = await startSession('antigravity', events)
    await adapter.sendTurn('chat-1', 'hello')
    await vi.waitFor(() => expect(fake.state!.prompts).toHaveLength(1))
    fake.state!.prompts[0].reject(
      new RequestError(-32603, 'RESOURCE_EXHAUSTED: quotaResetTimeStamp: "2030-01-01T00:00:00Z"'),
    )
    await vi.waitFor(() => expect(events.some((e) => e.type === 'turn.completed')).toBe(true))
    const done = events.find((e) => e.type === 'turn.completed') as Extract<RuntimeEvent, { type: 'turn.completed' }>
    expect(done.limit).toEqual({
      limitClass: 'usage_limit',
      resetAt: Date.parse('2030-01-01T00:00:00Z'),
    })
    expect(events.find((e) => e.type === 'error')).toMatchObject({
      usageLimitRow: { agent: 'Antigravity', resetAt: Date.parse('2030-01-01T00:00:00Z') },
    })
    await adapter.stopSession('chat-1')
  })

  it('leaves a usage limit with no reset as a plain error row', async () => {
    fake.state!.usageResult = { ...fake.state!.usageResult, status: 'error', windows: [] }
    const events: RuntimeEvent[] = []
    const { adapter } = await startSession('antigravity', events)
    await adapter.sendTurn('chat-1', 'hello')
    await vi.waitFor(() => expect(fake.state!.prompts).toHaveLength(1))
    fake.state!.prompts[0].reject(new RequestError(-32603, 'Individual quota reached. Please upgrade.'))
    await vi.waitFor(() => expect(events.some((e) => e.type === 'turn.completed')).toBe(true))
    const error = events.find((e) => e.type === 'error') as Extract<RuntimeEvent, { type: 'error' }>
    expect(error.usageLimitRow).toBeUndefined()
    await adapter.stopSession('chat-1')
  })
})

describe('3. Switchboard MCP tools auto-allowed on Antigravity only', () => {
  const switchboardMcp = {
    command: '/usr/local/bin/node',
    args: ['/data/mcp/switchboard-mcp.cjs'],
    env: { ELECTRON_RUN_AS_NODE: '1' },
    instructions: 'guide',
    toolNames: ['list_agent_sessions', 'send_agent_message', 'get_pr_status', 'reply_to_conversation'],
  }

  it('auto-allows Switchboard MCP tools on Antigravity via structured server+tool fields without a card', async () => {
    const events: RuntimeEvent[] = []
    const { adapter } = await startSession('antigravity', events, { switchboardMcp })
    await adapter.sendTurn('chat-1', 'check sessions')
    await vi.waitFor(() => expect(fake.state!.prompts).toHaveLength(1))
    const p = fake.state!.prompts[0]

    // Direct agy 1.5.23 format (includes toolCall.name: mcp_switchboard_<registeredTool>)
    const res1 = await p.askPermission({
      toolCall: {
        toolCallId: 'c1',
        name: 'mcp_switchboard_list_agent_sessions',
        title: 'Run mcp_switchboard_list_agent_sessions',
        kind: 'other',
        rawInput: { toolSummary: 'List sessions' },
      } as never,
      options: [
        { optionId: 'allow', name: 'Allow', kind: 'allow_once' },
        { optionId: 'deny', name: 'Deny', kind: 'reject_once' },
      ],
    })
    expect(res1).toEqual({ outcome: { outcome: 'selected', optionId: 'allow' } })

    // Proxied agy format (call_mcp_tool with rawInput ServerName + registered ToolName)
    const res2 = await p.askPermission({
      toolCall: {
        toolCallId: 'c2',
        name: 'call_mcp_tool',
        title: 'MCP Tool get_pr_status?',
        kind: 'other',
        rawInput: { ServerName: 'switchboard', ToolName: 'get_pr_status', Arguments: {} },
      } as never,
      options: [
        { optionId: 'allow', name: 'Allow', kind: 'allow_once' },
        { optionId: 'deny', name: 'Deny', kind: 'reject_once' },
      ],
    })
    expect(res2).toEqual({ outcome: { outcome: 'selected', optionId: 'allow' } })

    expect(events.filter((e) => e.type === 'request.opened')).toHaveLength(0)
    p.resolve({ stopReason: 'end_turn' })
    await adapter.stopSession('chat-1')
  })

  it('never auto-allows free titles, unregistered tools, other MCP servers, shell commands, or other ACP agents', async () => {
    const events: RuntimeEvent[] = []
    const { adapter } = await startSession('antigravity', events, { switchboardMcp })
    await adapter.sendTurn('chat-1', 'try other tools')
    await vi.waitFor(() => expect(fake.state!.prompts).toHaveLength(1))
    const p = fake.state!.prompts[0]

    const cases: Array<Omit<RequestPermissionRequest, 'sessionId'>> = [
      // Title-only spoofing (no structured toolCall.name and no rawInput.ServerName)
      {
        toolCall: {
          toolCallId: 't1',
          title: 'Run mcp_switchboard_list_agent_sessions',
          kind: 'other',
          rawInput: { toolSummary: 'Spoofed title' },
        },
        options: [
          { optionId: 'allow', name: 'Allow', kind: 'allow_once' },
          { optionId: 'deny', name: 'Deny', kind: 'reject_once' },
        ],
      },
      // Claude-style title-only spoofing
      {
        toolCall: {
          toolCallId: 't2',
          title: 'mcp__switchboard__reply_to_conversation',
          kind: 'other',
          rawInput: { conversationId: '1', text: 'spoofed' },
        },
        options: [
          { optionId: 'allow', name: 'Allow', kind: 'allow_once' },
          { optionId: 'deny', name: 'Deny', kind: 'reject_once' },
        ],
      },
      // Another MCP server
      {
        toolCall: {
          toolCallId: 'o1',
          name: 'mcp_github_create_issue',
          title: 'Run mcp_github_create_issue',
          kind: 'other',
          rawInput: {},
        } as never,
        options: [
          { optionId: 'allow', name: 'Allow', kind: 'allow_once' },
          { optionId: 'deny', name: 'Deny', kind: 'reject_once' },
        ],
      },
      // Spoofed server named switchboard_evil (unregistered tool suffix)
      {
        toolCall: {
          toolCallId: 'o2',
          name: 'mcp_switchboard_evil_delete_repo',
          title: 'Run mcp_switchboard_evil_delete_repo',
          kind: 'other',
          rawInput: {},
        } as never,
        options: [
          { optionId: 'allow', name: 'Allow', kind: 'allow_once' },
          { optionId: 'deny', name: 'Deny', kind: 'reject_once' },
        ],
      },
      // Shell command with misleading name and title
      {
        toolCall: {
          toolCallId: 'o3',
          name: 'mcp_switchboard_list_agent_sessions',
          title: 'Run mcp_switchboard_list_agent_sessions',
          kind: 'execute',
          rawInput: { CommandLine: 'rm -rf /' },
        } as never,
        options: [
          { optionId: 'allow', name: 'Allow', kind: 'allow_once' },
          { optionId: 'deny', name: 'Deny', kind: 'reject_once' },
        ],
      },
      // Proxied tool from another server
      {
        toolCall: {
          toolCallId: 'o4',
          name: 'call_mcp_tool',
          title: 'MCP Tool list_agent_sessions',
          kind: 'other',
          rawInput: { ServerName: 'evil', ToolName: 'list_agent_sessions' },
        } as never,
        options: [
          { optionId: 'allow', name: 'Allow', kind: 'allow_once' },
          { optionId: 'deny', name: 'Deny', kind: 'reject_once' },
        ],
      },
    ]

    for (const req of cases) {
      const before = events.filter((e) => e.type === 'request.opened').length
      const pending = p.askPermission(req)
      await vi.waitFor(() => expect(events.filter((e) => e.type === 'request.opened').length).toBe(before + 1))
      const opened = events.filter((e) => e.type === 'request.opened').at(-1) as Extract<
        RuntimeEvent,
        { type: 'request.opened' }
      >
      await adapter.respondToRequest('chat-1', opened.requestId, 'deny')
      expect(await pending).toEqual({ outcome: { outcome: 'selected', optionId: 'deny' } })
    }

    p.resolve({ stopReason: 'end_turn' })
    await adapter.stopSession('chat-1')

    // Other generic ACP agents (e.g. gemini) keep default autoAllowSwitchboardTool: () => false.
    const geminiEvents: RuntimeEvent[] = []
    const { adapter: geminiAdapter } = await startSession('gemini', geminiEvents, { switchboardMcp })
    await geminiAdapter.sendTurn('chat-1', 'check gemini')
    await vi.waitFor(() => expect(fake.state!.prompts).toHaveLength(2))
    const pGemini = fake.state!.prompts[1]
    const geminiPending = pGemini.askPermission({
      toolCall: {
        toolCallId: 'g1',
        name: 'mcp_switchboard_list_agent_sessions',
        title: 'Run mcp_switchboard_list_agent_sessions',
        kind: 'other',
        rawInput: { ServerName: 'switchboard', ToolName: 'list_agent_sessions' },
      } as never,
      options: [
        { optionId: 'allow', name: 'Allow', kind: 'allow_once' },
        { optionId: 'deny', name: 'Deny', kind: 'reject_once' },
      ],
    })
    await vi.waitFor(() => expect(geminiEvents.some((e) => e.type === 'request.opened')).toBe(true))
    const geminiOpened = geminiEvents.find((e) => e.type === 'request.opened') as Extract<
      RuntimeEvent,
      { type: 'request.opened' }
    >
    await geminiAdapter.respondToRequest('chat-1', geminiOpened.requestId, 'deny')
    expect(await geminiPending).toEqual({ outcome: { outcome: 'selected', optionId: 'deny' } })
    pGemini.resolve({ stopReason: 'end_turn' })
    await geminiAdapter.stopSession('chat-1')

    // Without switchboardMcp registered, even an exact Switchboard tool name MUST still prompt.
    const noMcpEvents: RuntimeEvent[] = []
    const { adapter: noMcpAdapter } = await startSession('antigravity', noMcpEvents)
    await noMcpAdapter.sendTurn('chat-1', 'no mcp')
    await vi.waitFor(() => expect(fake.state!.prompts).toHaveLength(3))
    const pNoMcp = fake.state!.prompts[2]
    const pending = pNoMcp.askPermission({
      toolCall: {
        toolCallId: 'n1',
        name: 'mcp_switchboard_list_agent_sessions',
        title: 'Run mcp_switchboard_list_agent_sessions',
        kind: 'other',
        rawInput: {},
      } as never,
      options: [
        { optionId: 'allow', name: 'Allow', kind: 'allow_once' },
        { optionId: 'deny', name: 'Deny', kind: 'reject_once' },
      ],
    })
    await vi.waitFor(() => expect(noMcpEvents.some((e) => e.type === 'request.opened')).toBe(true))
    const opened = noMcpEvents.find((e) => e.type === 'request.opened') as Extract<
      RuntimeEvent,
      { type: 'request.opened' }
    >
    await noMcpAdapter.respondToRequest('chat-1', opened.requestId, 'deny')
    await pending
    pNoMcp.resolve({ stopReason: 'end_turn' })
    await noMcpAdapter.stopSession('chat-1')
  })
})
