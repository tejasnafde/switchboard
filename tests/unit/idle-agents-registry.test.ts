/**
 * Stopping an idle chat's agent against the real registry: the chat stays
 * live and unchanged, and its next message starts the agent again and goes
 * out exactly once, also when it arrives while the agent stops or starts.
 */
import { tmpdir } from 'node:os'
import { describe, expect, it, vi } from 'vitest'
import './helpers/registry-session-mocks'

vi.mock('../../src/main/db/provider-instances', () => ({
  resolveProviderInstance: (agentType: string, id?: string) => ({
    id: id ?? `${agentType}-default`,
    agentType,
    displayName: id ?? `${agentType}-default`,
    enabled: true,
    env: {},
    oauthDir: null,
  }),
  getProviderInstanceFull: () => null,
  listOauthDirsForAgent: () => [],
}))
vi.mock('../../src/main/provider/remote-gate', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/main/provider/remote-gate')>()),
  remoteProviderLoginPrompt: () => null,
}))

const settings = vi.hoisted(() => new Map<string, string>())
vi.mock('../../src/main/db/database', () => ({
  recordThreadSession: () => {},
  recordConversationSegment: () => {},
  updateConversationSessionId: () => {},
  saveMessageIfAbsent: () => true,
  getConversationById: (id: string) => ({ id }),
  getConversationTitle: (id: string) => `Chat ${id}`,
  resolveRootThreadId: (id: string) => id,
  threadFamilyIds: (id: string) => [id],
  getConversationRuntimeMode: () => null,
  setConversationRuntimeMode: () => {},
  getConversationModel: () => null,
  getConversationReasoningEffort: () => null,
  getConversationAgentType: () => null,
  getConversationProviderInstanceId: () => null,
  getSetting: (key: string) => settings.get(key) ?? null,
  getConversationExecutionRoot: () => null,
  commitConversationExecutionRoot: () => {},
  commitConversationProviderSwitch: () => {},
  isConversationArchived: () => false,
  openChildParentId: () => null,
  listHubChildrenInPhase: () => [],
  getDb: () => ({}),
}))

import { ProviderRegistry } from '../../src/main/provider/provider-registry'
import { TurnNotAcceptedError, type AtomicUserTurnContext } from '../../src/main/provider/durable-turn-acceptance'
import { ProviderChannels } from '../../src/shared/ipc-channels'
import { stripSenderLine } from '../../src/shared/sender-line'
import type { BackendHost } from '../../src/main/backend/host'
import type { ProviderAdapter, ProviderSession, SessionStartOpts } from '../../src/main/provider/types'
import type { RuntimeEvent, RuntimeMode, UserTurnSubmissionV1 } from '../../src/shared/provider-events'

class FakeHost implements BackendHost {
  private readonly handlers = new Map<string, (...args: unknown[]) => unknown>()
  events: RuntimeEvent[] = []
  handle(channel: string, fn: (...args: unknown[]) => unknown): void {
    this.handlers.set(channel, fn)
  }
  on(): void {}
  emit(channel: string, payload?: unknown): void {
    if (channel === ProviderChannels.EVENT) this.events.push(payload as RuntimeEvent)
  }
  async invoke<T>(channel: string, ...args: unknown[]): Promise<T> {
    return (await this.handlers.get(channel)!(...args)) as T
  }
}

class Adapter implements ProviderAdapter {
  readonly provider = 'claude' as const
  live = new Map<string, { session: ProviderSession; emit: (e: RuntimeEvent) => void }>()
  starts: SessionStartOpts[] = []
  stops: string[] = []
  sent: string[] = []
  holds: string[] | null = []
  /** Set to hold a stop or a start open. */
  stopGate: Promise<void> = Promise.resolve()
  startGate: Promise<void> = Promise.resolve()
  failStart = false

  async startSession(opts: SessionStartOpts, emit: (e: RuntimeEvent) => void): Promise<ProviderSession> {
    this.starts.push(opts)
    await this.startGate
    if (this.failStart) throw new Error('claude did not start')
    const session: ProviderSession = {
      threadId: opts.threadId,
      provider: 'claude',
      status: 'idle',
      runtimeMode: opts.runtimeMode ?? 'sandbox',
      model: opts.model,
      reasoningEffort: opts.reasoningEffort,
      sessionId: opts.resumeSessionId,
      cwd: opts.cwd,
      createdAt: 0,
    }
    this.live.set(opts.threadId, { session, emit })
    emit({ type: 'status', threadId: opts.threadId, status: 'idle' })
    return session
  }
  async sendTurn(threadId: string, message: string): Promise<void> {
    const s = this.live.get(threadId)
    if (!s) throw new Error(`Session ${threadId} not found`)
    this.sent.push(stripSenderLine(message))
    s.emit({ type: 'status', threadId, status: 'running' })
  }
  async stopSession(threadId: string): Promise<void> {
    const s = this.live.get(threadId)
    if (!s) return
    this.live.delete(threadId)
    this.stops.push(threadId)
    await this.stopGate
    s.emit({ type: 'status', threadId, status: 'stopped' })
    s.emit({ type: 'error', threadId, message: 'exited with code 143' })
  }
  async setModel(threadId: string, model: string): Promise<void> {
    const s = this.live.get(threadId)
    if (s) s.session.model = model
  }
  async setRuntimeMode(threadId: string, mode: RuntimeMode): Promise<void> {
    const s = this.live.get(threadId)
    if (s) s.session.runtimeMode = mode
  }
  async setReasoningEffort(): Promise<void> {}
  async listSkills(threadId: string) {
    return this.live.has(threadId) ? [{ name: 'commit', source: 'claude-code' as const }] : []
  }
  async idleHolds(): Promise<string[] | null> {
    return this.holds
  }
  async respondToRequest(): Promise<void> {}
  async interruptTurn(): Promise<void> {}
  async isAvailable(): Promise<boolean> {
    return true
  }
}

const submission = {
  async submit(input: UserTurnSubmissionV1, context: AtomicUserTurnContext) {
    try {
      await context.prepare()
      await context.dispatch(context.finalize ? await context.finalize(input) : input)
    } catch (error) {
      if (error instanceof TurnNotAcceptedError)
        return {
          status: 'rejected' as const,
          accepted: false as const,
          duplicate: false,
          state: 'rejected' as const,
          error: error.message,
        }
      throw error
    }
    return {
      status: 'accepted' as const,
      accepted: true as const,
      duplicate: false,
      state: 'completed' as const,
      acceptedAt: 1,
    }
  },
}

async function setup() {
  settings.clear()
  const host = new FakeHost()
  const adapter = new Adapter()
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const registry = new ProviderRegistry(host, new Map([['claude', adapter]]), undefined, submission as any)
  registry.registerIpcHandlers()
  const start = (threadId: string) =>
    host.invoke<ProviderSession>(ProviderChannels.START_SESSION, {
      threadId,
      provider: 'claude',
      cwd: tmpdir(),
      model: 'opus',
      runtimeMode: 'auto',
      reasoningEffort: 'high',
      instanceId: 'acct-2',
    })
  const endTurn = (threadId: string) => {
    const { emit } = adapter.live.get(threadId)!
    emit({ type: 'turn.completed', threadId })
    emit({ type: 'status', threadId, status: 'idle' })
  }
  const send = (threadId: string, text: string) =>
    host.invoke<{ status: string; error?: string }>(ProviderChannels.SUBMIT_USER_TURN, {
      version: 1,
      threadId,
      origin: `o-${text}`,
      providerText: text,
    })
  for (const id of ['t1', 't2']) {
    await start(id)
    adapter.live.get(id)!.emit({ type: 'session', threadId: id, sessionId: `sess-${id}` })
    await send(id, `first ${id}`)
    endTurn(id)
  }
  const park = () => registry['parkSession']('t1', [])
  const gate = () => {
    let open!: () => void
    return { wait: new Promise<void>((r) => (open = r)), open: () => open() }
  }
  adapter.sent.length = 0
  adapter.starts.length = 0
  host.events.length = 0
  return { host, adapter, registry, start, endTurn, send, park, gate }
}

const tick = () => new Promise((r) => setTimeout(r, 5))

describe('a chat whose idle agent was stopped', () => {
  it('looks as before: still live and idle, no event for any client, links and skills kept', async () => {
    const { host, adapter, registry, park } = await setup()
    await host.invoke(ProviderChannels.LINK_PEER, { threadId: 't1', peerThreadId: 't2' })
    host.events.length = 0
    await registry['idleAgentHost']().agentHolds('t1')
    await park()
    expect(adapter.stops).toEqual(['t1'])
    expect(host.events).toEqual([])
    const sessions = await host.invoke<ProviderSession[]>(ProviderChannels.LIST_SESSIONS)
    expect(sessions.find((s) => s.threadId === 't1')).toMatchObject({ status: 'idle', sessionId: 'sess-t1' })
    expect(registry['peerLinks'].isLinked('t1', 't2')).toBe(true)
    expect(await host.invoke(ProviderChannels.LIST_SKILLS, 't1')).toMatchObject([{ name: 'commit' }])
  })

  it('does not start an agent when a client opens the chat', async () => {
    const { adapter, start, park } = await setup()
    await park()
    expect(await start('t1')).toMatchObject({ status: 'idle' })
    expect(adapter.starts).toEqual([])
  })

  it('starts again for the next message, as it was, and sends it once', async () => {
    const { host, adapter, send, park } = await setup()
    await park()
    expect(await send('t1', 'hello')).toMatchObject({ status: 'accepted' })
    expect(adapter.starts).toHaveLength(1)
    expect(adapter.starts[0]).toMatchObject({
      resumeSessionId: 'sess-t1',
      model: 'opus',
      runtimeMode: 'auto',
      reasoningEffort: 'high',
      instanceId: 'acct-2',
    })
    expect(adapter.sent).toEqual(['hello'])
    expect(host.events.filter((e) => e.type === 'status').map((e) => e.status)).toEqual(['running'])
  })

  it('keeps a model, mode and effort chosen while no agent ran', async () => {
    const { host, adapter, send, park } = await setup()
    await park()
    await host.invoke(ProviderChannels.SET_MODEL, 't1', 'haiku')
    await host.invoke(ProviderChannels.SET_RUNTIME_MODE, 't1', 'plan')
    await host.invoke(ProviderChannels.SET_REASONING_EFFORT, 't1', 'low')
    await send('t1', 'hello')
    expect(adapter.starts[0]).toMatchObject({ model: 'haiku', runtimeMode: 'plan', reasoningEffort: 'low' })
  })

  it('sends messages that arrive during the stop and the start once each, in order, to one agent', async () => {
    const { adapter, park, send, gate } = await setup()
    const stop = gate()
    const start = gate()
    adapter.stopGate = stop.wait
    adapter.startGate = start.wait
    const parked = park()
    const first = send('t1', 'during stop')
    await tick()
    expect(adapter.starts).toHaveLength(0)
    stop.open()
    await parked
    await tick()
    expect(adapter.starts).toHaveLength(1)
    const second = send('t1', 'during start')
    await tick()
    expect(adapter.sent).toEqual([])
    start.open()
    await Promise.all([first, second])
    expect(adapter.sent).toEqual(['during stop', 'during start'])
    expect(adapter.starts).toHaveLength(1)
  })

  it('starts again for a message from another chat and for a turn Switchboard sends', async () => {
    const { adapter, registry, park, endTurn } = await setup()
    await park()
    await registry.deliverPeerMessage({
      fromThreadId: 't2',
      targetThreadId: 't1',
      text: 'from a peer',
      initiator: 'user',
    })
    expect(adapter.sent).toHaveLength(1)
    endTurn('t1')
    await park()
    expect(await registry['sendApprovalResultTurn']('t1', '/compact', 'r1', false)).toBe(true)
    expect(adapter.sent[1]).toBe('/compact')
    expect(adapter.starts).toHaveLength(2)
  })

  it('refuses the message when the agent cannot start, and tries again with the next one', async () => {
    const { adapter, park, send } = await setup()
    await park()
    adapter.failStart = true
    const refused = await send('t1', 'one')
    expect(refused.status).toBe('rejected')
    expect(JSON.stringify(refused)).toContain('claude did not start')
    adapter.failStart = false
    expect(await send('t1', 'two')).toMatchObject({ status: 'accepted' })
    expect(adapter.sent).toEqual(['two'])
  })

  it('closes for good on the user Stop session, also while it starts', async () => {
    const { host, adapter, registry, park, send, gate } = await setup()
    await park()
    await host.invoke(ProviderChannels.STOP_SESSION, 't1')
    expect(registry['sessionAdapters'].has('t1')).toBe(false)
    expect(registry['parkedSessions'].size).toBe(0)
    expect(await send('t1', 'late')).toMatchObject({ status: 'rejected' })
    await registry['parkSession']('t2', [])
    const start = gate()
    adapter.startGate = start.wait
    const sending = send('t2', 'x')
    await tick()
    const stopping = host.invoke(ProviderChannels.STOP_SESSION, 't2')
    start.open()
    await Promise.all([sending, stopping])
    expect(adapter.live.has('t2')).toBe(false)
    expect(registry['sessionAdapters'].has('t2')).toBe(false)
  })

  it('drops the message when the user presses Stop while the agent starts', async () => {
    const { host, adapter, park, send, gate } = await setup()
    const stop = gate()
    adapter.stopGate = stop.wait
    const parked = park()
    const sending = send('t1', 'never mind')
    await tick()
    await host.invoke(ProviderChannels.INTERRUPT, 't1')
    stop.open()
    await parked
    expect(await sending).toMatchObject({ status: 'rejected' })
    expect(adapter.sent).toEqual([])
  })
})

describe('what the registry holds a chat for', () => {
  it('holds nothing for an idle chat that ran a turn, and holds one that never did', async () => {
    const { registry, start } = await setup()
    expect(registry['idleHold']('t1')).toBeNull()
    await start('t3')
    expect(registry['idleHold']('t3')).toBe('no_resume')
  })

  it('holds for a running turn, a queued message, a card, a compaction, a move and a subagent', async () => {
    const { adapter, registry, send, endTurn } = await setup()
    const emit = (e: RuntimeEvent) => adapter.live.get('t1')!.emit(e)
    const hold = () => registry['idleHold']('t1')
    await send('t1', 'go')
    expect(hold()).toBe('not_idle')
    endTurn('t1')
    expect(hold()).toBeNull()
    emit({ type: 'question.asked', threadId: 't1', requestId: 'q1', questions: [] })
    expect(hold()).toBe('card')
    emit({ type: 'question.answered', threadId: 't1', requestId: 'q1', answers: [] })
    expect(hold()).toBeNull()
    registry['compactingThreads'].add('t1')
    expect(hold()).toBe('compacting')
    registry['compactingThreads'].delete('t1')
    registry['switchingSessions'].add('t1')
    expect(hold()).toBe('moving')
    registry['switchingSessions'].delete('t1')
    emit({ type: 'tool.started', threadId: 't1', toolId: 'a1', toolName: 'Agent', input: {} })
    emit({ type: 'tool.completed', threadId: 't1', toolId: 'a1', output: 'Async agent launched successfully.' })
    endTurn('t1')
    expect(hold()).toBe('subagent')
  })

  it('starts the idle time again when a background task changes', async () => {
    const { adapter, registry } = await setup()
    const restart = vi.spyOn(registry.idleReaper, 'restartClock')
    adapter.live.get('t1')!.emit({ type: 'subagent.tasks', threadId: 't1', tasks: [] })
    expect(restart).toHaveBeenCalledWith('t1')
  })

  it('reads the minutes from the setting on every pass', async () => {
    const { registry, park } = await setup()
    const chats = () => registry['idleAgentHost']().chats()
    expect(chats()).toContainEqual({ threadId: 't1', minutes: 30 })
    settings.set('agents.idleStopMinutes', '5')
    expect(chats()).toContainEqual({ threadId: 't1', minutes: 5 })
    settings.set('agents.idleStopMinutes', 'off')
    expect(chats()).toContainEqual({ threadId: 't1', minutes: null })
    await park()
    expect(chats().map((c) => c.threadId)).toEqual(['t2'])
  })
})
