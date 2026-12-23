/** Real files: only damage may move a database aside. Any other failure leaves it where it is. */
import {
  closeSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
  writeSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import Database from 'better-sqlite3'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { addProject, closeDb, getDb, getProjects } from '../../src/main/db/database'

let dir: string
let dbPath: string
const dataDirBefore = process.env.SWITCHBOARD_DATA_DIR
const files = () => readdirSync(join(dir, 'data')).filter((name) => name !== 'storage-reclaim.lock')
const movedAside = () => files().filter((name) => /^switchboard\.db\.corrupt-\d+$/.test(name))

beforeEach(() => {
  closeDb()
  dir = mkdtempSync(join(tmpdir(), 'sb-recovery-'))
  process.env.SWITCHBOARD_DATA_DIR = dir
  mkdirSync(join(dir, 'data'))
  dbPath = join(dir, 'data', 'switchboard.db')
})
afterEach(() => {
  closeDb()
  process.env.SWITCHBOARD_DATA_DIR = dataDirBefore
  rmSync(dir, { recursive: true, force: true })
})

describe('database reset safety', () => {
  it('surfaces a migration error without moving the database', () => {
    const db = new Database(dbPath)
    db.exec("CREATE TABLE precious (words TEXT); INSERT INTO precious VALUES ('kept')")
    // The schema's indexes cannot be made on a view.
    db.exec('CREATE VIEW messages AS SELECT words AS content FROM precious')
    db.close()

    for (let start = 0; start < 2; start++) {
      expect(() => getDb()).toThrow('views may not be indexed')
      expect(movedAside()).toEqual([])
    }
    const after = new Database(dbPath, { readonly: true })
    expect(after.prepare('SELECT words FROM precious').pluck().all()).toEqual(['kept'])
    after.close()
  })

  it('moves aside a file that is not a database before opening a fresh one', () => {
    writeFileSync(dbPath, 'not a database '.repeat(1000))
    const before = readFileSync(dbPath)
    expect(getProjects()).toEqual([])
    expect(movedAside()).toHaveLength(1)
    expect(readFileSync(join(dir, 'data', movedAside()[0])).equals(before)).toBe(true)
    addProject('/p', 'p')
    expect(getProjects()).toHaveLength(1)
  })

  it('moves aside a genuinely corrupt database with its log before opening a fresh one', () => {
    getDb()
    closeDb()
    // The schema page keeps its file header and loses the rest.
    const fd = openSync(dbPath, 'r+')
    writeSync(fd, Buffer.alloc(3900, 0xff), 0, 3900, 100)
    closeSync(fd)
    writeFileSync(`${dbPath}-wal`, 'leftover log '.repeat(1000))
    writeFileSync(`${dbPath}-shm`, 'leftover index '.repeat(3000))
    expect(getProjects()).toEqual([])
    expect(movedAside()).toHaveLength(1)
    const [aside] = movedAside()
    expect(
      files()
        .filter((name) => name.startsWith(aside))
        .sort(),
    ).toEqual([aside, `${aside}-shm`, `${aside}-wal`])
    expect(existsSync(dbPath)).toBe(true)
    closeDb()
    expect(getProjects()).toEqual([])
    expect(movedAside()).toHaveLength(1)
  })
})

describe('sidebar-role migration SQL', () => {
  const source = readFileSync(new URL('../../src/main/db/database.ts', import.meta.url), 'utf8')

  it('matches the agent_ prefix without an escape clause', () => {
    expect(source).toContain("WHEN id GLOB 'agent_*' THEN 'managed'")
    expect(source).not.toMatch(/WHEN id LIKE 'agent.*ESCAPE/)
  })
})
