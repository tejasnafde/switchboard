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
  default: vi.fn((bin: string, args: string[]) => {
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
}))

function fakeAgent(state: FakeAgentState): AgentApp {
  return (
    agent()
      .onRequest(methods.agent.initialize, () => {
        state.calls.push('initialize')
        if (state.hangOnInitialize) return new Promise<never>(() => {})
        return { protocolVersion: 1, agentCapabilities: state.agentCapabilities }
      })
      .onRequest(methods.agent.session.new, ({ params }) => {
        state.calls.push('newSession')
        state.mcpServers = params.mcpServers
        state.sessionRequests.push(params as NewSessionRequest & Record<string, unknown>)
        if (state.authRequired) throw RequestError.authRequired()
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
        return { configOptions: [] }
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
        state.permission = await client.request(methods.client.session.requestPermission, {
          sessionId: params.sessionId,
          toolCall: { toolCallId: 't1', title: 'write_file', kind: 'edit' },
          options: [
            { optionId: 'yes', name: 'Allow', kind: 'allow_once' },
            { optionId: 'no', name: 'Reject', kind: 'reject_once' },
          ],
        })
        return { stopReason: 'end_turn' }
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
