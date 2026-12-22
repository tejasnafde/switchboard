/**
 * Writes the small copy of a closed database and checks it. Runs in a process
 * of its own on the desktop (`rewrite-process.ts`), so nothing here may put
 * the result in place: that is `swapIn`, in the process that opens it next.
 *
 * The database itself is never opened. It is read through a second name (a
 * hard link), so SQLite's side files get that name, and changed only in a
 * clone.
 */
import {
  chmodSync,
  closeSync,
  constants,
  copyFileSync,
  linkSync,
  openSync,
  rmSync,
  statfsSync,
  statSync,
} from 'node:fs'
import { dirname } from 'node:path'
import Database from 'better-sqlite3'
import { canPackColumns, COMPACT_MARKER, MIN_PACK_BYTES, packBytes } from '../db/column-codec'
import { slimEnvelope, type EnvelopeTwin } from '../db/envelope-slim'
import { compareDatabases, type CompareReport } from './compare'
import { bytesOf, fsyncPath, SIDECARS, workPaths } from './files'
import { lockDatabaseFile } from './lock'
import { ReclaimRefusedError, type StepHook } from './swap'

export type ReclaimStage = 'copy' | 'turns' | 'messages' | 'search' | 'write' | 'check'

export interface RewriteProgress {
  stage: ReclaimStage
  /** 0 to 1 within the stage, or null when it cannot be told. */
  fraction: number | null
}

export interface RewriteReport extends CompareReport {
  beforeBytes: number
  afterBytes: number
  /** Milliseconds per stage. */
  ms: Partial<Record<ReclaimStage, number>>
}

/** Room a rewrite needs, as a share of the data in use. */
const FREE_SPACE_FACTOR = 1.2

/** Copies without using space where the disk can share blocks. */
function cloneFile(from: string, to: string): boolean {
  try {
    copyFileSync(from, to, constants.COPYFILE_EXCL | constants.COPYFILE_FICLONE_FORCE)
    return true
  } catch {
    // This disk cannot share blocks: the caller makes a full copy if it fits.
    rmSync(to, { force: true })
    return false
  }
}

export function freeBytesAt(path: string): number {
  const { bavail, bsize } = statfsSync(dirname(path))
  return bavail * bsize
}

/** Throws unless `freeBytes` fits the new file, plus `copyBytes` for a full copy to work on. */
export function assertRoom(freeBytes: number, liveBytes: number, copyBytes = 0): void {
  const need = Math.ceil(liveBytes * FREE_SPACE_FACTOR) + copyBytes
  if (freeBytes >= need) return
  const gb = (bytes: number) => `${(bytes / 1024 ** 3).toFixed(1)} GB`
  throw new ReclaimRefusedError(`Not enough free disk space: it needs ${gb(need)} and ${gb(freeBytes)} is free.`)
}

export function liveBytesOf(db: Database.Database): number {
  const value = (name: string) => Number(db.pragma(name, { simple: true }))
  return (value('page_count') - value('freelist_count')) * value('page_size')
}

export function rewriteDatabase(
  dbPath: string,
  runId: string,
  onProgress: (progress: RewriteProgress) => void = () => {},
  step: StepHook = () => {},
): RewriteReport {
  if (!canPackColumns()) throw new ReclaimRefusedError('This needs Node 22.15 or newer.')
  const { link, work, next } = workPaths(dbPath, runId)
  const ms: RewriteReport['ms'] = {}
  const stage = <T>(name: ReclaimStage, run: () => T): T => {
    onProgress({ stage: name, fraction: null })
    step(name)
    const start = performance.now()
    const result = run()
    ms[name] = Math.round(performance.now() - start)
    return result
  }

  stage('copy', () => {
    linkSync(dbPath, link)
    const reader = new Database(link, { readonly: true, fileMustExist: true })
    let live: number
    try {
      live = liveBytesOf(reader)
    } finally {
      reader.close()
    }
    assertRoom(freeBytesAt(dbPath), live)
    if (cloneFile(dbPath, work)) return
    assertRoom(freeBytesAt(dbPath), live, bytesOf(dbPath))
    copyFileSync(dbPath, work, constants.COPYFILE_EXCL)
  })

  const db = new Database(work, { fileMustExist: true })
  try {
    // A stopped clone is deleted, never reopened, so it needs no journal.
    db.pragma('locking_mode = EXCLUSIVE')
    db.pragma('journal_mode = DELETE')
    db.pragma('journal_mode = OFF')
    db.pragma('synchronous = OFF')
    stage('turns', () => slimEnvelopes(db))
    stage('messages', () => packMessages(db, (fraction) => onProgress({ stage: 'messages', fraction })))
    stage('search', () => rebuildSearchIndex(db))
    db.prepare('INSERT OR IGNORE INTO db_markers (name) VALUES (?)').run(COMPACT_MARKER)
    stage('write', () => {
      // The new file must not be readable by more people than the old one, from its first byte.
      closeSync(openSync(next, 'wx', 0o600))
      chmodSync(next, statSync(dbPath).mode)
      db.pragma('auto_vacuum = INCREMENTAL')
      db.prepare('VACUUM INTO ?').run(next)
    })
  } finally {
    db.close()
    for (const suffix of ['', ...SIDECARS]) rmSync(work + suffix, { force: true })
  }

  const report = stage('check', () => {
    fsyncPath(next)
    return compareDatabases(link, next, (done, total) => onProgress({ stage: 'check', fraction: done / total }))
  })
  for (const suffix of ['', ...SIDECARS]) rmSync(link + suffix, { force: true })
  step('checked')
  return { ...report, beforeBytes: bytesOf(dbPath), afterBytes: bytesOf(next), ms }
}

function slimEnvelopes(db: Database.Database): void {
  const keys = db
    .prepare(
      `SELECT client_scope AS clientScope, thread_id AS threadId, origin FROM mobile_turn_acceptances
        WHERE state = 'completed' AND envelope_json IS NOT NULL`,
    )
    .all() as Array<{ clientScope: string; threadId: string; origin: string }>
  const read = db.prepare(
    `SELECT a.envelope_json AS envelope, m.content, m.images, m.display_body AS displayBody, m.pills_meta AS pillsMeta
       FROM mobile_turn_acceptances a
       JOIN messages m ON m.id = a.message_id AND m.conversation_id = a.thread_id
      WHERE a.client_scope = ? AND a.thread_id = ? AND a.origin = ?`,
  )
  const write = db.prepare(
    'UPDATE mobile_turn_acceptances SET envelope_json = ? WHERE client_scope = ? AND thread_id = ? AND origin = ?',
  )
  db.transaction(() => {
    for (const { clientScope, threadId, origin } of keys) {
      const row = read.get(clientScope, threadId, origin) as
        | (Omit<EnvelopeTwin, 'threadId' | 'origin'> & { envelope: string })
        | undefined
      const slim = row && slimEnvelope(row.envelope, { ...row, threadId, origin })
      if (slim) write.run(slim, clientScope, threadId, origin)
    }
  })()
}

const ROWID_STEP = 4000

function packMessages(db: Database.Database, onFraction: (fraction: number) => void): void {
  db.function('sb_pack', { deterministic: true }, (raw: unknown) => packBytes(raw as Buffer))
  // Its counter must not move: these are the same messages.
  const trigger = db
    .prepare("SELECT sql FROM sqlite_master WHERE type = 'trigger' AND name = 'message_revisions_update'")
    .pluck()
    .get() as string | undefined
  if (trigger) db.exec('DROP TRIGGER message_revisions_update')
  const last = (db.prepare('SELECT max(rowid) FROM messages').pluck().get() as number | null) ?? 0
  for (const column of ['tool_calls', 'attachments_json']) {
    const first = column === 'tool_calls' ? 0 : 0.5
    // As bytes, so text that is not clean UTF-8 also comes back exactly.
    const pack = db.prepare(
      `UPDATE messages SET ${column} = COALESCE(sb_pack(CAST(${column} AS BLOB)), ${column})
        WHERE rowid > ? AND rowid <= ? AND typeof(${column}) = 'text' AND octet_length(${column}) >= ${MIN_PACK_BYTES}`,
    )
    for (let from = 0; from < last; from += ROWID_STEP) {
      pack.run(from, from + ROWID_STEP)
      onFraction(first + Math.min(1, (from + ROWID_STEP) / last) / 2)
    }
  }
  if (trigger) db.exec(trigger)
}

/** Built afresh: rows an old `INSERT OR REPLACE` left behind go, and the new file gets it packed tight. */
function rebuildSearchIndex(db: Database.Database): void {
  const create = db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'messages_fts'").pluck()
  const sql = create.get() as string
  db.transaction(() => {
    db.exec('DROP TABLE messages_fts')
    db.exec(sql)
    db.exec(`INSERT INTO messages_fts(rowid, content, conversation_id, role)
      SELECT rowid, content, conversation_id, role FROM messages WHERE content != '' ORDER BY rowid`)
  })()
}

/** Throws unless the file is a sound database with chats in it. Reads through a second name, like the rewrite. */
export function checkBackup(dbPath: string, backupPath: string, runId: string): void {
  const { link } = workPaths(dbPath, runId)
  linkSync(backupPath, link)
  const db = new Database(link, { readonly: true, fileMustExist: true })
  try {
    const result = db.pragma('integrity_check(1)', { simple: true })
    if (result !== 'ok') throw new ReclaimRefusedError('The backup is damaged, so it was not used.')
    db.prepare('SELECT count(*) FROM messages').get()
  } finally {
    db.close()
    for (const suffix of ['', ...SIDECARS]) rmSync(link + suffix, { force: true })
  }
}

/** Throws unless the database in use is sound from end to end. For a process of its own: it reads the whole file. */
export function checkInUse(dbPath: string): void {
  const unlock = lockDatabaseFile(dbPath)
  let db: Database.Database
  try {
    db = new Database(dbPath, { readonly: true, fileMustExist: true })
    // From this read on, others can see that the file is open.
    db.prepare('SELECT count(*) FROM sqlite_master').get()
  } finally {
    unlock()
  }
  try {
    const result = db.pragma('integrity_check(1)', { simple: true })
    if (result !== 'ok') throw new Error(`integrity check of the database in use: ${String(result)}`)
  } finally {
    db.close()
  }
}

/** Roughly what a rewrite frees, read from the open database by a second, read-only connection. */
export function estimateFreeable(dbPath: string): number {
  const db = new Database(dbPath, { readonly: true, fileMustExist: true })
  try {
    const value = (sql: string) => Number(db.prepare(sql).pluck().get() ?? 0)
    const free = value('PRAGMA freelist_count') * value('PRAGMA page_size')
    const plain = (column: string) =>
      value(
        `SELECT sum(octet_length(${column})) FROM messages WHERE typeof(${column}) = 'text' AND octet_length(${column}) >= ${MIN_PACK_BYTES}`,
      )
    const packable = plain('tool_calls') + plain('attachments_json')
    // An image kept twice is nearly all of what a slimmed turn gives back.
    const envelopes = value(
      `SELECT sum(octet_length(envelope_json)) FROM mobile_turn_acceptances
        WHERE state = 'completed' AND octet_length(envelope_json) > 16384`,
    )
    return Math.round(free + envelopes + packable * PACKED_SAVING)
  } finally {
    db.close()
  }
}

/** Measured on a real 1.9 GB database. */
const PACKED_SAVING = 0.75
