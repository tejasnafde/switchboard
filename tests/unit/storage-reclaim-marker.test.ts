/** Damage in `db_markers` alone, on real files: every message is still there, so the database stays in use. */
import { closeSync, openSync, readdirSync, rmSync, writeSync } from 'node:fs'
import { join } from 'node:path'
import Database from 'better-sqlite3'
import { afterEach, expect, it, vi } from 'vitest'

const node = vi.hoisted(() => ({ hasZstd: true }))
vi.mock('../../src/main/db/column-codec', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/main/db/column-codec')>()),
  canPackColumns: () => node.hasZstd,
}))
import { closeDb, getDb, getMessagesForConversation, saveMessage } from '../../src/main/db/database'
import { isCompactDatabase } from '../../src/main/db/column-codec'
import { checkBackup, rewriteDatabase } from '../../src/main/storage-reclaim/rewrite'
import { readState } from '../../src/main/storage-reclaim/files'
import { requestReclaim, runPendingReclaim } from '../../src/main/storage-reclaim/run'
import { CHAT, makeDatabase, toolCalls } from './helpers/reclaim-fixture'

let dir = ''
afterEach(() => {
  node.hasZstd = true
  vi.restoreAllMocks()
  closeDb()
  rmSync(dir, { recursive: true, force: true })
})

function database(): string {
  const made = makeDatabase()
  dir = made.dir
  return made.dbPath
}

async function reclaim(dbPath: string) {
  requestReclaim(dbPath, 'reclaim', 'dark')
  await runPendingReclaim(dbPath, { rewrite: (path, runId) => rewriteDatabase(path, runId), checkBackup })
  expect(readState(dbPath).result).toMatchObject({ ok: true })
}

function damageMarkers(dbPath: string) {
  const db = new Database(dbPath)
  const page = db.prepare("SELECT rootpage FROM sqlite_master WHERE name = 'db_markers'").pluck().get() as number
  const size = db.pragma('page_size', { simple: true }) as number
  db.close()
  const fd = openSync(dbPath, 'r+')
  writeSync(fd, Buffer.alloc(size, 7), 0, size, (page - 1) * size)
  closeSync(fd)
}

/** The rows as the app shows them, before the damage. */
function shown() {
  const rows = getMessagesForConversation(CHAT)
  closeDb()
  return rows
}
const movedAside = () => readdirSync(join(dir, 'data')).filter((name) => name.includes('.corrupt-'))
const storedType = (id: string) =>
  getDb().prepare('SELECT typeof(tool_calls) FROM messages WHERE id = ?').pluck().get(id)

it('a database nobody reclaimed opens with every message, and new values stay readable by older versions', () => {
  const dbPath = database()
  const rows = shown()
  damageMarkers(dbPath)
  const warned = vi.spyOn(console, 'error')

  expect(getMessagesForConversation(CHAT)).toEqual(rows)
  expect(movedAside()).toEqual([])
  expect(isCompactDatabase(getDb())).toBe(false)
  expect(warned.mock.calls.flat().join(' ')).toContain('db_markers')
  saveMessage('new', CHAT, 'assistant', 'new words', toolCalls(1))
  expect(storedType('new')).toBe('text')
})

it('a reclaimed database opens with every message, and still packs new values', async () => {
  const dbPath = database()
  const rows = shown()
  await reclaim(dbPath)
  damageMarkers(dbPath)
  const warned = vi.spyOn(console, 'error')

  expect(getMessagesForConversation(CHAT)).toEqual(rows)
  expect(movedAside()).toEqual([])
  expect(isCompactDatabase(getDb())).toBe(true)
  expect(warned.mock.calls.flat().join(' ')).toContain('db_markers')
  saveMessage('new', CHAT, 'assistant', 'new words', toolCalls(1))
  expect(storedType('new')).toBe('blob')
  expect(getMessagesForConversation(CHAT).find((row) => row.id === 'new')?.tool_calls).toBe(toolCalls(1))
})

it('a reclaimed database is still refused by a Node that cannot unpack it', async () => {
  const dbPath = database()
  await reclaim(dbPath)
  damageMarkers(dbPath)
  node.hasZstd = false
  expect(() => getDb()).toThrow('Node 22.15')
  expect(movedAside()).toEqual([])
})
