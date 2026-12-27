/**
 * What happens after an agent's approval card closes, against the real
 * registry: the write runs, the chat gets a result row, and the agent gets a
 * Switchboard turn: at once when idle, queued behind a running turn, held
 * until the chat runs again, or not at all when the user answered quietly.
 * That turn is not the user's: it leaves hop depth and link budgets alone.
 * Cards and held results survive a restart (a second registry on the store).
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { drain, until } from './helpers/wait'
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

const saved: Array<{ id: string; conversationId: string; role: string; content: string }> = []
const DEFAULT_ON_LABS = new Set([
  'labs.hub_children',
  'labs.limit_auto_resume',
  'labs.agent_secret_request',
  'labs.agent_visual_preview',
])
/** Labs flags a test turned on. */
const onLabs = new Set<string>()
let deviceSessions: string | null = null
vi.mock('../../src/main/db/database', () => ({
  // No chat here has a parent, which is all the secret scope asks.
  getDb: () => ({ prepare: () => ({ get: () => undefined }) }),
  recordThreadSession: () => {},
  updateConversationSessionId: () => {},
  resolveRootThreadId: (id: string) => id,
  getConversationTitle: () => null,
  rewriteSystemMarker: () => null,
  saveMessageIfAbsent: (id: string, conversationId: string, role: string, content: string) => {
    if (saved.some((m) => m.id === id)) return false
    saved.push({ id, conversationId, role, content })
    return true
  },
  getConversationRuntimeMode: () => null,
  getConversationModel: () => null,
  getConversationReasoningEffort: () => null,
  getConversationAgentType: () => null,
  getConversationExecutionRoot: () => null,
  getConversationProviderInstanceId: () => null,
  // Written before these features were on by default: keep them off, as an
  // owner who turned them off would, so a profile switch runs on its own.
  getSetting: (key: string) =>
    key === 'deviceSessions' ? deviceSessions : onLabs.has(key) ? 'true' : DEFAULT_ON_LABS.has(key) ? 'false' : null,
  getConversationById: (id: string) => ({ id }),
  recordConversationSegment: () => {},
  commitConversationProviderSwitch: () => {},
  setConversationProviderInstanceId: () => {},
}))

import { ProviderRegistry } from '../../src/main/provider/provider-registry'
import { createPeerToolHandlers } from '../../src/main/provider/peer-tools'
import type { AgentApprovalBroker, AgentWritePlan } from '../../src/main/mcp/agent-approvals'
import type { BackendHost } from '../../src/main/backend/host'
import { withBackendRequestContext } from '../../src/main/backend/request-context'
import { secretRedactor } from '../../src/main/secrets/secret-redactor'
import { setDeviceService } from '../../src/main/mcp/device-tools'
import { isChannelAllowed } from '../../src/shared/device-auth'
import { PHONE, fakeDevices } from './helpers/fake-devices'
import { ProviderChannels } from '../../src/shared/ipc-channels'
import {
  AGENT_CARD_MAX_AGE_MS,
  APPROVAL_RESULT_TAG,
  memoryApprovalCardStore,
  parseApprovalResultMarker,
  type ApprovalCardStore,
} from '../../src/shared/agent-approval-cards'
import { splitSyntheticUserText } from '../../src/shared/synthetic-message'
import type { PeerLinkView } from '../../src/shared/peer-links'
import type { ProviderAdapter, ProviderSession, SessionStartOpts } from '../../src/main/provider/types'
import type { RuntimeEvent } from '../../src/shared/provider-events'

// A real folder: START_SESSION refuses a cwd that does not exist, and Windows has no /tmp.
const PROJECT_DIR = mkdtempSync(join(tmpdir(), 'sb-approval-results-'))
afterAll(() => rmSync(PROJECT_DIR, { recursive: true, force: true }))

class FakeHost implements BackendHost {
  readonly events: RuntimeEvent[] = []
  private readonly handlers = new Map<string, (...args: unknown[]) => unknown>()
  handle(channel: string, fn: (...args: unknown[]) => unknown): void {
    this.handlers.set(channel, fn)
  }
  on(): void {}
  emit(channel: string, event: unknown): void {
    if (channel === ProviderChannels.EVENT) this.events.push(event as RuntimeEvent)
  }
  async invoke<T>(channel: string, ...args: unknown[]): Promise<T> {
    const fn = this.handlers.get(channel)
    if (!fn) throw new Error(`no handler registered for ${channel}`)
    return (await fn(...args)) as T
  }
}

/** Holds a start of the target profile until released, so a card can be answered mid-switch. */
class SwitchingAdapter implements ProviderAdapter {
  readonly provider = 'claude' as const
  readonly turns: Array<{ threadId: string; message: string }> = []
  private emit = new Map<string, (e: RuntimeEvent) => void>()
  failTarget = false
  private release: (() => void) | null = null
  targetEntered: Promise<void> = new Promise(() => {})

  holdNextTarget(): () => void {
    let entered!: () => void
    this.targetEntered = new Promise((resolve) => {
      entered = resolve
    })
    const gate = new Promise<void>((resolve) => {
      this.release = resolve
    })
    this.onTarget = async () => {
      entered()
      await gate
    }
    return () => this.release?.()
  }
  private onTarget: () => Promise<void> = async () => {}

  async startSession(opts: SessionStartOpts, onEvent: (e: RuntimeEvent) => void): Promise<ProviderSession> {
    if (opts.instanceId === 'claude-personal') {
      await this.onTarget()
      if (this.failTarget) throw new Error('target auth failed')
    }
    this.emit.set(opts.threadId, onEvent)
    return {
      threadId: opts.threadId,
      provider: 'claude',
      status: 'ready',
      runtimeMode: opts.runtimeMode ?? 'sandbox',
      cwd: opts.cwd,
      createdAt: 0,
    }
  }
  async sendTurn(threadId: string, message: string): Promise<void> {
    this.turns.push({ threadId, message })
    this.emit.get(threadId)?.({ type: 'turn.completed', threadId })
  }
  async respondToRequest(): Promise<void> {}
  async interruptTurn(): Promise<void> {}
  async stopSession(threadId: string): Promise<void> {
    this.emit.delete(threadId)
  }
  async setRuntimeMode(): Promise<void> {}
  async isAvailable(): Promise<boolean> {
    return true
  }
}

class RecordingAdapter implements ProviderAdapter {
  readonly provider = 'claude' as const
  readonly turns: Array<{ threadId: string; message: string; delivery?: string }> = []
  private emit = new Map<string, (e: RuntimeEvent) => void>()
  /** When true, no turn.completed fires, so the thread stays mid-turn. */
  hangTurn = false

  async startSession(opts: SessionStartOpts, onEvent: (e: RuntimeEvent) => void): Promise<ProviderSession> {
    this.emit.set(opts.threadId, onEvent)
    return {
      threadId: opts.threadId,
      provider: 'claude',
      status: 'ready',
      runtimeMode: opts.runtimeMode ?? 'sandbox',
      cwd: opts.cwd,
      createdAt: 0,
    }
  }
  async sendTurn(
    threadId: string,
    message: string,
    _mode?: unknown,
    _images?: unknown,
    delivery?: string,
  ): Promise<void> {
    this.turns.push({ threadId, message, ...(delivery ? { delivery } : {}) })
    if (!this.hangTurn) this.emit.get(threadId)?.({ type: 'turn.completed', threadId })
  }
  async respondToRequest(): Promise<void> {}
  async interruptTurn(): Promise<void> {}
  async stopSession(threadId: string): Promise<void> {
    this.emit.delete(threadId)
  }
  async setRuntimeMode(): Promise<void> {}
  async isAvailable(): Promise<boolean> {
    return true
  }
}

const registries: ProviderRegistry[] = []

function setup(store: ApprovalCardStore<AgentWritePlan> = memoryApprovalCardStore()) {
  const host = new FakeHost()
  const adapter = new RecordingAdapter()
  const registry = new ProviderRegistry(host, new Map([['claude', adapter]]), undefined, undefined, null, store)
  registry.registerIpcHandlers()
  registries.push(registry)
  saved.length = 0
  const broker = (registry as unknown as { agentApprovals: AgentApprovalBroker }).agentApprovals
  const start = async (...ids: string[]) => {
    for (const threadId of ids)
      await host.invoke(ProviderChannels.START_SESSION, { threadId, provider: 'claude', cwd: PROJECT_DIR })
  }
  /** A card the agent in `from` opened to message `to`. */
  const openCard = (from: string, to: string, message = 'the migration landed') => {
    const opened = broker.open({
      threadId: from,
      chatId: from,
      toolName: 'mcp__switchboard__send_agent_message',
      detail: 'd',
      plan: { kind: 'peer-send', sessionId: to, message },
    })
    if (!opened.ok) throw new Error(opened.message)
    return opened.requestId
  }
  const answer = (
    threadId: string,
    requestId: string,
    decision: 'approve' | 'deny',
    response: Record<string, unknown> = {},
  ) => host.invoke(ProviderChannels.RESPOND_TO_REQUEST, threadId, requestId, decision, response)
  /** Result turns Switchboard sent into `threadId`. */
  const resultTurns = (threadId: string) =>
    adapter.turns.filter((t) => t.threadId === threadId && t.message.startsWith(`<${APPROVAL_RESULT_TAG}>`))
  const rows = (chatId: string) =>
    saved.filter((m) => m.conversationId === chatId).flatMap((m) => parseApprovalResultMarker(m.content) ?? [])
  return { host, adapter, registry, broker, start, openCard, answer, resultTurns, rows }
}

/** The registry publishes `approval.result` last, after the row is saved and the result delivered or held. */
const resultPublished = (host: FakeHost, ...requestIds: string[]) =>
  until(() => {
    for (const requestId of requestIds)
      expect(host.events).toContainEqual(expect.objectContaining({ type: 'approval.result', requestId }))
  })

afterEach(async () => {
  for (const registry of registries.splice(0)) await registry.stopAll()
})

describe('an approved card', () => {
  it('runs the write, records a row, and tells the idle agent in a new Switchboard turn', async () => {
    const s = setup()
    await s.start('hub', 'w1')
    const id = s.openCard('hub', 'w1')
    expect(await s.host.invoke(ProviderChannels.GET_PENDING_REQUESTS, 'hub')).toMatchObject([
      { type: 'request.opened', requestId: id },
    ])
    await s.answer('hub', id, 'approve')
    await resultPublished(s.host, id)

    expect(s.adapter.turns.filter((t) => t.threadId === 'w1')).toHaveLength(1)
    const [turn] = s.resultTurns('hub')
    expect(turn.delivery).toBeUndefined()
    expect(turn.message).toContain(`approval card ${id}`)
    expect(turn.message).toContain('not from the user')
    expect(turn.message).toContain('Delivered to session w1')
    // Every surface drops the turn from the transcript; the row is what the user reads.
    expect(splitSyntheticUserText(turn.message)).toEqual({ parts: [], userText: '' })
    expect(s.rows('hub')).toEqual([
      expect.objectContaining({ requestId: id, outcome: 'done', delivery: 'turn', title: 'Message another session' }),
    ])
    expect(s.host.events).toContainEqual(
      expect.objectContaining({ type: 'approval.result', threadId: 'hub', requestId: id, messageId: `apr_${id}` }),
    )
    expect(await s.host.invoke(ProviderChannels.GET_PENDING_REQUESTS, 'hub')).toEqual([])
  })

  it('does not wake the agent when approved quietly, and says so in the row', async () => {
    const s = setup()
    await s.start('hub', 'w1')
    const id = s.openCard('hub', 'w1')
    await s.answer('hub', id, 'approve', { quiet: true })
    await resultPublished(s.host, id)
    expect(s.adapter.turns.filter((t) => t.threadId === 'w1')).toHaveLength(1)
    expect(s.resultTurns('hub')).toEqual([])
    expect(s.rows('hub')).toEqual([expect.objectContaining({ outcome: 'done', delivery: 'none' })])
  })

  it('queues the result behind a running turn instead of steering it', async () => {
    const s = setup()
    await s.start('hub', 'w1')
    s.adapter.hangTurn = true
    await s.registry.deliverPeerMessage({
      fromThreadId: 'w1',
      targetThreadId: 'hub',
      text: 'busy work',
      initiator: 'user',
    })
    const id = s.openCard('hub', 'w1')
    await s.answer('hub', id, 'deny')
    await resultPublished(s.host, id)
    const [turn] = s.resultTurns('hub')
    expect(turn.delivery).toBe('queue')
    expect(turn.message).toContain('The user declined')
    // The agent's instruction stays in its turn; the row says only what happened.
    expect(s.rows('hub')).toEqual([
      expect.objectContaining({ outcome: 'declined', delivery: 'queue', text: 'Nothing was sent.' }),
    ])
  })
})

describe('other ways a card closes', () => {
  it('a dismiss tells nobody; a withdrawal and a user stop are recorded but not sent to the agent', async () => {
    const s = setup()
    await s.start('hub', 'w1')
    const dismissed = s.openCard('hub', 'w1', 'one')
    await s.answer('hub', dismissed, 'deny', { quiet: true })
    const withdrawn = s.openCard('hub', 'w1', 'two')
    expect(s.broker.withdraw('hub', withdrawn)).toEqual({ ok: true })
    const stopped = s.openCard('hub', 'w1', 'three')
    await s.host.invoke(ProviderChannels.STOP_SESSION, 'hub')
    await resultPublished(s.host, dismissed, withdrawn, stopped)
    expect(s.resultTurns('hub')).toEqual([])
    expect(s.adapter.turns.filter((t) => t.threadId === 'w1')).toEqual([])
    expect(s.rows('hub').map((r) => [r.requestId, r.outcome, r.delivery])).toEqual([
      [dismissed, 'dismissed', 'none'],
      [withdrawn, 'withdrawn', 'none'],
      [stopped, 'stopped', 'none'],
    ])
    expect(s.rows('hub').map((r) => r.text)).toEqual(['Nothing was sent.', 'Nothing was sent.', 'Nothing was sent.'])
  })
})

describe('a result turn is not the user speaking', () => {
  it('leaves the hop depth and the link budget as they were', async () => {
    const s = setup()
    await s.start('hub', 'w1', 'w2', 'w3')
    await s.host.invoke(ProviderChannels.LINK_PEER, { threadId: 'hub', peerThreadId: 'w1', messages: 5 })
    // One message along the link, then a peer message from an agent, which puts the hub at hop depth 1.
    expect(
      (await createPeerToolHandlers(s.registry, 'hub').sendMessage({ sessionId: 'w1', message: 'linked' })).isError,
    ).toBeFalsy()
    expect(
      (await createPeerToolHandlers(s.registry, 'w2').sendMessage({ sessionId: 'hub', message: 'from w2' })).isError,
    ).toBeFalsy()
    const used = async () =>
      ((await s.host.invoke(ProviderChannels.LIST_PEER_LINKS, { threadId: 'hub' })) as PeerLinkView[])[0].used
    expect(await used()).toBe(1)

    const id = s.openCard('hub', 'w3')
    await s.answer('hub', id, 'deny')
    await resultPublished(s.host, id)
    expect(s.resultTurns('hub')).toHaveLength(1)

    // A user turn would have reset both. The result turn did not.
    expect(await used()).toBe(1)
    const unlinked = await createPeerToolHandlers(s.registry, 'hub').sendMessage({
      sessionId: 'w3',
      message: 'outside the link',
    })
    expect(unlinked.isError).toBe(true)
    expect(unlinked.content[0].text).toMatch(/peer message|acting on|hop/i)
    // The control: the user's own send along the edge does renew it.
    await s.registry.deliverPeerMessage({
      fromThreadId: 'hub',
      targetThreadId: 'w1',
      text: 'from the user',
      initiator: 'user',
    })
    expect(await used()).toBe(0)
  })
})

describe('a chat that is not running, and a restart', () => {
  it('holds the result until the chat runs again, then delivers it', async () => {
    const s = setup()
    await s.start('w1')
    const id = s.openCard('away', 'w1')
    await s.answer('away', id, 'approve')
    await resultPublished(s.host, id)
    expect(s.rows('away')).toEqual([expect.objectContaining({ outcome: 'done', delivery: 'hold' })])
    expect(s.resultTurns('away')).toEqual([])
    await s.start('away')
    await until(() => expect(s.resultTurns('away')).not.toEqual([]))
    await drain()
    expect(s.resultTurns('away')).toHaveLength(1)
    expect(s.resultTurns('away')[0].message).toContain('Delivered to session w1')
  })

  it('keeps an open card across a restart; the new backend lists it and runs it once answered', async () => {
    const store = memoryApprovalCardStore<AgentWritePlan>()
    const before = setup(store)
    await before.start('hub', 'w1')
    const id = before.openCard('hub', 'w1')
    await before.registry.stopAll()

    const after = setup(store)
    await after.start('hub', 'w1')
    expect(await after.host.invoke(ProviderChannels.GET_PENDING_REQUESTS, 'hub')).toMatchObject([
      { type: 'request.opened', requestId: id },
    ])
    await after.answer('hub', id, 'approve')
    await resultPublished(after.host, id)
    expect(after.adapter.turns.filter((t) => t.threadId === 'w1')).toHaveLength(1)
    expect(after.resultTurns('hub')).toHaveLength(1)
  })
  it('expires a stored card past the cap when the next backend starts', async () => {
    const store = memoryApprovalCardStore<AgentWritePlan>()
    const before = setup(store)
    await before.start('hub', 'w1')
    const id = before.openCard('hub', 'w1')
    await before.registry.stopAll()

    vi.spyOn(Date, 'now').mockReturnValue(Date.now() + AGENT_CARD_MAX_AGE_MS + 1)
    try {
      const after = setup(store)
      await until(() =>
        expect(after.rows('hub')).toEqual([expect.objectContaining({ requestId: id, outcome: 'expired' })]),
      )
      expect(store.loadCards()).toEqual([])
    } finally {
      vi.restoreAllMocks()
    }
  })
})

describe('a card answered while the session is changing profiles', () => {
  async function midSwitch(failTarget: boolean) {
    const host = new FakeHost()
    const adapter = new SwitchingAdapter()
    adapter.failTarget = failTarget
    const registry = new ProviderRegistry(
      host,
      new Map([['claude', adapter]]),
      undefined,
      undefined,
      null,
      memoryApprovalCardStore(),
    )
    registry.registerIpcHandlers()
    registries.push(registry)
    saved.length = 0
    const broker = (registry as unknown as { agentApprovals: AgentApprovalBroker }).agentApprovals
    await host.invoke(ProviderChannels.START_SESSION, {
      threadId: 'hub',
      provider: 'claude',
      cwd: PROJECT_DIR,
      instanceId: 'claude-work',
    })
    const opened = broker.open({
      threadId: 'hub',
      chatId: 'hub',
      toolName: 'x',
      detail: 'd',
      plan: { kind: 'peer-send', sessionId: 'nobody', message: 'm' },
    })
    if (!opened.ok) throw new Error(opened.message)

    const release = adapter.holdNextTarget()
    const switched = host.invoke<{ ok: boolean; rolledBack?: boolean }>(ProviderChannels.SWITCH_INSTANCE, 'hub', {
      targetInstanceId: 'claude-personal',
      expectedCurrentInstanceId: 'claude-work',
    })
    await adapter.targetEntered
    await host.invoke(ProviderChannels.RESPOND_TO_REQUEST, 'hub', opened.requestId, 'deny', {})
    await resultPublished(host, opened.requestId)
    const heldDuring = adapter.turns.length
    release()
    const result = await switched
    const delivered = () => adapter.turns.filter((t) => t.message.startsWith(`<${APPROVAL_RESULT_TAG}>`))
    await until(() => expect(delivered()).not.toEqual([]))
    await drain()
    const results = delivered()
    return { heldDuring, result, results, rows: saved.flatMap((m) => parseApprovalResultMarker(m.content) ?? []) }
  }

  it('holds the result during the switch and delivers it once after the commit', async () => {
    const { heldDuring, result, results, rows } = await midSwitch(false)
    expect(heldDuring).toBe(0)
    expect(result.ok).toBe(true)
    expect(results).toHaveLength(1)
    expect(rows).toEqual([expect.objectContaining({ outcome: 'declined', delivery: 'hold' })])
  })

  it('delivers it once to the restored session after a rollback', async () => {
    const { heldDuring, result, results } = await midSwitch(true)
    expect(heldDuring).toBe(0)
    expect(result).toMatchObject({ ok: false, rolledBack: true })
    expect(results).toHaveLength(1)
  })
})

describe('a device card answered from a paired phone', () => {
  const phone = { clientScope: 'phone', transport: 'remote' as const, deviceScopes: ['chat' as const] }
  let fake: ReturnType<typeof fakeDevices>
  beforeEach(async () => {
    for (const flag of ['labs.device_panel', 'labs.device_agents']) onLabs.add(flag)
    fake = fakeDevices()
    setDeviceService(fake.service)
    await fake.service.state()
  })
  afterEach(() => {
    setDeviceService(null)
    fake.dispose()
    onLabs.clear()
    deviceSessions = null
  })
  const deviceCard = (broker: AgentApprovalBroker, plan: AgentWritePlan) => {
    const opened = broker.open({ threadId: 'hub', chatId: 'hub', toolName: 'device', detail: 'd', plan })
    if (!opened.ok) throw new Error(opened.message)
    return opened.requestId
  }
  const consentPlan: AgentWritePlan = {
    kind: 'device-consent',
    deviceId: PHONE,
    deviceName: 'Acme',
    access: {
      deviceId: PHONE,
      device: 'Acme',
      kind: 'android-phone',
      link: 'wifi',
      computer: 'demo-mac',
      agent: 'Claude Code',
      provider: 'Anthropic',
    },
  }
  /** A paired phone session with this model and address, as `deviceSessions` stores it. */
  const pairedPhone = (model: string, address: string) => {
    deviceSessions = JSON.stringify([
      {
        id: 'phone-1',
        tokenHash: 'x',
        label: 'Phone',
        scopes: ['chat'],
        lastAddress: address,
        identity: { installId: 'install-0001', name: 'My phone', model, platform: 'android' },
      },
    ])
    return { ...phone, deviceSessionId: 'phone-1' }
  }
  const consent = async () => (await fake.service.state()).devices.find((d) => d.id === PHONE)?.consent

  it('allows this chat only, and the phone can stop it again', async () => {
    const s = setup()
    await s.start('hub')
    const id = deviceCard(s.broker, consentPlan)
    await withBackendRequestContext(phone, () => s.answer('hub', id, 'approve', { deviceScope: 'always' }))
    await resultPublished(s.host, id)
    expect(await consent()).toBe('once')
    expect([...fake.settings.keys()]).toEqual([])

    expect(isChannelAllowed(['chat'], ProviderChannels.STOP_DEVICE_ACCESS)).toBe(true)
    await withBackendRequestContext(phone, () => s.host.invoke(ProviderChannels.STOP_DEVICE_ACCESS, 'hub'))
    expect((await fake.service.state()).devices[0]).toMatchObject({ consent: 'needed', agentsStopped: true })
  })

  it('from the very phone it is about can only be a no', async () => {
    const s = setup()
    await s.start('hub')
    const id = deviceCard(s.broker, consentPlan)
    const same = pairedPhone('Demo Phone', '192.0.2.4')
    const [card] = await withBackendRequestContext(same, () =>
      s.host.invoke<Array<{ detail: string; deviceAccess: { sameAsRequester: string } }>>(
        ProviderChannels.GET_PENDING_REQUESTS,
        'hub',
      ),
    )
    expect(card.deviceAccess.sameAsRequester).toBe('yes')
    expect(card.detail).toContain('This is the phone in your hand.')
    await expect(withBackendRequestContext(same, () => s.answer('hub', id, 'approve'))).rejects.toThrow(
      'phone in your hand',
    )
    expect(await consent()).toBe('needed')
    const other = pairedPhone('Other Phone', '192.0.2.9')
    await withBackendRequestContext(other, () => s.answer('hub', id, 'approve'))
    await resultPublished(s.host, id)
    expect(await consent()).toBe('once')
  })

  it('a phone an agent holds approves nothing, and may still say no', async () => {
    const s = setup()
    await s.start('hub')
    const { device } = await fake.service.facts('hub', 'sandbox', PHONE)
    fake.service.grant(device!, 'hub', 'once')
    fake.service.openForAgent(device!, 'hub')
    const held = pairedPhone('Demo Phone', '192.0.2.4')
    const id = deviceCard(s.broker, { kind: 'peer-send', sessionId: 'nobody', message: 'm' })
    await expect(withBackendRequestContext(held, () => s.answer('hub', id, 'approve'))).rejects.toThrow(
      'An agent is using this phone',
    )
    await withBackendRequestContext(held, () => s.answer('hub', id, 'deny'))
    await resultPublished(s.host, id)
  })

  it('leaves one plain row, and a no is not asked again in that turn', async () => {
    const s = setup()
    await s.start('hub')
    saved.length = 0
    await s.answer('hub', deviceCard(s.broker, consentPlan), 'deny', { quiet: true })
    await until(() => expect(saved.map((m) => m.content)).toEqual(['Device access denied · Acme']))
    expect((await fake.service.facts('hub', 'sandbox', PHONE)).denied).toBe(true)
    fake.service.turnEnded('hub')
    expect((await fake.service.facts('hub', 'sandbox', PHONE)).denied).toBe(false)
  })

  it('an app command is approved from another phone, and only denied on the phone itself', async () => {
    const s = setup()
    await s.start('hub')
    const id = deviceCard(s.broker, {
      kind: 'device-app',
      deviceId: PHONE,
      deviceName: 'Acme',
      computer: 'demo-mac',
      command: 'open',
      args: ['com.example.app'],
    })
    const shown = async (as: ReturnType<typeof pairedPhone>) => {
      const read = () => s.host.invoke<Array<{ detail: string }>>(ProviderChannels.GET_PENDING_REQUESTS, 'hub')
      return (await withBackendRequestContext(as, read))[0].detail.split('\n')
    }
    const same = pairedPhone('Demo Phone', '192.0.2.4')
    expect((await shown(same))[0]).toBe('This is the phone in your hand.')
    await expect(withBackendRequestContext(same, () => s.answer('hub', id, 'approve'))).rejects.toThrow(
      'phone in your hand',
    )
    expect(await s.host.invoke(ProviderChannels.GET_PENDING_REQUESTS, 'hub')).toMatchObject([{ requestId: id }])
    const other = pairedPhone('Other Phone', '192.0.2.9')
    expect(await shown(other)).toEqual(['Open the app com.example.app', 'Once, on Acme through demo-mac.'])
    await withBackendRequestContext(other, () => s.answer('hub', id, 'approve'))
    await resultPublished(s.host, id)
    // The chat was never allowed to use the device, so the approved card still runs nothing.
    expect(fake.events).toEqual([])
    expect(await consent()).toBe('needed')
  })

  it('hides a secret saved after the card opened from a paired phone', async () => {
    const s = setup()
    await s.start('hub')
    const token = 'demo-token-1234567890'
    deviceCard(s.broker, {
      kind: 'device-app',
      deviceId: PHONE,
      deviceName: 'Acme',
      computer: 'demo-mac',
      command: 'open',
      args: [`https://a.example/?t=${token}`],
    })
    const read = () => s.host.invoke<Array<{ detail: string }>>(ProviderChannels.GET_PENDING_REQUESTS, 'hub')
    const other = pairedPhone('Other Phone', '192.0.2.9')
    expect((await withBackendRequestContext(other, read))[0].detail).toContain(token)
    secretRedactor.add('hub', 'secret-1', 'DEMO', Buffer.from(token))
    try {
      const [card] = await withBackendRequestContext(other, read)
      expect(card.detail).toContain('Open the URL https://a.example/?t=')
      expect(JSON.stringify(card)).not.toContain(token)
    } finally {
      secretRedactor.clear()
    }
  })

  it("the end of the agent's turn gives a taken-over device back", async () => {
    const s = setup()
    await s.start('hub')
    const { device } = await fake.service.facts('hub', 'sandbox', PHONE)
    fake.service.grant(device!, 'hub', 'once')
    fake.service.openForAgent(device!, 'hub')
    await fake.service.takeOver(PHONE)
    await s.host.invoke(ProviderChannels.SEND_TURN, 'hub', 'go on')
    await until(async () => expect((await fake.service.state()).devices[0].takenOver).toBe(false))
  })
})
