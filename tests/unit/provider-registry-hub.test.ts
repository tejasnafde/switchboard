import { tmpdir } from 'node:os'
import { afterEach, describe, expect, it, vi } from 'vitest'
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
  getProviderInstanceFull: (id: string) => ({
    id,
    agentType: 'claude-code',
    displayName: id,
    enabled: true,
    env: {},
    oauthDir: null,
  }),
  listOauthDirsForAgent: () => [],
}))

vi.mock('../../src/main/provider/remote-gate', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/main/provider/remote-gate')>()
  return { ...actual, remoteProviderLoginPrompt: () => null }
})

const hubFlag = vi.hoisted(() => ({
  on: true,
  remote: false,
  wakes: [] as Array<Record<string, unknown>>,
  // The newest update per child, which decides whether a settle with no ids takes it.
  lastWakes: new Map<string, { kind: string; summary: string }>(),
}))

vi.mock('../../src/main/db/database', () => ({
  recordThreadSession: () => {},
  recordConversationSegment: () => {},
  updateConversationSessionId: () => {},
  saveMessageIfAbsent: () => true,
  getConversationById: (id: string) => ({
    id,
    project_path: tmpdir(),
    worktree_path: id === 'child1' ? '/repo/.switchboard/worktrees/child1' : null,
  }),
  getConversationTitle: () => null,
  resolveRootThreadId: (id: string) => id,
  getConversationRuntimeMode: () => null,
  getConversationModel: () => null,
  getConversationReasoningEffort: () => null,
  getConversationAgentType: () => null,
  getConversationProviderInstanceId: () => null,
  getConversationRemoteConfigDir: () => null,
  setConversationRemoteConfigDir: () => {},
  getSetting: (key: string) =>
    key === 'labs.hub_children'
      ? String(hubFlag.on)
      : key === 'labs.hub_remote_children' && hubFlag.remote
        ? 'true'
        : null,
  getConversationExecutionRoot: () => null,
  commitConversationExecutionRoot: () => {},
  commitConversationProviderSwitch: () => {},
  getDb: () => ({}),
  deleteUserMessage: () => {},
  isConversationArchived: () => false,
  // hub_children, as one open child: the SQL is covered by hub-db.test.ts.
  openChildParentId: (id: string) => (id === 'child1' ? 'parent1' : null),
  threadFamilyIds: (id: string) => [id],
  listHubChildren: (id: string) =>
    id === 'parent1'
      ? [
          {
            childId: 'child1',
            parentId: 'parent1',
            title: 'Usage export',
            phase: 'open',
            providerInstanceId: 'claude-work',
            branch: 'hub/usage-export-1',
          },
        ]
      : [],
  lastHubWakes: () => hubFlag.lastWakes,
  getHubChild: (id: string) =>
    id === 'child1'
      ? { childId: 'child1', parentId: 'parent1', title: 'Usage export', phase: 'open', grantedMode: 'sandbox' }
      : null,
  listPendingHubWakes: () => [],
  listParentsWithPendingHubWakes: () => [],
  insertHubWake: (w: Record<string, unknown>) => hubFlag.wakes.push(w),
  newHubRowId: (prefix: string) => `${prefix}_${hubFlag.wakes.length}`,
  getHubParent: () => null,
  getLimitResume: () => null,
}))

import { ProviderRegistry, settleBeforeArchive } from '../../src/main/provider/provider-registry'
import { COMPACTING_NOTICE, compactingNoticeId } from '../../src/main/provider/claude-prompt-too-long'
import { HUB_CHANGED_COALESCE_MS } from '../../src/shared/hub'
import { ProviderChannels } from '../../src/shared/ipc-channels'
import type { BackendHost } from '../../src/main/backend/host'
import type { ProviderAdapter, ProviderSession, SessionStartOpts } from '../../src/main/provider/types'
import type { RuntimeEvent } from '../../src/shared/provider-events'
import type { SwitchboardMcpServer } from '../../src/main/mcp/switchboard-mcp-server'
import type { McpTool } from '../../src/main/mcp/mcp-session'
import { EMPTY_HUB_VIEW, HUB_OWNER_MESSAGED_CHILD_NOTE, type HubChatView } from '../../src/shared/hub'
import type { RemoteHubClients } from '../../src/main/hub/remote-hub-clients'

class FakeHost implements BackendHost {
  private readonly handlers = new Map<string, (...args: unknown[]) => unknown>()
  handle(channel: string, fn: (...args: unknown[]) => unknown): void {
    this.handlers.set(channel, fn)
  }
  on(): void {}
  emitted: unknown[][] = []
  emit(...args: unknown[]): void {
    this.emitted.push(args)
  }
  async invoke<T>(channel: string, ...args: unknown[]): Promise<T> {
    const fn = this.handlers.get(channel)
    if (!fn) throw new Error(`no handler registered for ${channel}`)
    return (await fn(...args)) as T
  }
}

class Adapter implements ProviderAdapter {
  readonly provider = 'claude' as const
  onEvent!: (e: RuntimeEvent) => void
  calls: string[] = []
  async startSession(opts: SessionStartOpts, onEvent: (e: RuntimeEvent) => void): Promise<ProviderSession> {
    this.onEvent = onEvent
    return {
      threadId: opts.threadId,
      provider: 'claude',
      status: 'idle',
      runtimeMode: 'sandbox',
      cwd: opts.cwd,
      createdAt: 0,
    }
  }
  async sendTurn(
    _threadId: string,
    message: string,
    _mode?: unknown,
    _images?: unknown,
    delivery?: string,
  ): Promise<void> {
    this.calls.push(`send:${delivery ?? 'turn'}:${message}`)
  }
  async respondToRequest(): Promise<void> {}
  async interruptTurn(): Promise<void> {}
  async stopSession(): Promise<void> {}
  async setRuntimeMode(): Promise<void> {}
  async isAvailable(): Promise<boolean> {
    return true
  }
  async resumeQueuedTurns(): Promise<boolean> {
    this.calls.push('resume-queue')
    return true
  }
}

/** Records the tools and instructions each chat's MCP server would serve. */
function fakeMcp() {
  const opened = new Map<string, { tools: McpTool[]; instructions?: string }>()
  const server = {
    async open(threadId: string, tools: () => McpTool[], instructions?: string) {
      opened.set(threadId, { tools: tools(), instructions })
      return { command: 'node', args: [], env: {} }
    },
    close() {},
    agentPid: () => null,
  }
  return { opened, server: server as unknown as SwitchboardMcpServer }
}

function setup(hubClients?: RemoteHubClients | null) {
  const host = new FakeHost()
  const mcp = fakeMcp()
  const registry = new ProviderRegistry(host, new Map([['claude', new Adapter()]]), undefined, undefined, mcp.server)
  if (hubClients) registry.setRemoteHubClients(hubClients)
  registry.registerIpcHandlers()
  return { host, mcp }
}

afterEach(() => {
  hubFlag.lastWakes = new Map()
})

describe('child chats in the registry', () => {
  it('takes the owner\u2019s turn to an open child, and its next update says so', async () => {
    const adapter = new Adapter()
    const host = new FakeHost()
    const mcp = fakeMcp()
    new ProviderRegistry(host, new Map([['claude', adapter]]), undefined, undefined, mcp.server).registerIpcHandlers()
    await host.invoke(ProviderChannels.START_SESSION, { threadId: 'child1', provider: 'claude', cwd: tmpdir() })
    await host.invoke(ProviderChannels.SEND_TURN, 'child1', 'Yes, delete it.')
    expect(adapter.calls.some((c) => c.startsWith('send:') && c.includes('Yes, delete it.'))).toBe(true)

    adapter.onEvent({
      type: 'tool.started',
      threadId: 'child1',
      toolId: 'toolu_7',
      toolName: 'mcp__switchboard__report_to_hub',
      input: {},
    })
    const report = mcp.opened.get('child1')!.tools.find((t) => t.name === 'report_to_hub')!
    hubFlag.wakes.length = 0
    await report.call({ status: 'done', summary: 'Deleted.' })
    await report.call({ status: 'done', summary: 'Again.' })
    expect(hubFlag.wakes.map((w) => w.summary)).toEqual([`${HUB_OWNER_MESSAGED_CHILD_NOTE} Deleted.`, 'Again.'])
  })

  it('never lets a client widen an open child past its grant', async () => {
    const adapter = new Adapter()
    const modes: string[] = []
    adapter.setRuntimeMode = async (_t: string, mode: string) => {
      modes.push(mode)
    }
    const host = new FakeHost()
    new ProviderRegistry(
      host,
      new Map([['claude', adapter]]),
      undefined,
      undefined,
      fakeMcp().server,
    ).registerIpcHandlers()
    await host.invoke(ProviderChannels.START_SESSION, { threadId: 'child1', provider: 'claude', cwd: tmpdir() })
    await host.invoke(ProviderChannels.START_SESSION, { threadId: 'other', provider: 'claude', cwd: tmpdir() })
    await host.invoke(ProviderChannels.SET_RUNTIME_MODE, 'child1', 'full-access')
    await host.invoke(ProviderChannels.SET_RUNTIME_MODE, 'child1', 'plan')
    await host.invoke(ProviderChannels.SET_RUNTIME_MODE, 'other', 'full-access')
    expect(modes).toEqual(['sandbox', 'plan', 'full-access'])
  })

  it('still refuses a /send-to from the user to an open child', async () => {
    const { host } = setup()
    await host.invoke(ProviderChannels.START_SESSION, { threadId: 'child1', provider: 'claude', cwd: tmpdir() })
    await host.invoke(ProviderChannels.START_SESSION, { threadId: 'other', provider: 'claude', cwd: tmpdir() })
    await expect(
      host.invoke(ProviderChannels.DELIVER_PEER_MESSAGE, {
        fromThreadId: 'other',
        targetThreadId: 'child1',
        text: 'hi',
      }),
    ).rejects.toThrow('Message the hub')
  })

  it('gives the parent tools and the hub paragraph to a chat that is not a child, and none to a child', async () => {
    const { host, mcp } = setup()
    await host.invoke(ProviderChannels.START_SESSION, { threadId: 'parent1', provider: 'claude', cwd: tmpdir() })
    await host.invoke(ProviderChannels.START_SESSION, { threadId: 'child1', provider: 'claude', cwd: tmpdir() })
    const names = (id: string) => mcp.opened.get(id)!.tools.map((t) => t.name)
    expect(names('parent1')).toEqual(expect.arrayContaining(['start_children', 'list_children']))
    expect(mcp.opened.get('parent1')!.instructions).toContain('start_children')
    expect(names('child1')).not.toContain('start_children')
    expect(names('child1')).not.toContain('list_children')
    expect(mcp.opened.get('child1')!.instructions).toBeUndefined()
    expect(names('child1')).toContain('own_dependencies')
    expect(names('parent1')).not.toContain('own_dependencies')
    expect(names('parent1')).toContain('read_child')
    expect(names('child1')).not.toContain('read_child')
    expect(names('child1')).toContain('report_to_hub')
    expect(names('parent1')).not.toContain('report_to_hub')
  })

  it('opens one settle card in ask mode, and an archive of the parent waits on it', async () => {
    const { host, mcp } = setup()
    // The child reported, so a settle with no ids takes it.
    hubFlag.lastWakes = new Map([['child1', { kind: 'report', summary: 'Done' }]])
    await host.invoke(ProviderChannels.START_SESSION, { threadId: 'parent1', provider: 'claude', cwd: tmpdir() })
    const settle = mcp.opened.get('parent1')!.tools.find((t) => t.name === 'settle_children')!
    const first = await settle.call({})
    expect(first.isError).toBeFalsy()
    expect(JSON.stringify(first.content)).toContain("Queued for the user's approval")
    expect(JSON.stringify((await settle.call({})).content)).toContain('already waits')
    const opened = host.emitted
      .map((e) => e[1] as RuntimeEvent)
      .filter((e) => e?.type === 'request.opened' && e.toolName === 'settle_children')
    expect(opened).toHaveLength(1)
    expect(opened[0]).toMatchObject({ hubSettle: { rows: [{ childId: 'child1', title: 'Usage export' }] } })
    expect(await settleBeforeArchive('parent1')).toContain('Approve it, then archive the chat again')
    // A chat with no children archives as before.
    expect(await settleBeforeArchive('other')).toBeNull()
  })

  it('settles the finished children only, and refuses an id that is not this chat\u2019s', async () => {
    const adapter = new Adapter()
    const host = new FakeHost()
    const mcp = fakeMcp()
    new ProviderRegistry(host, new Map([['claude', adapter]]), undefined, undefined, mcp.server).registerIpcHandlers()
    await host.invoke(ProviderChannels.START_SESSION, { threadId: 'parent1', provider: 'claude', cwd: tmpdir() })
    await host.invoke(ProviderChannels.START_SESSION, { threadId: 'child1', provider: 'claude', cwd: tmpdir() })
    const settle = mcp.opened.get('parent1')!.tools.find((t) => t.name === 'settle_children')!
    adapter.onEvent({ type: 'status', threadId: 'child1', status: 'running' })

    const working = await settle.call({})
    expect(working.isError).toBe(true)
    expect(JSON.stringify(working.content)).toContain('No child is finished')
    expect(JSON.stringify(working.content)).toContain('it is working')
    const unknown = await settle.call({ childIds: ['nope'] })
    expect(unknown.isError).toBe(true)
    expect(JSON.stringify(unknown.content)).toContain('Not a child of this chat')
    // Named by id, the working child is settled all the same.
    expect(JSON.stringify((await settle.call({ childIds: ['child1'] })).content)).toContain(
      "Queued for the user's approval",
    )
    const card = host.emitted
      .map((e) => e[1] as RuntimeEvent)
      .find((e) => e?.type === 'request.opened' && e.toolName === 'settle_children')
    expect(card).toMatchObject({ hubSettle: { rows: [{ childId: 'child1' }] } })
  })

  it('still settles a working child when the parent is archived', async () => {
    const adapter = new Adapter()
    const host = new FakeHost()
    const mcp = fakeMcp()
    new ProviderRegistry(host, new Map([['claude', adapter]]), undefined, undefined, mcp.server).registerIpcHandlers()
    await host.invoke(ProviderChannels.START_SESSION, { threadId: 'parent1', provider: 'claude', cwd: tmpdir() })
    await host.invoke(ProviderChannels.START_SESSION, { threadId: 'child1', provider: 'claude', cwd: tmpdir() })
    adapter.onEvent({ type: 'status', threadId: 'child1', status: 'running' })

    expect(await settleBeforeArchive('parent1')).toContain('Approve the settle card')
    const card = host.emitted
      .map((e) => e[1] as RuntimeEvent)
      .find((e) => e?.type === 'request.opened' && e.toolName === 'settle_children')
    // The finished-only rule is the agent's; an archive needs every child gone.
    expect(card).toMatchObject({ hubSettle: { archiveParent: true, rows: [{ childId: 'child1' }] } })
  })

  it('refuses a settle of a child that is not this chat\u2019s, from the row button', async () => {
    const { host } = setup()
    await host.invoke(ProviderChannels.START_SESSION, { threadId: 'parent1', provider: 'claude', cwd: tmpdir() })
    await expect(host.invoke(ProviderChannels.HUB_SETTLE_CHILD, 'parent1', 'other')).rejects.toThrow(
      'not a child of this chat',
    )
  })

  it('stores a report as a wake for the parent, pointing at the tool call', async () => {
    const adapter = new Adapter()
    const host = new FakeHost()
    const mcp = fakeMcp()
    new ProviderRegistry(host, new Map([['claude', adapter]]), undefined, undefined, mcp.server).registerIpcHandlers()
    await host.invoke(ProviderChannels.START_SESSION, { threadId: 'child1', provider: 'claude', cwd: tmpdir() })
    adapter.onEvent({
      type: 'tool.started',
      threadId: 'child1',
      toolId: 'toolu_42',
      toolName: 'mcp__switchboard__report_to_hub',
      input: {},
    })
    const report = mcp.opened.get('child1')!.tools.find((t) => t.name === 'report_to_hub')!
    hubFlag.wakes.length = 0
    const result = await report.call({ status: 'done', summary: 'Export works.', report: 'Long report' })
    expect(result.isError).toBeFalsy()
    expect(hubFlag.wakes).toEqual([
      expect.objectContaining({
        parentId: 'parent1',
        childId: 'child1',
        kind: 'report',
        summary: 'Export works.',
        pointer: expect.objectContaining({ childId: 'child1', toolCallId: 'toolu_42' }),
      }),
    ])
    // The report body stays in the child's transcript.
    expect(JSON.stringify(hubFlag.wakes)).not.toContain('Long report')
  })

  it('gives two reports started in one message their own tool calls, in order', async () => {
    const adapter = new Adapter()
    const host = new FakeHost()
    const mcp = fakeMcp()
    new ProviderRegistry(host, new Map([['claude', adapter]]), undefined, undefined, mcp.server).registerIpcHandlers()
    await host.invoke(ProviderChannels.START_SESSION, { threadId: 'child1', provider: 'claude', cwd: tmpdir() })
    for (const toolId of ['toolu_1', 'toolu_2'])
      adapter.onEvent({
        type: 'tool.started',
        threadId: 'child1',
        toolId,
        toolName: 'mcp__switchboard__report_to_hub',
        input: {},
      })
    const report = mcp.opened.get('child1')!.tools.find((t) => t.name === 'report_to_hub')!
    hubFlag.wakes.length = 0
    await report.call({ status: 'done', summary: 'First.' })
    await report.call({ status: 'done', summary: 'Second.' })
    expect(hubFlag.wakes.map((w) => (w.pointer as { toolCallId?: string }).toolCallId)).toEqual(['toolu_1', 'toolu_2'])
  })

  it('does not count the compaction notice as output of the agent on a wake turn', async () => {
    const adapter = new Adapter()
    const host = new FakeHost()
    const registry = new ProviderRegistry(host, new Map([['claude', adapter]]), undefined, undefined, fakeMcp().server)
    registry.registerIpcHandlers()
    await host.invoke(ProviderChannels.START_SESSION, { threadId: 'parent1', provider: 'claude', cwd: tmpdir() })
    const activity = vi.spyOn(registry.hubWakes, 'onActivity')
    adapter.onEvent({
      type: 'content',
      threadId: 'parent1',
      messageId: compactingNoticeId(1),
      text: COMPACTING_NOTICE,
      streamKind: 'reasoning',
    })
    expect(activity).not.toHaveBeenCalled()
    adapter.onEvent({ type: 'content', threadId: 'parent1', messageId: 'm1', text: 'On it.', streamKind: 'assistant' })
    expect(activity).toHaveBeenCalledWith('parent1')
  })
})

describe('the hub view', () => {
  it('shows a parent its children with their state, and a child its parent', async () => {
    hubFlag.on = true
    const { host } = setup()
    await host.invoke(ProviderChannels.START_SESSION, { threadId: 'child1', provider: 'claude', cwd: tmpdir() })
    const parent = await host.invoke<HubChatView>(ProviderChannels.HUB_LIST_CHILDREN, 'parent1')
    expect(parent.self?.id).toBe('parent1')
    expect(parent.parent).toBeNull()
    expect(parent.children).toHaveLength(1)
    expect(parent.children[0]).toMatchObject({
      chat: { id: 'child1', worktreePath: '/repo/.switchboard/worktrees/child1' },
      liveId: 'child1',
      state: 'paused',
      account: 'claude-work',
      branch: 'hub/usage-export-1',
    })
    expect(parent.state).toBe('idle')

    const child = await host.invoke<HubChatView>(ProviderChannels.HUB_LIST_CHILDREN, 'child1')
    expect(child.self?.id).toBe('child1')
    expect(child.parent?.id).toBe('parent1')
    expect(child.children).toEqual([])

    expect(await host.invoke(ProviderChannels.HUB_LIST_CHILDREN, 'other')).toEqual(EMPTY_HUB_VIEW)
  })

  it("tells clients to re-read the parent when a child's status changes, and shows it working", async () => {
    hubFlag.on = true
    const host = new FakeHost()
    const adapter = new Adapter()
    const registry = new ProviderRegistry(host, new Map([['claude', adapter]]), undefined, undefined, fakeMcp().server)
    registry.registerIpcHandlers()
    const events: RuntimeEvent[] = []
    registry.bus.subscribe((e) => events.push(e))
    await host.invoke(ProviderChannels.START_SESSION, { threadId: 'child1', provider: 'claude', cwd: tmpdir() })
    const hubChanges = (): RuntimeEvent[] => events.filter((e) => e.type === 'hub.children-changed')
    adapter.onEvent({ type: 'status', threadId: 'child1', status: 'running' })
    // Coalesced per parent: nothing goes out inside the window, and the event
    // lands after it. This is what fails if the publish is ever inlined again.
    expect(hubChanges()).toEqual([])
    await vi.waitFor(() => expect(hubChanges()).toHaveLength(1))
    // Claude repeats running on each tool call: only the change counts. The
    // repeat gets its own window, so nothing here is the coalescer's doing.
    adapter.onEvent({ type: 'status', threadId: 'child1', status: 'running' })
    await new Promise((resolve) => setTimeout(resolve, HUB_CHANGED_COALESCE_MS * 2))
    expect(hubChanges()).toEqual([{ type: 'hub.children-changed', threadId: 'parent1' }])
    const parent = await host.invoke<HubChatView>(ProviderChannels.HUB_LIST_CHILDREN, 'parent1')
    expect(parent.children[0].state).toBe('working')
    expect(parent.state).toBe('waiting')
  })

  it('is empty with the flag off', async () => {
    hubFlag.on = false
    try {
      const { host } = setup()
      expect(await host.invoke(ProviderChannels.HUB_LIST_CHILDREN, 'parent1')).toEqual(EMPTY_HUB_VIEW)
      expect(await host.invoke(ProviderChannels.HUB_LIST_CHILDREN, 'child1')).toEqual(EMPTY_HUB_VIEW)
    } finally {
      hubFlag.on = true
    }
  })
})

describe('list_machines exposure', () => {
  const hubClients = {
    entries: async () => [],
    setMachineListener() {},
    on: () => () => {},
    onResync: () => () => {},
    connectedMachineIds: () => [],
  } as unknown as RemoteHubClients

  async function toolsOf(threadId: string, clients: RemoteHubClients | null = hubClients) {
    const { host, mcp } = setup(clients)
    await host.invoke(ProviderChannels.START_SESSION, { threadId, provider: 'claude', cwd: tmpdir() })
    const opened = mcp.opened.get(threadId)!
    return { names: opened.tools.map((t) => t.name), instructions: opened.instructions ?? '' }
  }

  it('is offered to a desktop parent while hub_remote_children is on, with one more instruction line', async () => {
    hubFlag.remote = true
    try {
      const on = await toolsOf('parent1')
      expect(on.names).toContain('list_machines')
      expect(on.instructions).toContain('list_machines shows the machines')
      hubFlag.remote = false
      const off = await toolsOf('parent1')
      expect(off.names).not.toContain('list_machines')
      expect(off.instructions).not.toContain('list_machines')
      expect(on.instructions.startsWith(off.instructions)).toBe(true)
    } finally {
      hubFlag.remote = false
    }
  })

  it('is absent on an open child, on a VM backend and without the hub client', async () => {
    hubFlag.remote = true
    try {
      expect((await toolsOf('child1')).names).not.toContain('list_machines')
      expect((await toolsOf('parent1', null)).names).not.toContain('list_machines')
      vi.stubEnv('SWITCHBOARD_REMOTE', '1')
      expect((await toolsOf('parent1')).names).not.toContain('list_machines')
    } finally {
      vi.unstubAllEnvs()
      hubFlag.remote = false
    }
  })
})
