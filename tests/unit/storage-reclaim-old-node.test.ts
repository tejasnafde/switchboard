/** A headless server on a Node without zstd must not open a database that holds packed values. */
import { existsSync, readdirSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import Database from 'better-sqlite3'
import { afterEach, expect, it, vi } from 'vitest'

const node = vi.hoisted(() => ({ hasZstd: true }))
vi.mock('../../src/main/db/column-codec', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/main/db/column-codec')>()),
  canPackColumns: () => node.hasZstd,
}))
import { closeDb, getDb } from '../../src/main/db/database'
import { COMPACT_MARKER } from '../../src/main/db/column-codec'
import { makeDatabase } from './helpers/reclaim-fixture'

let dir = ''
afterEach(() => {
  node.hasZstd = true
  closeDb()
  rmSync(dir, { recursive: true, force: true })
})

it('refuses with the reason, and leaves the file where it is', () => {
  const made = makeDatabase(5)
  dir = made.dir
  node.hasZstd = false
  expect(() => getDb()).not.toThrow()
  closeDb()
  const db = new Database(made.dbPath)
  db.prepare('INSERT INTO db_markers (name) VALUES (?)').run(COMPACT_MARKER)
  db.close()
  expect(() => getDb()).toThrow('Node 22.15')
  expect(existsSync(made.dbPath)).toBe(true)
  expect(readdirSync(join(dir, 'data')).some((name) => name.includes('.corrupt-'))).toBe(false)
  node.hasZstd = true
  expect(() => getDb()).not.toThrow()
})
