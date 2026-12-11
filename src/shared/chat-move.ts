/**
 * Moving a chat to another machine (multi-device phase 3, Labs flag
 * `multi_device_move`, capability `chat_move_v1`): the rules every surface
 * shares. The Expo app and Android (`ChatMove.kt`) run the same vectors in
 * `tests/fixtures/chat-move-cases.json`.
 *
 * Pure: no electron, no react, no fs imports.
 */
import { RUNTIME_MODES, type RuntimeMode } from './provider-events'

/** Advertised in `ready.capabilities` while `labs.multi_device_move` is on. */
export const CHAT_MOVE_CAPABILITY = 'chat_move_v1'
/** A client that reads `chat-move:changed` names this in `hello`. */
export const CHAT_MOVE_EVENTS_CAPABILITY = 'chat_move_events_v1'

/** The git bundle a move carries, checked on both ends. */
export const CHAT_MOVE_BUNDLE_MAX_BYTES = 50 * 1024 * 1024
/** The masked history a move carries. Images are dropped first when it is larger. */
export const CHAT_MOVE_HISTORY_MAX_BYTES = 8 * 1024 * 1024

/** Target setting: the widest mode a chat arriving here keeps. */
export const CHAT_MOVE_MAX_MODE_SETTING = 'chatMove.maxMode'
export const CHAT_MOVE_MAX_MODE_DEFAULT: RuntimeMode = 'auto'

export const CHAT_MOVE_PREFIX = 'chat-move:'
export const ChatMoveChannels = {
  PREPARE: 'chat-move:prepare',
  START: 'chat-move:start',
  IMPORT: 'chat-move:import',
  CANCEL: 'chat-move:cancel',
  STATUS: 'chat-move:status',
  /** A client on the machine that sends: take a departed chat back here. */
  TAKE_OVER: 'chat-move:take-over',
  /** Asked of the machine holding the chat by the one taking it back. */
  RELEASE: 'chat-move:release',
  RELEASE_CHUNK: 'chat-move:release-chunk',
  RELEASE_COMMIT: 'chat-move:release-commit',
  RELEASE_CANCEL: 'chat-move:release-cancel',
  CHANGED: 'chat-move:changed',
} as const

/** What the source conversation row holds while and after it moves. */
export type ConversationMoveState = 'pending' | 'departing' | 'departed'
/** A move record's state. `pending` waits for the running turn to end. */
/**
 * A move record's state. `releasing` is a copy another machine is taking
 * back over (`chat-move:release`): read-only like `departing`, and never
 * freed by a restart, since the machine taking it may already hold it.
 */
export type MoveRecordState = ConversationMoveState | 'releasing' | 'failed' | 'cancelled'

export function isConversationMoveState(value: unknown): value is ConversationMoveState {
  return value === 'pending' || value === 'departing' || value === 'departed'
}

/** One move's progress, as `chat-move:status` and `chat-move:changed` carry it. */
export interface ChatMoveStatus {
  moveId: string
  conversationId: string
  state: MoveRecordState
  /** Install id of the target machine. */
  targetInstallId: string
  /** Set once the target imported. */
  targetConversationId: string | null
  error: string | null
}

/** `chat-move:status`: the open move of a chat and its move field. */
export interface ChatMoveChatStatus {
  open: ChatMoveStatus | null
  move: SessionMoveField | null
}

/** The `SessionSummary.move` field: present only on a chat that moved or arrived. */
export interface SessionMoveField {
  state?: ConversationMoveState | null
  movedTo?: { installId: string; conversationId: string | null; label?: string | null } | null
  movedFrom?: { installId: string; conversationId: string; movedAt: number } | null
}

/** The `conversations.move_*` columns as stored. */
export interface ConversationMoveColumns {
  move_state: string | null
  moved_to_machine_id: string | null
  moved_to_conversation_id: string | null
  moved_to_label: string | null
  moved_from_machine_id: string | null
  moved_from_conversation_id: string | null
  moved_at: number | null
}

/** The list field for a row's move columns; undefined when the chat never moved. */
export function moveFieldOf(row: Partial<ConversationMoveColumns>): SessionMoveField | undefined {
  const state = isConversationMoveState(row.move_state) ? row.move_state : null
  const movedTo = row.moved_to_machine_id
    ? {
        installId: row.moved_to_machine_id,
        conversationId: row.moved_to_conversation_id ?? null,
        label: row.moved_to_label ?? null,
      }
    : null
  const movedFrom =
    row.moved_from_machine_id && row.moved_from_conversation_id
      ? {
          installId: row.moved_from_machine_id,
          conversationId: row.moved_from_conversation_id,
          movedAt: row.moved_at ?? 0,
        }
      : null
  if (!state && !movedTo && !movedFrom) return undefined
  return { state, movedTo, movedFrom }
}

// ─── Accounts ────────────────────────────────────────────────────

/** An account as a move sees it: identity is the provider-reported email or org, never the display name. */
export interface MoveAccount {
  instanceId: string
  agentType: string
  displayName: string
  identityKey: string | null
  identityLabel: string | null
  isDefault: boolean
  enabled: boolean
}

/** Email or org as the provider reported it, normalised; null for nothing usable. */
export function moveIdentityKey(account: string | null | undefined): string | null {
  if (typeof account !== 'string') return null
  const key = account.trim().toLowerCase()
  return key.length > 0 && key.length <= 320 ? key : null
}

export type MoveAccountPick =
  | { kind: 'matched'; instanceId: string }
  | { kind: 'remembered'; instanceId: string }
  | { kind: 'default'; instanceId: string }
  | { kind: 'missing-agent' }

/**
 * The target account a move uses, in the plan's order: (1) the one enabled
 * target account of the same agent whose identity equals the source's, (2) the
 * remembered choice for this machine pair while it is still enabled, (3) the
 * target's default enabled account for the agent (else its first enabled one).
 * Display names are never compared.
 */
export function resolveMoveAccount(
  source: { agentType: string; identityKey: string | null },
  targets: readonly MoveAccount[],
  rememberedInstanceId: string | null,
): MoveAccountPick {
  const usable = targets.filter((a) => a.enabled && a.agentType === source.agentType)
  if (usable.length === 0) return { kind: 'missing-agent' }
  if (source.identityKey) {
    const same = usable.filter((a) => a.identityKey !== null && a.identityKey === source.identityKey)
    if (same.length === 1) return { kind: 'matched', instanceId: same[0].instanceId }
  }
  if (rememberedInstanceId && usable.some((a) => a.instanceId === rememberedInstanceId)) {
    return { kind: 'remembered', instanceId: rememberedInstanceId }
  }
  const fallback = usable.find((a) => a.isDefault) ?? usable[0]
  return { kind: 'default', instanceId: fallback.instanceId }
}

/** Whether the dialog asks the person to confirm with a highlighted picker rather than a Change link. */
export function moveAccountNeedsPicker(pick: MoveAccountPick): boolean {
  return pick.kind === 'remembered' || pick.kind === 'default'
}

// ─── Modes and models ────────────────────────────────────────────

function modeRank(mode: string): number {
  return RUNTIME_MODES.indexOf(mode as RuntimeMode)
}

/** The target's cap as stored; anything unreadable is the default, never wider. */
export function readMoveMaxMode(stored: string | null | undefined): RuntimeMode {
  return stored && modeRank(stored) >= 0 ? (stored as RuntimeMode) : CHAT_MOVE_MAX_MODE_DEFAULT
}

/**
 * `min(sourceMode, targetMaxMoveMode)`. An unknown source mode is `sandbox`,
 * the fallback that never widens permissions.
 */
export function clampMoveMode(source: string | null | undefined, targetMax: RuntimeMode): RuntimeMode {
  const from = source && modeRank(source) >= 0 ? (source as RuntimeMode) : 'sandbox'
  return modeRank(from) <= modeRank(targetMax) ? from : targetMax
}

/**
 * The model the target keeps: the source's when the chosen account lists it,
 * else the account default (null) with a note for the dialog.
 */
export function moveModelFallback(
  model: string | null | undefined,
  targetModels: readonly string[],
): { model: string | null; note: string | null } {
  if (!model) return { model: null, note: null }
  if (targetModels.length === 0 || targetModels.includes(model)) return { model, note: null }
  return { model: null, note: `${model} is not offered on the target account; it uses its default model.` }
}

// ─── Lists ───────────────────────────────────────────────────────

export interface MoveListRow {
  /** The machine's install id. */
  installId: string
  id: string
  updatedAt: number
  move?: SessionMoveField | null
}

export function moveRowKey(installId: string, id: string): string {
  return `${installId}\u0000${id}`
}

/** How much later than the move a source edit must be to count as a divergence. */
export const MOVE_DIVERGENCE_GRACE_MS = 5_000

/**
 * Which rows a list hides and which it marks diverged. A source row is hidden
 * when the moved chat is in the list (its `movedFrom` names the source), or
 * when it departed and its target machine is connected. A source that was
 * written after the move and never learned it departed (it was offline) is
 * diverged: both rows stay, so neither copy is overwritten or lost.
 */
export function movedRowVisibility(
  rows: readonly MoveListRow[],
  connectedInstallIds: ReadonlySet<string>,
): { hidden: Set<string>; diverged: Set<string> } {
  const hidden = new Set<string>()
  const diverged = new Set<string>()
  const byKey = new Map(rows.map((r) => [moveRowKey(r.installId, r.id), r]))
  for (const row of rows) {
    const from = row.move?.movedFrom
    if (!from) continue
    const sourceKey = moveRowKey(from.installId, from.conversationId)
    const source = byKey.get(sourceKey)
    if (!source) continue
    const departed = source.move?.state === 'departed'
    if (!departed && source.updatedAt > from.movedAt + MOVE_DIVERGENCE_GRACE_MS) {
      diverged.add(sourceKey)
      diverged.add(moveRowKey(row.installId, row.id))
    } else hidden.add(sourceKey)
  }
  for (const row of rows) {
    const key = moveRowKey(row.installId, row.id)
    const to = row.move?.movedTo
    if (row.move?.state === 'departed' && to && connectedInstallIds.has(to.installId) && !diverged.has(key)) {
      hidden.add(key)
    }
  }
  return { hidden, diverged }
}

/**
 * Only a chat in flight is read-only. A departed chat keeps its composer: on
 * a desktop a send takes the chat back to that machine (`chat-move:take-over`),
 * and a phone sends to the machine that holds it now.
 */
export function isMoveReadOnly(move: SessionMoveField | null | undefined): boolean {
  return move?.state === 'departing'
}

/** Where a send in a departed chat goes: the copy on the machine that holds it now. */
export function moveSendTarget(
  move: SessionMoveField | null | undefined,
): { installId: string; conversationId: string } | null {
  return move?.state === 'departed' && move.movedTo?.conversationId
    ? { installId: move.movedTo.installId, conversationId: move.movedTo.conversationId }
    : null
}

/** The banner text of a departed chat. */
export function departedBannerText(targetLabel: string | null | undefined): string {
  return `Moved to ${targetLabel?.trim() || 'another machine'}`
}

// ─── Payload checks ──────────────────────────────────────────────

/** Ids a move accepts: a client-made id that is safe in a ref name and a SQL key. */
export const MOVE_ID_RE = /^mv_[A-Za-z0-9_-]{8,64}$/

export function isMoveId(value: unknown): value is string {
  return typeof value === 'string' && MOVE_ID_RE.test(value)
}

/**
 * A path from a bundle is safe to write when it is relative, has no `..` or
 * empty segment, and does not touch `.git`.
 */
export function isSafeRelativePath(path: string): boolean {
  if (path.length === 0 || path.startsWith('/') || /^[A-Za-z]:/.test(path) || path.includes('\\')) return false
  return path.split('/').every((seg) => seg !== '' && seg !== '.' && seg !== '..' && seg.toLowerCase() !== '.git')
}

// ─── Wire shapes ─────────────────────────────────────────────────

/** A machine the source can move a chat to (its paired laptops and connected servers). */
export interface MoveTargetMachine {
  /** The source backend's own machine row id. */
  machineId: string
  /** The machine's install id when known (a paired laptop, or one that described itself). */
  installId: string | null
  label: string
  /** Only a connected machine can take a move; an asleep laptop is listed dimmed. */
  connected: boolean
  asleep: boolean
}

export interface MoveProjectChoice {
  path: string
  name: string
  /** Same git repository (canonical remote) or the same `.switchboard-project` anchor. */
  matches: boolean
  isGit: boolean
}

/** What the target answers about itself for one move. */
export interface ChatMoveTargetInfo {
  installId: string
  label: string
  accounts: MoveAccount[]
  /** Model ids per account, for the model fallback note. */
  modelsByInstance: Record<string, string[]>
  projects: MoveProjectChoice[]
  maxMode: RuntimeMode
}

export interface ChatMoveTargetPrep extends ChatMoveTargetInfo {
  pick: MoveAccountPick
  /** The mode the chat arrives in. */
  mode: RuntimeMode
  modelNote: string | null
}

export interface ChatMovePrepareResult {
  conversationId: string
  title: string
  agentType: string
  instanceId: string | null
  identityLabel: string | null
  model: string | null
  runtimeMode: string | null
  projectPath: string
  /** The folder the chat works in: its worktree, else the project. */
  executionRoot: string
  isGit: boolean
  /** Why this chat cannot move now, else null. */
  blocker: string | null
  /** A turn is running: the move waits for it (pending). */
  running: boolean
  travels: { messages: number; pullRequests: number; bookmarks: number }
  targets: MoveTargetMachine[]
  target?: ChatMoveTargetPrep | { error: string }
  /** An unfinished move of this chat, to show its progress on reopen. */
  open: ChatMoveStatus | null
}

export interface ChatMoveStartRequest {
  moveId: string
  conversationId: string
  /** The target as the source names it; `targetInstallId` instead when only that is known. */
  targetMachineId: string
  targetInstallId?: string
  targetInstanceId: string
  targetProjectPath: string
  /** `conversation` moves the history only (a folder that is not git, or by choice). */
  scope: 'git' | 'conversation'
}

/** `chat-move:take-over`: the live chat on this machine the message goes to. */
export interface ChatTakeOverResult {
  conversationId: string
}

/** `chat-move:release` asked of the holder by the machine taking the chat back. */
export interface ChatReleaseRequest {
  /** Made by the machine taking the chat; the holder answers an open release of the same chat instead. */
  moveId: string
  /** The holder's own id of the chat. */
  conversationId: string
  toInstallId: string
  toLabel: string
  scope: 'git' | 'conversation'
}
