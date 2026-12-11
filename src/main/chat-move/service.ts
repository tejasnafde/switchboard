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
    const target = this.deps.targets().find((t) => t.machineId === req.targetMachineId)
    if (!target?.connected) throw new ChatMoveError('The target machine is not connected.')
    const request = { ...req, conversationId: root }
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
    const moved = transitionMove(moveId, 'out', ['departing', 'failed'], 'departed', {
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
