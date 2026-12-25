/**
 * The generic ACP adapter against a fake agent that speaks the real protocol:
 * the SDK's agent app on the far end of in-memory stdio, so every
 * request and notification crosses the same ndjson framing a real CLI uses.
 * No agent CLI is run.
 */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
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
  type NewSessionRequest,
  type NewSessionResponse,
  type RequestPermissionResponse,
} from '@agentclientprotocol/sdk'
import type { RuntimeEvent } from '../../src/main/provider/types'

interface FakeAgentState {
  spawns: Array<{ bin: string; args: string[] }>
  calls: string[]
  newSession: Omit<NewSessionResponse, 'sessionId'>
  authRequired: boolean
  permission: RequestPermissionResponse | null
  mcpServers: unknown[]
  /** Every `session/new` and `session/resume` request, as the agent received it. */
  sessionRequests: Array<Record<string, unknown>>
  /** What `initialize` advertises. */
  agentCapabilities: AgentCapabilities
  /** Set: `session/new` and `session/resume` refuse a request carrying a system prompt. */
  refuseSystemPrompt?: boolean
  /** True: `initialize` never resolves, simulating a non-ACP first-run prompt. */
  hangOnInitialize: boolean
  /** The most recently spawned fake child, so a test can assert it was killed. */
  lastChild: (EventEmitter & { kill: ReturnType<typeof vi.fn> }) | null
  /** Set: `prompt` fails with this JSON-RPC error. */
  promptError?: { code: number; message: string }
  /** Running session cost sent in a usage_update before each prompt answers, oldest first. */
  runningCosts?: number[]
  /** The `initialize` request, as the agent received it. */
  initializeParams?: unknown
  /** What `initialize` lists as auth methods. */
  authMethods?: Array<{ id: string; name: string }>
  /** Set: `session/new` fails with this JSON-RPC error. */
  newSessionError?: { code: number; message: string }
  /** Replaces the permission request a prompt sends. */
  permissionRequest?: { toolCall: { toolCallId: string; title?: string }; options: Array<Record<string, string>> }
  /** Set: a `tool_call` update the prompt sends before its permission request. */
  toolCallUpdate?: Record<string, unknown>
}

const fake = vi.hoisted(() => ({
  state: null as FakeAgentState | null,
  resumeSegment: null as { provider_session_id: string; provider_instance_id: string | null } | null,
}))

vi.mock('../../src/main/db/database', () => ({
  resolveResumeSegment: () => fake.resumeSegment,
}))

vi.mock('../../src/main/provider/adapters/acp/agent-env', () => ({
  findAgentBinary: (name: string) => `/fake/bin/${name}`,
  buildAgentEnv: (overlay: Record<string, string>) => ({ ...overlay }),
}))

// The adapter spawns through `cross-spawn`, not `child_process` directly
// (Windows needs it to launch a global agent CLI's `.cmd` shim through a
// shell - see acp-adapter-windows-spawn.test.ts), so that is the module to
// mock here; cross-spawn's own `require('child_process')` is a real,
// unmocked call on this platform and would otherwise try to spawn
// `/fake/bin/<agent>` for real.
vi.mock('cross-spawn', () => ({
  default: Object.assign(
    vi.fn((bin: string, args: string[]) => {
      const state = fake.state!
      state.spawns.push({ bin, args })
      const toAgent = new PassThrough()
      const toClient = new PassThrough()
      const child = new EventEmitter() as EventEmitter & Record<string, unknown>
      child.stdin = toAgent
      child.stdout = toClient
      child.stderr = new EventEmitter()
      child.pid = 4242
      child.kill = vi.fn()
      state.lastChild = child as EventEmitter & { kill: ReturnType<typeof vi.fn> }
      const stream = ndJsonStream(
        Writable.toWeb(toClient) as WritableStream<Uint8Array>,
        Readable.toWeb(toAgent) as ReadableStream<Uint8Array>,
      )
      fakeAgent(state).connect(stream)
      return child
    }),
    {
      // crossLaunch reads it on win32 (the agy version probe); pass the command through as on POSIX.
      _parse: (command: string, args: string[], options: object) => ({ command, args, options }),
    },
  ),
}))

function fakeAgent(state: FakeAgentState): AgentApp {
  return (
    agent()
      .onRequest(methods.agent.initialize, ({ params }) => {
        state.calls.push('initialize')
        state.initializeParams = params
        if (state.hangOnInitialize) return new Promise<never>(() => {})
        return { protocolVersion: 1, agentCapabilities: state.agentCapabilities, authMethods: state.authMethods }
      })
      .onRequest(methods.agent.authenticate, ({ params }) => {
        state.calls.push(`authenticate:${params.methodId}`)
        return {}
      })
      .onRequest(methods.agent.session.new, ({ params }) => {
        state.calls.push('newSession')
        state.mcpServers = params.mcpServers
        state.sessionRequests.push(params as NewSessionRequest & Record<string, unknown>)
        if (state.authRequired) throw RequestError.authRequired()
        if (state.newSessionError) throw new RequestError(state.newSessionError.code, state.newSessionError.message)
        if (state.refuseSystemPrompt && params.systemPrompt) throw RequestError.invalidParams()
        return { sessionId: 'sess-1', ...state.newSession }
      })
      .onRequest(methods.agent.session.resume, ({ params }) => {
        state.calls.push(`resume:${params.sessionId}`)
        state.sessionRequests.push(params as Record<string, unknown>)
        if (state.refuseSystemPrompt && params.systemPrompt) throw RequestError.invalidParams()
        return {}
      })
      .onRequest(methods.agent.session.setMode, ({ params }) => {
        state.calls.push(`mode:${params.modeId}`)
        return {}
      })
      .onRequest(methods.agent.session.setConfigOption, ({ params }) => {
        state.calls.push(`config:${params.configId}=${String(params.value)}`)
        return { configOptions: state.newSession.configOptions ?? [] }
      })
      .onRequest(methods.agent.session.prompt, async ({ params, client }) => {
        state.calls.push('prompt')
        if (state.promptError) throw new RequestError(state.promptError.code, state.promptError.message)
        await client.notify(methods.client.session.update, {
          sessionId: params.sessionId,
          update: { sessionUpdate: 'agent_message_chunk', messageId: 'm1', content: { type: 'text', text: 'hello' } },
        })
        await client.notify(methods.client.session.update, {
          sessionId: params.sessionId,
          update: {
            sessionUpdate: 'available_commands_update',
            availableCommands: [{ name: 'review', description: 'Review' }],
          },
        })
        if (state.toolCallUpdate) {
          await client.notify(methods.client.session.update, {
            sessionId: params.sessionId,
            update: { sessionUpdate: 'tool_call', ...state.toolCallUpdate } as never,
          })
        }
        state.permission = await client.request(methods.client.session.requestPermission, {
          sessionId: params.sessionId,
          ...((state.permissionRequest as never) ?? {
            toolCall: { toolCallId: 't1', title: 'write_file', kind: 'edit' },
            options: [
              { optionId: 'yes', name: 'Allow', kind: 'allow_once' },
              { optionId: 'no', name: 'Reject', kind: 'reject_once' },
            ],
          }),
        })
        const cost = state.runningCosts?.shift()
        if (cost === undefined) return { stopReason: 'end_turn' }
        await client.notify(methods.client.session.update, {
          sessionId: params.sessionId,
          update: { sessionUpdate: 'usage_update', used: 3, size: 100, cost: { amount: cost, currency: 'USD' } },
        })
        return { stopReason: 'end_turn', usage: { inputTokens: 1, outputTokens: 2, totalTokens: 3 } } as never
      })
      .onNotification(methods.agent.session.cancel, () => {
        state.calls.push('cancel')
      })
      // A method the stable schema does not type, such as `session/set_model`.
      .onRequest(
        'session/set_model',
        (p) => p as { modelId?: unknown },
        ({ method, params }) => {
          state.calls.push(`${method}:${String(params.modelId)}`)
          return {}
        },
      )
  )
}

async function startGemini(events: RuntimeEvent[], extra: Record<string, unknown> = {}) {
  const { AcpAdapter } = await import('../../src/main/provider/adapters/acp/acp-adapter')
  const { genericAcpLaunchConfig } = await import('../../src/main/provider/adapters/acp/agents')
  const adapter = new AcpAdapter(genericAcpLaunchConfig('gemini'))
  await adapter.startSession(
    {
      threadId: 'chat-1',
      provider: 'gemini',
      cwd: '/tmp/project',
      runtimeMode: 'sandbox',
      ...extra,
    },
    (event) => events.push(event),
  )
  return adapter
}

beforeEach(() => {
  fake.resumeSegment = null
  fake.state = {
    spawns: [],
    calls: [],
    newSession: {
      modes: {
        currentModeId: 'default',
        availableModes: [
          { id: 'default', name: 'Default' },
          { id: 'plan', name: 'Plan' },
          { id: 'yolo', name: 'YOLO' },
        ],
      },
      configOptions: [
        {
          id: 'model',
          name: 'Model',
          category: 'model',
          type: 'select',
          currentValue: 'gemini-pro',
          options: [
            { value: 'gemini-pro', name: 'Gemini Pro' },
            { value: 'gemini-flash', name: 'Gemini Flash' },
          ],
        },
      ],
    },
    authRequired: false,
    permission: null,
    mcpServers: [],
    sessionRequests: [],
    agentCapabilities: {},
    hangOnInitialize: false,
    lastChild: null,
  }
})

describe('generic ACP adapter over the protocol', () => {
  it('starts the agent with its launch command and reads its modes and models', async () => {
    const events: RuntimeEvent[] = []
    const adapter = await startGemini(events)
    expect(fake.state!.spawns).toEqual([{ bin: '/fake/bin/gemini', args: ['--acp'] }])
    expect(fake.state!.calls).toEqual(['initialize', 'newSession'])
    expect(events).toContainEqual({ type: 'session', threadId: 'chat-1', sessionId: 'sess-1' })
    expect(events).toContainEqual({ type: 'status', threadId: 'chat-1', status: 'idle' })
    await expect(adapter.listModels('chat-1')).resolves.toEqual([
      expect.objectContaining({ id: 'gemini-pro', label: 'Gemini Pro' }),
      expect.objectContaining({ id: 'gemini-flash', label: 'Gemini Flash' }),
    ])
  })

  it('hands the first-prompt hook what the user typed, not the history preamble', async () => {
    fake.resumeSegment = { provider_session_id: 'old-sess', provider_instance_id: null }
    const firstPrompts: string[] = []
    const { AcpAdapter } = await import('../../src/main/provider/adapters/acp/acp-adapter')
    const { genericAcpLaunchConfig } = await import('../../src/main/provider/adapters/acp/agents')
    const adapter = new AcpAdapter({
      ...genericAcpLaunchConfig('gemini'),
      onFirstPrompt: async ({ message }) => {
        firstPrompts.push(message)
      },
    })
    await adapter.startSession(
      {
        threadId: 'chat-1',
        provider: 'gemini',
        cwd: '/tmp/project',
        runtimeMode: 'full-access',
        portableHistory: async () => 'EARLIER CONVERSATION',
      },
      () => {},
    )
    await adapter.sendTurn('chat-1', 'fix the bug')
    expect(firstPrompts).toEqual(['fix the bug'])
  })

  it('hands the first-prompt hook the text without the sender line', async () => {
    const firstPrompts: string[] = []
    const { AcpAdapter } = await import('../../src/main/provider/adapters/acp/acp-adapter')
    const { genericAcpLaunchConfig } = await import('../../src/main/provider/adapters/acp/agents')
    const { formatSenderLine, withSenderLine } = await import('../../src/shared/sender-line')
    const adapter = new AcpAdapter({
      ...genericAcpLaunchConfig('gemini'),
      onFirstPrompt: async ({ message }) => {
        firstPrompts.push(message)
      },
    })
    await adapter.startSession(
      { threadId: 'chat-1', provider: 'gemini', cwd: '/tmp/project', runtimeMode: 'full-access' },
      () => {},
    )
    const line = formatSenderLine({ surface: 'desktop', localhostReachesUser: true })
    await adapter.sendTurn('chat-1', withSenderLine('fix the bug', line))
    expect(firstPrompts).toEqual(['fix the bug'])
  })

  it('maps plan onto the advertised plan mode and back to the mode it started in', async () => {
    const adapter = await startGemini([])
    await adapter.setRuntimeMode('chat-1', 'plan')
    await adapter.setRuntimeMode('chat-1', 'full-access')
    // Already in the starting mode: nothing to send.
    await adapter.setRuntimeMode('chat-1', 'sandbox')
    expect(fake.state!.calls.slice(2)).toEqual(['mode:plan', 'mode:default'])
  })

  it('starts in plan when the chat is in plan mode', async () => {
    await startGemini([], { runtimeMode: 'plan' })
    expect(fake.state!.calls).toEqual(['initialize', 'newSession', 'mode:plan'])
  })

  it('leaves the mode alone when the agent advertises no plan mode', async () => {
    fake.state!.newSession = {
      modes: { currentModeId: 'default', availableModes: [{ id: 'default', name: 'Default' }] },
    }
    const adapter = await startGemini([])
    await adapter.setRuntimeMode('chat-1', 'plan')
    expect(fake.state!.calls).toEqual(['initialize', 'newSession'])
  })

  it('sets the model through its config option', async () => {
    const adapter = await startGemini([])
    await adapter.setModel('chat-1', 'gemini-flash')
    expect(fake.state!.calls).toContain('config:model=gemini-flash')
  })

  it('reads the legacy models field and sets the model with session/set_model', async () => {
    // The shape OpenCode 1.x and older agents send; the SDK dropped its type.
    fake.state!.newSession = {
      models: {
        currentModelId: 'gemini-pro',
        availableModels: [
          { modelId: 'gemini-pro', name: 'Gemini Pro' },
          { modelId: 'gemini-flash', name: 'Gemini Flash' },
        ],
      },
    } as FakeAgentState['newSession']
    const adapter = await startGemini([])
    await expect(adapter.listModels('chat-1')).resolves.toEqual([
      expect.objectContaining({ id: 'gemini-pro', label: 'Gemini Pro' }),
      expect.objectContaining({ id: 'gemini-flash', label: 'Gemini Flash' }),
    ])
    await adapter.setModel('chat-1', 'gemini-flash')
    expect(fake.state!.calls).toContain('session/set_model:gemini-flash')
  })

  it('streams a turn, asks for an edit in sandbox mode, and passes the answer back', async () => {
    const events: RuntimeEvent[] = []
    const adapter = await startGemini(events)
    await adapter.sendTurn('chat-1', 'hi')
    await vi.waitFor(() => expect(events.some((e) => e.type === 'request.opened')).toBe(true))
    const opened = events.find((e) => e.type === 'request.opened') as Extract<RuntimeEvent, { type: 'request.opened' }>
    expect(opened.toolName).toBe('write_file')
    await adapter.respondToRequest('chat-1', opened.requestId, 'approve')
    await vi.waitFor(() => expect(events.some((e) => e.type === 'turn.completed')).toBe(true))
    expect(fake.state!.permission).toEqual({ outcome: { outcome: 'selected', optionId: 'yes' } })
    expect(events).toContainEqual(expect.objectContaining({ type: 'content', text: 'hello', streamKind: 'assistant' }))
    await expect(adapter.listSkills('chat-1')).resolves.toEqual([
      { name: 'review', description: 'Review', source: 'gemini' },
    ])
  })

  it("stores each turn's cost as the growth of the session's running cost", async () => {
    const events: RuntimeEvent[] = []
    fake.state!.runningCosts = [0.5, 0.75]
    const adapter = await startGemini(events, { runtimeMode: 'plan' })
    const done = () =>
      events.filter((e) => e.type === 'turn.completed') as Array<Extract<RuntimeEvent, { type: 'turn.completed' }>>
    await adapter.sendTurn('chat-1', 'one')
    await vi.waitFor(() => expect(done()).toHaveLength(1))
    await adapter.sendTurn('chat-1', 'two')
    await vi.waitFor(() => expect(done()).toHaveLength(2))
    expect(done().map((e) => e.turnUsage?.costUsd)).toEqual([0.5, 0.25])
    expect(done()[0].turnUsage).toMatchObject({ inputTokens: 1, outputTokens: 2 })
  })

  it('denies an edit in plan mode without asking', async () => {
    const events: RuntimeEvent[] = []
    const adapter = await startGemini(events, { runtimeMode: 'plan' })
    await adapter.sendTurn('chat-1', 'hi')
    await vi.waitFor(() => expect(events.some((e) => e.type === 'turn.completed')).toBe(true))
    expect(fake.state!.permission).toEqual({ outcome: { outcome: 'selected', optionId: 'no' } })
    expect(events).toContainEqual(
      expect.objectContaining({ type: 'tool.denied', toolName: 'write_file', mode: 'plan' }),
    )
    expect(events.some((e) => e.type === 'request.opened')).toBe(false)
  })

  it('refuses a second plain send while a prompt runs, naming the agent', async () => {
    const adapter = await startGemini([])
    await adapter.sendTurn('chat-1', 'first')
    await expect(adapter.sendTurn('chat-1', 'second')).rejects.toThrow('Gemini CLI is mid-turn')
  })

  it('registers the Switchboard MCP server on session/new', async () => {
    await startGemini([], {
      switchboardMcp: {
        command: '/node',
        args: ['bridge.cjs'],
        env: { SWITCHBOARD_MCP_TOKEN_FILE: '/t' },
        instructions: 'guide',
      },
    })
    expect(fake.state!.mcpServers).toEqual([
      {
        name: 'switchboard',
        command: '/node',
        args: ['bridge.cjs'],
        env: [{ name: 'SWITCHBOARD_MCP_TOKEN_FILE', value: '/t' }],
      },
    ])
  })

  describe('system prompt negotiation', () => {
    const guide = 'Switchboard tools for this chat.'
    const switchboardMcp = { command: '/node', args: ['bridge.cjs'], env: {}, instructions: guide }

    it('sends the guide in append mode when the agent advertises systemPrompt', async () => {
      fake.state!.agentCapabilities = { sessionCapabilities: { systemPrompt: {} } }
      await startGemini([], { switchboardMcp })
      expect(fake.state!.sessionRequests).toHaveLength(1)
      expect(fake.state!.sessionRequests[0].systemPrompt).toEqual({
        mode: 'append',
        content: [{ type: 'text', text: guide }],
      })
    })

    it('stays in append mode when the agent also offers override', async () => {
      fake.state!.agentCapabilities = { sessionCapabilities: { systemPrompt: { mode: { override: {} } } } }
      await startGemini([], { switchboardMcp })
      expect(fake.state!.sessionRequests[0].systemPrompt).toMatchObject({ mode: 'append' })
    })

    it('sends the guide again when it resumes the chat session', async () => {
      fake.state!.agentCapabilities = { sessionCapabilities: { systemPrompt: {}, resume: {} } }
      fake.resumeSegment = { provider_session_id: 'sess-old', provider_instance_id: null }
      await startGemini([], { switchboardMcp })
      expect(fake.state!.calls).toContain('resume:sess-old')
      expect(fake.state!.sessionRequests[0].systemPrompt).toMatchObject({ mode: 'append' })
    })

    it('starts without the guide when the agent refuses it, after a failed resume too', async () => {
      fake.state!.agentCapabilities = { sessionCapabilities: { systemPrompt: {}, resume: {} } }
      fake.state!.refuseSystemPrompt = true
      fake.resumeSegment = { provider_session_id: 'sess-old', provider_instance_id: null }
      const events: RuntimeEvent[] = []
      await startGemini(events, { switchboardMcp })
      expect(fake.state!.calls).toEqual(['initialize', 'resume:sess-old', 'newSession', 'newSession'])
      expect(fake.state!.sessionRequests.map((r) => 'systemPrompt' in r)).toEqual([true, true, false])
      expect(events).toContainEqual({ type: 'session', threadId: 'chat-1', sessionId: 'sess-1' })
    })

    it('sends no system prompt to an agent that does not advertise it', async () => {
      fake.state!.agentCapabilities = { sessionCapabilities: {} }
      await startGemini([], { switchboardMcp })
      expect(Object.keys(fake.state!.sessionRequests[0]).sort()).toEqual(['cwd', 'mcpServers'])
    })

    it('sends no system prompt without the Switchboard MCP server', async () => {
      fake.state!.agentCapabilities = { sessionCapabilities: { systemPrompt: {} } }
      await startGemini([])
      expect(fake.state!.sessionRequests[0]).not.toHaveProperty('systemPrompt')
    })

    it('keeps a v1 agent that advertises nothing on the same session/new request', async () => {
      await startGemini([], { switchboardMcp })
      expect(fake.state!.calls).toEqual(['initialize', 'newSession'])
      expect(fake.state!.sessionRequests[0]).toEqual({
        cwd: '/tmp/project',
        mcpServers: [expect.objectContaining({ name: 'switchboard' })],
      })
    })
  })

  it('names the sign-in step when the agent answers authentication required', async () => {
    fake.state!.authRequired = true
    const events: RuntimeEvent[] = []
    await expect(startGemini(events)).rejects.toThrow(
      /Gemini CLI ACP init failed: .*Authentication required.*Run `gemini` in a terminal once and sign in/,
    )
    expect(events).toContainEqual({ type: 'status', threadId: 'chat-1', status: 'error' })
  })

  it('times out, kills the child and allows a retry when the agent never answers over ACP', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    try {
      const { AcpAdapter, ACP_HANDSHAKE_TIMEOUT_MS } = await import('../../src/main/provider/adapters/acp/acp-adapter')
      const { genericAcpLaunchConfig } = await import('../../src/main/provider/adapters/acp/agents')
      const adapter = new AcpAdapter(genericAcpLaunchConfig('gemini'))
      const startOpts = {
        threadId: 'chat-1',
        provider: 'gemini' as const,
        cwd: '/tmp/project',
        runtimeMode: 'sandbox' as const,
      }

      fake.state!.hangOnInitialize = true
      const events: RuntimeEvent[] = []
      const startPromise = adapter.startSession(startOpts, (event) => events.push(event))
      const assertion = expect(startPromise).rejects.toThrow(
        /Gemini CLI did not answer over ACP within 180s\. Run it once in a terminal to finish any first-run or sign-in step, then try again\./,
      )
      await vi.advanceTimersByTimeAsync(ACP_HANDSHAKE_TIMEOUT_MS)
      await assertion
      expect(fake.state!.lastChild?.kill).toHaveBeenCalledWith('SIGTERM')
      expect(events).toContainEqual({ type: 'status', threadId: 'chat-1', status: 'error' })

      // No cached broken state: the same adapter can retry the same thread.
      fake.state!.hangOnInitialize = false
      const retryEvents: RuntimeEvent[] = []
      await adapter.startSession(startOpts, (event) => retryEvents.push(event))
      expect(retryEvents).toContainEqual({ type: 'status', threadId: 'chat-1', status: 'idle' })
    } finally {
      vi.useRealTimers()
    }
  })
})

/** agy's own question, as a permission request whose options are the answers. */
const AGY_QUESTION = {
  toolCall: { toolCallId: 'interaction_9960062f', title: 'Which result label should be used?' },
  options: [
    { optionId: '1', name: 'Verified', kind: 'allow_once' },
    { optionId: '2', name: 'Needs review', kind: 'allow_once' },
  ],
}

describe('questions sent as permission requests (every ACP agent)', () => {
  it('shows an interaction_ request on the question card in full access, and answers the picked option', async () => {
    fake.state!.permissionRequest = AGY_QUESTION
    const events: RuntimeEvent[] = []
    const adapter = await startGemini(events, { runtimeMode: 'full-access' })
    await adapter.sendTurn('chat-1', 'hi')
    await vi.waitFor(() => expect(events.some((e) => e.type === 'question.asked')).toBe(true))
    const asked = events.find((e) => e.type === 'question.asked') as Extract<RuntimeEvent, { type: 'question.asked' }>
    expect(asked.questions).toEqual([
      expect.objectContaining({
        question: 'Which result label should be used?',
        options: [{ label: 'Verified' }, { label: 'Needs review' }],
        multiSelect: false,
      }),
    ])
    expect(fake.state!.permission).toBeNull()
    expect(events.some((e) => e.type === 'request.opened')).toBe(false)
    await adapter.answerQuestion('chat-1', asked.requestId, [['Needs review']])
    await vi.waitFor(() => expect(events.some((e) => e.type === 'turn.completed')).toBe(true))
    expect(fake.state!.permission).toEqual({ outcome: { outcome: 'selected', optionId: '2' } })
  })

  it('asks in plan mode too, and dismisses the question on a typed answer', async () => {
    fake.state!.permissionRequest = AGY_QUESTION
    const events: RuntimeEvent[] = []
    const adapter = await startGemini(events, { runtimeMode: 'plan' })
    await adapter.sendTurn('chat-1', 'hi')
    await vi.waitFor(() => expect(events.some((e) => e.type === 'question.asked')).toBe(true))
    const asked = events.find((e) => e.type === 'question.asked') as Extract<RuntimeEvent, { type: 'question.asked' }>
    expect(events.some((e) => e.type === 'tool.denied')).toBe(false)
    await adapter.answerQuestion('chat-1', asked.requestId, [['something else']])
    await vi.waitFor(() => expect(fake.state!.permission).toEqual({ outcome: { outcome: 'cancelled' } }))
  })

  it('closes an open question on Stop by cancelling it', async () => {
    fake.state!.permissionRequest = AGY_QUESTION
    const events: RuntimeEvent[] = []
    const adapter = await startGemini(events)
    await adapter.sendTurn('chat-1', 'hi')
    await vi.waitFor(() => expect(events.some((e) => e.type === 'question.asked')).toBe(true))
    await adapter.interruptTurn('chat-1')
    await vi.waitFor(() => expect(fake.state!.permission).toEqual({ outcome: { outcome: 'cancelled' } }))
    expect(events).toContainEqual(expect.objectContaining({ type: 'request.expired', reason: 'Stopped.' }))
  })

  it('denies an answer-like request in plan mode by cancelling, never with an allow option', async () => {
    fake.state!.permissionRequest = {
      toolCall: { toolCallId: 'call-8', title: 'write_file' },
      options: [
        { optionId: 'once', name: 'Allow once', kind: 'allow_once' },
        { optionId: 'always', name: 'Always', kind: 'allow_always' },
      ],
    }
    const events: RuntimeEvent[] = []
    await (await startGemini(events, { runtimeMode: 'plan' })).sendTurn('chat-1', 'hi')
    await vi.waitFor(() => expect(fake.state!.permission).toEqual({ outcome: { outcome: 'cancelled' } }))
  })

  it('never answers alone a request that offers no reject option, even in full access', async () => {
    fake.state!.permissionRequest = {
      toolCall: { toolCallId: 'call-7', title: 'Pick one' },
      options: [
        { optionId: 'a', name: 'First', kind: 'allow_once' },
        { optionId: 'b', name: 'Second', kind: 'allow_once' },
      ],
    }
    const events: RuntimeEvent[] = []
    await (await startGemini(events, { runtimeMode: 'full-access' })).sendTurn('chat-1', 'hi')
    await vi.waitFor(() => expect(events.some((e) => e.type === 'request.opened')).toBe(true))
    expect(fake.state!.permission).toBeNull()
  })

  it('still allows a plain permission request in full access', async () => {
    const events: RuntimeEvent[] = []
    await (await startGemini(events, { runtimeMode: 'full-access' })).sendTurn('chat-1', 'hi')
    await vi.waitFor(() => expect(events.some((e) => e.type === 'turn.completed')).toBe(true))
    expect(fake.state!.permission).toEqual({ outcome: { outcome: 'selected', optionId: 'yes' } })
    expect(events.some((e) => e.type === 'request.opened')).toBe(false)
  })
})

/** A real agy 1.5.23 permission request for a shell command (2026-12-17), trimmed. */
function agyCommandRequest(command: string) {
  return {
    toolCall: {
      toolCallId: 'call_1772',
      kind: 'execute',
      title: command,
      rawInput: { CommandLine: command, WaitMsBeforeAsync: 5000 },
    },
    options: [
      { optionId: 'allow', name: 'Allow', kind: 'allow_once' },
      { optionId: 'deny', name: 'Deny', kind: 'reject_once' },
    ],
  }
}

describe('permission requests by runtime mode (every ACP agent)', () => {
  async function answerIn(runtimeMode: string, request: unknown) {
    fake.state!.permissionRequest = request
    const events: RuntimeEvent[] = []
    await (await startGemini(events, { runtimeMode })).sendTurn('chat-1', 'hi')
    await vi.waitFor(() =>
      expect(events.some((e) => e.type === 'turn.completed' || e.type === 'request.opened')).toBe(true),
    )
    return events
  }

  it('allows any command in auto without a card', async () => {
    const events = await answerIn('auto', agyCommandRequest('rm a.txt'))
    expect(fake.state!.permission).toEqual({ outcome: { outcome: 'selected', optionId: 'allow' } })
    expect(events.some((e) => e.type === 'request.opened')).toBe(false)
  })

  it('allows any command in full access without a card', async () => {
    await answerIn('full-access', agyCommandRequest('rm a.txt'))
    expect(fake.state!.permission).toEqual({ outcome: { outcome: 'selected', optionId: 'allow' } })
  })

  it('shows a card for a command in sandbox', async () => {
    const events = await answerIn('sandbox', agyCommandRequest('ls'))
    expect(events.some((e) => e.type === 'request.opened')).toBe(true)
    expect(fake.state!.permission).toBeNull()
  })

  it('never asks for a file read, even in sandbox, and reads the kind from the earlier tool_call', async () => {
    fake.state!.toolCallUpdate = { toolCallId: 'r1', kind: 'read', title: 'a.txt' }
    await answerIn('sandbox', { toolCall: { toolCallId: 'r1' }, options: agyCommandRequest('ls').options })
    expect(fake.state!.permission).toEqual({ outcome: { outcome: 'selected', optionId: 'allow' } })
  })

  it('allows an edit inside the chat folder in accept-edits, and asks for one outside it', async () => {
    const edit = (p: string) => ({
      toolCall: { toolCallId: 'e1', kind: 'edit', title: 'File b.txt', rawInput: { Path: p, Content: 'hi' } },
      options: agyCommandRequest('ls').options,
    })
    await answerIn('accept-edits', edit('/tmp/project/b.txt'))
    expect(fake.state!.permission).toEqual({ outcome: { outcome: 'selected', optionId: 'allow' } })
    fake.state!.permission = null
    const events = await answerIn('accept-edits', edit('/etc/hosts'))
    expect(events.some((e) => e.type === 'request.opened')).toBe(true)
    expect(fake.state!.permission).toBeNull()
  })

  it('puts the Antigravity security warning on the Reason line', async () => {
    const request = agyCommandRequest('curl https://example.com')
    const events = await answerIn('sandbox', {
      ...request,
      options: [
        ...request.options,
        {
          optionId: 'always',
          name: 'Allow always',
          kind: 'allow_always',
          _meta: {
            'agy.security.warning': { title: 'Network access', message: 'This command can reach the network.' },
          },
        },
      ],
    })
    expect(events.find((e) => e.type === 'request.opened')).toMatchObject({
      reason: 'This command can reach the network.',
    })
  })
})

describe('Antigravity', () => {
  /** What agy 1.5.19 answered on this Mac (2026-12-04), trimmed. */
  const AGY_SESSION = {
    models: {
      currentModelId: 'gemini-4-hydrogen-high',
      availableModels: [
        { modelId: 'gemini-4-hydrogen-high', name: 'Gemini 4 Hydrogen (High)' },
        { modelId: 'gemini-4-hydrogen-low', name: 'Gemini 4 Hydrogen (Low)' },
      ],
    },
    modes: {
      currentModeId: 'default',
      availableModes: [
        { id: 'default', name: 'Default' },
        { id: 'accept-edits', name: 'Accept edits' },
        { id: 'auto', name: 'Auto' },
        { id: 'plan', name: 'Plan' },
      ],
    },
    configOptions: [
      {
        id: 'model',
        name: 'Model',
        category: 'model',
        type: 'select',
        currentValue: 'gemini-4-hydrogen',
        options: [{ value: 'gemini-4-hydrogen', name: 'Gemini 4 Hydrogen' }],
      },
      {
        id: 'thought_level',
        name: 'Thinking Level',
        category: 'thought_level',
        type: 'select',
        currentValue: 'high',
        options: [
          { value: 'low', name: 'Low' },
          { value: 'high', name: 'High' },
          { value: 'xhigh', name: 'Extra' },
        ],
      },
    ],
  } as FakeAgentState['newSession']

  async function startAgy(events: RuntimeEvent[], extra: Record<string, unknown> = {}) {
    const { AcpAdapter } = await import('../../src/main/provider/adapters/acp/acp-adapter')
    const { genericAcpLaunchConfig } = await import('../../src/main/provider/adapters/acp/agents')
    const adapter = new AcpAdapter(genericAcpLaunchConfig('antigravity'))
    await adapter.startSession(
      { threadId: 'chat-1', provider: 'antigravity', cwd: '/tmp/project', runtimeMode: 'full-access', ...extra },
      (event) => events.push(event),
    )
    return adapter
  }

  beforeEach(() => {
    fake.state!.newSession = AGY_SESSION
    fake.state!.authMethods = [
      { id: 'oauth-personal', name: 'Log in with Google' },
      { id: 'gemini-api-key', name: 'Gemini API key' },
    ]
    fake.state!.agentCapabilities = {
      sessionCapabilities: { resume: {} },
      _meta: { antigravity: { systemPrompt: { append: true } } },
    }
  })

  it('names the command on a permission request that leaves out kind, rawInput and title', async () => {
    const command = 'gh api repos/acme/demo | head -n 45'
    fake.state!.toolCallUpdate = {
      toolCallId: 'call-9',
      title: command,
      kind: 'execute',
      status: 'pending',
      rawInput: { command },
    }
    fake.state!.permissionRequest = {
      toolCall: { toolCallId: 'call-9' },
      options: [
        { optionId: 'allow', name: 'Allow', kind: 'allow_once' },
        { optionId: 'deny', name: 'Deny', kind: 'reject_once' },
      ],
    }
    const events: RuntimeEvent[] = []
    await (await startAgy(events, { runtimeMode: 'sandbox' })).sendTurn('chat-1', 'hi')
    await vi.waitFor(() => expect(events.some((e) => e.type === 'request.opened')).toBe(true))
    const opened = events.find((e) => e.type === 'request.opened') as Extract<RuntimeEvent, { type: 'request.opened' }>
    expect(opened.toolName).toBe(command)
    expect(JSON.parse(opened.detail ?? '')).toMatchObject({ command })
  })

  it('names Switchboard, offers file reads only, and uses the stored Google sign-in as is', async () => {
    await startAgy([])
    expect(fake.state!.spawns).toEqual([{ bin: '/fake/bin/agy', args: ['acp'] }])
    expect(fake.state!.initializeParams).toMatchObject({
      clientInfo: { name: 'switchboard' },
      clientCapabilities: { fs: { readTextFile: true, writeTextFile: false } },
    })
    expect(fake.state!.initializeParams).not.toHaveProperty('clientCapabilities.terminal', true)
    expect(fake.state!.calls.slice(0, 2)).toEqual(['initialize', 'newSession'])
  })

  it('authenticates with the key method before the session when the account sets a key', async () => {
    await startAgy([], { resolvedEnv: { GEMINI_API_KEY: 'k' } })
    expect(fake.state!.calls.slice(0, 3)).toEqual(['initialize', 'authenticate:gemini-api-key', 'newSession'])
  })

  it('skips authenticate when the agent does not list the method', async () => {
    fake.state!.authMethods = [{ id: 'oauth-personal', name: 'Log in with Google' }]
    await startAgy([], { resolvedEnv: { GEMINI_API_KEY: 'k' } })
    expect(fake.state!.calls.slice(0, 2)).toEqual(['initialize', 'newSession'])
  })

  it('takes the model and the thinking level from the config options', async () => {
    const events: RuntimeEvent[] = []
    const adapter = await startAgy(events)
    await expect(adapter.listModels('chat-1')).resolves.toEqual([
      expect.objectContaining({ id: 'gemini-4-hydrogen', label: 'Gemini 4 Hydrogen' }),
    ])
    expect(events).toContainEqual({
      type: 'model.variants',
      threadId: 'chat-1',
      modelId: 'gemini-4-hydrogen',
      availableVariants: ['low', 'high', 'xhigh'],
      currentVariant: 'high',
    })
    await adapter.setModel('chat-1', 'gemini-4-hydrogen/xhigh')
    expect(fake.state!.calls).toContain('config:model=gemini-4-hydrogen')
    expect(fake.state!.calls).toContain('config:thought_level=xhigh')
  })

  it("sends the guide through agy's append extension", async () => {
    const switchboardMcp = { command: '/node', args: ['bridge.cjs'], env: {}, instructions: 'GUIDE' }
    await startAgy([], { switchboardMcp })
    expect(fake.state!.sessionRequests[0]._meta).toEqual({ antigravity: { systemPrompt: { append: 'GUIDE' } } })
    expect(fake.state!.sessionRequests[0]).not.toHaveProperty('systemPrompt')
  })

  it('resumes the chat with session/resume', async () => {
    fake.resumeSegment = { provider_session_id: 'old-sess', provider_instance_id: null }
    await startAgy([])
    expect(fake.state!.calls).toContain('resume:old-sess')
    expect(fake.state!.calls).not.toContain('newSession')
  })

  it('tells the user to sign in when agy has no stored sign-in', async () => {
    fake.state!.newSessionError = {
      code: -32603,
      message: 'No browser is available here. Run agy acp --login in a terminal on this machine, then retry.',
    }
    const events: RuntimeEvent[] = []
    await expect(startAgy(events)).rejects.toThrow(/Run `agy` in a terminal and sign in, then try again\./)
    expect(events).toContainEqual(expect.objectContaining({ type: 'error', signedOut: true }))

    // An account on its own key has no login to renew.
    const keyed: RuntimeEvent[] = []
    await expect(startAgy(keyed, { resolvedEnv: { GEMINI_API_KEY: 'test-key' } })).rejects.toThrow()
    expect(keyed).not.toContainEqual(expect.objectContaining({ signedOut: true }))
  })
})

describe('a signed-out agent', () => {
  it('keeps a refused prompt and sends it once on resume, as a counted turn', async () => {
    fake.state!.promptError = { code: -32000, message: 'Authentication required' }
    const events: RuntimeEvent[] = []
    const adapter = await startGemini(events, { runtimeMode: 'full-access' })
    const ends = () => events.filter((e) => e.type === 'turn.completed').length
    await adapter.sendTurn('chat-1', 'hi')
    await vi.waitFor(() => expect(ends()).toBe(1))
    expect(events).toContainEqual(expect.objectContaining({ type: 'error', signedOut: true }))

    fake.state!.promptError = undefined
    expect(await adapter.resumeQueuedTurns('chat-1')).toBe(true)
    expect(events).toContainEqual(expect.objectContaining({ type: 'status', status: 'running', newTurn: true }))
    await vi.waitFor(() => expect(ends()).toBe(2))
    expect(await adapter.resumeQueuedTurns('chat-1')).toBe(false)
  })
})

describe('a retired model', () => {
  const gone = (detail: string) =>
    `Internal error: Gone: ${JSON.stringify({ type: 'about:blank', title: 'Gone', status: 410, detail })}`

  it('ends the turn in plain words instead of the raw 410', async () => {
    fake.state!.promptError = {
      code: -32603,
      message: gone(
        "The model 'z-ai/glm-5.1' has reached its end of life on 2026-07-02T00:00:00Z and is no longer available.",
      ),
    }
    const events: RuntimeEvent[] = []
    const adapter = await startGemini(events)
    await adapter.sendTurn('chat-1', 'hi')
    await vi.waitFor(() => expect(events.some((e) => e.type === 'turn.completed')).toBe(true))
    expect(events.find((e) => e.type === 'error')).toMatchObject({
      message: 'The model z-ai/glm-5.1 is no longer available. Pick another one in the model menu.',
    })
  })

  it('leaves every other error as it is', async () => {
    const { retiredModelText } = await import('../../src/main/provider/adapters/acp/acp-adapter')
    expect(retiredModelText(gone('The file is no longer available.'))).toBeNull()
    expect(retiredModelText(gone('The model moved.'))).toBeNull()
    expect(retiredModelText('{"status":404,"detail":"The model \'x\' is no longer available."}')).toBeNull()
    expect(retiredModelText('-32603: Internal error')).toBeNull()
  })
})

describe('limit classification (tests/fixtures/limit-classification-cases.json)', () => {
  const { cases } = JSON.parse(
    readFileSync(join(__dirname, '../fixtures/limit-classification-cases.json'), 'utf8'),
  ) as {
    cases: Array<{
      name: string
      provider: string
      events: Array<{ error: { code: number; message: string } }>
      expected: { limitClass: string }
    }>
  }

  it.each(cases.filter((c) => c.provider === 'gemini'))('$name', async ({ events: frames, expected }) => {
    fake.state!.promptError = frames[0].error
    const events: RuntimeEvent[] = []
    const adapter = await startGemini(events)
    await adapter.sendTurn('chat-1', 'hi')
    await vi.waitFor(() => expect(events.some((e) => e.type === 'turn.completed')).toBe(true))
    const done = events.find((e) => e.type === 'turn.completed') as Extract<RuntimeEvent, { type: 'turn.completed' }>
    expect(done.limit?.limitClass ?? 'other').toBe(expected.limitClass)
    expect(events).toContainEqual(expect.objectContaining({ type: 'error' }))
  })
})
