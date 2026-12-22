/**
 * One chat on OpenCode 2.x: its private server process, its OpenCode session,
 * the running turn and the messages held behind it.
 */
import { formatOpencodeModelLabel, inferModelTier, type ModelOption } from '@shared/models'
import type { TurnLimit } from '@shared/limit-resume'
import type { ProviderSkill } from '@shared/types'
import { NO_TOKENS, turnTokenCounts } from '@shared/spend'
import { stripSenderLine } from '@shared/sender-line'
import { joinTurnInput, takeQueuedBatch, type TurnDelivery, type TurnInput } from '@shared/turn-delivery'
import { createMainLogger } from '../../../../logger'
import { TurnNotAcceptedError } from '../../../durable-turn-acceptance'
import { takeTurnDuration } from '../../../turn-duration'
import type { ApprovalDecision, ProviderSession, RuntimeEvent, RuntimeMode, SessionStartOpts } from '../../../types'
import { withVisibleHistory, type VisibleHistoryState } from '../../../visible-history'
import { splitConfigModelId } from '../../acp/session-config'
import { followOpencodeEvents, type OpencodeEvent } from './event-stream'
import { LIMIT_WAIT_MS, limitOfError, OpencodeEventMapper, type OpencodeError } from './events'
import { OpencodeGate, ownServerName } from './gate'
import { OpencodeApiError, REQUEST_TIMEOUT_MS, type OpencodeServer } from './process'
import { OpencodeQuestions } from './questions'
import { OpencodeSubagents } from './subagents'

const log = createMainLogger('provider:opencode:chat')

const LABEL = 'OpenCode'
/** A stopped turn that has not ended by then is ended here, and its server killed. */
export const STOP_DEADLINE_MS = 3_000
/** OpenCode lists its models a moment after the first request for a folder. */
const MODELS_TIMEOUT_MS = 5_000
const MODELS_POLL_MS = 250
/** A command's template can run shell lines before its prompt goes out. */
const COMMAND_TIMEOUT_MS = 120_000

const STOPPED = 'Stopped.'
const PLAN_COMMAND_MESSAGE =
  'OpenCode commands can run shell lines of their own, so they do not run in plan mode. Switch the mode, then send it again.'

/** A session's rules until its gate has set those of the chat's mode. */
const DENY_ALL_TOOLS = [{ action: '*', resource: '*', effect: 'deny' }]

interface OpencodeModel {
  id: string
  providerID: string
  name: string
  variants?: Array<{ id: string }>
  limit?: { context?: number }
}

interface QueuedTurn extends TurnInput {
  id?: string
  runtimeMode?: RuntimeMode
}

interface RunningTurn {
  /** OpenCode took a message in since the turn began, so the next end is this turn's. */
  delivered: boolean
  /** OpenCode began it by itself. */
  own?: true
  ended?: true
  /** It ended before OpenCode was done with it. */
  cut?: true
  stopping?: true
  /** The usage limit it sleeps on: its end is reported as that limit. */
  limit?: { message: string; limit: TurnLimit }
}

interface TurnEnd {
  /** OpenCode ended it by itself, and goes on with what it has not read. */
  finished?: true
  error?: string
  limit?: TurnLimit | null
  signedOut?: true
}

/** OpenCode, or the chat's mode, will not run this command: sending it again would not help. */
class CommandRefusedError extends TurnNotAcceptedError {}

export interface OpencodeChatDeps {
  start(): Promise<OpencodeServer>
  /** The file of the user's own that `OPENCODE_CONFIG` names, as the last start found it. */
  namedConfig?(): string | null
  /** What the user runs in a terminal to sign in for these chats. */
  signInCommand(): string
  /** The first message of a session went out. */
  onFirstPrompt(input: { sessionId: string; message: string; session: ProviderSession }): Promise<void>
}

export class OpencodeChat implements VisibleHistoryState {
  readonly session: ProviderSession
  resumed = false
  needsVisibleHistory?: boolean
  portableHistory?: () => Promise<string | null>
  turnStartedAt: number | null = null

  private server: OpencodeServer | null = null
  private gate: OpencodeGate | null = null
  private questions: OpencodeQuestions | null = null
  private subagents: OpencodeSubagents | null = null
  private commands: ProviderSkill[] = []
  private skills: Array<ProviderSkill & { id: string }> = []
  private stopEvents: () => void = () => {}
  private connecting: Promise<void> | null = null
  private closed = false
  private sessionId: string | null
  /** The last logged event applied, so a replay adds only what was missed. */
  private lastSeq: number | null = null
  private readonly mapper: OpencodeEventMapper
  private models: OpencodeModel[] = []
  private turn: RunningTurn | null = null
  /** The turn whose message is on its way to OpenCode. */
  private starting: RunningTurn | null = null
  private queue: QueuedTurn[] = []
  private queueHeld = false
  private turnInput?: TurnInput
  /** Taken by OpenCode mid-turn and not read yet, by inbox id. */
  private readonly steers = new Map<string, TurnInput>()
  /** Read before OpenCode answered the send. */
  private readonly read = new Set<string>()
  private clearing: Promise<unknown> = Promise.resolve()
  /** What the agent never read (a signed-out account, a Stop): sent on resume, or before the next message. */
  private kept: TurnInput[] = []
  /** The user asked for all of `kept`: the next one goes when this turn ends. */
  private resending = false
  private prompted = false

  constructor(
    private readonly opts: SessionStartOpts,
    resumeId: string | null,
    private readonly emit: (event: RuntimeEvent) => void,
    private readonly deps: OpencodeChatDeps,
  ) {
    this.sessionId = resumeId
    this.portableHistory = opts.portableHistory
    this.mapper = new OpencodeEventMapper(opts.threadId)
    this.session = {
      threadId: opts.threadId,
      provider: 'opencode',
      status: 'connecting',
      model: opts.model,
      runtimeMode: opts.runtimeMode ?? 'sandbox',
      cwd: opts.cwd,
      createdAt: Date.now(),
      instanceId: opts.instanceId,
      canSteer: true,
    }
  }

  private get threadId(): string {
    return this.opts.threadId
  }

  private get busy(): boolean {
    return this.turn !== null || this.starting !== null
  }

  // ─── The server and its session ──────────────────────────────

  async start(): Promise<void> {
    this.setStatus('connecting')
    await this.connect()
    this.setStatus('idle')
  }

  /** The running server, started again first when the last one ended. */
  private async live(): Promise<{ server: OpencodeServer; sessionId: string }> {
    // While it connects, its permission rules are not proven yet.
    if (this.connecting || !this.server) await this.connect()
    if (!this.server || !this.sessionId) throw new Error(`${LABEL} session was closed`)
    return { server: this.server, sessionId: this.sessionId }
  }

  private connect(): Promise<void> {
    this.connecting ??= this.openServer().finally(() => (this.connecting = null))
    return this.connecting
  }

  private async openServer(): Promise<void> {
    const server = await this.deps.start()
    try {
      const sessionId = await this.openSession(server)
      if (this.closed) throw new Error(`${LABEL} session was closed`)
      this.server = server
      this.sessionId = sessionId
      this.session.sessionId = sessionId
      const gate = this.openGate(server, sessionId)
      this.gate = gate
      this.mapper.ownServer = ownServerName(sessionId)
      this.questions = new OpencodeQuestions(server, this.threadId, this.emit)
      this.subagents = new OpencodeSubagents(this.threadId, sessionId)
      await gate.open()
      await this.follow(server)
    } catch (err) {
      this.release(`${LABEL} could not start.`)
      void server.close()
      throw err
    }
    void server.exited.then(() => {
      if (this.server === server && !server.closing) this.lost(server, `${LABEL} stopped unexpectedly.`)
    })
    this.publishVariants()
    void this.loadCommands(server)
  }

  private openGate(server: OpencodeServer, sessionId: string): OpencodeGate {
    return new OpencodeGate(server, sessionId, {
      threadId: this.threadId,
      cwd: this.opts.cwd,
      mcp: this.opts.switchboardMcp,
      mode: () => this.session.runtimeMode,
      stopping: () => this.turn?.stopping ?? false,
      namedConfig: this.deps.namedConfig,
      emit: this.emit,
      onBroken: (reason) => {
        if (this.server === server) this.lost(server, reason)
      },
    })
  }

  private async openSession(server: OpencodeServer): Promise<string> {
    await this.loadModels(server)
    const model = this.modelRef(this.session.model)
    if (this.sessionId) {
      const path = `/api/session/${this.sessionId}`
      try {
        await server.request('GET', path)
        await server.request('PATCH', path, { permissions: DENY_ALL_TOOLS })
        // Messages an earlier server never read must not run with the next one.
        for (const item of await server.request<Array<{ id: string }>>('GET', `${path}/inbox`))
          await server.request('DELETE', `${path}/inbox/${item.id}`)
        if (model) await server.request('POST', `${path}/model`, { model })
        this.resumed = true
        return this.sessionId
      } catch (err) {
        const reason = err instanceof Error ? err.message : String(err)
        log.warn(`could not resume ${this.sessionId}, starting a new session: ${reason}`)
        this.needsVisibleHistory = true
        this.resumed = false
        this.lastSeq = null
        this.emit({
          type: 'error',
          threadId: this.threadId,
          message: `Could not resume ${LABEL} session ${this.sessionId}; this chat continues in a new session with the visible conversation as context. ${reason}`,
        })
      }
    }
    const created = await server.request<{ id: string }>('POST', '/api/session', {
      location: { directory: this.opts.cwd },
      permissions: DENY_ALL_TOOLS,
      ...(model ? { model } : {}),
    })
    this.emit({ type: 'session', threadId: this.threadId, sessionId: created.id })
    return created.id
  }

  /** Resolves once the event stream is open. */
  private follow(server: OpencodeServer): Promise<void> {
    return new Promise((opened, failed) => {
      this.stopEvents = followOpencodeEvents(server, {
        onOpen: () => this.catchUp(server).then(opened),
        onEvent: (event) => this.onEvent(event),
        onLost: () => {
          failed(new Error(`${LABEL} did not open its event stream`))
          if (this.server === server) this.lost(server, `${LABEL} stopped answering.`)
        },
      })
    })
  }

  /** Applies what the session logged while no stream was open. */
  private async catchUp(server: OpencodeServer): Promise<void> {
    await Promise.all([this.gate?.catchUp(), this.questions?.catchUp(this.opts.cwd)])
    const since = this.lastSeq
    if (since === null && !this.turn) return
    const from = this.turnStartedAt ?? 0
    const query = since === null ? '' : `?after=${since}`
    await server.stream(
      `/api/experimental/session/${this.sessionId}/log${query}`,
      AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      (raw) => {
        const event = raw as OpencodeEvent
        // Without a last event the log starts at the session's beginning.
        if (event.durable && (since !== null || (event.created ?? 0) >= from)) this.onEvent(event)
      },
    )
  }

  /** Lets go of the server: the next message starts another one on the same session. */
  private release(reason: string): OpencodeServer | null {
    const server = this.server
    this.server = null
    this.gate?.close(reason)
    this.gate = null
    this.questions?.expire(reason)
    this.questions = null
    this.subagents?.stopAll().forEach(this.emit)
    this.subagents = null
    this.stopEvents()
    return server
  }

  private lost(server: OpencodeServer, reason: string): void {
    log.warn(`${reason} ${this.threadId}`)
    this.release(reason)
    server.kill()
    if (this.turn) this.endTurn({ error: `${reason} Send a message to continue.` })
  }

  async close(): Promise<void> {
    this.closed = true
    this.turn = null
    for (const turn of this.queue.splice(0)) this.dequeued(turn, 'dropped')
    await this.release('The session ended.')?.close()
  }

  // ─── Models ──────────────────────────────────────────────────

  private async loadModels(server: OpencodeServer): Promise<void> {
    const path = `/api/model?location[directory]=${encodeURIComponent(this.opts.cwd)}`
    const wanted = this.session.model
    const deadline = Date.now() + MODELS_TIMEOUT_MS
    for (;;) {
      this.models = await server.request<OpencodeModel[]>('GET', path)
      if (wanted ? this.modelOf(wanted) : this.models.length > 0) return
      if (Date.now() > deadline) return log.warn(`${LABEL} does not list the model this chat uses`, { model: wanted })
      await new Promise((wait) => setTimeout(wait, MODELS_POLL_MS))
    }
  }

  private split(id: string): { model: string; variant: string } {
    return splitConfigModelId(
      id,
      this.models.map((m) => `${m.providerID}/${m.id}`),
    )
  }

  private modelOf(id: string): OpencodeModel | undefined {
    const { model } = this.split(id)
    return this.models.find((m) => `${m.providerID}/${m.id}` === model)
  }

  private modelRef(id: string | undefined): { providerID: string; id: string; variant?: string } | null {
    if (!id) return null
    const { model, variant } = this.split(id)
    const slash = model.indexOf('/')
    if (slash < 0) return null
    return { providerID: model.slice(0, slash), id: model.slice(slash + 1), ...(variant ? { variant } : {}) }
  }

  private publishVariants(): void {
    const id = this.session.model
    const model = id && this.modelOf(id)
    if (!id || !model) return
    this.emit({
      type: 'model.variants',
      threadId: this.threadId,
      modelId: `${model.providerID}/${model.id}`,
      availableVariants: (model.variants ?? []).map((v) => v.id),
      currentVariant: this.split(id).variant,
    })
  }

  listModels(): ModelOption[] {
    return this.models.map((m) => {
      const id = `${m.providerID}/${m.id}`
      return { id, label: formatOpencodeModelLabel(id), tier: inferModelTier(id) }
    })
  }

  async setModel(id: string): Promise<void> {
    this.session.model = id
    const ref = this.modelRef(id)
    // Without a server, the next start sets it.
    if (ref && this.server) await this.server.request('POST', `/api/session/${this.sessionId}/model`, { model: ref })
    this.publishVariants()
  }

  // ─── Permissions ─────────────────────────────────────────────

  async setRuntimeMode(mode: RuntimeMode): Promise<void> {
    if (mode === this.session.runtimeMode) return
    this.session.runtimeMode = mode
    try {
      await this.gate?.applyMode()
    } catch (err) {
      // Each ask is still answered by the new mode.
      log.warn('could not give OpenCode the rules of the new mode', err)
    }
  }

  async respond(requestId: string, decision: ApprovalDecision, reason?: string): Promise<void> {
    await this.gate?.respond(requestId, decision, reason)
  }

  hasPendingRequest(): boolean {
    return (this.gate?.hasCard ?? false) || (this.questions?.waiting ?? false)
  }

  async answerQuestion(requestId: string, answers: string[][]): Promise<void> {
    await this.questions?.answer(requestId, answers)
  }

  // ─── Commands and skills ─────────────────────────────────────

  private async loadCommands(server: OpencodeServer): Promise<void> {
    const query = `?location[directory]=${encodeURIComponent(this.opts.cwd)}`
    try {
      const [commands, skills] = await Promise.all([
        server.request<Array<{ name: string; description?: string }>>('GET', `/api/command${query}`),
        server.request<Array<{ id: string; description?: string }>>('GET', `/api/skill${query}`),
      ])
      const source = 'opencode' as const
      this.commands = commands.map(({ name, description }) => ({ name, description, source }))
      this.skills = skills.map(({ id, description }) => ({ id, name: id, description, source }))
    } catch (err) {
      log.warn('could not read the commands and skills', err)
    }
  }

  listSkills(): ProviderSkill[] {
    const compact: ProviderSkill = { name: 'compact', description: 'Summarize the conversation', source: 'opencode' }
    return [compact, ...this.commands, ...this.skills.map(({ id: _, ...skill }) => skill)]
  }

  // ─── Turns ───────────────────────────────────────────────────

  async send(turn: QueuedTurn, delivery: TurnDelivery | undefined): Promise<void> {
    if (!this.busy) {
      try {
        return await this.beginAfterKept(turn)
      } catch (err) {
        // What was queued behind it would wait with no word.
        this.holdQueue(err instanceof Error ? err.message : String(err))
        throw err
      }
    }
    if (delivery !== 'queue') return this.steer(turn)
    // A message joining an empty queue starts a new one, not held.
    if (this.queue.length === 0) this.queueHeld = false
    this.queue.push(turn)
    if (turn.id) this.emit({ type: 'turn.queued', threadId: this.threadId, messageId: turn.id })
  }

  /** Starts a turn for `turn`, or for the oldest kept message with the others and then `turn` behind it, a turn each. */
  private async beginAfterKept(turn: QueuedTurn): Promise<void> {
    for (;;) {
      const { kept } = this
      const last = kept.at(-1)
      // Its mode applies now, and must not be set again when its own turn comes.
      const input: TurnInput = { message: turn.message, images: turn.images }
      const joined = last && joinTurnInput(last, input)
      const [first, ...rest] = joined ? [...kept.slice(0, -1), joined] : [...kept, input]
      try {
        return await this.begin({ ...turn, message: first.message, images: first.images }, rest)
      } catch (err) {
        if (!(err instanceof CommandRefusedError) || kept.length === 0) throw err
        this.dropRefused(this.kept.shift()!, err)
      }
    }
  }

  /** It would hold up every message behind it. */
  private dropRefused(input: TurnInput, err: CommandRefusedError): void {
    const message = `Not sent: ${stripSenderLine(input.message)}\n\n${err.message}`
    this.emit({ type: 'error', threadId: this.threadId, message })
  }

  /** `rest` is what stays kept, to be sent after this turn. */
  private async begin(turn: QueuedTurn, rest: TurnInput[]): Promise<void> {
    const running: RunningTurn = { delivered: false }
    this.starting = running
    const before = this.kept
    let took = false
    try {
      const { server, sessionId } = await this.live()
      const input: TurnInput = { message: turn.message, images: turn.images }
      if (turn.runtimeMode) await this.setRuntimeMode(turn.runtimeMode)
      await this.clearing
      if (running.stopping) throw new TurnNotAcceptedError(STOPPED)
      this.turnInput = input
      this.turnStartedAt = Date.now()
      this.kept = rest
      this.resending = rest.length > 0
      took = true
      this.turn = running
      this.setStatus('running')
      await this.deliver(server, sessionId, input, running)
      // A Stop that came before OpenCode had the message found nothing to stop.
      if (running.stopping && this.turn === running) void this.stopTurn(running)
      this.firstPrompt(sessionId, input.message)
    } catch (err) {
      // The server went away with the message: that already ended the turn.
      if (running.ended) return
      if (took) this.kept = before
      this.resending = false
      this.turn = null
      this.turnStartedAt = null
      if (!this.closed) this.setStatus('idle')
      this.takeBackSteers()
      if (err instanceof TurnNotAcceptedError) throw err
      // It may have the message after all; a new server drops it unread.
      const server = this.release('The message could not be sent.')
      server?.kill()
      throw new TurnNotAcceptedError(err instanceof Error ? err.message : `${LABEL} refused the message`, {
        cause: err,
      })
    } finally {
      this.starting = null
    }
    // It ended before OpenCode answered the send.
    if (!this.turn) this.drain()
  }

  /** Sends one message as what it is: a compaction, a command, a skill or plain text. Returns its inbox id, if it has one. */
  private async deliver(
    server: OpencodeServer,
    sessionId: string,
    input: TurnInput,
    running: RunningTurn,
    steer = false,
  ): Promise<string | undefined> {
    if (running.stopping) throw new TurnNotAcceptedError(STOPPED)
    const path = `/api/session/${sessionId}`
    const files = (input.images ?? []).map((image, i) => ({ uri: image.url, name: `image-${i + 1}` }))
    const body = { ...(files.length > 0 ? { files } : {}), ...(steer ? { delivery: 'steer' } : {}) }
    const [, name, args = ''] = /^\/(\S+)(?:\s+([\s\S]*))?$/.exec(input.message.trim()) ?? []
    if (name === 'compact') return (await server.request<{ id: string }>('POST', `${path}/compact`, {})).id
    if (this.commands.some((command) => command.name === name)) {
      if (this.session.runtimeMode === 'plan') throw new CommandRefusedError(PLAN_COMMAND_MESSAGE)
      try {
        await server.request('POST', `${path}/command`, { name, text: args, ...body }, COMMAND_TIMEOUT_MS)
      } catch (err) {
        // The command's own answer, such as "No goal is set." The server is fine.
        if (err instanceof OpencodeApiError) throw new CommandRefusedError(err.message, { cause: err })
        throw err
      }
      if (!steer) await this.endIfIdle(server, sessionId, running)
      return undefined
    }
    const skill = this.skills.find((s) => s.name === name)
    const { needsVisibleHistory } = this
    const text = await withVisibleHistory(this, this.threadId, skill ? args : input.message)
    if (running.stopping) {
      this.needsVisibleHistory = needsVisibleHistory
      throw new TurnNotAcceptedError(STOPPED)
    }
    const skills = skill ? { skills: [{ id: skill.id }] } : {}
    return (await server.request<{ id: string }>('POST', `${path}/prompt`, { text, ...body, ...skills })).id
  }

  /** A command may start nothing, such as one that only changes a setting. */
  private async endIfIdle(server: OpencodeServer, sessionId: string, running: RunningTurn): Promise<void> {
    const [active, inbox] = await Promise.all([
      server.request<Record<string, unknown>>('GET', '/api/session/active'),
      server.request<unknown[]>('GET', `/api/session/${sessionId}/inbox`),
    ])
    if (this.turn !== running || running.delivered || sessionId in active || inbox.length > 0) return
    this.endTurn({ finished: true })
  }

  /** Hands a message to the running turn, which reads it before its next step. */
  private async steer(turn: QueuedTurn): Promise<void> {
    const { turn: running, server, sessionId } = this
    if (!running || running.stopping || !server || !sessionId || this.mapper.compacting)
      throw new TurnNotAcceptedError(`${LABEL} cannot take another message right now`)
    if (turn.runtimeMode) await this.setRuntimeMode(turn.runtimeMode)
    const input = { message: turn.message, images: turn.images }
    let id: string | undefined
    try {
      id = await this.deliver(server, sessionId, input, running, true)
    } catch (err) {
      if (err instanceof TurnNotAcceptedError) throw err
      throw new TurnNotAcceptedError(`${LABEL} refused the message`, { cause: err })
    }
    if (!id || this.read.delete(id)) return
    this.steers.set(id, input)
    // The turn was stopped while this was on its way.
    if (running.cut) this.takeBackSteers()
  }

  async promote(id: string): Promise<boolean> {
    const index = this.queue.findIndex((turn) => turn.id === id)
    const running = this.turn
    if (index < 0 || !running) return false
    const [turn] = this.queue.splice(index, 1)
    try {
      await this.steer(turn)
    } catch (err) {
      this.queue.splice(index, 0, turn)
      // The turn ended or was stopped without it.
      if (running.stopping || running.ended) this.holdQueue(err instanceof Error ? err.message : String(err))
      throw err
    }
    this.dequeued(turn, 'promoted')
    return true
  }

  /** Behind what is kept, and joined to it only when both are plain text: a command would take the rest as its arguments. */
  private keep(input: TurnInput): void {
    const last = this.kept.at(-1)
    const joined = last && joinTurnInput(last, input)
    if (joined) this.kept.pop()
    this.kept.push(joined || input)
  }

  /** What OpenCode has not read when a turn is cut short waits here, and goes before the next message. */
  private takeBackSteers(): void {
    const { server, sessionId } = this
    const ids = [...this.steers.keys()]
    this.steers.forEach((steer) => this.keep(steer))
    this.steers.clear()
    // A server that is gone drops its inbox at the next start.
    if (server)
      this.clearing = Promise.all(
        ids.map((id) => server.request('DELETE', `/api/session/${sessionId}/inbox/${id}`)),
      ).catch((err: unknown) => log.warn('a message sent mid-turn may arrive twice', err))
  }

  private firstPrompt(sessionId: string, message: string): void {
    if (this.prompted) return
    this.prompted = true
    this.deps
      .onFirstPrompt({ sessionId, message: stripSenderLine(message), session: this.session })
      .catch((err: unknown) => log.warn('first-prompt hook failed', err))
  }

  private onEvent(event: OpencodeEvent): void {
    if (event.type === 'model.updated') return this.refreshModels()
    if (event.type === 'command.updated' || event.type === 'skill.updated') {
      if (this.server) void this.loadCommands(this.server)
      return
    }
    this.gate?.onEvent(event)
    this.questions?.onEvent(event)
    this.subagents?.map(event).forEach(this.emit)
    const parentToolCallId = this.subagents?.callOf(event.data?.sessionID)
    if (parentToolCallId) return this.onSubagentEvent(event, parentToolCallId)
    if (event.data?.sessionID !== this.sessionId) return
    if (event.durable) {
      if (this.lastSeq !== null && event.durable.seq <= this.lastSeq) return
      this.lastSeq = event.durable.seq
    }
    const error = event.data.error as OpencodeError | undefined
    switch (event.type) {
      case 'session.execution.started':
        // A turn nobody here sent, such as OpenCode's own follow-up.
        if (!this.turn) {
          this.turn = { delivered: true, own: true }
          this.turnStartedAt = Date.now()
          this.setStatus('running', true)
        }
        return
      case 'session.inbox.delivered':
        if (this.turn) this.turn.delivered = true
        if (!this.steers.delete(String(event.data.inboxID))) this.read.add(String(event.data.inboxID))
        return
      case 'session.execution.succeeded':
        // The end of an earlier run; ours is still to start.
        if (this.turn?.delivered) this.endTurn({ finished: true })
        return
      case 'session.execution.interrupted':
        if (this.turn) this.endTurn({})
        return
      case 'session.execution.failed':
        if (this.turn)
          this.endTurn({
            error: error?.message ?? `${LABEL} could not finish the turn.`,
            limit: limitOfError(error, event.created ?? Date.now()),
            ...(this.lacksSignIn(error) ? { signedOut: true as const } : {}),
          })
        return
      case 'session.retry.scheduled': {
        const at = Number(event.data.at)
        if (!this.turn || this.turn.limit || at - (event.created ?? Date.now()) < LIMIT_WAIT_MS) return
        this.turn.limit = {
          message: error?.message ?? `${LABEL} reached a usage limit.`,
          limit: { limitClass: 'usage_limit', resetAt: at },
        }
        void this.stopTurn(this.turn)
        return
      }
    }
    if (!this.turn) return
    for (const out of this.mapper.map(event, (id) => this.modelOf(id)?.limit?.context)) this.emit(out)
  }

  /** Its steps show under its call. Its words come back in the agent's own report. */
  private onSubagentEvent(event: OpencodeEvent, parentToolCallId: string): void {
    if (!event.type.startsWith('session.tool.')) return
    for (const out of this.mapper.map(event, () => undefined))
      if (out.type === 'tool.started' || out.type === 'tool.completed') this.emit({ ...out, parentToolCallId })
  }

  private refreshModels(): void {
    const server = this.server
    if (!server) return
    const path = `/api/model?location[directory]=${encodeURIComponent(this.opts.cwd)}`
    server.request<OpencodeModel[]>('GET', path).then(
      (models) => (this.models = models),
      (err: unknown) => log.warn('could not read the model list again', err),
    )
  }

  /** Without a sign-in for its provider OpenCode does not list a model, and says only that it is unavailable. */
  private lacksSignIn(error: OpencodeError | undefined): boolean {
    if (error?.type === 'provider.auth') return true
    return error?.type === 'provider.no-route' && !this.modelOf(this.session.model ?? '')
  }

  private endTurn(end: TurnEnd): void {
    const turn = this.turn
    if (!turn) return
    this.turn = null
    turn.ended = true
    if (!end.finished) turn.cut = true
    const { threadId } = this
    const message = turn.limit?.message ?? end.error
    const limit = turn.limit?.limit ?? end.limit ?? null
    this.mapper.endCompaction().forEach(this.emit)
    // Ahead of what was to follow it.
    if (end.signedOut && !turn.own && this.turnInput) this.kept = [this.turnInput, ...this.kept]
    if (!end.finished) {
      this.resending = false
      this.takeBackSteers()
    }
    this.read.clear()
    if (message) {
      const resetAt = limit?.resetAt ?? null
      this.emit({
        type: 'error',
        threadId,
        message: end.signedOut
          ? `${message.replace(/\.?$/, '.')} OpenCode 2 chats in Switchboard need their own sign-in. Run this in a terminal, then send a message: \`${this.deps.signInCommand()}\``
          : message,
        ...(resetAt !== null ? { usageLimitRow: { agent: LABEL, resetAt } } : {}),
        ...(end.signedOut ? { signedOut: true as const } : {}),
      })
      this.holdQueue(message)
    }
    const durationMs = takeTurnDuration(this)
    const turnUsage = this.mapper.takeUsage() ?? NO_TOKENS
    this.emit({
      type: 'turn.completed',
      threadId,
      ...(durationMs !== undefined ? { durationMs } : {}),
      turnUsage,
      ...turnTokenCounts(turnUsage),
      ...(limit ? { limit } : {}),
    })
    this.setStatus(message ? 'error' : 'idle')
    // A running server keeps the sign-ins it started with.
    if (end.signedOut) void this.release('OpenCode is signed out.')?.close()
    this.drain()
  }

  async interrupt(): Promise<void> {
    // Stop means stop: queued messages wait for Resume or Cancel.
    this.holdQueue(STOPPED)
    if (this.turn) await this.stopTurn(this.turn)
    // Its server is still starting, so there is nothing to stop but the send.
    else if (this.starting) this.starting.stopping = true
  }

  /** See `ProviderAdapter.idleHolds`. */
  async idleHolds(): Promise<string[]> {
    const { server, sessionId } = this
    const jobs = server
      ? await server.request<Array<{ status: string }>>(
          'GET',
          `/api/experimental/job?sessionID=${sessionId}&descendants=true`,
        )
      : []
    const holds: Array<[boolean, string]> = [
      [!this.server, 'no_process'],
      [!this.sessionId, 'no_resume'],
      [this.busy || this.connecting !== null, 'turn'],
      [this.queue.length > 0, 'queued'],
      [this.kept.length > 0, 'kept_message'],
      [this.hasPendingRequest(), 'card'],
      [this.mapper.compacting, 'compacting'],
      [jobs.some((job) => job.status === 'running'), 'background_command'],
    ]
    return holds.filter(([held]) => held).map(([, why]) => why)
  }

  /** Asks OpenCode to stop, and ends the turn here when it does not. */
  private async stopTurn(turn: RunningTurn): Promise<void> {
    turn.stopping = true
    const server = this.server
    if (!server) return
    this.gate?.refuseAll(STOPPED)
    this.questions?.expire(STOPPED)
    setTimeout(() => {
      if (this.turn !== turn || this.server !== server) return
      log.warn(`${LABEL} did not end its turn ${STOP_DEADLINE_MS} ms after Stop; killing it: ${this.threadId}`)
      this.release(STOPPED)
      server.kill()
      this.endTurn({})
    }, STOP_DEADLINE_MS).unref()
    try {
      await server.request('POST', `/api/session/${this.sessionId}/interrupt`, undefined, STOP_DEADLINE_MS)
    } catch (err) {
      log.warn('interrupt failed', err)
    }
  }

  // ─── The queue ───────────────────────────────────────────────

  /** Starts the oldest held message, with the ones behind it that can join it. */
  private drain(): void {
    if (this.queueHeld || this.closed || this.starting) return
    if (this.resending)
      return void this.sendKept().catch((err: unknown) =>
        this.emit({
          type: 'error',
          threadId: this.threadId,
          message: `A message could not be sent: ${err instanceof Error ? err.message : String(err)}`,
        }),
      )
    const batch = takeQueuedBatch(this.queue)
    if (!batch) return
    const { turn, joined } = batch
    this.dequeued(turn, 'started')
    this.beginAfterKept(turn).then(
      () => joined.forEach((t) => this.dequeued(t, 'promoted')),
      (err: unknown) => {
        if (this.closed) return
        this.queue.unshift(...joined)
        const reason = err instanceof Error ? err.message : String(err)
        this.emit({
          type: 'error',
          threadId: this.threadId,
          message: `A queued message could not be sent: ${reason}`,
        })
        this.dequeued(turn, 'failed', reason)
        this.emit({ type: 'turn.completed', threadId: this.threadId })
        // The next one would most likely fail the same way.
        this.holdQueue('A queued message could not be sent.')
      },
    )
  }

  private dequeued(
    turn: QueuedTurn,
    reason: 'started' | 'promoted' | 'cancelled' | 'dropped' | 'failed',
    error?: string,
  ): void {
    if (!turn.id) return
    this.emit({
      type: 'turn.dequeued',
      threadId: this.threadId,
      messageId: turn.id,
      reason,
      ...(error ? { error } : {}),
    })
  }

  private holdQueue(reason: string): void {
    if (this.queueHeld || this.queue.length === 0) return
    this.queueHeld = true
    this.emit({ type: 'turn.queue-held', threadId: this.threadId, held: true, reason })
  }

  async resumeQueue(): Promise<boolean> {
    if (this.busy || (!this.queueHeld && this.kept.length === 0)) return false
    if (this.queueHeld) {
      this.queueHeld = false
      this.emit({ type: 'turn.queue-held', threadId: this.threadId, held: false })
    }
    if (this.kept.length === 0) this.drain()
    else await this.sendKept()
    return true
  }

  /** Sends the oldest kept message. The others follow, a turn each, before the queue. */
  private async sendKept(): Promise<void> {
    const [first, ...rest] = this.kept
    this.setStatus('running', true)
    try {
      await this.begin(first, rest)
    } catch (err) {
      this.emit({ type: 'turn.completed', threadId: this.threadId })
      if (err instanceof CommandRefusedError) {
        this.dropRefused(this.kept.shift()!, err)
        this.resending = this.kept.length > 0
        return this.drain()
      }
      this.holdQueue('Your message could not be sent.')
      throw err
    }
  }

  cancelQueued(id: string): boolean {
    const index = this.queue.findIndex((turn) => turn.id === id)
    if (index < 0) return false
    const [turn] = this.queue.splice(index, 1)
    this.dequeued(turn, 'cancelled')
    return true
  }

  private setStatus(status: ProviderSession['status'], newTurn?: true): void {
    this.session.status = status
    this.emit({ type: 'status', threadId: this.threadId, status, ...(newTurn ? { newTurn } : {}) })
  }
}
