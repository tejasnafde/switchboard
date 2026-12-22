import { createMainLogger as createLogger } from '../logger'
import { parseErrorKind } from './parse-error'
import Database from 'better-sqlite3'
import type { ChatMessage, FileDiffAttachment, ToolCall } from '@shared/types'
import { getDb, getReadDb } from './database'
import { clearConversationInboxForTurn, threadFamilyIds } from './conversations'
import { armedSecretScope, maskStoredText, maskStoredValue } from './secret-mask'
import { secretRedactor } from '../secrets/secret-redactor'
import { parsePersistedPillsMeta } from '../provider/pill-metadata'
import type { WindowRows } from '../conversations/history-window'
import { decodeStoredText, encodeColumnForStorage, unpackBytes, type StoredColumnValue } from './column-codec'

const log = createLogger('db')

// ─── Message CRUD ───────────────────────────────────────────────

// saveMessage runs once per chat message on the streaming path. Statements
// are prepared once per db handle (tests open fresh DBs, so key on the
// instance), and the two writes share one transaction - previously each was
// its own implicit transaction, i.e. two WAL fsyncs per message.
interface SaveMessageArgs {
  id: string
  conversationId: string
  role: string
  content: string
  toolCalls: string | null
  images: string | null
  now: number
  displayBody: string | null
  pillsMeta: string | null
}
/**
 * A row through `saveMessage` or `saveMessageIfAbsent` with the chat's live
 * saved secrets masked (`secret-mask.ts`, which every other writer of message
 * text uses too), so neither the row nor the FTS index holds one.
 */
function maskedArgs(a: SaveMessageArgs): SaveMessageArgs {
  const scope = armedSecretScope(a.conversationId)
  if (scope === null) return a
  const mask = (text: string | null) => (text === null ? null : (secretRedactor.redactText(scope, text) ?? text))
  return {
    ...a,
    content: mask(a.content) ?? '',
    toolCalls: mask(a.toolCalls),
    displayBody: mask(a.displayBody),
    pillsMeta: mask(a.pillsMeta),
  }
}

let saveMsg: {
  db: Database.Database
  convExists: Database.Statement
  write: Database.Transaction<(args: SaveMessageArgs) => void>
  fill: Database.Transaction<(args: SaveMessageArgs) => boolean>
} | null = null

function saveMessageStmts(db: Database.Database) {
  if (saveMsg?.db !== db) {
    const convExists = db.prepare('SELECT 1 FROM conversations WHERE id = ?')
    const cols = '(id, conversation_id, role, content, tool_calls, images, timestamp, display_body, pills_meta)'
    const values = 'VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)'
    // The explicit DELETE runs the search index's delete trigger, which
    // REPLACE skips (recursive_triggers is off). Columns not passed become NULL.
    const deleteExisting = db.prepare('DELETE FROM messages WHERE id = ?')
    const insert = db.prepare(`INSERT OR REPLACE INTO messages ${cols} ${values}`)
    const insertIfAbsent = db.prepare(`INSERT OR IGNORE INTO messages ${cols} ${values}`)
    const touch = db.prepare('UPDATE conversations SET updated_at = ? WHERE id = ?')
    const run = (stmt: Database.Statement, args: SaveMessageArgs): Database.RunResult => {
      const a = maskedArgs(args)
      return stmt.run(
        a.id,
        a.conversationId,
        a.role,
        a.content,
        encodeColumnForStorage(db, a.toolCalls),
        a.images,
        a.now,
        a.displayBody,
        a.pillsMeta,
      )
    }
    const write = db.transaction((a: SaveMessageArgs) => {
      deleteExisting.run(a.id)
      run(insert, a)
      touch.run(a.now, a.conversationId)
      if (a.role === 'user') clearConversationInboxForTurn(db, a.conversationId)
    })
    const fill = db.transaction((a: SaveMessageArgs): boolean => {
      const changed = run(insertIfAbsent, a).changes > 0
      // Wall clock, not `a.now`: a backdated row must not age the conversation.
      if (changed) touch.run(Date.now(), a.conversationId)
      return changed
    })
    saveMsg = { db, convExists, write, fill }
  }
  return saveMsg
}

export function saveMessage(
  id: string,
  conversationId: string,
  role: string,
  content: string,
  toolCalls?: string,
  images?: string,
  displayBody?: string,
  pillsMeta?: string,
): { ok: boolean; reason?: 'conversation-missing' } {
  const now = Date.now()
  const stmts = saveMessageStmts(getDb())

  // Skip silently if the conversation row doesn't exist - happens when a session
  // was imported (scanned from JSONL) but never persisted to the conversations
  // table. The renderer will call createConversation on session activation, but
  // this guard protects against race/edge cases so we don't throw.
  if (!stmts.convExists.get(conversationId)) {
    log.warn(`saveMessage: conversation ${conversationId} not found, skipping`)
    return { ok: false, reason: 'conversation-missing' }
  }

  stmts.write({
    id,
    conversationId,
    role,
    content,
    toolCalls: toolCalls ?? null,
    images: images ?? null,
    now,
    displayBody: displayBody ?? null,
    pillsMeta: pillsMeta ?? null,
  })
  return { ok: true }
}

/**
 * Remove a user message that never reached the agent: a queued message the
 * user took back. Only a user row, only in its own conversation.
 */
export function deleteUserMessage(conversationId: string, messageId: string): boolean {
  return (
    getDb()
      .prepare("DELETE FROM messages WHERE id = ? AND conversation_id = ? AND role = 'user'")
      .run(messageId, conversationId).changes > 0
  )
}

export interface MessageRow {
  id: string
  conversation_id: string
  role: string
  content: string
  tool_calls: string | null
  images: string | null
  timestamp: number
  display_body: string | null
  pills_meta: string | null
  /** Card attachments (`{ fileDiff }`); column added by ensureConversationForkSchema. */
  attachments_json?: string | null
}

type RawMessageRow = Omit<MessageRow, 'tool_calls' | 'attachments_json'> & {
  tool_calls: StoredColumnValue
  attachments_json?: StoredColumnValue
}

function normalizeMessageRow(row: RawMessageRow): MessageRow {
  const { tool_calls, attachments_json, ...rest } = row
  return {
    ...rest,
    tool_calls: decodeStoredText(tool_calls),
    ...(attachments_json !== undefined ? { attachments_json: decodeStoredText(attachments_json) } : {}),
  }
}

export function getMessagesForConversation(conversationId: string): MessageRow[] {
  const rows = getDb()
    .prepare('SELECT * FROM messages WHERE conversation_id = ? ORDER BY timestamp ASC, rowid ASC')
    .all(conversationId) as RawMessageRow[]
  return rows.map(normalizeMessageRow)
}

// The window passes open ends as +-Infinity; bind finite numbers.
const bound = (at: number) => Math.max(-Number.MAX_VALUE, Math.min(Number.MAX_VALUE, at))

/**
 * Index-range reads of a conversation family's rows for one history window,
 * in the order `familyIds.flatMap(getMessagesForConversation)` then a stable
 * sort by time gives: time, then family order, then storage order.
 * `onRead` receives the milliseconds each read took.
 */
export function messageWindowRows(familyIds: readonly string[], onRead?: (ms: number) => void): WindowRows {
  const db = getReadDb()
  const timed = <T>(read: () => T): T => {
    const start = performance.now()
    try {
      return read()
    } finally {
      onRead?.(performance.now() - start)
    }
  }
  const each = <T>(sql: string, args: (id: string) => unknown[]): T[] => {
    const statement = db.prepare(sql)
    return familyIds.flatMap((id) => statement.all(...args(id)) as T[])
  }
  const times = (rows: Array<{ timestamp: number }>) => rows.map((row) => row.timestamp)
  return {
    newestTimestamps: (at, count) =>
      timed(() =>
        times(
          each(
            'SELECT timestamp FROM messages WHERE conversation_id = ? AND timestamp <= ? ORDER BY timestamp DESC LIMIT ?',
            (id) => [id, bound(at), count],
          ),
        )
          .sort((a, b) => b - a)
          .slice(0, count),
      ),
    userTimestampsBefore: (at, count) =>
      timed(() =>
        times(
          each(
            "SELECT timestamp FROM messages WHERE conversation_id = ? AND role = 'user' AND timestamp <= ? ORDER BY timestamp DESC LIMIT ?",
            (id) => [id, bound(at), count],
          ),
        ),
      ),
    userTimestampsAfter: (at, count) =>
      timed(() =>
        times(
          each(
            "SELECT timestamp FROM messages WHERE conversation_id = ? AND role = 'user' AND timestamp > ? ORDER BY timestamp ASC LIMIT ?",
            (id) => [id, bound(at), count],
          ),
        ),
      ),
    read: (from, to, ids) =>
      timed(() => {
        const family = new Map(familyIds.map((id, index) => [id, index]))
        const byId = new Map<string, MessageRow & { sb_rowid: number }>()
        const add = (rows: Array<MessageRow & { sb_rowid: number }>) => {
          for (const row of rows) byId.set(row.id, row)
        }
        add(
          each(
            'SELECT rowid AS sb_rowid, * FROM messages WHERE conversation_id = ? AND timestamp BETWEEN ? AND ?',
            (id) => [id, bound(from), bound(to)],
          ),
        )
        if (ids.length > 0) {
          // By primary key: with a conversation filter the planner scans the conversation instead.
          const rows = db
            .prepare('SELECT rowid AS sb_rowid, * FROM messages WHERE id IN (SELECT value FROM json_each(?))')
            .all(JSON.stringify(ids)) as Array<MessageRow & { sb_rowid: number }>
          add(rows.filter((row) => family.has(row.conversation_id)))
        }
        const rows = [...byId.values()].sort(
          (a, b) =>
            a.timestamp - b.timestamp ||
            family.get(a.conversation_id)! - family.get(b.conversation_id)! ||
            a.sb_rowid - b.sb_rowid,
        )
        return messageRowsToChatMessages(rows)
      }),
    timestampOf: (id) =>
      timed(
        () =>
          each<{ timestamp: number }>(
            'SELECT timestamp FROM messages WHERE conversation_id = ? AND id = ?',
            (family) => [family, id],
          )[0]?.timestamp,
      ),
    hasRowBefore: (at) =>
      timed(
        () =>
          each('SELECT 1 FROM messages WHERE conversation_id = ? AND timestamp < ? LIMIT 1', (id) => [id, bound(at)])
            .length > 0,
      ),
    count: () =>
      timed(() =>
        each<{ n: number }>('SELECT COUNT(*) AS n FROM messages WHERE conversation_id = ?', (id) => [id]).reduce(
          (sum, row) => sum + row.n,
          0,
        ),
      ),
  }
}

/**
 * Read the newest stored rows of a conversation family using only the
 * `(conversation_id, timestamp)` index, without `COUNT(*)` or scanning older
 * rows. Returns them oldest first in the same tie-break order as
 * `messageWindowRows`.
 */
export function readNewestDatabaseMessages(
  familyIds: readonly string[],
  limit: number,
  onRead?: (ms: number) => void,
): { messages: ChatMessage[]; truncated: boolean; rowsRead: number } {
  const start = performance.now()
  try {
    const db = getReadDb()
    const statement = db.prepare(
      'SELECT rowid AS sb_rowid, * FROM messages WHERE conversation_id = ? ORDER BY timestamp DESC, rowid DESC LIMIT ?',
    )
    const fetchLimit = limit + 1
    let hasOlder = false
    const byId = new Map<string, MessageRow & { sb_rowid: number; familyIndex: number }>()
    let rowsRead = 0
    familyIds.forEach((id, familyIndex) => {
      const rows = statement.all(id, fetchLimit) as Array<MessageRow & { sb_rowid: number }>
      rowsRead += rows.length
      if (rows.length > limit) {
        hasOlder = true
        rows.length = limit
      }
      for (const row of rows) {
        byId.set(row.id, { ...row, familyIndex })
      }
    })
    const combined = [...byId.values()].sort(
      (a, b) => a.timestamp - b.timestamp || a.familyIndex - b.familyIndex || a.sb_rowid - b.sb_rowid,
    )
    const startAt = Math.max(0, combined.length - limit)
    if (startAt > 0) hasOlder = true
    return {
      messages: messageRowsToChatMessages(combined.slice(startAt)),
      truncated: hasOlder,
      rowsRead,
    }
  } finally {
    onRead?.(performance.now() - start)
  }
}

/** Primary-key read of one stored message inside a conversation family. */
export function getMessageByIdInFamily(familyIds: readonly string[], messageId: string): ChatMessage | undefined {
  const row = getReadDb().prepare('SELECT * FROM messages WHERE id = ?').get(messageId) as MessageRow | undefined
  if (!row || !familyIds.includes(row.conversation_id)) return undefined
  return messageRowsToChatMessages([row])[0]
}

/**
 * For a copy of a chat (a fork, a move to another machine). Showing a chat
 * leaves out a packed value that cannot be read; a copy must not do that
 * silently, so this throws instead.
 */
export function assertStoredMessagesReadable(conversationIds: readonly string[]): void {
  for (const column of ['tool_calls', 'attachments_json']) {
    const read = getReadDb()
      .prepare(`SELECT ${column} FROM messages WHERE conversation_id = ? AND typeof(${column}) = 'blob'`)
      .pluck()
    for (const id of conversationIds) {
      for (const value of read.iterate(id) as IterableIterator<Buffer>) {
        try {
          unpackBytes(value)
        } catch (err) {
          log.error('a chat was not copied: a packed message column could not be read', {
            conversationId: id,
            column,
            err,
          })
          throw new Error('A stored message of this chat is damaged and cannot be read, so the chat was not copied.')
        }
      }
    }
  }
}

/** Each conversation's `message_revisions` counter, 0 when it has none yet. */
export function getMessageRevisions(conversationIds: readonly string[]): number[] {
  const read = getDb().prepare('SELECT revision FROM message_revisions WHERE conversation_id = ?')
  return conversationIds.map((id) => (read.get(id) as { revision: number } | undefined)?.revision ?? 0)
}

/** The newest message time across these conversations, or null when they have none. */
export function lastMessageAt(conversationIds: readonly string[]): number | null {
  // In chunks: one bound parameter per id, and SQLite caps how many a statement takes.
  const chunkSize = 500
  let newest: number | null = null
  for (let offset = 0; offset < conversationIds.length; offset += chunkSize) {
    const chunk = conversationIds.slice(offset, offset + chunkSize)
    const row = getDb()
      .prepare(`SELECT MAX(timestamp) AS at FROM messages WHERE conversation_id IN (${chunk.map(() => '?').join(',')})`)
      .get(...chunk) as { at: number | null }
    if (row.at !== null && (newest === null || row.at > newest)) newest = row.at
  }
  return newest
}

/** Text columns only, one row at a time, oldest first: for readers that may stop early. */
export function* iterateMessageTextForConversation(
  conversationId: string,
): IterableIterator<{ content: string; tool_calls: string | null }> {
  const iter = getDb()
    .prepare('SELECT content, tool_calls FROM messages WHERE conversation_id = ? ORDER BY timestamp ASC')
    .iterate(conversationId) as IterableIterator<{ content: string; tool_calls: StoredColumnValue }>
  for (const row of iter) {
    yield {
      content: row.content,
      tool_calls: decodeStoredText(row.tool_calls),
    }
  }
}

function tryParseJson<T>(s: string): T | undefined {
  try {
    return JSON.parse(s) as T
  } catch (err) {
    log.warn('stored message JSON did not parse (contents not logged)', parseErrorKind(err))
    return undefined
  }
}

/**
 * Map persisted message rows to ChatMessage. The messages table mirrors every
 * streamed turn (saveMessage) plus JSONL-indexed history (bulkSaveMessages), so
 * this is the authoritative source when a conversation's provider JSONL is
 * missing - fork assembly and JSONL-less session loads both reuse it.
 */
export function messageRowsToChatMessages(rows: Array<MessageRow | RawMessageRow>): ChatMessage[] {
  return rows.map((row) => {
    const toolCallsJson = decodeStoredText(row.tool_calls)
    const attachmentsJson = decodeStoredText(row.attachments_json)
    return {
      id: row.id,
      role: row.role as ChatMessage['role'],
      content: row.content,
      timestamp: row.timestamp,
      toolCalls: toolCallsJson ? tryParseJson(toolCallsJson) : undefined,
      images: row.images ? tryParseJson(row.images) : undefined,
      displayBody: row.display_body ?? undefined,
      pillsMeta: parsePersistedPillsMeta(row.pills_meta),
      ...attachmentsOf(attachmentsJson),
    }
  })
}

/** The changed-file card and the thinking marker: the other fork attachments are live-only cards. */
function attachmentsOf(json: string | null | undefined): Pick<ChatMessage, 'fileDiff' | 'reasoning'> {
  const parsed = json
    ? tryParseJson<{ fileDiff?: FileDiffAttachment; reasoning?: { durationMs?: unknown } }>(json)
    : undefined
  const durationMs = parsed?.reasoning?.durationMs
  return {
    ...(parsed?.fileDiff ? { fileDiff: parsed.fileDiff } : {}),
    ...(parsed?.reasoning
      ? { reasoning: typeof durationMs === 'number' && Number.isFinite(durationMs) ? { durationMs } : {} }
      : {}),
  }
}

/** Pill enrichments for user messages, keyed by content. See
 *  `enrichMessagesWithDisplayBody` for the content-match rationale. */
export interface DisplayBodyEnrichment {
  displayBody?: string
  pillsMeta?: string
  images?: string
}
/**
 * The newest stored enrichment per user content, only for `contents` when given.
 * The candidates are read first by id and content alone: the heavy columns sit
 * after a row's base64 images, so reading them for every row read 27 MB for one
 * long chat. Last write wins by `(timestamp, rowid)`, as before.
 */
export function getDisplayBodyEnrichments(
  conversationId: string,
  contents?: ReadonlySet<string>,
): Map<string, DisplayBodyEnrichment> {
  const db = getReadDb()
  const candidates = db
    .prepare(
      `SELECT rowid, content
       FROM messages
      WHERE conversation_id = ?
        AND role = 'user'
        AND (display_body IS NOT NULL OR images IS NOT NULL)`,
    )
    .all(conversationId) as Array<{ rowid: number; content: string }>
  const rowids = candidates.filter((row) => !contents || contents.has(row.content)).map((row) => row.rowid)
  const rows = db
    .prepare(
      `SELECT rowid, timestamp, content, display_body, pills_meta, images
         FROM messages WHERE rowid IN (SELECT value FROM json_each(?))`,
    )
    .all(JSON.stringify(rowids)) as Array<{
    rowid: number
    timestamp: number
    content: string
    display_body: string | null
    pills_meta: string | null
    images: string | null
  }>
  rows.sort((a, b) => a.timestamp - b.timestamp || a.rowid - b.rowid)
  const out = new Map<string, DisplayBodyEnrichment>()
  for (const r of rows) {
    out.set(r.content, {
      ...(r.display_body ? { displayBody: r.display_body, pillsMeta: r.pills_meta ?? '{}' } : {}),
      ...(r.images ? { images: r.images } : {}),
    })
  }
  return out
}

/**
 * Return persisted system messages (currently used only for the in-band
 * provider-instance-rotation marker) for a conversation. JSONL fragments
 * don't carry these - they're written to SQLite by the renderer when the
 * user switches instances mid-conversation, and merged back into the
 * load-by-id output so the marker survives reload.
 */
/**
 * Write a message only if that id is absent. For a writer that is a backstop
 * rather than the owner: the backend persists a user turn so a phone-driven
 * chat is not lost, but the desktop renderer's own save carries pill metadata
 * and must win. The renderer writes BEFORE it sends, so a plain `saveMessage`
 * here landed second and nulled `display_body`/`pills_meta`.
 *
 * Returns whether a row was inserted.
 */
export function saveMessageIfAbsent(
  id: string,
  conversationId: string,
  role: string,
  content: string,
  images?: string,
  displayBody?: string,
  timestamp?: number,
): boolean {
  const stmts = saveMessageStmts(getDb())
  if (!stmts.convExists.get(conversationId)) {
    log.warn(`saveMessageIfAbsent: conversation ${conversationId} not found, skipping`)
    return false
  }
  return stmts.fill({
    id,
    conversationId,
    role,
    content,
    toolCalls: null,
    images: images ?? null,
    now: timestamp ?? Date.now(),
    displayBody: displayBody ?? null,
    pillsMeta: null,
  })
}

let activityStmts: {
  db: Database.Database
  insert: Database.Statement
  readAttachment: Database.Statement
  writeAttachment: Database.Statement
} | null = null

function activityMessageStmts(db: Database.Database) {
  if (activityStmts?.db !== db) {
    activityStmts = {
      db,
      insert: db.prepare(
        `INSERT OR IGNORE INTO messages (id, conversation_id, role, content, tool_calls, timestamp, attachments_json)
         VALUES (?, ?, 'assistant', '', ?, ?, ?)`,
      ),
      readAttachment: db.prepare(
        'SELECT rowid, attachments_json FROM messages WHERE id = ? AND conversation_id = ? AND attachments_json IS NOT NULL',
      ),
      writeAttachment: db.prepare('UPDATE messages SET attachments_json = ? WHERE rowid = ?'),
    }
  }
  return activityStmts
}

/**
 * Mirror one of a turn's tool or changed-file rows, if that id is absent.
 * The renderer builds these rows live and never saves them, so without this a
 * reload shows neither (only Claude's transcript keeps its tool calls). The
 * card goes in `attachments_json`, where a fork already copies it.
 */
export function saveActivityMessageIfAbsent(row: {
  id: string
  conversationId: string
  timestamp: number
  toolCalls?: ToolCall[]
  fileDiff?: FileDiffAttachment
}): boolean {
  const db = getDb()
  if (!saveMessageStmts(db).convExists.get(row.conversationId)) {
    log.warn(`saveActivityMessageIfAbsent: conversation ${row.conversationId} not found, skipping`)
    return false
  }
  const toolCalls = maskStoredValue(row.conversationId, row.toolCalls)
  const fileDiff = maskStoredValue(row.conversationId, row.fileDiff)
  return (
    activityMessageStmts(db).insert.run(
      row.id,
      row.conversationId,
      encodeColumnForStorage(db, toolCalls ? JSON.stringify(toolCalls) : null),
      row.timestamp,
      encodeColumnForStorage(db, fileDiff ? JSON.stringify({ fileDiff }) : null),
    ).changes > 0
  )
}

/**
 * Mirror one block of the agent's thinking, if that id is absent. Stored as an
 * assistant row whose `attachments_json` marks it (`{ reasoning }`), so the
 * schema is unchanged and a fork copies it like any card.
 */
export function saveReasoningMessageIfAbsent(row: {
  id: string
  conversationId: string
  content: string
  timestamp: number
  durationMs?: number
}): boolean {
  const db = getDb()
  if (!saveMessageStmts(db).convExists.get(row.conversationId)) {
    log.warn(`saveReasoningMessageIfAbsent: conversation ${row.conversationId} not found, skipping`)
    return false
  }
  const content = maskStoredText(row.conversationId, row.content)
  const reasoning = row.durationMs === undefined ? {} : { durationMs: row.durationMs }
  return (
    db
      .prepare(
        `INSERT OR IGNORE INTO messages (id, conversation_id, role, content, timestamp, attachments_json)
         VALUES (?, ?, 'assistant', ?, ?, ?)`,
      )
      .run(
        row.id,
        row.conversationId,
        content,
        row.timestamp,
        encodeColumnForStorage(db, JSON.stringify({ reasoning })),
      ).changes > 0
  )
}

/**
 * Record the user's accept/reject on a stored changed-file card. Looked up
 * across the thread family: the sidebar may hand back a rotated session id.
 * Decodes and re-encodes through `column-codec` so it works identically on both
 * plain JSON and zstd-compressed rows.
 */
export function setFileDiffStatus(
  conversationId: string,
  messageId: string,
  status: FileDiffAttachment['status'],
): boolean {
  const db = getDb()
  const { readAttachment, writeAttachment } = activityMessageStmts(db)
  return threadFamilyIds(conversationId).some((id) => {
    const row = readAttachment.get(messageId, id) as { rowid: number; attachments_json: StoredColumnValue } | undefined
    if (!row) return false
    const decoded = decodeStoredText(row.attachments_json)
    if (!decoded) return false
    const parsed = tryParseJson<{ fileDiff?: Record<string, unknown>; [key: string]: unknown }>(decoded)
    if (!parsed?.fileDiff || typeof parsed.fileDiff !== 'object') return false
    const next = JSON.stringify({ ...parsed, fileDiff: { ...parsed.fileDiff, status } })
    return writeAttachment.run(encodeColumnForStorage(db, next), row.rowid).changes > 0
  })
}

/**
 * Rewrite a Switchboard marker row in place, keeping its position in the
 * thread. Only a system row of this conversation's family whose content starts
 * with `prefix`; `rewrite` returns the new content, or null to leave it. The
 * FTS update trigger keeps search in step. Returns the new content, or null.
 */
export function rewriteSystemMarker(
  conversationId: string,
  messageId: string,
  prefix: string,
  rewrite: (content: string) => string | null,
): string | null {
  const db = getDb()
  const read = db.prepare(
    `SELECT conversation_id AS conversationId, content FROM messages
      WHERE id = ? AND conversation_id = ? AND role = 'system' AND substr(content, 1, ?) = ?`,
  )
  const write = db.prepare('UPDATE messages SET content = ? WHERE id = ? AND conversation_id = ?')
  for (const id of threadFamilyIds(conversationId)) {
    const row = read.get(messageId, id, prefix.length, prefix) as
      | { conversationId: string; content: string }
      | undefined
    if (!row) continue
    const next = rewrite(row.content)
    if (next === null) return null
    const stored = maskStoredText(row.conversationId, next)
    write.run(stored, messageId, row.conversationId)
    return stored
  }
  return null
}

export function getSystemMarkerMessages(conversationId: string): Array<{
  id: string
  role: string
  content: string
  timestamp: number
}> {
  // '[[sb:%' catches structural markers (rotation pill); 'Error: %' catches
  // persisted error cards. Both are Switchboard-authored system rows that the
  // JSONL reload path would otherwise drop.
  return getDb()
    .prepare(
      `SELECT id, role, content, timestamp
       FROM messages
      WHERE conversation_id = ?
        AND role = 'system'
        AND (content LIKE '[[sb:%' OR content LIKE 'Error: %')
      ORDER BY timestamp ASC`,
    )
    .all(conversationId) as Array<{ id: string; role: string; content: string; timestamp: number }>
}
