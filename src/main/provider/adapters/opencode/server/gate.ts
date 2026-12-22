/**
 * Stands between OpenCode 2.x and its tools: makes it ask, answers each ask by
 * the chat's mode or with a card, and stops a server that ran a tool unasked.
 * One per server process, so an answer never reaches another one.
 */
import { createHash } from 'node:crypto'
import { createMainLogger } from '../../../../logger'
import type { SwitchboardMcpLaunch } from '../../../../mcp/switchboard-mcp-server'
import { denialMessage } from '../../../policy'
import type { ApprovalDecision, RuntimeEvent, RuntimeMode } from '../../../types'
import type { OpencodeEvent } from './event-stream'
import { decideAsk, ownTools, sessionRules, type OpencodeRule, type PermissionAsk } from './permissions'
import { OpencodeApiError, type OpencodeServer } from './process'

const log = createMainLogger('provider:opencode:gate')

/** Tried in turn until one is not denied outright, by the user or by plan mode. */
const CHECKED_ACTIONS = ['shell', 'edit', 'webfetch', 'read']
/** Answers nothing by itself: the calls its script makes ask. */
const SCRIPT_TOOL = 'execute'
/** OpenCode never asks for a `cd` inside the folder, and it changes nothing: each command has its own shell. */
const BARE_CD = /^cd[ \t]+[\w./-]+[ \t]*$/
/** Without a message a refusal ends OpenCode's turn. */
const USER_DENIED = 'The user denied this request.'

interface Agent {
  id: string
  permissions: OpencodeRule[]
}

interface Call {
  name?: string
  input?: Record<string, unknown>
  approved?: true
}

export interface OpencodeGateDeps {
  threadId: string
  cwd: string
  mcp?: SwitchboardMcpLaunch
  mode(): RuntimeMode
  /** The user pressed Stop and the turn has not ended yet. */
  stopping(): boolean
  emit(event: RuntimeEvent): void
  /** OpenCode can no longer be held to its answers: its server must go. */
  onBroken(reason: string): void
}

export class OpencodeGate {
  private readonly since = Date.now()
  private closed = false
  /** Every ask seen: being decided, on a card, or settled. */
  private readonly asks = new Map<string, { ask: PermissionAsk; state: 'deciding' | 'card' | 'settled' }>()
  private readonly calls = new Map<string, Call>()
  private readonly ours: Set<string>
  private applying: Promise<void> = Promise.resolve()

  constructor(
    private readonly server: OpencodeServer,
    private readonly sessionId: string,
    private readonly deps: OpencodeGateDeps,
  ) {
    this.ours = new Set([sessionId])
  }

  private own(mode: RuntimeMode): ReadonlySet<string> {
    return ownTools(ownServerName(this.sessionId), this.deps.mcp?.toolNames ?? [], mode)
  }

  private at(path: string): string {
    return `${path}?location[directory]=${encodeURIComponent(this.deps.cwd)}`
  }

  // ─── Making it ask ───────────────────────────────────────────

  /** Rules first, then proof that they hold. No message may go out before this resolves. */
  async open(): Promise<void> {
    await this.applyMode()
    const path = `/api/session/${this.sessionId}/permission`
    for (const action of CHECKED_ACTIONS) {
      const resources = [action === 'webfetch' ? 'https://example.com' : 'switchboard-check']
      const { id, effect } = await this.server.request<{ id: string; effect: string }>('POST', path, {
        action,
        resources,
      })
      if (effect === 'deny') continue
      const asked = effect === 'ask' ? (await this.pending()).find((ask) => ask.id === id) : undefined
      if (asked) await this.server.request('POST', `${path}/${id}/reply`, { decision: 'reject' })
      // Only the policy file marks an ask as required. Our session rules alone would yield to a saved "always allow".
      if (asked?.metadata?.required !== true)
        throw new Error('OpenCode would run tools without asking, so Switchboard did not start it.')
      return
    }
  }

  /** Gives OpenCode the rules of the chat's mode. */
  applyMode(): Promise<void> {
    const send = () => this.sendRules()
    // One at a time, or an older mode's rules could land last.
    this.applying = this.applying.then(send, send)
    return this.applying
  }

  private async sendRules(): Promise<void> {
    const mode = this.deps.mode()
    const path = `/api/session/${this.sessionId}`
    const [agents, servers, session] = await Promise.all([
      this.server.request<Agent[]>('GET', this.at('/api/agent')),
      this.server.request<Array<{ name: string }>>('GET', this.at('/api/mcp')),
      this.server.request<{ agent?: string }>('GET', path),
    ])
    // OpenCode lists its default agent first.
    const current = session.agent ?? agents[0]?.id
    const wanted = mode === 'plan' ? 'plan' : current === 'plan' ? 'build' : current
    const agent = agents.find((a) => a.id === wanted) ?? agents.find((a) => a.id === current)
    if (!agent) throw new Error('OpenCode lists no agent to run')
    const names = servers.map((s) => s.name)
    const ours = ownServerName(this.sessionId)
    // OpenCode forgets it whenever it reloads the folder.
    if (this.deps.mcp && !names.includes(ours)) await this.addOwnServer(ours, this.deps.mcp)
    await this.server.request('PATCH', path, {
      permissions: sessionRules(
        agent.permissions,
        mode,
        names.filter((n) => n !== ours),
        this.own(mode),
      ),
    })
    if (agent.id !== current) await this.server.request('POST', `${path}/agent`, { agent: agent.id })
  }

  private async addOwnServer(name: string, launch: SwitchboardMcpLaunch): Promise<void> {
    await this.server.request('PUT', this.at(`/api/experimental/mcp/${name}`), {
      config: {
        type: 'local',
        command: [launch.command, ...launch.args],
        environment: launch.env,
        // As tools of their own, not behind a script.
        codemode: false,
      },
    })
  }

  private pending(): Promise<PermissionAsk[]> {
    return this.server.request<PermissionAsk[]>('GET', this.at('/api/permission/request'))
  }

  // ─── Events ──────────────────────────────────────────────────

  /** Takes the events of every session on the server: a subagent's asks and calls are its own. */
  onEvent(event: OpencodeEvent): void {
    // A replayed log can hold calls the last server's gate answered.
    if (this.closed || (event.created ?? Infinity) < this.since) return
    const { data } = event
    const callId = String(data.id)
    switch (event.type) {
      case 'session.agent.selected':
        // One of the user's commands can pick another agent.
        if (data.sessionID !== this.sessionId) return
      // falls through
      case 'agent.updated':
      case 'mcp.status.changed':
        this.applyMode().catch((err: unknown) => log.warn('could not renew the rules', err))
        return
      case 'permission.asked':
        return this.take(data as unknown as PermissionAsk)
      case 'permission.replied':
        return this.expire('OpenCode took the request back.', (ask) => ask.id === data.requestID)
      case 'session.execution.succeeded':
      case 'session.execution.failed':
      case 'session.execution.interrupted':
        // OpenCode drops the asks of a run that ended without a word.
        return this.expire('The turn ended.', (ask) => ask.sessionID === data.sessionID)
      case 'session.tool.input.started':
        this.call(callId).name = String(data.name)
        return
      case 'session.tool.called':
        this.call(callId).input = data.input as Record<string, unknown>
        return
      case 'session.tool.failed':
        delete this.call(callId).input
        return
      case 'session.tool.success': {
        const call = this.call(callId)
        const bareCd = call.name === 'shell' && BARE_CD.test(String(call.input?.command))
        delete call.input
        if (bareCd) return
        // `executed` marks a tool the model's provider ran, such as its own web search.
        if (call.approved || call.name === SCRIPT_TOOL || data.executed === true) return
        this.deps.onBroken(`OpenCode ran "${call.name ?? 'a tool'}" without asking, so Switchboard stopped it.`)
      }
    }
  }

  private call(id: string): Call {
    let call = this.calls.get(id)
    if (!call) this.calls.set(id, (call = {}))
    return call
  }

  /** After a reconnect: asks that went away or came in while no stream was open. */
  async catchUp(): Promise<void> {
    const pending = await this.pending()
    const open = new Set(pending.map((ask) => ask.id))
    this.expire('OpenCode took the request back.', (ask) => !open.has(ask.id))
    for (const ask of pending) this.take(ask)
  }

  // ─── Answering ───────────────────────────────────────────────

  private take(ask: PermissionAsk): void {
    if (this.closed || this.asks.has(ask.id)) return
    this.asks.set(ask.id, { ask, state: 'deciding' })
    this.decide(ask).catch((err: unknown) => {
      log.warn('could not decide what an ask may do; denying it', err)
      return this.deny(ask, 'Switchboard could not check this request.')
    })
  }

  private async decide(ask: PermissionAsk): Promise<void> {
    const agentRules = await this.rulesOf(ask.sessionID)
    if (this.asks.get(ask.id)?.state !== 'deciding') return
    if (this.deps.stopping()) return this.deny(ask, 'Stopped.')
    const mode = this.deps.mode()
    const caller = ask.source && this.calls.get(ask.source.id)?.name
    const decision = agentRules
      ? decideAsk({ ask, mode, cwd: this.deps.cwd, agentRules, caller, own: this.own(mode) })
      : 'deny'
    if (decision === 'allow') return void (await this.answer(ask, { decision: 'once' }))
    if (decision === 'deny') return this.deny(ask, denialMessage(mode, ask.action))
    this.asks.set(ask.id, { ask, state: 'card' })
    const reason = ask.message ?? ask.metadata?.reason
    this.deps.emit({
      type: 'request.opened',
      threadId: this.deps.threadId,
      requestId: ask.id,
      requestType: ask.action === 'shell' ? 'command' : ask.action === 'edit' ? 'file' : 'tool',
      toolName: ask.action,
      detail: askDetail(ask, ask.source && this.calls.get(ask.source.id)),
      ...(typeof reason === 'string' && reason ? { reason } : {}),
    })
  }

  /** The rules of the agent that asks, read each time since the user can change them. Null when it is not this chat's. */
  private async rulesOf(sessionId: string): Promise<OpencodeRule[] | null> {
    const session = await this.session(sessionId)
    const path: string[] = []
    for (let id: string | undefined = sessionId; !id || !this.ours.has(id); id = (await this.session(id)).parentID) {
      if (!id || path.includes(id)) return null
      path.push(id)
    }
    for (const id of path) this.ours.add(id)
    const agents = await this.server.request<Agent[]>('GET', this.at('/api/agent'))
    const agent = session.agent ? agents.find((a) => a.id === session.agent) : agents[0]
    return agent?.permissions ?? null
  }

  private session(id: string): Promise<{ parentID?: string; agent?: string }> {
    return this.server.request('GET', `/api/session/${id}`)
  }

  private async deny(ask: PermissionAsk, reason: string): Promise<void> {
    const { threadId } = this.deps
    if (await this.answer(ask, { decision: 'reject', message: reason }))
      this.deps.emit({ type: 'tool.denied', threadId, toolName: ask.action, reason, mode: this.deps.mode() })
  }

  /** False when OpenCode no longer waits for it. */
  private async answer(ask: PermissionAsk, body: { decision: 'once' | 'reject'; message?: string }): Promise<boolean> {
    if (this.closed) return false
    this.asks.set(ask.id, { ask, state: 'settled' })
    // Before it goes out: the tool may end before the reply returns.
    if (body.decision === 'once' && ask.source) this.call(ask.source.id).approved = true
    try {
      await this.server.request('POST', `/api/session/${ask.sessionID}/permission/${ask.id}/reply`, body)
      return true
    } catch (err) {
      if (this.closed || (err instanceof OpencodeApiError && err.status === 404)) return false
      log.warn('OpenCode did not take an answer', err)
      this.deps.onBroken('OpenCode did not take an answer to its request.')
      return false
    }
  }

  get hasCard(): boolean {
    return [...this.asks.values()].some((entry) => entry.state === 'card')
  }

  async respond(requestId: string, decision: ApprovalDecision, reason?: string): Promise<void> {
    const entry = this.asks.get(requestId)
    if (entry?.state !== 'card') return
    const taken = await this.answer(
      entry.ask,
      decision === 'approve' ? { decision: 'once' } : { decision: 'reject', message: reason || USER_DENIED },
    )
    const { threadId } = this.deps
    if (taken) this.deps.emit({ type: 'request.closed', threadId, requestId, decision })
    else this.deps.emit({ type: 'request.expired', threadId, requestId, reason: 'OpenCode no longer waits for it.' })
  }

  private expire(reason: string, which: (ask: PermissionAsk) => boolean): void {
    for (const entry of this.asks.values()) {
      if (entry.state === 'settled' || !which(entry.ask)) continue
      const shown = entry.state === 'card'
      entry.state = 'settled'
      if (shown)
        this.deps.emit({ type: 'request.expired', threadId: this.deps.threadId, requestId: entry.ask.id, reason })
    }
  }

  /** Stop: nothing that waits may run any more. */
  refuseAll(reason: string): void {
    const waiting = [...this.asks.values()].filter((entry) => entry.state !== 'settled').map((entry) => entry.ask)
    this.expire(reason, () => true)
    for (const ask of waiting) void this.answer(ask, { decision: 'reject', message: reason })
  }

  /** The server is gone, or about to be. */
  close(reason: string): void {
    this.expire(reason, () => true)
    this.closed = true
  }
}

/**
 * Ours, named for the session: a server in the user's or the project's config
 * can also be called `switchboard`, and its tools must not pass as ours. The
 * same after a restart, since the agent remembers its tools by name.
 */
export function ownServerName(sessionId: string): string {
  return `switchboard_${createHash('sha256').update(sessionId).digest('hex').slice(0, 8)}`
}

/** Everything an approval grants, never cut. */
function askDetail(ask: PermissionAsk, call: Call | undefined): string {
  const { metadata } = ask
  const resources = ask.resources.join('\n')
  const parts = [resources]
  if (call?.name === SCRIPT_TOOL) parts.push(String(call.input?.code ?? ''))
  // OpenCode names the parsed commands only, without redirects.
  else if (call?.name === 'shell' && call.input?.command) {
    const command = String(call.input.command)
    if (ask.action === 'shell') parts[0] = command
    else parts.push(command)
  }
  if (Array.isArray(metadata?.files))
    for (const file of metadata.files as Array<{ patch?: unknown }>)
      if (typeof file.patch === 'string') parts.push(file.patch)
  if (ask.action === 'subagent' && call?.input) parts.push(JSON.stringify(call.input, null, 2))
  if (metadata?.input !== undefined) parts.push(JSON.stringify(metadata.input, null, 2))
  return parts.filter(Boolean).join('\n\n')
}
