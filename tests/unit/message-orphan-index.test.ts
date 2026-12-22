/**
 * Search rows without a message, left by the `INSERT OR REPLACE` of older
 * versions. A new message can get such a row's rowid, and must still be stored
 * and found.
 */
import { beforeEach, describe, expect, it } from 'vitest'
import type Database from 'better-sqlite3'
import { createMigratedDb } from './helpers/test-db'
import {
  addProject,
  createConversation,
  migrate,
  removeProject,
  saveActivityMessageIfAbsent,
  saveMessage,
  saveMessageIfAbsent,
  saveReasoningMessageIfAbsent,
  searchMessages,
} from '../../src/main/db/database'

import { SqliteTurnAcceptanceStore } from '../../src/main/db/turn-acceptance'

let db: Database.Database

/** The insert trigger and the save of a released version. */
function oldVersion() {
  db.exec('DROP TRIGGER messages_fts_insert')
  db.exec(`CREATE TRIGGER messages_fts_insert AFTER INSERT ON messages
    WHEN NEW.content != ''
    BEGIN
      INSERT INTO messages_fts(rowid, content, conversation_id, role)
        VALUES (NEW.rowid, NEW.content, NEW.conversation_id, NEW.role);
    END`)
}
const oldSave = (id: string, chat: string, content: string) =>
  db
    .prepare(
      "INSERT OR REPLACE INTO messages (id, conversation_id, role, content, timestamp) VALUES (?, ?, 'assistant', ?, 1)",
    )
    .run(id, chat, content)
const orphans = () =>
  db.prepare('SELECT count(*) FROM messages_fts WHERE rowid NOT IN (SELECT rowid FROM messages)').pluck().get()
const stored = (id: string) => db.prepare('SELECT content FROM messages WHERE id = ?').pluck().get(id)

beforeEach(() => {
  db = createMigratedDb()
  addProject('/gone', 'gone')
  addProject('/p', 'p')
  createConversation('gone', '/gone', 'claude-code', 'Gone')
  createConversation('chat', '/p', 'claude-code', 'Chat')
  oldVersion()
})

describe('saveMessage over search rows without a message', () => {
  it('stores the newest message again', () => {
    oldSave('m', 'chat', 'first words')
    oldSave('m', 'chat', 'second words')
    expect(orphans()).toBe(1)
    migrate(db)
    saveMessage('m', 'chat', 'assistant', 'third words')
    expect(stored('m')).toBe('third words')
    expect(searchMessages('third').map((r) => r.messageId)).toEqual(['m'])
    expect(searchMessages('second')).toEqual([])
  })

  it('stores new messages after a project with resaved messages is removed', () => {
    for (let i = 0; i < 4; i++) {
      oldSave(`g${i}`, 'gone', 'old')
      oldSave(`g${i}`, 'gone', 'old again')
    }
    migrate(db)
    removeProject('/gone')
    expect(orphans()).toBe(4)
    for (let i = 0; i < 3; i++) saveMessage(`n${i}`, 'chat', 'assistant', `fresh${i}`)
    for (let i = 0; i < 3; i++) expect(searchMessages(`fresh${i}`).map((r) => r.messageId)).toEqual([`n${i}`])
  })
})

describe('every other writer meets a search row without a message', () => {
  const writers: Array<[string, (id: string) => void]> = [
    ['saveMessageIfAbsent', (id) => void saveMessageIfAbsent(id, 'chat', 'assistant', 'fresh')],
    [
      'saveReasoningMessageIfAbsent',
      (id) =>
        void saveReasoningMessageIfAbsent({
          id,
          conversationId: 'chat',
          content: 'fresh',
          timestamp: 5,
          reasoning: {},
        } as never),
    ],
    [
      'saveActivityMessageIfAbsent',
      (id) => void saveActivityMessageIfAbsent({ id, conversationId: 'chat', content: 'fresh', timestamp: 5 } as never),
    ],
    [
      'an accepted turn',
      (id) => {
        const store = new SqliteTurnAcceptanceStore(() => db)
        const key = { clientScope: 'desktop', threadId: 'chat', origin: 'o' }
        store.reserveEnvelope(key, 'h', '{}', id, 5)
        store.beginDispatch(key, 'h')
        store.completeUserTurn(key, 'h', { messageId: id, providerText: 'fresh', acceptedAt: 6 })
      },
    ],
    [
      'a plain insert (merge-back card, fork copy, import)',
      (id) =>
        void db
          .prepare(
            "INSERT INTO messages (id, conversation_id, role, content, timestamp) VALUES (?, 'chat', 'system', 'fresh', 5)",
          )
          .run(id),
    ],
  ]
  it.each(writers)('%s', (_name, write) => {
    // Two resaves of the newest message, then its chat goes: the next rowid has a stale search row.
    for (let i = 0; i < 3; i++) oldSave('g', 'gone', `stale${i}`)
    migrate(db)
    removeProject('/gone')
    write('new')
    expect(stored('new')).toBeDefined()
    if (stored('new')) expect(searchMessages('fresh').map((r) => r.messageId)).toEqual(['new'])
    expect(searchMessages('stale0')).toEqual([])
  })
})

it('a save does not move later messages onto stale search rows', () => {
  // The rowids a later writer gets must be as safe as before the save.
  for (let i = 0; i < 4; i++) oldSave('m', 'chat', `stale${i}`)
  migrate(db)
  saveMessage('m', 'chat', 'assistant', 'now')
  db.prepare(
    "INSERT INTO messages (id, conversation_id, role, content, timestamp) VALUES ('next', 'chat', 'system', 'after', 9)",
  ).run()
  expect(searchMessages('after').map((r) => r.messageId)).toEqual(['next'])
})
