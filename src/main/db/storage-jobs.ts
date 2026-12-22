/**
 * Sliced, resumable background storage maintenance jobs.
 *
 * Each job runs in bounded transactions (typically under 40 ms) with yields
 * between slices so startup and live chat writes are never blocked. Watermarks
 * commit inside the same transaction as each slice, so crashes resume cleanly.
 *
 * Format-changing jobs (`compress_message_columns_v1`, `fts_external_v1`) are
 * OFF by default behind explicit settings/env flags; the owner decides whether
 * they ship. `envelopes_v1` only removes unused fields from completed turn
 * envelopes (keeping `$.handoff` intact, same JSON format) and `incremental_vacuum`
 * only runs on databases already in `auto_vacuum = INCREMENTAL` mode.
 */
import type Database from 'better-sqlite3'
import { createMainLogger } from '../logger'
import { perfSpan } from '../perf'
import {
  DEFAULT_MIN_COMPRESS_BYTES,
  decodeStoredText,
  encodeCompressedText,
  isColumnCompressionEnabled,
  type StoredColumnValue,
} from './column-codec'

const log = createMainLogger('db:storage')

export const EXTERNAL_FTS_SETTING = 'storage.externalFts'
export const EXTERNAL_FTS_ENV = 'SB_DB_EXTERNAL_FTS'
export const STORAGE_JOBS_ENV = 'SB_DB_STORAGE_JOBS'

export type StorageJobName =
  | 'envelopes_v1'
  | 'compress_message_columns_v1'
  | 'decompress_message_columns_v1'
  | 'fts_external_v1'
  | 'incremental_vacuum'

export interface StorageJobRow {
  name: string
  state: string
  watermark: string
  updated_at: number
}

export interface SliceResult {
  done: boolean
  processed: number
  updated: number
  elapsedMs: number
}

export interface FtsHealthResult {
  healthy: boolean
  external: boolean
  docsizeCount: number
  expectedCount: number
  probed: number
  probeFailures: number
  integrityOk: boolean | null
}

const settingStmtByDb = new WeakMap<Database.Database, Database.Statement>()

function readSettingValue(db: Database.Database, key: string): string | null {
  let stmt = settingStmtByDb.get(db)
  if (!stmt) {
    stmt = db.prepare('SELECT value FROM settings WHERE key = ?')
    settingStmtByDb.set(db, stmt)
  }
  try {
    const row = stmt.get(key) as { value: string } | undefined
    return row?.value ?? null
  } catch {
    return null
  }
}

/** Off by default. Opt in via `SB_DB_EXTERNAL_FTS=1` or `settings['storage.externalFts'] = 'true'`. */
export function isExternalFtsEnabled(db: Database.Database, env: NodeJS.ProcessEnv = process.env): boolean {
  if (env[EXTERNAL_FTS_ENV] === '1') return true
  if (env[EXTERNAL_FTS_ENV] === '0') return false
  return readSettingValue(db, EXTERNAL_FTS_SETTING) === 'true'
}

export function ensureStorageJobsSchema(db: Database.Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS storage_jobs (
      name       TEXT PRIMARY KEY,
      state      TEXT NOT NULL,
      watermark  TEXT NOT NULL DEFAULT '',
      updated_at INTEGER NOT NULL
    ) WITHOUT ROWID;
  `)
}

export function getStorageJob(db: Database.Database, name: StorageJobName): StorageJobRow | null {
  ensureStorageJobsSchema(db)
  return (
    (db.prepare('SELECT name, state, watermark, updated_at FROM storage_jobs WHERE name = ?').get(name) as
      | StorageJobRow
      | undefined) ?? null
  )
}

function setStorageJob(db: Database.Database, name: StorageJobName, state: string, watermark: string): void {
  db.prepare(`
    INSERT INTO storage_jobs (name, state, watermark, updated_at)
    VALUES (?, ?, ?, ?)
    ON CONFLICT(name) DO UPDATE SET
      state = excluded.state,
      watermark = excluded.watermark,
      updated_at = excluded.updated_at
  `).run(name, state, watermark, Date.now())
}

/** True when `messages_fts` is defined as an external-content FTS5 table backed by `messages`. */
export function isExternalContentFts(db: Database.Database): boolean {
  const row = db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'messages_fts'").get() as
    | { sql: string | null }
    | undefined
  if (!row?.sql) return false
  return /content\s*=\s*['"]messages['"]/i.test(row.sql)
}

function hasTable(db: Database.Database, name: string): boolean {
  return Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name))
}

// ─── 1. Slim completed turn-acceptance envelopes (`envelopes_v1`) ───────────

interface EnvelopeCursor {
  clientScope: string
  threadId: string
  origin: string
}

function parseEnvelopeCursor(raw: string): EnvelopeCursor {
  if (!raw) return { clientScope: '', threadId: '', origin: '' }
  try {
    const p = JSON.parse(raw) as Partial<EnvelopeCursor>
    return {
      clientScope: typeof p.clientScope === 'string' ? p.clientScope : '',
      threadId: typeof p.threadId === 'string' ? p.threadId : '',
      origin: typeof p.origin === 'string' ? p.origin : '',
    }
  } catch {
    return { clientScope: '', threadId: '', origin: '' }
  }
}

/**
 * Slim one slice of oversized completed `mobile_turn_acceptances.envelope_json`
 * rows, keeping `$.handoff` intact and setting others to NULL. Uses
 * `octet_length` so already-slimmed rows skip overflow page reads.
 */
export function runEnvelopeSlimSlice(
  db: Database.Database,
  opts: { maxRows?: number; minBytes?: number; resetCursor?: boolean } = {},
): SliceResult {
  const span = perfSpan('db.storage-job')
  const t0 = performance.now()
  ensureStorageJobsSchema(db)
  const maxRows = opts.maxRows ?? 200
  const minBytes = opts.minBytes ?? 256
  const existing = getStorageJob(db, 'envelopes_v1')
  const cursor = opts.resetCursor
    ? { clientScope: '', threadId: '', origin: '' }
    : parseEnvelopeCursor(existing?.watermark ?? '')

  const selectKeys = db.prepare(`
    SELECT client_scope, thread_id, origin
      FROM mobile_turn_acceptances
     WHERE state = 'completed'
       AND envelope_json IS NOT NULL
       AND octet_length(envelope_json) > ?
       AND (client_scope, thread_id, origin) > (?, ?, ?)
     ORDER BY client_scope, thread_id, origin
     LIMIT ?
  `)
  const slimRow = db.prepare(`
    UPDATE mobile_turn_acceptances
       SET envelope_json = CASE
             WHEN json_valid(envelope_json) AND json_type(envelope_json, '$.handoff') = 'object'
               THEN json_object('handoff', json(envelope_json -> '$.handoff'))
             WHEN json_valid(envelope_json) THEN NULL
             ELSE envelope_json
           END
     WHERE client_scope = ? AND thread_id = ? AND origin = ?
       AND state = 'completed'
       AND envelope_json IS NOT NULL
       AND octet_length(envelope_json) > ?
  `)

  let processed = 0
  let updated = 0
  let done = false

  db.transaction(() => {
    const keys = selectKeys.all(minBytes, cursor.clientScope, cursor.threadId, cursor.origin, maxRows) as Array<{
      client_scope: string
      thread_id: string
      origin: string
    }>
    processed = keys.length
    for (const k of keys) {
      updated += slimRow.run(k.client_scope, k.thread_id, k.origin, minBytes).changes
    }
    if (keys.length < maxRows) {
      done = true
      setStorageJob(db, 'envelopes_v1', 'done', '')
    } else {
      const last = keys[keys.length - 1]
      setStorageJob(
        db,
        'envelopes_v1',
        'running',
        JSON.stringify({ clientScope: last.client_scope, threadId: last.thread_id, origin: last.origin }),
      )
    }
    // Clean up any stale pending replace rows left by INSERT OR IGNORE / UPSERT under B1b.
    if (hasTable(db, 'fts_replace_pending')) {
      db.exec(`
        DELETE FROM fts_replace_pending
         WHERE EXISTS (SELECT 1 FROM messages m WHERE m.rowid = fts_replace_pending.old_rowid)
      `)
    }
  })()

  const elapsedMs = performance.now() - t0
  span.end()
  return { done, processed, updated, elapsedMs }
}

// ─── 2. Per-row zstd compression (`compress_message_columns_v1`) ────────────

interface CompressCursor {
  rowid: number
  hadSkips: boolean
}

function parseCompressCursor(raw: string): CompressCursor {
  if (!raw) return { rowid: 0, hadSkips: false }
  try {
    const p = JSON.parse(raw) as Partial<CompressCursor>
    return {
      rowid: typeof p.rowid === 'number' && Number.isFinite(p.rowid) ? p.rowid : 0,
      hadSkips: Boolean(p.hadSkips),
    }
  } catch {
    return { rowid: 0, hadSkips: false }
  }
}

/**
 * Compress one bounded slice of plain-text `messages.tool_calls` and
 * `messages.attachments_json` rows into raw zstd BLOBs using compare-and-swap.
 * Respects row, byte, and wall-clock budgets so no slice blocks the main loop.
 */
export function runCompressColumnsSlice(
  db: Database.Database,
  opts: {
    maxRows?: number
    maxInputBytes?: number
    maxSliceMs?: number
    minBytes?: number
    force?: boolean
    env?: NodeJS.ProcessEnv
  } = {},
): SliceResult {
  const span = perfSpan('db.storage-job')
  const t0 = performance.now()
  ensureStorageJobsSchema(db)
  if (!opts.force && !isColumnCompressionEnabled(db, opts.env)) {
    span.end()
    return { done: true, processed: 0, updated: 0, elapsedMs: 0 }
  }

  const maxRows = opts.maxRows ?? 500
  const maxInputBytes = opts.maxInputBytes ?? 4 * 1024 * 1024
  const maxSliceMs = opts.maxSliceMs ?? 40
  const minBytes = opts.minBytes ?? DEFAULT_MIN_COMPRESS_BYTES

  const existing = getStorageJob(db, 'compress_message_columns_v1')
  if (existing?.state === 'done' && !opts.force) {
    span.end()
    return { done: true, processed: 0, updated: 0, elapsedMs: 0 }
  }
  const cursor = parseCompressCursor(existing?.state === 'running' ? existing.watermark : '')

  const candidates = db
    .prepare(`
      SELECT rowid, tool_calls, attachments_json
        FROM messages
       WHERE rowid > ?
         AND (
           (typeof(tool_calls) = 'text' AND octet_length(tool_calls) >= ?)
           OR (typeof(attachments_json) = 'text' AND octet_length(attachments_json) >= ?)
         )
       ORDER BY rowid ASC
       LIMIT ?
    `)
    .all(cursor.rowid, minBytes, minBytes, maxRows) as Array<{
    rowid: number
    tool_calls: StoredColumnValue
    attachments_json: StoredColumnValue
  }>

  const prepared: Array<{
    rowid: number
    oldToolCalls: StoredColumnValue
    newToolCalls: string | Buffer | null
    oldAttachments: StoredColumnValue
    newAttachments: string | Buffer | null
  }> = []

  let processed = 0
  let inputBytes = 0
  let lastRowid = cursor.rowid
  let stoppedEarly = false

  // Compress OUTSIDE the write transaction so CPU time never holds a SQLite write lock.
  for (const row of candidates) {
    processed++
    lastRowid = row.rowid
    let changed = false
    let nextTc: string | Buffer | null =
      row.tool_calls === undefined ? null : (row.tool_calls as string | Buffer | null)
    let nextAtt: string | Buffer | null =
      row.attachments_json === undefined ? null : (row.attachments_json as string | Buffer | null)

    if (typeof row.tool_calls === 'string') {
      inputBytes += Buffer.byteLength(row.tool_calls, 'utf8')
      const enc = encodeCompressedText(row.tool_calls, { minBytes })
      if (Buffer.isBuffer(enc)) {
        nextTc = enc
        changed = true
      }
    }
    if (typeof row.attachments_json === 'string') {
      inputBytes += Buffer.byteLength(row.attachments_json, 'utf8')
      const enc = encodeCompressedText(row.attachments_json, { minBytes })
      if (Buffer.isBuffer(enc)) {
        nextAtt = enc
        changed = true
      }
    }
    if (changed) {
      prepared.push({
        rowid: row.rowid,
        oldToolCalls: row.tool_calls ?? null,
        newToolCalls: nextTc,
        oldAttachments: row.attachments_json ?? null,
        newAttachments: nextAtt,
      })
    }
    if (inputBytes >= maxInputBytes || performance.now() - t0 >= maxSliceMs) {
      stoppedEarly = processed < candidates.length
      break
    }
  }

  const casUpdate = db.prepare(`
    UPDATE messages
       SET tool_calls = ?, attachments_json = ?
     WHERE rowid = ?
       AND tool_calls IS ?
       AND attachments_json IS ?
  `)

  let updated = 0
  let hadSkips = cursor.hadSkips
  let done = false

  db.transaction(() => {
    for (const item of prepared) {
      const changes = casUpdate.run(
        item.newToolCalls,
        item.newAttachments,
        item.rowid,
        item.oldToolCalls,
        item.oldAttachments,
      ).changes
      if (changes === 1) updated++
      else hadSkips = true
    }
    const reachedEnd = !stoppedEarly && candidates.length < maxRows
    if (reachedEnd) {
      if (hadSkips) {
        // Another pass from rowid 0 picks up rows skipped by compare-and-swap.
        setStorageJob(db, 'compress_message_columns_v1', 'running', JSON.stringify({ rowid: 0, hadSkips: false }))
      } else {
        done = true
        setStorageJob(db, 'compress_message_columns_v1', 'done', '')
      }
    } else {
      setStorageJob(db, 'compress_message_columns_v1', 'running', JSON.stringify({ rowid: lastRowid, hadSkips }))
    }
  })()

  const elapsedMs = performance.now() - t0
  span.end()
  return { done, processed, updated, elapsedMs }
}

/**
 * Reverse migration: decompress zstd BLOB `tool_calls` and `attachments_json`
 * columns back to plain UTF-8 TEXT in bounded slices with compare-and-swap.
 */
export function runDecompressColumnsSlice(
  db: Database.Database,
  opts: { maxRows?: number; maxSliceMs?: number } = {},
): SliceResult {
  const span = perfSpan('db.storage-job')
  const t0 = performance.now()
  ensureStorageJobsSchema(db)
  const maxRows = opts.maxRows ?? 500
  const maxSliceMs = opts.maxSliceMs ?? 40
  const existing = getStorageJob(db, 'decompress_message_columns_v1')
  const cursor = parseCompressCursor(existing?.state === 'running' ? existing.watermark : '')

  const candidates = db
    .prepare(`
      SELECT rowid, tool_calls, attachments_json
        FROM messages
       WHERE rowid > ?
         AND (typeof(tool_calls) = 'blob' OR typeof(attachments_json) = 'blob')
       ORDER BY rowid ASC
       LIMIT ?
    `)
    .all(cursor.rowid, maxRows) as Array<{
    rowid: number
    tool_calls: StoredColumnValue
    attachments_json: StoredColumnValue
  }>

  const prepared: Array<{
    rowid: number
    oldToolCalls: StoredColumnValue
    newToolCalls: string | null
    oldAttachments: StoredColumnValue
    newAttachments: string | null
  }> = []

  let processed = 0
  let lastRowid = cursor.rowid
  let stoppedEarly = false

  for (const row of candidates) {
    processed++
    lastRowid = row.rowid
    prepared.push({
      rowid: row.rowid,
      oldToolCalls: row.tool_calls ?? null,
      newToolCalls: decodeStoredText(row.tool_calls),
      oldAttachments: row.attachments_json ?? null,
      newAttachments: decodeStoredText(row.attachments_json),
    })
    if (performance.now() - t0 >= maxSliceMs) {
      stoppedEarly = processed < candidates.length
      break
    }
  }

  const casUpdate = db.prepare(`
    UPDATE messages
       SET tool_calls = ?, attachments_json = ?
     WHERE rowid = ?
       AND tool_calls IS ?
       AND attachments_json IS ?
  `)

  let updated = 0
  let hadSkips = cursor.hadSkips
  let done = false

  db.transaction(() => {
    for (const item of prepared) {
      const changes = casUpdate.run(
        item.newToolCalls,
        item.newAttachments,
        item.rowid,
        item.oldToolCalls,
        item.oldAttachments,
      ).changes
      if (changes === 1) updated++
      else hadSkips = true
    }
    const reachedEnd = !stoppedEarly && candidates.length < maxRows
    if (reachedEnd) {
      if (hadSkips) {
        setStorageJob(db, 'decompress_message_columns_v1', 'running', JSON.stringify({ rowid: 0, hadSkips: false }))
      } else {
        done = true
        setStorageJob(db, 'decompress_message_columns_v1', 'done', '')
      }
    } else {
      setStorageJob(db, 'decompress_message_columns_v1', 'running', JSON.stringify({ rowid: lastRowid, hadSkips }))
    }
  })()

  const elapsedMs = performance.now() - t0
  span.end()
  return { done, processed, updated, elapsedMs }
}

// ─── 3. External-content FTS5 (`fts_external_v1`) ───────────────────────────

const EXTERNAL_FTS_TRIGGERS_SQL = `
  CREATE TABLE IF NOT EXISTS fts_replace_pending (
    id TEXT PRIMARY KEY,
    old_rowid INTEGER NOT NULL,
    content TEXT NOT NULL,
    conversation_id TEXT,
    role TEXT
  ) WITHOUT ROWID;

  CREATE TRIGGER messages_fts_insert AFTER INSERT ON messages BEGIN
    INSERT INTO messages_fts(rowid, content, conversation_id, role)
      VALUES (NEW.rowid, NEW.content, NEW.conversation_id, NEW.role);
  END;

  CREATE TRIGGER messages_fts_delete AFTER DELETE ON messages BEGIN
    INSERT INTO messages_fts(messages_fts, rowid, content, conversation_id, role)
      VALUES ('delete', OLD.rowid, OLD.content, OLD.conversation_id, OLD.role);
  END;

  CREATE TRIGGER messages_fts_update AFTER UPDATE OF content ON messages BEGIN
    INSERT INTO messages_fts(messages_fts, rowid, content, conversation_id, role)
      VALUES ('delete', OLD.rowid, OLD.content, OLD.conversation_id, OLD.role);
    INSERT INTO messages_fts(rowid, content, conversation_id, role)
      VALUES (NEW.rowid, NEW.content, NEW.conversation_id, NEW.role);
  END;

  -- Safety net for older builds that still issue INSERT OR REPLACE on messages:
  -- removes the replaced row's old posting once the old rowid is gone.
  CREATE TRIGGER messages_fts_replace_before BEFORE INSERT ON messages
  WHEN EXISTS (SELECT 1 FROM messages WHERE id = NEW.id) BEGIN
    INSERT OR REPLACE INTO fts_replace_pending
      SELECT id, rowid, content, conversation_id, role FROM messages WHERE id = NEW.id;
  END;

  CREATE TRIGGER messages_fts_replace_after AFTER INSERT ON messages
  WHEN EXISTS (SELECT 1 FROM fts_replace_pending WHERE id = NEW.id) BEGIN
    INSERT INTO messages_fts(messages_fts, rowid, content, conversation_id, role)
      SELECT 'delete', old_rowid, content, conversation_id, role FROM fts_replace_pending
       WHERE id = NEW.id
         AND old_rowid != NEW.rowid
         AND NOT EXISTS (SELECT 1 FROM messages WHERE rowid = old_rowid);
    DELETE FROM fts_replace_pending WHERE id = NEW.id;
  END;
`

const BUILDER_TRIGGERS_SQL = `
  CREATE TABLE IF NOT EXISTS fts_replace_pending (
    id TEXT PRIMARY KEY,
    old_rowid INTEGER NOT NULL,
    content TEXT NOT NULL,
    conversation_id TEXT,
    role TEXT
  ) WITHOUT ROWID;

  CREATE TRIGGER IF NOT EXISTS messages_fts_ext_ai AFTER INSERT ON messages
  WHEN NEW.rowid <= (SELECT CAST(watermark AS INTEGER) FROM storage_jobs WHERE name = 'fts_external_v1') BEGIN
    INSERT INTO messages_fts_ext(rowid, content, conversation_id, role)
      VALUES (NEW.rowid, NEW.content, NEW.conversation_id, NEW.role);
  END;

  CREATE TRIGGER IF NOT EXISTS messages_fts_ext_ad AFTER DELETE ON messages
  WHEN OLD.rowid <= (SELECT CAST(watermark AS INTEGER) FROM storage_jobs WHERE name = 'fts_external_v1') BEGIN
    INSERT INTO messages_fts_ext(messages_fts_ext, rowid, content, conversation_id, role)
      VALUES ('delete', OLD.rowid, OLD.content, OLD.conversation_id, OLD.role);
  END;

  CREATE TRIGGER IF NOT EXISTS messages_fts_ext_au AFTER UPDATE OF content ON messages
  WHEN OLD.rowid <= (SELECT CAST(watermark AS INTEGER) FROM storage_jobs WHERE name = 'fts_external_v1') BEGIN
    INSERT INTO messages_fts_ext(messages_fts_ext, rowid, content, conversation_id, role)
      VALUES ('delete', OLD.rowid, OLD.content, OLD.conversation_id, OLD.role);
    INSERT INTO messages_fts_ext(rowid, content, conversation_id, role)
      VALUES (NEW.rowid, NEW.content, NEW.conversation_id, NEW.role);
  END;

  CREATE TRIGGER IF NOT EXISTS messages_fts_ext_replace_before BEFORE INSERT ON messages
  WHEN EXISTS (
    SELECT 1 FROM messages
     WHERE id = NEW.id
       AND rowid <= (SELECT CAST(watermark AS INTEGER) FROM storage_jobs WHERE name = 'fts_external_v1')
  ) BEGIN
    INSERT OR REPLACE INTO fts_replace_pending
      SELECT id, rowid, content, conversation_id, role FROM messages WHERE id = NEW.id;
  END;

  CREATE TRIGGER IF NOT EXISTS messages_fts_ext_replace_after AFTER INSERT ON messages
  WHEN EXISTS (SELECT 1 FROM fts_replace_pending WHERE id = NEW.id) BEGIN
    INSERT INTO messages_fts_ext(messages_fts_ext, rowid, content, conversation_id, role)
      SELECT 'delete', old_rowid, content, conversation_id, role FROM fts_replace_pending
       WHERE id = NEW.id
         AND old_rowid != NEW.rowid
         AND NOT EXISTS (SELECT 1 FROM messages WHERE rowid = old_rowid);
    DELETE FROM fts_replace_pending WHERE id = NEW.id;
  END;
`

function dropBuilderObjects(db: Database.Database): void {
  db.exec(`
    DROP TRIGGER IF EXISTS messages_fts_ext_ai;
    DROP TRIGGER IF EXISTS messages_fts_ext_ad;
    DROP TRIGGER IF EXISTS messages_fts_ext_au;
    DROP TRIGGER IF EXISTS messages_fts_ext_replace_before;
    DROP TRIGGER IF EXISTS messages_fts_ext_replace_after;
    DROP TABLE IF EXISTS messages_fts_ext;
  `)
}

/**
 * Verify that `messages_fts` is in sync with `messages` without scanning the
 * full `messages` table. Uses `messages_fts_docsize` (fast index count), a
 * small random word probe, and optionally FTS5's native `integrity-check`.
 */
export function ftsIndexHealthy(
  db: Database.Database,
  opts: { deep?: boolean; probeCount?: number } = {},
): FtsHealthResult {
  const external = isExternalContentFts(db)
  const docsizeCount =
    (db.prepare('SELECT count(*) AS c FROM messages_fts_docsize').get() as { c: number } | undefined)?.c ?? 0
  const expectedCount = external
    ? ((db.prepare('SELECT count(*) AS c FROM messages').get() as { c: number } | undefined)?.c ?? 0)
    : ((db.prepare("SELECT count(*) AS c FROM messages WHERE content != ''").get() as { c: number } | undefined)?.c ??
      0)

  let probed = 0
  let probeFailures = 0
  const probeCount = opts.probeCount ?? 10
  if (probeCount > 0 && expectedCount > 0) {
    const sampleRows = db
      .prepare(
        `SELECT rowid, content FROM messages
          WHERE content != ''
          ORDER BY rowid DESC
          LIMIT ?`,
      )
      .all(probeCount * 3) as Array<{ rowid: number; content: string }>
    const matchStmt = db.prepare('SELECT 1 FROM messages_fts WHERE messages_fts MATCH ? AND rowid = ? LIMIT 1')
    for (const row of sampleRows) {
      if (probed >= probeCount) break
      const wordMatch = /[a-zA-Z]{3,20}/.exec(row.content)
      if (!wordMatch) continue
      probed++
      const hit = matchStmt.get(`"${wordMatch[0].toLowerCase()}"`, row.rowid)
      if (!hit) probeFailures++
    }
  }

  let integrityOk: boolean | null = null
  if (opts.deep) {
    try {
      db.exec("INSERT INTO messages_fts(messages_fts, rank) VALUES('integrity-check', 1)")
      integrityOk = true
    } catch {
      integrityOk = false
    }
  }

  const healthy = docsizeCount === expectedCount && probeFailures === 0 && integrityOk !== false
  return { healthy, external, docsizeCount, expectedCount, probed, probeFailures, integrityOk }
}

/**
 * Advance the zero-outage external-content FTS5 migration by one bounded slice.
 * While building, the live `messages_fts` keeps serving searches untouched.
 */
export function runExternalFtsSlice(
  db: Database.Database,
  opts: { maxRows?: number; force?: boolean; env?: NodeJS.ProcessEnv } = {},
): SliceResult {
  const span = perfSpan('db.storage-job')
  const t0 = performance.now()
  ensureStorageJobsSchema(db)

  if (!opts.force && !isExternalFtsEnabled(db, opts.env)) {
    span.end()
    return { done: true, processed: 0, updated: 0, elapsedMs: 0 }
  }

  const maxRows = opts.maxRows ?? 2000
  const job = getStorageJob(db, 'fts_external_v1')

  // Already migrated to external-content FTS5: retire any leftover old table and finish.
  if (isExternalContentFts(db)) {
    if (hasTable(db, 'messages_fts_old')) {
      db.exec('DROP TABLE IF EXISTS messages_fts_old')
    }
    if (job?.state !== 'done') {
      setStorageJob(db, 'fts_external_v1', 'done', '')
    }
    const elapsedMs = performance.now() - t0
    span.end()
    return { done: true, processed: 0, updated: 0, elapsedMs }
  }

  // Phase 1: initialize side-by-side external-content table and watermarked builder triggers.
  if (!job || job.state !== 'building' || !hasTable(db, 'messages_fts_ext')) {
    db.transaction(() => {
      dropBuilderObjects(db)
      db.exec(`
        CREATE VIRTUAL TABLE messages_fts_ext USING fts5(
          content, conversation_id UNINDEXED, role UNINDEXED,
          content='messages', content_rowid='rowid', tokenize='unicode61'
        );
      `)
      setStorageJob(db, 'fts_external_v1', 'building', '0')
      db.exec(BUILDER_TRIGGERS_SQL)
    })()
    const elapsedMs = performance.now() - t0
    span.end()
    return { done: false, processed: 0, updated: 0, elapsedMs }
  }

  // Phase 2: copy one rowid slice into `messages_fts_ext`, or publish once caught up.
  const watermark = Number.parseInt(job.watermark, 10) || 0
  const maxRow = db.prepare('SELECT max(rowid) AS m FROM messages').get() as { m: number | null }
  const maxRowid = maxRow.m ?? 0

  if (watermark < maxRowid) {
    const nextRow = db
      .prepare('SELECT rowid FROM messages WHERE rowid > ? ORDER BY rowid ASC LIMIT 1 OFFSET ?')
      .get(watermark, maxRows - 1) as { rowid: number } | undefined
    const targetWatermark = nextRow ? nextRow.rowid : maxRowid
    let inserted = 0
    db.transaction(() => {
      inserted = db
        .prepare(`
          INSERT INTO messages_fts_ext(rowid, content, conversation_id, role)
          SELECT rowid, content, conversation_id, role
            FROM messages
           WHERE rowid > ? AND rowid <= ?
        `)
        .run(watermark, targetWatermark).changes
      setStorageJob(db, 'fts_external_v1', 'building', String(targetWatermark))
    })()
    const elapsedMs = performance.now() - t0
    span.end()
    return { done: false, processed: inserted, updated: inserted, elapsedMs }
  }

  // Phase 3: verify counts and atomically swap `messages_fts_ext` into `messages_fts`.
  let published = false
  db.transaction(() => {
    const currentWatermark =
      Number.parseInt(
        (db.prepare("SELECT watermark FROM storage_jobs WHERE name = 'fts_external_v1'").get() as { watermark: string })
          .watermark,
        10,
      ) || 0
    const latestMax = (db.prepare('SELECT max(rowid) AS m FROM messages').get() as { m: number | null }).m ?? 0
    if (latestMax > currentWatermark) {
      db.prepare(`
        INSERT INTO messages_fts_ext(rowid, content, conversation_id, role)
        SELECT rowid, content, conversation_id, role
          FROM messages
         WHERE rowid > ? AND rowid <= ?
      `).run(currentWatermark, latestMax)
      setStorageJob(db, 'fts_external_v1', 'building', String(latestMax))
    }

    const extDocs =
      (db.prepare('SELECT count(*) AS c FROM messages_fts_ext_docsize').get() as { c: number } | undefined)?.c ?? 0
    const msgCount = (db.prepare('SELECT count(*) AS c FROM messages').get() as { c: number } | undefined)?.c ?? 0

    if (extDocs !== msgCount) {
      // Mismatch (e.g. from a downgrade interference during build): restart cleanly.
      log.warn('external FTS build count mismatch, restarting build', { extDocs, msgCount })
      dropBuilderObjects(db)
      setStorageJob(db, 'fts_external_v1', 'restarting', '0')
      return
    }

    db.exec(`
      DROP TRIGGER IF EXISTS messages_fts_insert;
      DROP TRIGGER IF EXISTS messages_fts_delete;
      DROP TRIGGER IF EXISTS messages_fts_update;
      DROP TRIGGER IF EXISTS messages_fts_replace_before;
      DROP TRIGGER IF EXISTS messages_fts_replace_after;
      DROP TRIGGER IF EXISTS messages_fts_ext_ai;
      DROP TRIGGER IF EXISTS messages_fts_ext_ad;
      DROP TRIGGER IF EXISTS messages_fts_ext_au;
      DROP TRIGGER IF EXISTS messages_fts_ext_replace_before;
      DROP TRIGGER IF EXISTS messages_fts_ext_replace_after;
      DROP TABLE IF EXISTS messages_fts_old;
      ALTER TABLE messages_fts RENAME TO messages_fts_old;
      ALTER TABLE messages_fts_ext RENAME TO messages_fts;
    `)
    db.exec(EXTERNAL_FTS_TRIGGERS_SQL)
    db.exec(`
      CREATE TABLE IF NOT EXISTS db_markers (name TEXT PRIMARY KEY) WITHOUT ROWID;
      INSERT OR IGNORE INTO db_markers (name) VALUES ('fts_backfilled');
      INSERT OR IGNORE INTO db_markers (name) VALUES ('fts_external_v1');
    `)
    setStorageJob(db, 'fts_external_v1', 'retiring', '')
    published = true
  })()

  const elapsedMs = performance.now() - t0
  span.end()
  // Returning done=false after publish lets the next slice retire `messages_fts_old` separately.
  return { done: false, processed: 0, updated: published ? 1 : 0, elapsedMs }
}

// ─── 4. Incremental auto-vacuum (`incremental_vacuum`) ──────────────────────

/**
 * Reclaim freed pages in small slices when the database already uses
 * `auto_vacuum = INCREMENTAL` (2) and the freelist exceeds `triggerPages`.
 */
export function runIncrementalVacuumSlice(
  db: Database.Database,
  opts: { triggerPages?: number; targetPages?: number; stepPages?: number } = {},
): SliceResult {
  const t0 = performance.now()
  const mode = Number(db.pragma('auto_vacuum', { simple: true }))
  if (mode !== 2) return { done: true, processed: 0, updated: 0, elapsedMs: 0 }

  const triggerPages = opts.triggerPages ?? 4096 // 16 MiB at 4 KiB page_size
  const targetPages = opts.targetPages ?? 1024 // 4 MiB
  const stepPages = opts.stepPages ?? 1024

  const before = Number(db.pragma('freelist_count', { simple: true }))
  if (before <= triggerPages) {
    return { done: true, processed: 0, updated: 0, elapsedMs: performance.now() - t0 }
  }
  const toFree = Math.min(stepPages, Math.max(1, before - targetPages))
  db.pragma(`incremental_vacuum(${toFree})`)
  const after = Number(db.pragma('freelist_count', { simple: true }))
  const freed = Math.max(0, before - after)
  return {
    done: after <= targetPages || freed === 0,
    processed: freed,
    updated: freed,
    elapsedMs: performance.now() - t0,
  }
}

// ─── Background sliced scheduler ────────────────────────────────────────────

let activeTimer: ReturnType<typeof setTimeout> | null = null
let activeStopped = false

export function stopStorageJobs(): void {
  activeStopped = true
  if (activeTimer) {
    clearTimeout(activeTimer)
    activeTimer = null
  }
}

/**
 * Run enabled storage maintenance jobs in small background slices, yielding
 * between slices so the main process stays responsive. Stops cleanly on
 * `stopStorageJobs()` (called by `closeDb()`).
 */
export function startStorageJobs(
  getDatabase: () => Database.Database,
  opts: { sliceDelayMs?: number; env?: NodeJS.ProcessEnv } = {},
): void {
  const env = opts.env ?? process.env
  if (env[STORAGE_JOBS_ENV] === '0') return
  stopStorageJobs()
  activeStopped = false
  const sliceDelayMs = opts.sliceDelayMs ?? 15

  let envelopeResetDone = false

  const step = () => {
    activeTimer = null
    if (activeStopped) return
    let db: Database.Database
    try {
      db = getDatabase()
    } catch {
      return
    }
    if (!db.open) return

    try {
      const envRes = runEnvelopeSlimSlice(db, { resetCursor: !envelopeResetDone })
      envelopeResetDone = true
      if (!envRes.done) {
        scheduleNext()
        return
      }

      if (isColumnCompressionEnabled(db, env)) {
        const compRes = runCompressColumnsSlice(db, { env })
        if (!compRes.done) {
          scheduleNext()
          return
        }
      }

      if (isExternalFtsEnabled(db, env)) {
        const ftsRes = runExternalFtsSlice(db, { env })
        if (!ftsRes.done) {
          scheduleNext()
          return
        }
      }

      const vacRes = runIncrementalVacuumSlice(db)
      if (!vacRes.done) {
        scheduleNext()
        return
      }
    } catch (err) {
      log.warn('storage maintenance slice failed, will retry on next launch', err)
    }
  }

  const scheduleNext = () => {
    if (activeStopped) return
    activeTimer = setTimeout(step, sliceDelayMs)
    activeTimer.unref?.()
  }

  scheduleNext()
}
