/**
 * Storage for chat moves (`shared/chat-move.ts`, Labs `multi_device_move`).
 *
 * - `conversations.move_*`: where a source chat went (`move_state` pending,
 *   departing, departed) and where an arrived chat came from. Every read and
 *   write resolves the id through `resolveRootThreadId` first.
 * - `conversation_moves`: one row per move id and direction, so a retried
 *   `chat-move:import` or `chat-move:start` finds the move it already made.
 * - `account_mappings`: the target account the person picked for a source
 *   account and target machine, offered first next time.
 *
 * Every column is nullable or new, so an older build reads the rows as before.
 */
import type Database from 'better-sqlite3'
import { encodeColumnForStorage } from './column-codec'
import {
  moveFieldOf,
  type ConversationMoveColumns,
  type ChatMoveStatus,
  type ConversationMoveState,
  type MoveRecordState,
  type SessionMoveField,
} from '@shared/chat-move'
import { getDb } from './database'
import { resolveRootThreadId } from './conversations'

const CONVERSATION_COLUMNS: ReadonlyArray<[string, string]> = [
  ['move_state', 'TEXT'],
  ['moved_to_machine_id', 'TEXT'],
  ['moved_to_conversation_id', 'TEXT'],
  ['moved_to_label', 'TEXT'],
  ['moved_from_machine_id', 'TEXT'],
  ['moved_from_conversation_id', 'TEXT'],
  ['moved_at', 'INTEGER'],
]

export function ensureChatMoveSchema(db: Database.Database): void {
  const cols = new Set((db.prepare('PRAGMA table_info(conversations)').all() as { name: string }[]).map((c) => c.name))
  for (const [name, type] of CONVERSATION_COLUMNS) {
    if (!cols.has(name)) db.exec(`ALTER TABLE conversations ADD COLUMN ${name} ${type}`)
  }
  db.exec(`
    CREATE TABLE IF NOT EXISTS conversation_moves (
      move_id                TEXT NOT NULL,
      conversation_id        TEXT NOT NULL,
      direction              TEXT NOT NULL,
      target_machine_id      TEXT NOT NULL,
      target_conversation_id TEXT,
      state                  TEXT NOT NULL,
      bundle_sha256          TEXT,
      error                  TEXT,
      created_at             INTEGER NOT NULL,
      updated_at             INTEGER NOT NULL,
      PRIMARY KEY (move_id, direction)
    );
    CREATE INDEX IF NOT EXISTS idx_conversation_moves_conversation ON conversation_moves(conversation_id);
    CREATE TABLE IF NOT EXISTS account_mappings (
      source_machine_id  TEXT NOT NULL,
      source_instance_id TEXT NOT NULL,
      target_machine_id  TEXT NOT NULL,
      target_instance_id TEXT NOT NULL,
      updated_at         INTEGER NOT NULL,
      PRIMARY KEY (source_machine_id, source_instance_id, target_machine_id)
    );
  `)
}

// ─── Move records ────────────────────────────────────────────────

export type MoveDirection = 'out' | 'in'

interface MoveRow {
  move_id: string
  conversation_id: string
  direction: MoveDirection
  target_machine_id: string
  target_conversation_id: string | null
  state: MoveRecordState
  bundle_sha256: string | null
  error: string | null
  created_at: number
  updated_at: number
}

function toStatus(row: MoveRow): ChatMoveStatus {
  return {
    moveId: row.move_id,
    conversationId: row.conversation_id,
    state: row.state,
    targetInstallId: row.target_machine_id,
    targetConversationId: row.target_conversation_id,
    error: row.error,
  }
}

export function getMove(moveId: string, direction: MoveDirection): ChatMoveStatus | null {
  const row = getDb()
    .prepare('SELECT * FROM conversation_moves WHERE move_id = ? AND direction = ?')
    .get(moveId, direction) as MoveRow | undefined
  return row ? toStatus(row) : null
}

/** The move record, made once: a second call with the same id answers the first one's row. */
export function createMove(input: {
  moveId: string
  conversationId: string
  direction: MoveDirection
  targetInstallId: string
  state: MoveRecordState
  now: number
}): { status: ChatMoveStatus; created: boolean } {
  const db = getDb()
  const info = db
    .prepare(
      `INSERT OR IGNORE INTO conversation_moves
         (move_id, conversation_id, direction, target_machine_id, state, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(input.moveId, input.conversationId, input.direction, input.targetInstallId, input.state, input.now, input.now)
  return { status: getMove(input.moveId, input.direction)!, created: info.changes > 0 }
}

/** When the record last changed, for a retry's check. */
export function getMoveUpdatedAt(moveId: string, direction: MoveDirection): number | null {
  const row = getDb()
    .prepare('SELECT updated_at FROM conversation_moves WHERE move_id = ? AND direction = ?')
    .get(moveId, direction) as { updated_at: number } | undefined
  return row?.updated_at ?? null
}

/** Moves the record on only from `from`, so a cancel and a commit never both win. */
export function transitionMove(
  moveId: string,
  direction: MoveDirection,
  from: readonly MoveRecordState[],
  to: MoveRecordState,
  fields: {
    error?: string | null
    bundleSha256?: string | null
    targetConversationId?: string | null
    targetInstallId?: string | null
    now: number
  },
): boolean {
  const placeholders = from.map(() => '?').join(', ')
  const info = getDb()
    .prepare(
      `UPDATE conversation_moves
          SET state = ?, updated_at = ?,
              error = COALESCE(?, error),
              bundle_sha256 = COALESCE(?, bundle_sha256),
              target_conversation_id = COALESCE(?, target_conversation_id),
              target_machine_id = COALESCE(?, target_machine_id)
        WHERE move_id = ? AND direction = ? AND state IN (${placeholders})`,
    )
    .run(
      to,
      fields.now,
      fields.error ?? null,
      fields.bundleSha256 ?? null,
      fields.targetConversationId ?? null,
      fields.targetInstallId ?? null,
      moveId,
      direction,
      ...from,
    )
  return info.changes > 0
}

/**
 * A move a quit interrupted: its export and transfer lived in memory only.
 * Marks every pending or departing outgoing move failed and frees its chat, so
 * the chat takes sends again and a new move can start. Answers the count.
 */
export function failInterruptedMoves(now: number, error: string): number {
  const db = getDb()
  return db.transaction(() => {
    const rows = db
      .prepare(
        `SELECT conversation_id FROM conversation_moves WHERE direction = 'out' AND state IN ('pending', 'departing')`,
      )
      .all() as Array<{ conversation_id: string }>
    db.prepare(
      `UPDATE conversation_moves SET state = 'failed', error = ?, updated_at = ?
        WHERE direction = 'out' AND state IN ('pending', 'departing')`,
    ).run(error, now)
    const clear = db.prepare(
      `UPDATE conversations SET move_state = NULL WHERE id = ? AND move_state IN ('pending', 'departing')`,
    )
    for (const r of rows) clear.run(r.conversation_id)
    return rows.length
  })()
}

/** The open (pending, departing or releasing) outgoing move of a conversation, if any. */
export function openMoveFor(conversationId: string): ChatMoveStatus | null {
  const root = resolveRootThreadId(conversationId)
  const row = getDb()
    .prepare(
      `SELECT * FROM conversation_moves
        WHERE conversation_id = ? AND direction = 'out' AND state IN ('pending', 'departing', 'releasing')
        ORDER BY created_at DESC LIMIT 1`,
    )
    .get(root) as MoveRow | undefined
  return row ? toStatus(row) : null
}

// ─── Conversation move fields ────────────────────────────────────

export function getConversationMove(id: string): SessionMoveField | undefined {
  const row = getDb()
    .prepare(
      `SELECT move_state, moved_to_machine_id, moved_to_conversation_id, moved_to_label,
              moved_from_machine_id, moved_from_conversation_id, moved_at
         FROM conversations WHERE id = ?`,
    )
    .get(resolveRootThreadId(id)) as ConversationMoveColumns | undefined
  return row ? moveFieldOf(row) : undefined
}

/**
 * Sets the source chat's move state. `departed` also records the target;
 * `null` clears a pending or departing move (cancel, failure). A departed
 * chat is never cleared here.
 */
export function setConversationMoveState(
  id: string,
  state: ConversationMoveState | null,
  target?: { installId: string; conversationId: string | null; label: string | null; at: number },
): boolean {
  const root = resolveRootThreadId(id)
  const db = getDb()
  if (state === 'departed' && target) {
    return (
      db
        .prepare(
          `UPDATE conversations
              SET move_state = 'departed', moved_to_machine_id = ?, moved_to_conversation_id = ?,
                  moved_to_label = ?, moved_at = ?
            WHERE id = ?`,
        )
        .run(target.installId, target.conversationId, target.label, target.at, root).changes > 0
    )
  }
  return (
    db
      .prepare(
        `UPDATE conversations SET move_state = ?
          WHERE id = ? AND (move_state IS NULL OR move_state != 'departed')`,
      )
      .run(state, root).changes > 0
  )
}

// ─── Remembered account choice ───────────────────────────────────

export function rememberedTargetAccount(
  sourceInstallId: string,
  sourceInstanceId: string,
  targetInstallId: string,
): string | null {
  const row = getDb()
    .prepare(
      `SELECT target_instance_id FROM account_mappings
        WHERE source_machine_id = ? AND source_instance_id = ? AND target_machine_id = ?`,
    )
    .get(sourceInstallId, sourceInstanceId, targetInstallId) as { target_instance_id: string } | undefined
  return row?.target_instance_id ?? null
}

export function rememberTargetAccount(
  sourceInstallId: string,
  sourceInstanceId: string,
  targetInstallId: string,
  targetInstanceId: string,
  now: number,
): void {
  getDb()
    .prepare(
      `INSERT INTO account_mappings (source_machine_id, source_instance_id, target_machine_id, target_instance_id, updated_at)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT (source_machine_id, source_instance_id, target_machine_id)
       DO UPDATE SET target_instance_id = excluded.target_instance_id, updated_at = excluded.updated_at`,
    )
    .run(sourceInstallId, sourceInstanceId, targetInstallId, targetInstanceId, now)
}

// ─── Import on the target ────────────────────────────────────────

export interface MovedMessage {
  id: string
  role: string
  content: string
  timestamp: number
  toolCalls?: unknown
  images?: unknown
  displayBody?: string
  pillsMeta?: unknown
}

export interface MovedPullRequest {
  host: string
  owner: string
  repo: string
  number: number
  source: string
  linkedAt: number
}

export interface MovedBookmark {
  messageRole: string
  contentExcerpt: string
  messageTimestamp: number
  savedAt?: number
}

export interface ImportConversationInput {
  conversationId: string
  projectPath: string
  agentType: string
  title: string
  createdAt: number
  instanceId: string
  runtimeMode: string
  model: string | null
  reasoningEffort: string | null
  worktreePath: string | null
  worktreeBranch: string | null
  statusLine: string | null
  movedFrom: { installId: string; conversationId: string }
  movedAt: number
  messages: readonly MovedMessage[]
  pullRequests: readonly MovedPullRequest[]
  bookmarks: readonly MovedBookmark[]
}

function json(value: unknown): string | null {
  return value === undefined || value === null ? null : JSON.stringify(value)
}

/**
 * Writes the arrived chat in one transaction: the row (with `movedFrom`, the
 * mapped account, the clamped mode and a scheduled handoff, so the agent's
 * first turn here gets the conversation so far), its messages under new ids,
 * and its pull request links and bookmarks re-keyed to the new id.
 */
export function importMovedConversation(input: ImportConversationInput): void {
  const db = getDb()
  const tx = db.transaction(() => {
    const now = input.movedAt
    db.prepare(
      `INSERT INTO conversations (
         id, project_path, agent_type, title, created_at, updated_at, worktree_path, worktree_branch,
         sidebar_role, provider_instance_id, runtime_mode, model, reasoning_effort, pending_handoff_from,
         status_line, moved_from_machine_id, moved_from_conversation_id, moved_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'managed', ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      input.conversationId,
      input.projectPath,
      input.agentType,
      input.title,
      input.createdAt,
      now,
      input.worktreePath,
      input.worktreeBranch,
      input.instanceId,
      input.runtimeMode,
      input.model,
      input.reasoningEffort,
      input.agentType,
      input.statusLine,
      input.movedFrom.installId,
      input.movedFrom.conversationId,
      now,
    )
    const insertMessage = db.prepare(
      `INSERT OR IGNORE INTO messages
         (id, conversation_id, role, content, tool_calls, images, timestamp, display_body, pills_meta)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    for (const m of input.messages) {
      insertMessage.run(
        `${m.id}~${input.conversationId}`,
        input.conversationId,
        m.role,
        m.content,
        encodeColumnForStorage(db, json(m.toolCalls)),
        json(m.images),
        m.timestamp,
        m.displayBody ?? null,
        json(m.pillsMeta),
      )
    }
    const insertPr = db.prepare(
      `INSERT OR IGNORE INTO conversation_pull_requests (conversation_id, host, owner, repo, number, source, linked_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    )
    for (const pr of input.pullRequests) {
      insertPr.run(input.conversationId, pr.host, pr.owner, pr.repo, pr.number, pr.source, pr.linkedAt)
    }
    const insertBookmark = db.prepare(
      `INSERT OR IGNORE INTO bookmarks
         (id, session_id, project_path, session_title, agent_type, message_role, content_excerpt, message_timestamp)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    input.bookmarks.forEach((b, i) => {
      insertBookmark.run(
        `bm_${input.conversationId}_${i}`,
        input.conversationId,
        input.projectPath,
        input.title,
        input.agentType,
        b.messageRole,
        b.contentExcerpt,
        b.messageTimestamp,
      )
    })
  })
  tx()
}

/** The live pull request links of a conversation, for an export. */
export function listMovablePullRequests(conversationId: string): MovedPullRequest[] {
  return (
    getDb()
      .prepare(
        `SELECT host, owner, repo, number, source, linked_at AS linkedAt FROM conversation_pull_requests
          WHERE conversation_id = ? AND unlinked_at IS NULL`,
      )
      .all(resolveRootThreadId(conversationId)) as MovedPullRequest[]
  ).map((r) => ({ ...r }))
}

/** The bookmarks of a conversation, for an export. */
export function listMovableBookmarks(conversationId: string): MovedBookmark[] {
  return getDb()
    .prepare(
      `SELECT message_role AS messageRole, content_excerpt AS contentExcerpt, message_timestamp AS messageTimestamp
         FROM bookmarks WHERE session_id = ?`,
    )
    .all(resolveRootThreadId(conversationId)) as MovedBookmark[]
}
