/**
 * Stands between OpenCode 2.x and its tools: makes it ask, answers each ask by
 * the chat's mode or with a card, and stops a server that ran a tool unasked.
 * One per server process, so an answer never reaches another one.
 */
import { createHash } from 'node:crypto'
import { basename, dirname, parse, resolve } from 'node:path'
import { createMainLogger } from '../../../../logger'
import type { SwitchboardMcpLaunch } from '../../../../mcp/switchboard-mcp-server'
import { denialMessage } from '../../../policy'
import type { ApprovalDecision, RuntimeEvent, RuntimeMode } from '../../../types'
import type { OpencodeEvent } from './event-stream'
import { isInsideFolder } from '../../acp/fs-access'
import { BARE_CD, GATE_PLUGIN_ID, gatePluginDir, gatePluginIntact } from './gate-plugin'
import {
  decideAsk,
  editedFiles,
  ownTools,
  passesAs,
  sessionRules,
  type OpencodeRule,
  type PermissionAsk,
} from './permissions'
import { OpencodeApiError, type OpencodeServer } from './process'

const log = createMainLogger('provider:opencode:gate')

/** Tried in turn until one is not denied outright, by the user or by plan mode. */
const CHECKED_ACTIONS = ['shell', 'edit', 'webfetch', 'read']
/** Answers nothing by itself: the calls its script makes ask. */
const SCRIPT_TOOL = 'execute'
/** What a tool asks for when that is not its own name. */
const TOOL_ACTIONS: Record<string, string[]> = { write: ['edit'], patch: ['edit'], read: ['read', 'skill'] }
const NOT_STARTED = 'OpenCode would run tools without asking, so Switchboard did not start it.'
const NOT_ASKING = 'OpenCode could run tools without asking, so Switchboard stopped it.'
const PROJECT_CONFIG =
  "OpenCode loaded this project's own OpenCode config, which can run code without asking, so Switchboard stopped it."
/** Without a message a refusal ends OpenCode's turn. */
const USER_DENIED = 'The user denied this request.'

interface Agent {
  id: string
  permissions: OpencodeRule[]
}

interface Call {
  name?: string
  input?: Record<string, unknown>
  /** The actions that were allowed for it. */
  approved: Set<string>
  /** Commands allowed when our plugin asked, that OpenCode has not asked about yet. */
  commands: string[]
  done?: true
}

/** Code a provider or one of its models runs through. */
interface Packaged {
  package?: string
}

interface ConfigEntry {
  type: string
  path?: string
  info?: { providers?: Record<string, Packaged & { models?: Record<string, Packaged> }> }
}

interface Plugin {
  id?: string
  source: { type: string; path?: string; target?: string }
  state: { status: string }
}

export interface OpencodeGateDeps {
  threadId: string
  cwd: string
  mcp?: SwitchboardMcpLaunch
  mode(): RuntimeMode
  /** The user pressed Stop and the turn has not ended yet. */
  stopping(): boolean
  /** The user's own config file named by `OPENCODE_CONFIG`. OpenCode sees only our copy of it. */
  namedConfig?(): string | null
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
  private serverAdded = false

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
    const unsafe = await this.unsafe()
    if (unsafe) throw new Error(unsafe)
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
      if (asked?.metadata?.required !== true) throw new Error(NOT_STARTED)
      return
    }
  }

  private plugins(): Promise<Plugin[]> {
    return this.server.request('GET', this.at('/api/plugin'))
  }

  private async config(): Promise<ConfigEntry[]> {
    const entries = await this.server.request<ConfigEntry[]>('GET', this.at('/api/config'))
    // A relative OPENCODE_CONFIG_DIR is listed as it is written. OpenCode runs in the chat's folder.
    return entries.map((entry) => (entry.path ? { ...entry, path: resolve(this.deps.cwd, entry.path) } : entry))
  }

  /** Why what OpenCode has loaded cannot be trusted to ask, if so. */
  private async unsafe(): Promise<string | null> {
    const [plugins, config] = await Promise.all([this.plugins(), this.config()])
    // Our servers turn it off. A later OpenCode could name that switch another way.
    if (hasProjectConfig(config, this.deps.cwd)) return PROJECT_CONFIG
    const active = plugins.some((plugin) => isOurs(plugin) && plugin.state.status === 'active')
    return active && gatePluginIntact() ? null : NOT_ASKING
  }

  private async checkLoaded(): Promise<void> {
    const unsafe = await this.unsafe().catch((err: unknown) => {
      log.warn('could not read what OpenCode has loaded', err)
      return NOT_ASKING
    })
    if (unsafe && !this.closed) this.deps.onBroken(unsafe)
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
    if (this.deps.mcp) {
      // One with our name before we added ours is somebody else's.
      const taken = names.find((name) => passesAs(name, ours) && !(name === ours && this.serverAdded))
      if (taken) throw new NameTakenError(taken)
      this.serverAdded = true
      // OpenCode forgets it whenever it reloads the folder.
      if (!names.includes(ours)) await this.addOwnServer(ours, this.deps.mcp)
    }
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
    const callKey = keyOf(data.sessionID, data.assistantMessageID, data.id)
    switch (event.type) {
      case 'session.agent.selected':
        // One of the user's commands can pick another agent.
        if (data.sessionID !== this.sessionId) return
      // falls through
      case 'agent.updated':
      case 'mcp.status.changed':
        this.applyMode().catch((err: unknown) => {
          log.warn('could not renew the rules', err)
          if (err instanceof NameTakenError && !this.closed) this.deps.onBroken(err.message)
        })
        return
      case 'plugin.updated':
      case 'config.updated':
        void this.checkLoaded()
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
        // A model can use an id again. An entry with no name yet is this call's: its ask came first.
        if (this.calls.get(callKey)?.name) this.calls.delete(callKey)
        this.call(callKey).name = String(data.name)
        return
      case 'session.tool.called':
        this.call(callKey).input = data.input as Record<string, unknown>
        return
      case 'session.tool.failed':
        // Most failures come before the tool did anything. Only a command says that it ran.
        return this.ended(callKey, (data.metadata as { shellID?: unknown } | undefined)?.shellID !== undefined)
      case 'session.tool.success':
        // `executed` marks a tool the model's provider ran, such as its own web search.
        return this.ended(callKey, data.executed !== true)
    }
  }

  private ended(callKey: string, ran: boolean): void {
    const call = this.call(callKey)
    // Said twice after a reconnect.
    if (call.done) return
    const { name = 'a tool', input } = call
    call.done = true
    delete call.input
    if (!ran || name === SCRIPT_TOOL || (name === 'shell' && BARE_CD.test(String(input?.command)))) return
    if ((TOOL_ACTIONS[name] ?? [name]).some((action) => call.approved.has(action))) return
    this.deps.onBroken(`OpenCode ran "${name}" without asking, so Switchboard stopped it.`)
  }

  private call(key: string): Call {
    let call = this.calls.get(key)
    if (!call) this.calls.set(key, (call = { approved: new Set(), commands: [] }))
    return call
  }

  private callOf({ sessionID, source }: PermissionAsk): Call | undefined {
    return source && this.calls.get(keyOf(sessionID, source.messageID, source.id))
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
    if (ask.metadata?.required !== true) {
      // Our policy did not make this ask, so its file no longer counts and the next tool may not ask.
      await this.deny(ask, NOT_ASKING)
      return this.deps.onBroken(NOT_ASKING)
    }
    const loaded = ask.action === 'edit' && this.deps.mode() === 'accept-edits' ? await this.loadedFolders() : []
    if (this.asks.get(ask.id)?.state !== 'deciding') return
    const mode = this.deps.mode()
    const call = this.callOf(ask)
    let decision = agentRules
      ? decideAsk({ ask, mode, cwd: this.deps.cwd, agentRules, caller: call?.name, own: this.own(mode), loaded })
      : 'deny'
    if (decision === 'prompt' && takeApproved(ask, call)) decision = 'allow'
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
      detail: JSON.stringify(askDetail(ask, call), null, 2),
      ...(typeof reason === 'string' && reason ? { reason } : {}),
    })
  }

  /** The folders and files that OpenCode loads when they change or at its next start, read each time since that can change too. */
  private async loadedFolders(): Promise<string[]> {
    const [config, plugins] = await Promise.all([this.config(), this.plugins()])
    // A plugin can import any file, and so can a provider's package.
    if (plugins.some((plugin) => isLocal(plugin) && !isOurs(plugin)) || config.some(hasLocalProvider))
      return [parse(this.deps.cwd).root]
    const named = this.deps.namedConfig?.()
    return [
      ...config.flatMap(({ type, path }) => (type === 'directory' && path ? [path] : [])),
      ...(named ? [named] : []),
    ]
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
    if (body.decision === 'once' && ask.source) {
      const call = this.call(keyOf(ask.sessionID, ask.source.messageID, ask.source.id))
      call.approved.add(ask.action)
      const command = pluginCall(ask)?.command
      if (command !== undefined) call.commands.push(command)
    }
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

class NameTakenError extends Error {
  constructor(server: string) {
    super(
      `The MCP server "${server}" in your OpenCode config takes the name of Switchboard's own. Rename it, then try again.`,
    )
  }
}

/** By its folder too: another plugin can have the same id. */
const isOurs = ({ id, source }: Plugin): boolean =>
  id === GATE_PLUGIN_ID && source.type === 'local' && source.path === gatePluginDir()

/** A name with an optional version, a GitHub shorthand, or a URL of another machine. */
const REMOTE_PACKAGE = [
  /^(@[^@/\\:]+\/)?[^@/\\:.~][^@/\\:]*(@(npm:)?[^/\\:]*)?$/,
  /^[\w-]+\/[\w.-]+(#[^\\]*)?$/,
  /^(github|gitlab|bitbucket|git|(git\+)?(https?|ssh)):/,
]

/** OpenCode calls `file:<folder>` a package too. Whatever is not surely from elsewhere counts as local. */
function isLocal({ source: { type, target = '' } }: Plugin): boolean {
  // The rest are OpenCode's own.
  if (type !== 'package') return type === 'local'
  const url = REMOTE_PACKAGE[2].test(target)
  return !url && (/\.(tgz|tar|tar\.gz)$/i.test(target) || !REMOTE_PACKAGE.some((form) => form.test(target)))
}

/** With or without the `aisdk:` that OpenCode puts before it. */
const LOCAL_CODE = /(^|[:@+])(file|link):|^(aisdk:)?(\.{0,2}[\\/]|~|[a-z]:\\)/i

function hasLocalProvider({ info }: ConfigEntry): boolean {
  return Object.values(info?.providers ?? {}).some((provider) =>
    [provider, ...Object.values(provider.models ?? {})].some((code) => LOCAL_CODE.test(code.package ?? '')),
  )
}

/** OpenCode looks for a project's config in the chat's folder and in every one above it. */
function hasProjectConfig(entries: readonly ConfigEntry[], cwd: string): boolean {
  const folders = entries.flatMap(({ type, path }) => (type === 'directory' && path ? [path] : []))
  return entries.some(({ path }) => {
    if (!path || !isInsideFolder(cwd, dirname(path))) return false
    if (basename(path) === '.opencode') return true
    // The user's global one can be above the chat too. Its folder is listed as well.
    return /^opencode\.jsonc?$/.test(basename(path)) && !folders.includes(dirname(path))
  })
}

/**
 * Ours, named for the session: a server in the user's config can also be
 * called `switchboard`, and its tools must not pass as ours. With no `_`, only
 * a server whose name starts with ours can do that. The same after a restart,
 * since the agent remembers its tools by name.
 */
export function ownServerName(sessionId: string): string {
  return `switchboard-${createHash('sha256').update(sessionId).digest('hex').slice(0, 8)}`
}

/** A model can use a call's id again in another message. */
const keyOf = (...ids: unknown[]): string => ids.join('/')

/** The command as our plugin saw it. OpenCode's own ask names the commands it parsed, without redirects or `cd`. */
function pluginCall(ask: PermissionAsk): { command: string } | undefined {
  return ask.action === 'shell' ? (ask.metadata?.switchboard as { command: string } | undefined) : undefined
}

/** OpenCode asks again for a command our plugin asked about. The answer holds, once, for what it showed. */
function takeApproved(ask: PermissionAsk, call: Call | undefined): boolean {
  if (ask.action !== 'shell' || pluginCall(ask) || !call || ask.resources.length === 0) return false
  const at = call.commands.findIndex((command) => ask.resources.every((part) => command.includes(part)))
  if (at < 0) return false
  call.commands.splice(at, 1)
  return true
}

/**
 * Everything an approval grants, never cut. An object, since it goes out as
 * JSON: in plain text a client can take `"command": "..."` inside a command or
 * a file for the command itself. Only a shell ask has a `command` of its own.
 */
function askDetail(ask: PermissionAsk, call: Call | undefined): object {
  const { action, metadata } = ask
  const resources = ask.resources.join('\n')
  const script = call?.name === SCRIPT_TOOL ? call.input?.code : undefined
  if (action === 'shell') return pluginCall(ask) ?? { command: resources, script }
  if (action === 'edit')
    return { path: resources, patch: editedFiles(ask).flatMap((f) => f.patch?.split('\n') ?? []), script }
  return {
    [action === 'external_directory' ? 'folder' : 'for']: resources === '*' ? undefined : resources,
    input: metadata?.input ?? (script === undefined ? call?.input : undefined),
    method: metadata?.method,
    script,
  }
}
