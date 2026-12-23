/**
 * Map-like views of tables in the migrated test database (`test-db.ts`), so a
 * test sets up and reads rows directly while the app's own SQL does the work.
 */
import { getDb } from '../../../src/main/db/database'

type Values = Record<string, string | number | null | undefined>

function insert(table: string, values: Values): void {
  const names = Object.keys(values)
  getDb()
    .prepare(`INSERT INTO ${table} (${names.join(', ')}) VALUES (${names.map(() => '?').join(', ')})`)
    .run(...names.map((name) => values[name] ?? null))
}

/** Rows of `conversations`. A row that names no project gets one, since the table requires it. */
export function conversationRows<Row extends object>() {
  const get = (id: string) =>
    getDb().prepare('SELECT * FROM conversations WHERE id = ?').get(id) as (Row & { id: string }) | undefined
  return {
    get,
    has: (id: string) => get(id) !== undefined,
    set(id: string, row: Row) {
      const values: Values = { project_path: '/repo/app', ...row, id }
      getDb().prepare('INSERT OR IGNORE INTO projects (path, name) VALUES (?, ?)').run(values.project_path, 'app')
      insert('conversations', values)
    },
  }
}

/** Provider session id to the chat it belongs to, as a rotation records it. */
export const threadSessions = {
  set: (sessionId: string, threadId: string) =>
    insert('thread_sessions', { claude_session_id: sessionId, thread_id: threadId, recorded_at: 1 }),
}

interface MessageRow {
  id: string
  conversationId: string
  content: string
  timestamp: number
  role: string
}
export const savedMessages = {
  push: (m: MessageRow) =>
    insert('messages', {
      id: m.id,
      conversation_id: m.conversationId,
      role: m.role,
      content: m.content,
      timestamp: m.timestamp,
    }),
  all: () =>
    getDb()
      .prepare('SELECT id, conversation_id AS conversationId, content, timestamp, role FROM messages ORDER BY rowid')
      .all() as MessageRow[],
}
