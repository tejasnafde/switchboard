/**
 * Proves a rewritten database holds what the old one held, before it may take
 * its place: the schema, and every row of every table under the same rowid,
 * byte for byte and type for type. The only differences it accepts are
 *
 * - `messages.tool_calls` and `attachments_json` packed, equal once unpacked,
 * - completed `envelope_json` without values the message row holds, whole once
 *   they are put back,
 * - the `compact_v1` marker,
 * - the search index, which is compared with the messages instead.
 *
 * Anything else throws, and so does an old file that is damaged itself. Both files are opened read-only.
 */
import Database from 'better-sqlite3'
import { COMPACT_MARKER, unpackBytes } from '../db/column-codec'
import { envelopeIsWhole, type EnvelopeTwin } from '../db/envelope-slim'
import { DAMAGED, ReclaimRefusedError } from './swap'

export class DatabasesDifferError extends Error {}

const PACKED_COLUMNS = ['tool_calls', 'attachments_json']
const quote = (name: string) => `"${name.replaceAll('"', '""')}"`

function differ(what: string): never {
  throw new DatabasesDifferError(`the rewritten database differs: ${what}`)
}

export interface CompareReport {
  tables: number
  rows: number
  slimmedEnvelopes: number
}

export function compareDatabases(
  oldPath: string,
  newPath: string,
  onTable: (done: number, total: number) => void = () => {},
): CompareReport {
  const db = new Database(newPath, { readonly: true, fileMustExist: true })
  try {
    db.prepare('ATTACH ? AS old').run(oldPath)
    db.function('sb_unpack', { deterministic: true }, (value: unknown) => unpackBytes(value as Buffer))
    return compareAttached(db, onTable)
  } finally {
    db.close()
  }
}

function compareAttached(db: Database.Database, onTable: (done: number, total: number) => void): CompareReport {
  const one = <T = number>(sql: string, ...args: unknown[]) =>
    db
      .prepare(sql)
      .pluck()
      .get(...args) as T

  for (const name of ['encoding', 'user_version', 'application_id']) {
    if (one(`PRAGMA main.${name}`) !== one(`PRAGMA old.${name}`)) differ(name)
  }
  if (one('PRAGMA main.auto_vacuum') !== 2) differ('auto_vacuum is not incremental')

  const schema = (side: string) =>
    JSON.stringify(db.prepare(`SELECT type, name, tbl_name, sql FROM ${side}.sqlite_master ORDER BY type, name`).all())
  if (schema('main') !== schema('old')) differ('schema')

  // A damaged file can hide rows from the comparison below.
  if (one<string>('PRAGMA old.integrity_check') !== 'ok') {
    throw new ReclaimRefusedError(DAMAGED)
  }
  // Covers every index and, through FTS5's own check, the search index against its content.
  if (one<string>('PRAGMA main.integrity_check') !== 'ok') differ('integrity check')

  const tables = db
    .prepare(
      `SELECT name, wr FROM pragma_table_list
        WHERE schema = 'old' AND type = 'table' AND name NOT IN ('sqlite_schema', 'sqlite_master') ORDER BY name`,
    )
    .all() as Array<{ name: string; wr: number }>
  if (!tables.some((t) => t.name === 'messages')) differ('no messages table')

  let rows = 0
  let slimmedEnvelopes = 0
  tables.forEach(({ name, wr }, i) => {
    onTable(i, tables.length)
    const columns = db.prepare('SELECT name, pk FROM pragma_table_xinfo(?, ?)').all(name, 'old') as Array<{
      name: string
      pk: number
    }>
    const same = (column: string) => {
      const o = `o.${quote(column)}`
      const n = `n.${quote(column)}`
      const equal = `(${o} IS ${n} COLLATE BINARY AND typeof(${o}) = typeof(${n}))`
      if (name === 'messages' && PACKED_COLUMNS.includes(column)) {
        return `(CASE WHEN typeof(${o}) = 'text' AND typeof(${n}) = 'blob' THEN sb_unpack(${n}) IS CAST(${o} AS BLOB) ELSE ${equal} END)`
      }
      // Checked one by one below.
      if (name === 'mobile_turn_acceptances' && column === 'envelope_json') return '1'
      return equal
    }
    const key = wr
      ? columns
          .filter((c) => c.pk > 0)
          .map((c) => `o.${quote(c.name)} = n.${quote(c.name)}`)
          .join(' AND ')
      : `o.${rowidName(columns)} = n.${rowidName(columns)}`
    const table = quote(name)
    const oldCount = one(`SELECT count(*) FROM old.${table}`)
    let newCount = one(`SELECT count(*) FROM main.${table}`)
    if (name === 'db_markers') {
      const had = one(`SELECT count(*) FROM old.${table} WHERE name = ?`, COMPACT_MARKER)
      if (one(`SELECT count(*) FROM main.${table} WHERE name = ?`, COMPACT_MARKER) !== 1) differ('compact marker')
      newCount -= 1 - had
    }
    const equalRows = one(
      `SELECT count(*) FROM old.${table} o JOIN main.${table} n ON ${key} WHERE ${columns.map((c) => same(c.name)).join(' AND ')}`,
    )
    if (oldCount !== newCount || equalRows !== oldCount) {
      if (name.startsWith('sqlite_stat')) {
        throw new ReclaimRefusedError(
          'The database holds statistics from ANALYZE, which this cannot carry over. Nothing was changed.',
        )
      }
      differ(`table ${name}, ${oldCount} rows before, ${newCount} after, ${equalRows} equal`)
    }
    if (name === 'mobile_turn_acceptances') slimmedEnvelopes = compareEnvelopes(db)
    rows += oldCount
  })
  compareSearchIndex(one)
  onTable(tables.length, tables.length)
  return { tables: tables.length, rows, slimmedEnvelopes }
}

/** The name that still means the rowid when a column took one of the three. */
function rowidName(columns: ReadonlyArray<{ name: string }>): string {
  const taken = new Set(columns.map((c) => c.name.toLowerCase()))
  const free = ['rowid', '_rowid_', 'oid'].find((name) => !taken.has(name))
  return free ?? differ('a table hides its rowid')
}

function compareEnvelopes(db: Database.Database): number {
  const changed = db
    .prepare(
      `SELECT o.state, o.envelope_json AS before, n.envelope_json AS after, o.thread_id AS threadId, o.origin,
              m.content, m.images, m.display_body AS displayBody, m.pills_meta AS pillsMeta
         FROM old.mobile_turn_acceptances o
         JOIN main.mobile_turn_acceptances n
           ON o.client_scope = n.client_scope AND o.thread_id = n.thread_id AND o.origin = n.origin
         LEFT JOIN main.messages m ON m.id = n.message_id AND m.conversation_id = n.thread_id
        WHERE o.envelope_json IS NOT n.envelope_json OR typeof(o.envelope_json) != typeof(n.envelope_json)`,
    )
    .iterate() as IterableIterator<
    Omit<EnvelopeTwin, 'content'> & { state: string; before: unknown; after: unknown; content: string | null }
  >
  let count = 0
  for (const { state, before, after, content, ...twin } of changed) {
    const whole =
      state === 'completed' &&
      content !== null &&
      typeof before === 'string' &&
      typeof after === 'string' &&
      envelopeIsWhole(before, after, { ...twin, content })
    if (!whole) differ('a stored turn lost a value')
    count++
  }
  return count
}

function compareSearchIndex(one: (sql: string) => number): void {
  const expected = one("SELECT count(*) FROM main.messages WHERE content != ''")
  const indexed = one('SELECT count(*) FROM main.messages_fts_docsize')
  const matching = one(
    `SELECT count(*) FROM main.messages_fts_content f JOIN main.messages m ON m.rowid = f.id
      WHERE f.c0 IS m.content AND f.c1 IS m.conversation_id AND f.c2 IS m.role AND m.content != ''`,
  )
  if (indexed !== expected || matching !== expected) {
    differ(`search index, ${expected} messages, ${indexed} indexed, ${matching} matching`)
  }
}
