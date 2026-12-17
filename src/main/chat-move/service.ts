/**
 * Moving a chat to another machine (Labs `multi_device_move`). Both ends run
 * this service; which half runs depends on the channel.
 *
 * Source (the machine the chat is on, asked by its desktop or a phone):
 *   prepare  - what moves, the target machines, and (asking the target) the
 *              account pick, the matching projects and the mode it arrives in.
 *   start    - records the move (idempotent by move id). With a turn running
 *              the chat is `pending` until it ends; a send cancels it. Then
 *              `departing`: export (masked history, pull request links,
 *              bookmarks, a git bundle of the working tree), hand it to the
 *              target, and on its answer `departed`.
 * Target (the machine the chat moves to, asked by the source only):
 *   prepare(role target) - accounts with identity, projects, models, mode cap.
 *   import   - bundle chunks, then the conversation. Idempotent by move id.
 *
 * The source dials the target itself, so a phone never relays the bundle.
 * The target decides the account check, the mode clamp and the model
 * fallback on its own; nothing the source sends widens them.
 */
import { trackAnalyticsEvent } from '../analytics'
import type { RuntimeMode } from '@shared/provider-events'
import {
  CHAT_MOVE_BUNDLE_MAX_BYTES,
  CHAT_MOVE_HISTORY_MAX_BYTES,
  ChatMoveChannels,
  clampMoveMode,
  departedBannerText,
  isMoveId,
  moveModelFallback,
  resolveMoveAccount,
  type ChatMovePrepareResult,
  type ChatMoveStartRequest,
  type ChatMoveChatStatus,
  type ChatReleaseRequest,
  type ChatTakeOverResult,
  type ChatMoveStatus,
  type ChatMoveTargetInfo,
  type ChatMoveTargetPrep,
  type MoveAccount,
  type MoveProjectChoice,
  type MoveTargetMachine,
} from '@shared/chat-move'
import type { ProjectIdentity } from '@shared/project-anchor'
import {
  createMove,
  failInterruptedMoves,
  getMoveUpdatedAt,
  getConversationMove,
  getMove,
  importMovedConversation,
  listMovableBookmarks,
  listMovablePullRequests,
  openMoveFor,
  rememberTargetAccount,
  rememberedTargetAccount,
  setConversationMoveState,
  transitionMove,
  type MovedBookmark,
  type MovedMessage,
  type MovedPullRequest,
} from '../db/chat-moves'
import { getConversationById, getConversationExecutionRoot, resolveRootThreadId } from '../db/conversations'
import { MoveBundleError, packWorktree, unpackIntoWorktree, type PackedBundle } from './git-bundle'
import { createMainLogger } from '../logger'

const log = createMainLogger('chat-move')

/** Raw bundle bytes per `chat-move:import` chunk frame (base64 grows it by a third). */
export const MOVE_CHUNK_BYTES = 8 * 1024 * 1024
const IMPORT_TIMEOUT_MS = 5 * 60_000
/** `AppChannels.GET_MACHINE_DESCRIPTOR`, open to any chat session. */
const DESCRIPTOR_CHANNEL = 'app:get-machine-descriptor'
const CALL_TIMEOUT_MS = 30_000
const STAGED_CHUNK_TTL_MS = 10 * 60_000
/** Bundle bytes the target holds for every move at once. */
const STAGED_TOTAL_MAX_BYTES = 2 * CHAT_MOVE_BUNDLE_MAX_BYTES

export interface MoveTargetClient {
  invoke<T>(channel: string, args: unknown[], timeoutMs: number): Promise<T>
  close(): void
}

export interface ChatMoveDeps {
  now(): number
  enabled(): boolean
  local(): { installId: string; label: string }
  userDataDir(): string
  /** The target's `chatMove.maxMode`, read on every import. */
  maxMoveMode(): RuntimeMode
  newConversationId(): string
  /** The chat's history as clients read it: saved secrets masked. */
  history(conversationId: string): Promise<MovedMessage[]>
  /** Masks the conversation's live secrets in any value. */
  mask<T>(conversationId: string, value: T): T
  turnRunning(conversationId: string): boolean
  hubBlocker(conversationId: string): string | null
  accounts(): Promise<MoveAccount[]>
  modelsFor(agentType: string, instanceId: string): string[]
  projects(): Array<{ path: string; name: string }>
  identity(path: string): Promise<ProjectIdentity>
  targets(): MoveTargetMachine[]
  openTarget(machineId: string): Promise<MoveTargetClient>
  publish(status: ChatMoveStatus): void
  pack?: typeof packWorktree
  unpack?: typeof unpackIntoWorktree
}

/** Asked of the target by the source's prepare. */
export interface TargetPrepareRequest {
  role: 'target'
  agentType: string
  sourceIdentity: Pick<ProjectIdentity, 'canonicalKey' | 'anchorId' | 'isGit'>
}

export interface MovePayload {
  moveId: string
  source: { installId: string; conversationId: string; label: string }
  agentType: string
  title: string
  createdAt: number
  statusLine: string | null
  instanceId: string
  runtimeMode: string | null
  model: string | null
  effort: string | null
  projectPath: string
  git: { sha256: string; chunks: number; bytes: number; branchHint: string } | null
  messages: MovedMessage[]
  pullRequests: MovedPullRequest[]
  bookmarks: MovedBookmark[]
}

export type ImportRequest =
  | { kind: 'chunk'; moveId: string; index: number; total: number; data: string }
  | { kind: 'commit'; payload: MovePayload }

export interface ImportResult {
  conversationId: string
  installId: string
  label: string
  runtimeMode: RuntimeMode
  model: string | null
  worktreePath: string | null
}

export class ChatMoveError extends Error {}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

/** History under the cap: images go first, then long tool output. */
export function boundHistory(messages: MovedMessage[], maxBytes = CHAT_MOVE_HISTORY_MAX_BYTES): MovedMessage[] {
  const size = (m: MovedMessage[]) => Buffer.byteLength(JSON.stringify(m))
  if (size(messages) <= maxBytes) return messages
  const noImages = messages.map(({ images: _images, ...m }) => m)
  if (size(noImages) <= maxBytes) return noImages
  const trimmed = noImages.map((m) =>
    Array.isArray(m.toolCalls)
      ? {
          ...m,
          toolCalls: (m.toolCalls as Array<Record<string, unknown>>).map((c) => ({
            ...c,
            output: typeof c.output === 'string' && c.output.length > 2000 ? `${c.output.slice(0, 2000)}...` : c.output,
          })),
        }
      : m,
  )
  if (size(trimmed) <= maxBytes) return trimmed
  throw new ChatMoveError('This chat is too long to move.')
}

export class ChatMoveService {
  /** Moves waiting for their chat's turn to end, by root conversation id. */
  private readonly pending = new Map<string, ChatMoveStartRequest>()
  private readonly running = new Set<string>()
  private readonly importing = new Map<string, Promise<ImportResult>>()
  private readonly staged = new Map<string, { chunks: Buffer[]; total: number; at: number }>()
  /** Exports the holder keeps for a machine taking a chat back, until it commits or cancels. */
  private readonly releases = new Map<string, { payload: MovePayload; bundle: Buffer | null }>()
  private readonly takingOver = new Map<string, Promise<ChatTakeOverResult>>()
  /** Install ids learned from machines whose row has none (SSH and IAP servers), by machine id. */
  private readonly learnedInstallIds = new Map<string, string>()

  constructor(private readonly deps: ChatMoveDeps) {
    try {
      const failed = failInterruptedMoves(deps.now(), 'Switchboard closed during the move. Move again.')
      if (failed > 0) log.info('moves interrupted by a quit marked failed', { failed })
    } catch (err) {
      log.warn('could not recover interrupted moves', err)
    }
  }

  private requireEnabled(): void {
    if (!this.deps.enabled()) throw new ChatMoveError('Moving chats is off. Turn it on in Settings > Labs.')
  }

  // ─── Source ──────────────────────────────────────────────────

  async prepare(req: { conversationId: string; targetMachineId?: string } | TargetPrepareRequest): Promise<unknown> {
    this.requireEnabled()
    if ('role' in req && req.role === 'target') return this.targetInfo(req)
    return this.prepareSource(req as { conversationId: string; targetMachineId?: string })
  }

  private async prepareSource(req: {
    conversationId: string
    targetMachineId?: string
  }): Promise<ChatMovePrepareResult> {
    const root = resolveRootThreadId(req.conversationId)
    const row = getConversationById(root)
    if (!row) throw new ChatMoveError('This chat is not stored here.')
    const execution = getConversationExecutionRoot(root)
    const executionRoot = execution?.worktreePath ?? row.project_path
    const identity = await this.deps.identity(executionRoot)
    const messages = await this.deps.history(root)
    const accounts = await this.deps.accounts()
    const sourceAccount = accounts.find((a) => a.instanceId === row.provider_instance_id) ?? null
    const move = getConversationMove(root)
    const blocker =
      move?.state === 'departed'
        ? `${departedBannerText(move.movedTo?.label)}.`
        : (this.deps.hubBlocker(root) ?? (messages.length === 0 ? 'An empty chat has nothing to move.' : null))
    const result: ChatMovePrepareResult = {
      conversationId: root,
      title: row.title,
      agentType: row.agent_type,
      instanceId: row.provider_instance_id ?? null,
      identityLabel: sourceAccount?.identityLabel ?? null,
      model: row.model ?? null,
      runtimeMode: row.runtime_mode ?? null,
      projectPath: row.project_path,
      executionRoot,
      isGit: identity.isGit,
      blocker,
      running: this.deps.turnRunning(root),
      travels: {
        messages: messages.length,
        pullRequests: listMovablePullRequests(root).length,
        bookmarks: listMovableBookmarks(root).length,
      },
      targets: this.deps.targets(),
      open: openMoveFor(root),
    }
    if (req.targetMachineId) {
      try {
        result.target = await this.askTarget(req.targetMachineId, row, sourceAccount, identity)
      } catch (err) {
        log.warn('target prepare failed', { machineId: req.targetMachineId, err: errorText(err) })
        result.target = { error: errorText(err) }
      }
    }
    return result
  }

  private async askTarget(
    machineId: string,
    row: {
      agent_type: string
      provider_instance_id?: string | null
      model?: string | null
      runtime_mode?: string | null
    },
    sourceAccount: MoveAccount | null,
    identity: ProjectIdentity,
  ): Promise<ChatMoveTargetPrep> {
    const client = await this.deps.openTarget(machineId)
    try {
      const request: TargetPrepareRequest = {
        role: 'target',
        agentType: row.agent_type,
        sourceIdentity: { canonicalKey: identity.canonicalKey, anchorId: identity.anchorId, isGit: identity.isGit },
      }
      const info = await client.invoke<ChatMoveTargetInfo>(ChatMoveChannels.PREPARE, [request], CALL_TIMEOUT_MS)
      const remembered = row.provider_instance_id
        ? rememberedTargetAccount(this.deps.local().installId, row.provider_instance_id, info.installId)
        : null
      const pick = resolveMoveAccount(
        { agentType: row.agent_type, identityKey: sourceAccount?.identityKey ?? null },
        info.accounts,
        remembered,
      )
      const models = pick.kind === 'missing-agent' ? [] : (info.modelsByInstance[pick.instanceId] ?? [])
      return {
        ...info,
        pick,
        mode: clampMoveMode(row.runtime_mode, info.maxMode),
        modelNote: moveModelFallback(row.model, models).note,
      }
    } finally {
      client.close()
    }
  }

  /** A chat's open move (for a dialog that reopens) and where it went or came from (its banner). */
  status(conversationId: string): ChatMoveChatStatus {
    return { open: openMoveFor(conversationId), move: getConversationMove(conversationId) ?? null }
  }

  async start(req: ChatMoveStartRequest): Promise<ChatMoveStatus> {
    this.requireEnabled()
    if (!isMoveId(req.moveId)) throw new ChatMoveError('invalid move id')
    if (req.scope !== 'git' && req.scope !== 'conversation') throw new ChatMoveError('invalid move scope')
    const root = resolveRootThreadId(req.conversationId)
    const existing = getMove(req.moveId, 'out')
    if (existing && existing.state !== 'failed') return existing
    if (existing) {
      // The target may hold the chat already (its answer was lost); a retry
      // with this id gets that copy back, so the source must not have changed.
      const failedAt = getMoveUpdatedAt(req.moveId, 'out') ?? 0
      if ((getConversationById(root)?.updated_at ?? 0) > failedAt) {
        throw new ChatMoveError('The chat changed after the move failed. Close this and move it again.')
      }
    }
    const blocker = this.deps.hubBlocker(root)
    if (blocker) throw new ChatMoveError(blocker)
    if (getConversationMove(root)?.state === 'departed') throw new ChatMoveError('This chat has already moved.')
    const other = openMoveFor(root)
    if (other && other.moveId !== req.moveId) return other
    const target = this.deps
      .targets()
      .find(
        (t) => t.machineId === req.targetMachineId || (!!req.targetInstallId && t.installId === req.targetInstallId),
      )
    if (!target?.connected) throw new ChatMoveError('The target machine is not connected.')
    const request = { ...req, conversationId: root, targetMachineId: target.machineId }
    const waiting = this.deps.turnRunning(root)
    const now = this.deps.now()
    if (existing) transitionMove(req.moveId, 'out', ['failed'], waiting ? 'pending' : 'departing', { now })
    else
      createMove({
        moveId: req.moveId,
        conversationId: root,
        direction: 'out',
        // The machine row id until the target answers with its install id.
        targetInstallId: req.targetMachineId,
        state: waiting ? 'pending' : 'departing',
        now,
      })
    setConversationMoveState(root, waiting ? 'pending' : 'departing')
    this.publish(req.moveId)
    if (waiting) {
      this.pending.set(root, request)
      log.info('move waits for the turn', { moveId: req.moveId })
    } else void this.run(request)
    return getMove(req.moveId, 'out')!
  }

  /** From the registry's turn ends: a pending move whose turn ended now runs. */
  onTurnEnded(threadId: string): void {
    const root = resolveRootThreadId(threadId)
    const req = this.pending.get(root)
    if (!req || this.deps.turnRunning(root)) return
    this.pending.delete(root)
    if (!transitionMove(req.moveId, 'out', ['pending'], 'departing', { now: this.deps.now() })) return
    setConversationMoveState(root, 'departing')
    this.publish(req.moveId)
    void this.run(req)
  }

  /**
   * The send gate (`ProviderRegistry.setMoveTurnGate`): a refusal for a chat
   * that left or is leaving; a pending move is cancelled by the send.
   */
  turnGate(threadId: string): string | null {
    let move
    try {
      move = getConversationMove(threadId)
    } catch (err) {
      log.warn('reading a chat move state failed; the send goes through', err)
      return null
    }
    if (!move?.state) return null
    if (move.state === 'departed') return `${departedBannerText(move.movedTo?.label)}. Continue the chat there.`
    if (move.state === 'departing') return 'This chat is moving to another machine.'
    const open = openMoveFor(threadId)
    if (open) this.cancel(open.moveId, 'A message was sent, so the move was cancelled.')
    return null
  }

  /** For every turn that is not the user's own send: refused while the chat is leaving or left. */
  leavingRefusal(threadId: string): string | null {
    try {
      const move = getConversationMove(threadId)
      if (move?.state === 'departed') return `${departedBannerText(move.movedTo?.label)}.`
      if (move?.state === 'departing') return 'This chat is moving to another machine.'
    } catch (err) {
      log.warn('reading a chat move state failed; the turn goes through', err)
    }
    return null
  }

  cancel(moveId: string, reason = 'Cancelled.'): ChatMoveStatus | null {
    const move = getMove(moveId, 'out')
    if (!move) return null
    if (!transitionMove(moveId, 'out', ['pending'], 'cancelled', { error: reason, now: this.deps.now() })) return move
    this.pending.delete(move.conversationId)
    setConversationMoveState(move.conversationId, null)
    this.publish(moveId)
    log.info('move cancelled', { moveId })
    return getMove(moveId, 'out')
  }

  /** The payload of a move, built on the source. */
  async exportMove(req: ChatMoveStartRequest): Promise<{ payload: MovePayload; bundle: Buffer | null }> {
    const root = resolveRootThreadId(req.conversationId)
    const row = getConversationById(root)
    if (!row) throw new ChatMoveError('This chat is not stored here.')
    const executionRoot = getConversationExecutionRoot(root)?.worktreePath ?? row.project_path
    let packed: PackedBundle | null = null
    if (req.scope === 'git') packed = await (this.deps.pack ?? packWorktree)(executionRoot, req.moveId)
    const messages = boundHistory(this.deps.mask(root, await this.deps.history(root)))
    const local = this.deps.local()
    const payload: MovePayload = {
      moveId: req.moveId,
      source: { installId: local.installId, conversationId: root, label: local.label },
      agentType: row.agent_type,
      title: this.deps.mask(root, row.title),
      createdAt: row.created_at,
      statusLine: row.status_line ? this.deps.mask(root, row.status_line) : null,
      instanceId: req.targetInstanceId,
      runtimeMode: row.runtime_mode ?? null,
      model: row.model ?? null,
      effort: row.reasoning_effort ?? null,
      projectPath: req.targetProjectPath,
      git: packed
        ? {
            sha256: packed.sha256,
            bytes: packed.bundle.length,
            chunks: Math.max(1, Math.ceil(packed.bundle.length / MOVE_CHUNK_BYTES)),
            branchHint: packed.sourceBranch ?? row.worktree_branch ?? 'chat',
          }
        : null,
      messages,
      pullRequests: listMovablePullRequests(root),
      bookmarks: this.deps.mask(root, listMovableBookmarks(root)),
    }
    return { payload, bundle: packed?.bundle ?? null }
  }

  private async run(req: ChatMoveStartRequest): Promise<void> {
    if (this.running.has(req.moveId)) return
    this.running.add(req.moveId)
    const root = req.conversationId
    let client: MoveTargetClient | null = null
    try {
      const { payload, bundle } = await this.exportMove(req)
      client = await this.deps.openTarget(req.targetMachineId)
      if (bundle && payload.git) {
        for (let i = 0; i < payload.git.chunks; i++) {
          const data = bundle.subarray(i * MOVE_CHUNK_BYTES, (i + 1) * MOVE_CHUNK_BYTES).toString('base64')
          const chunk: ImportRequest = { kind: 'chunk', moveId: req.moveId, index: i, total: payload.git.chunks, data }
          await client.invoke(ChatMoveChannels.IMPORT, [chunk], IMPORT_TIMEOUT_MS)
        }
      }
      const commit: ImportRequest = { kind: 'commit', payload }
      const result = await client.invoke<ImportResult>(ChatMoveChannels.IMPORT, [commit], IMPORT_TIMEOUT_MS)
      this.commitSource(req.moveId, result)
      trackAnalyticsEvent('chat_moved', { outcome: 'moved' })
      const sourceInstance = getConversationById(root)?.provider_instance_id
      if (sourceInstance)
        rememberTargetAccount(
          payload.source.installId,
          sourceInstance,
          result.installId,
          req.targetInstanceId,
          this.deps.now(),
        )
    } catch (err) {
      const message = err instanceof MoveBundleError || err instanceof ChatMoveError ? err.message : errorText(err)
      log.warn('move failed', { moveId: req.moveId, err: errorText(err) })
      transitionMove(req.moveId, 'out', ['pending', 'departing'], 'failed', { error: message, now: this.deps.now() })
      trackAnalyticsEvent('chat_moved', { outcome: 'failed' })
      setConversationMoveState(root, null)
      this.publish(req.moveId)
    } finally {
      client?.close()
      this.running.delete(req.moveId)
    }
  }

  /** Marks the source departed once the target holds the chat. Idempotent. */
  commitSource(moveId: string, result: Pick<ImportResult, 'conversationId' | 'installId' | 'label'>): ChatMoveStatus {
    const move = getMove(moveId, 'out')
    if (!move) throw new ChatMoveError('unknown move')
    if (move.state === 'departed') return move
    const now = this.deps.now()
    const moved = transitionMove(moveId, 'out', ['departing', 'releasing', 'failed'], 'departed', {
      targetConversationId: result.conversationId,
      targetInstallId: result.installId,
      now,
    })
    if (!moved) {
      throw new ChatMoveError(`the move is ${move.state}`)
    }
    setConversationMoveState(move.conversationId, 'departed', {
      installId: result.installId,
      conversationId: result.conversationId,
      label: result.label,
      at: now,
    })
    log.info('chat departed', { moveId })
    this.publish(moveId)
    return getMove(moveId, 'out')!
  }

  private publish(moveId: string): void {
    const status = getMove(moveId, 'out')
    if (!status) return
    try {
      this.deps.publish(status)
    } catch (err) {
      log.warn('publishing a move status failed', err)
    }
  }

  // ─── Taking a chat back ──────────────────────────────────────

  /**
   * A send in a departed chat here: take it back from the machine that holds
   * it now. Over this machine's own connection to the holder: the holder
   * releases it (its copy turns read-only), this machine imports it as a new
   * live chat, then the holder commits (departed). The departed row here then
   * points at the new chat, so lists show one copy. Answers the live chat the
   * message goes to. One take-over per chat at a time.
   */
  takeOver(conversationId: string, takeoverId: string): Promise<ChatTakeOverResult> {
    this.requireEnabled()
    if (!isMoveId(takeoverId)) throw new ChatMoveError('invalid move id')
    const root = resolveRootThreadId(conversationId)
    const running = this.takingOver.get(root)
    if (running) return running
    const work = this.runTakeOver(root, takeoverId).finally(() => this.takingOver.delete(root))
    this.takingOver.set(root, work)
    return work
  }

  private async runTakeOver(root: string, takeoverId: string): Promise<ChatTakeOverResult> {
    const local = this.deps.local()
    const row = getConversationById(root)
    const move = getConversationMove(root)
    if (!row || move?.state !== 'departed' || !move.movedTo?.conversationId) {
      throw new ChatMoveError('This chat is not on another machine.')
    }
    let holder = { installId: move.movedTo.installId, conversationId: move.movedTo.conversationId }
    let holderLabel = move.movedTo.label ?? 'the other machine'
    // Moved here again already (a take-over from another view): nothing to fetch.
    if (holder.installId === local.installId) return { conversationId: holder.conversationId }
    const accounts = await this.deps.accounts()
    const account =
      accounts.find((a) => a.instanceId === row.provider_instance_id && a.enabled && a.agentType === row.agent_type) ??
      accounts.find((a) => a.isDefault && a.enabled && a.agentType === row.agent_type) ??
      accounts.find((a) => a.enabled && a.agentType === row.agent_type)
    if (!account) throw new ChatMoveError(`No ${row.agent_type} account is enabled on this machine.`)
    const scope = (await this.deps.identity(row.project_path)).isGit ? 'git' : 'conversation'
    // The holder may have moved it on: follow it a few hops.
    for (let hop = 0; hop < 4; hop++) {
      const machine = await this.findTarget(holder.installId)
      if (!machine)
        throw new ChatMoveError(`This computer is not paired with ${holderLabel}, which holds this chat now.`)
      if (!machine.connected) {
        throw new ChatMoveError(
          `${machine.label} is not reachable, so the chat cannot come back yet. Your message is kept.`,
        )
      }
      holderLabel = machine.label
      const client = await this.deps.openTarget(machine.machineId)
      try {
        const there = await client.invoke<ChatMoveChatStatus>(
          ChatMoveChannels.STATUS,
          [holder.conversationId],
          CALL_TIMEOUT_MS,
        )
        if (there.move?.state === 'departed' && there.move.movedTo?.conversationId) {
          holder = { installId: there.move.movedTo.installId, conversationId: there.move.movedTo.conversationId }
          holderLabel = there.move.movedTo.label ?? holderLabel
          if (holder.installId === local.installId) return this.pointAt(root, holder.conversationId)
          continue
        }
        const req: ChatReleaseRequest = {
          moveId: takeoverId,
          conversationId: holder.conversationId,
          toInstallId: local.installId,
          toLabel: local.label,
          scope,
        }
        const released = await client.invoke<{ payload: MovePayload; chunks: number }>(
          ChatMoveChannels.RELEASE,
          [req],
          IMPORT_TIMEOUT_MS,
        )
        const p = released.payload
        let result: ImportResult
        try {
          for (let i = 0; i < released.chunks; i++) {
            const data = await client.invoke<string>(ChatMoveChannels.RELEASE_CHUNK, [p.moveId, i], IMPORT_TIMEOUT_MS)
            this.stageChunk({ kind: 'chunk', moveId: p.moveId, index: i, total: released.chunks, data })
          }
          result = (await this.importMove({
            kind: 'commit',
            payload: { ...p, instanceId: account.instanceId, projectPath: row.project_path },
          })) as ImportResult
        } catch (err) {
          // Nothing arrived here: the holder's copy is live again.
          if (!getMove(p.moveId, 'in')) {
            await client
              .invoke(ChatMoveChannels.RELEASE_CANCEL, [p.moveId, errorText(err)], CALL_TIMEOUT_MS)
              .catch((e: unknown) => log.warn('cancelling a release failed', e))
          }
          throw err
        }
        await this.commitRelease(client, p.moveId, result)
        log.info('chat taken back', { moveId: p.moveId })
        return this.pointAt(root, result.conversationId)
      } finally {
        client.close()
      }
    }
    throw new ChatMoveError('This chat moved too many times to follow.')
  }

  /**
   * The machine with this install id. A paired laptop's row names its install
   * id; an SSH or IAP server's does not, so a connected one is asked once.
   */
  private async findTarget(installId: string): Promise<MoveTargetMachine | null> {
    const targets = this.deps.targets()
    const known = targets.find((t) => (t.installId ?? this.learnedInstallIds.get(t.machineId)) === installId)
    if (known) return known
    for (const t of targets) {
      if (t.installId || this.learnedInstallIds.has(t.machineId) || !t.connected) continue
      try {
        const client = await this.deps.openTarget(t.machineId)
        try {
          const d = await client.invoke<{ installId?: string } | null>(DESCRIPTOR_CHANNEL, [], CALL_TIMEOUT_MS)
          if (d?.installId) this.learnedInstallIds.set(t.machineId, d.installId)
        } finally {
          client.close()
        }
      } catch (err) {
        log.debug('could not read a machine descriptor', { machineId: t.machineId, err: errorText(err) })
      }
      if (this.learnedInstallIds.get(t.machineId) === installId) return t
    }
    return null
  }

  /** The holder commits; retried, since the chat is already live here. */
  private async commitRelease(client: MoveTargetClient, moveId: string, result: ImportResult): Promise<void> {
    for (let attempt = 1; attempt <= 3; attempt++) {
      try {
        await client.invoke(
          ChatMoveChannels.RELEASE_COMMIT,
          [moveId, { conversationId: result.conversationId, installId: result.installId, label: result.label }],
          CALL_TIMEOUT_MS,
        )
        return
      } catch (err) {
        // The holder's copy stays read-only (releasing) and the moved chat names it, so lists still show one.
        log.warn('the holder did not confirm the release', { moveId, attempt, err: errorText(err) })
      }
    }
  }

  /** The departed row here now names the live chat here. */
  private pointAt(root: string, conversationId: string): ChatTakeOverResult {
    const local = this.deps.local()
    setConversationMoveState(root, 'departed', {
      installId: local.installId,
      conversationId,
      label: local.label,
      at: this.deps.now(),
    })
    return { conversationId }
  }

  /**
   * The holder's half: export the chat for the machine taking it back and
   * keep it read-only (`releasing`) until that machine commits or cancels.
   * An open release of the same chat to the same machine is answered again.
   */
  async release(req: ChatReleaseRequest): Promise<{ payload: MovePayload; chunks: number }> {
    this.requireEnabled()
    if (!req || typeof req.toInstallId !== 'string' || typeof req.conversationId !== 'string') {
      throw new ChatMoveError('invalid release')
    }
    const root = resolveRootThreadId(req.conversationId)
    const open = openMoveFor(root)
    const kept = open ? this.releases.get(open.moveId) : undefined
    if (open && kept && open.targetInstallId === req.toInstallId) return this.releaseAnswer(kept)
    if (open) throw new ChatMoveError('This chat is already moving.')
    if (!isMoveId(req.moveId)) throw new ChatMoveError('invalid move id')
    if (getConversationMove(root)?.state === 'departed') throw new ChatMoveError('This chat has moved on.')
    if (this.deps.turnRunning(root)) {
      throw new ChatMoveError(`${this.deps.local().label} is running a turn in this chat. Send again when it ends.`)
    }
    createMove({
      moveId: req.moveId,
      conversationId: root,
      direction: 'out',
      targetInstallId: req.toInstallId,
      state: 'releasing',
      now: this.deps.now(),
    })
    setConversationMoveState(root, 'departing')
    try {
      const { payload, bundle } = await this.exportMove({
        moveId: req.moveId,
        conversationId: root,
        targetMachineId: '',
        targetInstanceId: '',
        targetProjectPath: '',
        scope: req.scope === 'git' ? 'git' : 'conversation',
      })
      const entry = { payload, bundle }
      this.releases.set(req.moveId, entry)
      this.publish(req.moveId)
      return this.releaseAnswer(entry)
    } catch (err) {
      this.releaseCancel(req.moveId, errorText(err))
      throw err
    }
  }

  private releaseAnswer(entry: { payload: MovePayload; bundle: Buffer | null }): {
    payload: MovePayload
    chunks: number
  } {
    return { payload: entry.payload, chunks: entry.payload.git?.chunks ?? 0 }
  }

  releaseChunk(moveId: string, index: number): string {
    const entry = this.releases.get(moveId)
    if (!entry?.bundle || !Number.isInteger(index) || index < 0) throw new ChatMoveError('no such release chunk')
    return entry.bundle.subarray(index * MOVE_CHUNK_BYTES, (index + 1) * MOVE_CHUNK_BYTES).toString('base64')
  }

  releaseCommit(moveId: string, result: Pick<ImportResult, 'conversationId' | 'installId' | 'label'>): ChatMoveStatus {
    const move = getMove(moveId, 'out')
    if (!move || move.targetInstallId !== result.installId) throw new ChatMoveError('unknown release')
    this.releases.delete(moveId)
    return this.commitSource(moveId, result)
  }

  /** The taking machine gave up before it held the chat: this copy is live again. */
  releaseCancel(moveId: string, reason: string): ChatMoveStatus | null {
    const move = getMove(moveId, 'out')
    if (!move) return null
    this.releases.delete(moveId)
    if (transitionMove(moveId, 'out', ['releasing'], 'failed', { error: reason, now: this.deps.now() })) {
      setConversationMoveState(move.conversationId, null)
      this.publish(moveId)
    }
    return getMove(moveId, 'out')
  }

  // ─── Target ──────────────────────────────────────────────────

  private async targetInfo(req: TargetPrepareRequest): Promise<ChatMoveTargetInfo> {
    const local = this.deps.local()
    const accounts = (await this.deps.accounts()).filter((a) => a.agentType === req.agentType)
    const modelsByInstance: Record<string, string[]> = {}
    for (const a of accounts) modelsByInstance[a.instanceId] = this.deps.modelsFor(a.agentType, a.instanceId)
    const projects: MoveProjectChoice[] = []
    for (const p of this.deps.projects()) {
      const id = await this.deps.identity(p.path).catch(() => null)
      if (!id) continue
      const matches =
        (req.sourceIdentity.canonicalKey !== null && id.canonicalKey === req.sourceIdentity.canonicalKey) ||
        (req.sourceIdentity.anchorId !== null && id.anchorId === req.sourceIdentity.anchorId)
      projects.push({ path: p.path, name: p.name, matches, isGit: id.isGit })
    }
    projects.sort((a, b) => Number(b.matches) - Number(a.matches))
    return {
      installId: local.installId,
      label: local.label,
      accounts,
      modelsByInstance,
      projects,
      maxMode: this.deps.maxMoveMode(),
    }
  }

  async importMove(req: ImportRequest): Promise<ImportResult | { ok: true }> {
    this.requireEnabled()
    if (req.kind === 'chunk') return this.stageChunk(req)
    if (req.kind !== 'commit') throw new ChatMoveError('invalid import')
    const moveId = req.payload?.moveId
    if (!isMoveId(moveId)) throw new ChatMoveError('invalid move id')
    const inFlight = this.importing.get(moveId)
    if (inFlight) return inFlight
    const work = this.commitImport(req.payload).finally(() => this.importing.delete(moveId))
    this.importing.set(moveId, work)
    return work
  }

  private stageChunk(req: Extract<ImportRequest, { kind: 'chunk' }>): { ok: true } {
    if (!isMoveId(req.moveId)) throw new ChatMoveError('invalid move id')
    const total = req.total
    const maxChunks = Math.ceil(CHAT_MOVE_BUNDLE_MAX_BYTES / MOVE_CHUNK_BYTES)
    if (!Number.isInteger(total) || total < 1 || total > maxChunks) throw new ChatMoveError('invalid chunk count')
    if (!Number.isInteger(req.index) || req.index < 0 || req.index >= total || typeof req.data !== 'string') {
      throw new ChatMoveError('invalid chunk')
    }
    const now = this.deps.now()
    for (const [id, s] of this.staged) if (now - s.at > STAGED_CHUNK_TTL_MS) this.staged.delete(id)
    let staged = this.staged.get(req.moveId)
    if (!staged || staged.total !== total) {
      staged = { chunks: [], total, at: now }
      this.staged.set(req.moveId, staged)
    }
    // Base64 of a chunk is never longer than a third over the chunk.
    if (req.data.length > Math.ceil((MOVE_CHUNK_BYTES * 4) / 3) + 4) throw new ChatMoveError('chunk too large')
    const data = Buffer.from(req.data, 'base64')
    const held = staged.chunks.reduce((n, c, i) => n + (i === req.index || !c ? 0 : c.length), 0)
    let all = 0
    for (const [id, s] of this.staged) if (id !== req.moveId) all += s.chunks.reduce((n, c) => n + (c?.length ?? 0), 0)
    if (all + held + data.length > STAGED_TOTAL_MAX_BYTES) {
      this.staged.delete(req.moveId)
      throw new ChatMoveError('Another move is still arriving here. Try again in a few minutes.')
    }
    if (held + data.length > CHAT_MOVE_BUNDLE_MAX_BYTES) {
      this.staged.delete(req.moveId)
      throw new ChatMoveError('The git changes are over the 50 MB a move carries.')
    }
    staged.chunks[req.index] = data
    staged.at = now
    return { ok: true }
  }

  private async commitImport(p: MovePayload): Promise<ImportResult> {
    const local = this.deps.local()
    const done = getMove(p.moveId, 'in')
    if (done?.targetConversationId) {
      this.staged.delete(p.moveId)
      const row = getConversationById(done.targetConversationId)
      return {
        conversationId: done.targetConversationId,
        installId: local.installId,
        label: local.label,
        runtimeMode: (row?.runtime_mode as RuntimeMode | undefined) ?? 'sandbox',
        model: row?.model ?? null,
        worktreePath: row?.worktree_path ?? null,
      }
    }
    if (!p.source || typeof p.source.installId !== 'string' || typeof p.source.conversationId !== 'string') {
      throw new ChatMoveError('invalid source')
    }
    if (!Array.isArray(p.messages) || !Array.isArray(p.pullRequests) || !Array.isArray(p.bookmarks)) {
      throw new ChatMoveError('invalid payload')
    }
    if (Buffer.byteLength(JSON.stringify(p.messages)) > CHAT_MOVE_HISTORY_MAX_BYTES) {
      throw new ChatMoveError('This chat is too long to move.')
    }
    const project = this.deps.projects().find((x) => x.path === p.projectPath)
    if (!project) throw new ChatMoveError('That project is not open on this machine.')
    const account = (await this.deps.accounts()).find(
      (a) => a.instanceId === p.instanceId && a.agentType === p.agentType && a.enabled,
    )
    if (!account) throw new ChatMoveError(`No enabled ${p.agentType} account here matches the chosen one.`)
    // The target decides the mode and model itself.
    const runtimeMode = clampMoveMode(p.runtimeMode, this.deps.maxMoveMode())
    const model = moveModelFallback(p.model, this.deps.modelsFor(p.agentType, account.instanceId)).model
    let worktree: { worktreePath: string; branch: string } | null = null
    if (p.git) {
      const identity = await this.deps.identity(project.path)
      if (!identity.isGit) throw new ChatMoveError('The chosen project here is not a git repository.')
      const staged = this.staged.get(p.moveId)
      if (!staged || staged.chunks.length !== p.git.chunks || staged.chunks.some((c) => !c)) {
        throw new ChatMoveError('The git changes did not all arrive. Move again.')
      }
      const bundle = Buffer.concat(staged.chunks)
      this.staged.delete(p.moveId)
      worktree = await (this.deps.unpack ?? unpackIntoWorktree)({
        repoRoot: project.path,
        bundle,
        sha256: p.git.sha256,
        moveId: p.moveId,
        branchHint: p.git.branchHint,
        userDataDir: this.deps.userDataDir(),
      })
    }
    const conversationId = this.deps.newConversationId()
    const now = this.deps.now()
    importMovedConversation({
      conversationId,
      projectPath: project.path,
      agentType: p.agentType,
      title: typeof p.title === 'string' && p.title ? p.title.slice(0, 500) : 'Moved chat',
      createdAt: typeof p.createdAt === 'number' ? p.createdAt : now,
      instanceId: account.instanceId,
      runtimeMode,
      model,
      reasoningEffort: model ? (p.effort ?? null) : null,
      worktreePath: worktree?.worktreePath ?? null,
      worktreeBranch: worktree?.branch ?? null,
      statusLine: p.statusLine ?? null,
      movedFrom: { installId: p.source.installId, conversationId: p.source.conversationId },
      movedAt: now,
      messages: p.messages,
      pullRequests: p.pullRequests,
      bookmarks: p.bookmarks,
    })
    createMove({
      moveId: p.moveId,
      conversationId,
      direction: 'in',
      targetInstallId: p.source.installId,
      state: 'departed',
      now,
    })
    transitionMove(p.moveId, 'in', ['departed'], 'departed', {
      targetConversationId: conversationId,
      bundleSha256: p.git?.sha256 ?? null,
      now,
    })
    log.info('chat arrived', { moveId: p.moveId, git: !!p.git, messages: p.messages.length, mode: runtimeMode })
    return {
      conversationId,
      installId: local.installId,
      label: local.label,
      runtimeMode,
      model,
      worktreePath: worktree?.worktreePath ?? null,
    }
  }
}
