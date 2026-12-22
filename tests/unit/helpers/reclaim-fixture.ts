/** A database file with made-up chats that has every case a reclaim treats in its own way. */
import { randomBytes } from 'node:crypto'
import { mkdirSync, mkdtempSync, readdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import Database from 'better-sqlite3'
import { addProject, closeDb, createConversation, getDb, saveMessage } from '../../../src/main/db/database'

export const CHAT = 'chat-1'
/** Rows in `CHAT` for the default size. */
export const CHAT_ROWS = 304
export const IMAGE = `data:image/png;base64,${randomBytes(30_000).toString('base64')}`

export function toolCalls(n: number): string {
  return JSON.stringify([
    { id: `t${n}`, name: 'Bash', input: { command: 'ls' }, output: `line ${n} \u00e9\u{1f600}\n`.repeat(80) },
  ])
}

export interface Fixture {
  dir: string
  dbPath: string
}

/** Points the app's own database code at a new folder, and fills it. The database is closed after. */
export function makeDatabase(messages = 300): Fixture {
  closeDb()
  const dir = mkdtempSync(join(tmpdir(), 'sb-reclaim-'))
  process.env.SWITCHBOARD_DATA_DIR = dir
  mkdirSync(join(dir, 'data'), { recursive: true })
  const db = getDb()
  addProject('/p', 'p')
  createConversation(CHAT, '/p', 'claude-code', 'Chat')
  db.transaction(() => {
    for (let i = 0; i < messages; i++) {
      saveMessage(
        `m${i}`,
        CHAT,
        i % 3 ? 'assistant' : 'user',
        i % 5 ? `word${i} hello` : '',
        i % 2 ? toolCalls(i) : undefined,
      )
    }
    // Rows whose rowids no longer follow each other.
    db.prepare("DELETE FROM messages WHERE id IN ('m10', 'm11', 'm50')").run()
    db.prepare('UPDATE messages SET attachments_json = ? WHERE id = ?').run(
      JSON.stringify({ fileDiff: { filePath: '/p/a.ts', status: 'pending', diff: '+ line\n'.repeat(200) } }),
      'm20',
    )
    // Text that is not clean UTF-8 must come back byte for byte.
    db.prepare("UPDATE messages SET tool_calls = CAST(? AS TEXT) WHERE id = 'm21'").run(
      Buffer.concat([Buffer.from('['.repeat(300)), Buffer.from([0xff, 0xfe, 0x00, 0x41])]),
    )
    db.prepare("UPDATE messages SET tool_calls = '[]' WHERE id = 'm22'").run()
  })()
  const turn = (origin: string, state: string, envelope: object | string | null, message = `u-${origin}`) =>
    db
      .prepare(
        `INSERT INTO mobile_turn_acceptances
           (client_scope, thread_id, origin, payload_hash, state, accepted_at, envelope_json, message_id)
         VALUES ('desktop', ?, ?, 'hash', ?, 1, ?, ?)`,
      )
      .run(CHAT, origin, state, typeof envelope === 'object' && envelope ? JSON.stringify(envelope) : envelope, message)
  const user = (origin: string, content: string, images?: object[]) =>
    db
      .prepare(
        "INSERT INTO messages (id, conversation_id, role, content, images, timestamp) VALUES (?, ?, 'user', ?, ?, 9)",
      )
      .run(`u-${origin}`, CHAT, content, images ? JSON.stringify(images) : null)
  const envelope = (origin: string, extra: object) => ({ version: 1, threadId: CHAT, origin, ...extra })

  user('same', 'look', [{ url: IMAGE, mimeType: 'image/png' }])
  turn('same', 'completed', envelope('same', { providerText: 'look', images: [{ url: IMAGE, mimeType: 'image/png' }] }))
  user('named', 'look', [{ url: IMAGE, mimeType: 'image/png' }])
  turn('named', 'completed', envelope('named', { providerText: 'look', images: [{ url: IMAGE, name: 'a.png' }] }))
  user('other-image', 'look', [{ url: 'data:image/png;base64,AAAA' }])
  turn('other-image', 'completed', envelope('other-image', { providerText: 'look', images: [{ url: IMAGE }] }))
  user('context', 'context added\n\noriginal text')
  turn('context', 'completed', envelope('context', { providerText: 'original text' }))
  user('handoff', 'go on')
  turn(
    'handoff',
    'completed',
    envelope('handoff', { providerText: 'go on', handoff: { expectedFrom: 'a', markerId: 'k', markerText: 'moved' } }),
  )
  turn('no-message', 'completed', envelope('no-message', { providerText: 'the only copy' }))
  user('waiting', 'maybe sent')
  turn('waiting', 'dispatching', envelope('waiting', { providerText: 'maybe sent' }))
  user('broken', 'x')
  turn('broken', 'completed', '{not json')
  turn('empty', 'completed', null)
  closeDb()
  // A second start settles what the migrations fill in, so later opens change nothing.
  getDb()
  closeDb()
  return { dir, dbPath: join(dir, 'data', 'switchboard.db') }
}

/** Every value of every table that is the app's own data, as stored. */
export function dump(dbPath: string): Record<string, unknown[]> {
  const db = new Database(dbPath, { fileMustExist: true })
  try {
    const tables = db
      .prepare(
        "SELECT name, wr FROM pragma_table_list WHERE schema = 'main' AND type = 'table' AND name NOT LIKE 'sqlite_%'",
      )
      .all() as Array<{ name: string; wr: number }>
    return Object.fromEntries(
      tables.map(({ name, wr }) => [
        name,
        db.prepare(`SELECT ${wr ? '' : 'rowid AS _r, '}* FROM "${name}" ORDER BY ${wr ? '1' : 'rowid'}`).all(),
      ]),
    )
  } finally {
    db.close()
  }
}

export function filesIn(dir: string): string[] {
  // The lock is an empty file that stays.
  return readdirSync(join(dir, 'data'))
    .filter((name) => name !== 'storage-reclaim.lock')
    .sort()
}
