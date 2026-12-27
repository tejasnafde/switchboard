/** A real process is killed at every step; what is left must be one whole database and no half file. */
import { spawn, spawnSync, type ChildProcess } from 'node:child_process'
import { createHash } from 'node:crypto'
import { copyFileSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { buildSync } from 'esbuild'
import Database from 'better-sqlite3'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { closeDb, getDb, getMessagesForConversation } from '../../src/main/db/database'
import { isCompactDatabase } from '../../src/main/db/column-codec'
import { backupInfo, deleteBackup } from '../../src/main/storage-reclaim/backup'
import { databaseCommand, runDatabaseCommand } from '../../src/main/storage-reclaim/cli'
import { requestReclaim } from '../../src/main/storage-reclaim/run'
import { readState } from '../../src/main/storage-reclaim/files'
import { CHAT, CHAT_ROWS, dump, filesIn, makeDatabase, type Fixture } from './helpers/reclaim-fixture'

// This process waits 50 ms for the lock, not 2 s: a stopped holder never lets go, so
// waiting longer cannot change the answer. The driver is a bundle and keeps the real wait.
vi.mock('../../src/main/storage-reclaim/lock', async (load) => {
  const real = await load<typeof import('../../src/main/storage-reclaim/lock')>()
  return { ...real, lockDatabaseFile: (dbPath: string, waitMs = 50) => real.lockDatabaseFile(dbPath, waitMs) }
})

const TIMEOUT = 60_000
let driverDir: string
let made: Fixture[] = []
let runner: ChildProcess | null = null

beforeAll(() => {
  driverDir = mkdtempSync(join(tmpdir(), 'sb-reclaim-driver-'))
  buildSync({
    entryPoints: ['tests/unit/helpers/reclaim-driver.ts'],
    outfile: join(driverDir, 'driver.cjs'),
    bundle: true,
    platform: 'node',
    format: 'cjs',
    external: ['better-sqlite3', 'electron'],
    alias: { '@shared': resolve('src/shared') },
  })
})
afterAll(() => rmSync(driverDir, { recursive: true, force: true }))
afterEach(() => {
  // A test that failed or timed out leaves it stopped, and nothing else would end it.
  runner?.kill('SIGKILL')
  runner = null
  closeDb()
  for (const { dir } of made) rmSync(dir, { recursive: true, force: true })
  made = []
})

function database(): Fixture {
  const fixture = makeDatabase()
  made.push(fixture)
  return fixture
}

function drive({ dir, dbPath }: Fixture, action: string, killAt = '') {
  return spawnSync(process.execPath, [join(driverDir, 'driver.cjs'), dbPath, action, killAt], {
    env: { ...process.env, NODE_PATH: resolve('node_modules'), SWITCHBOARD_DATA_DIR: dir },
    encoding: 'utf8',
  })
}

function expectKilled(run: ReturnType<typeof drive>, step: string) {
  expect(run.stdout.trimEnd().endsWith(`killed at ${step}`), run.stderr).toBe(true)
  if (process.platform === 'win32') expect(run.status).not.toBe(0)
  else expect(run.signal).toBe('SIGKILL')
}

/** What the app shows of the chat, through its own readers. */
function chat() {
  return getMessagesForConversation(CHAT)
}

const hash = (path: string) => createHash('sha256').update(readFileSync(path)).digest('hex')
const DATABASE_ONLY = ['storage-reclaim.json', 'switchboard.db']

const BEFORE_SWAP = [
  'settle',
  'copy',
  'turns',
  'messages',
  'search',
  'write',
  'check',
  'checked',
  'swap:state',
  'swap:link',
  'swap:rename',
]
const AFTER_SWAP = ['swap:sync', 'swap:finish']

describe('a reclaim killed at each step', () => {
  it.each(BEFORE_SWAP)('%s: the old database stays in use, byte for byte', { timeout: TIMEOUT }, (step) => {
    const fixture = database()
    const before = hash(fixture.dbPath)
    expectKilled(drive(fixture, 'reclaim', step), step)
    expect(hash(fixture.dbPath)).toBe(before)

    const rows = chat()
    expect(rows).toHaveLength(CHAT_ROWS)
    expect(isCompactDatabase(getDb())).toBe(false)
    expect(readState(fixture.dbPath)).toMatchObject({ phase: 'idle', result: { ok: false } })
    expect(backupInfo(fixture.dbPath)).toBeNull()
    closeDb()
    expect(filesIn(fixture.dir)).toEqual(DATABASE_ONLY)
    // And the next click works.
    expect(drive(fixture, 'reclaim').status).toBe(0)
    expect(chat()).toEqual(rows)
    expect(isCompactDatabase(getDb())).toBe(true)
  })

  it.each(AFTER_SWAP)('%s: the new database is in use and the old one is the backup', { timeout: TIMEOUT }, (step) => {
    const fixture = database()
    const rows = chat()
    closeDb()
    const before = hash(fixture.dbPath)
    expectKilled(drive(fixture, 'reclaim', step), step)
    expect(chat()).toEqual(rows)
    expect(isCompactDatabase(getDb())).toBe(true)
    expect(readState(fixture.dbPath)).toMatchObject({ phase: 'idle', result: { ok: true } })
    expect(hash(backupInfo(fixture.dbPath)!.path)).toBe(before)
  })

  it('requested: the run has not begun, and begins once at the next start', { timeout: TIMEOUT }, () => {
    const fixture = database()
    drive(fixture, 'reclaim', 'requested')
    expect(readState(fixture.dbPath).phase).toBe('requested')
    expect(filesIn(fixture.dir)).toEqual(DATABASE_ONLY)
  })
})

describe('a restore killed at each step', () => {
  function reclaimed() {
    const fixture = database()
    const original = dump(fixture.dbPath)
    expect(drive(fixture, 'reclaim').status).toBe(0)
    getDb().prepare("UPDATE conversations SET title = 'After the reclaim'").run()
    closeDb()
    return { fixture, original }
  }
  const title = () => getDb().prepare('SELECT title FROM conversations').pluck().get()

  it.each(['settle', 'check-backup', 'swap:state', 'swap:link', 'swap:rename'])(
    '%s: the database in use and the backup both stay',
    { timeout: TIMEOUT },
    (step) => {
      const { fixture } = reclaimed()
      expectKilled(drive(fixture, 'restore', step), step)
      expect(title()).toBe('After the reclaim')
      expect(backupInfo(fixture.dbPath)).toMatchObject({ kind: 'before-reclaim' })
      closeDb()
      expect(filesIn(fixture.dir)).toHaveLength(3)
    },
  )

  it.each(['swap:sync', 'swap:finish', ''])(
    '%s: the backup is in use, and the replaced database is kept',
    { timeout: TIMEOUT },
    (step) => {
      const { fixture, original } = reclaimed()
      drive(fixture, 'restore', step)
      expect(dump(fixture.dbPath)).toEqual(original)
      expect(title()).toBe('Chat')
      closeDb()
      expect(backupInfo(fixture.dbPath)).toMatchObject({ kind: 'before-restore' })
      // Which can be gone back to in turn: nothing written since is lost.
      expect(drive(fixture, 'restore').status).toBe(0)
      expect(title()).toBe('After the reclaim')
    },
  )
})

describe.skipIf(process.platform === 'win32')('a run in another process that still lives', () => {
  const flags = ['--database-status', '--check-database', '--reclaim-space', '--restore-backup', '--delete-backup']

  it.each(['copy', 'check', 'swap:link', 'swap:rename', 'swap:sync', 'swap:finish'])(
    '%s: nobody opens or cleans up anything, and it finishes',
    { timeout: TIMEOUT },
    async (step) => {
      const fixture = database()
      const { dir, dbPath } = fixture
      const env = { ...process.env, NODE_PATH: resolve('node_modules'), SWITCHBOARD_DATA_DIR: dir }
      const child = spawn(process.execPath, [join(driverDir, 'driver.cjs'), dbPath, 'reclaim', step, 'SIGSTOP'], {
        env,
      })
      runner = child
      const ended = new Promise((done) => child.once('exit', done))
      const state = () => spawnSync('ps', ['-o', 'stat=', '-p', String(child.pid)], { encoding: 'utf8' }).stdout.trim()
      while (!state().startsWith('T')) await new Promise((r) => setTimeout(r, 50))
      const look = () =>
        readdirSync(join(dir, 'data')).map((n) => [
          n,
          statSync(join(dir, 'data', n)).mtimeMs,
          statSync(join(dir, 'data', n)).size,
        ])
      const before = look()

      expect(() => getDb()).toThrow('Another Switchboard process')
      expect(() => requestReclaim(dbPath, 'reclaim', 'dark')).toThrow('Another Switchboard process')
      expect(deleteBackup(dbPath)).toMatchObject({ ok: false })
      for (const flag of flags) {
        const lines: string[] = []
        expect(await runDatabaseCommand(databaseCommand([flag])!, dbPath, null, (line) => lines.push(line))).toBe(1)
        expect(lines).toEqual([expect.stringContaining('Another Switchboard process')])
      }
      expect(look()).toEqual(before)

      child.kill('SIGCONT')
      await ended
      expect(readState(dbPath)).toMatchObject({ phase: 'idle', result: { ok: true } })
      expect(chat()).toHaveLength(CHAT_ROWS)
    },
  )
})

describe('a write-ahead log left by a crash', () => {
  it('is part of the reclaimed database and of the backup', { timeout: TIMEOUT }, () => {
    const fixture = database()
    const live = new Database(fixture.dbPath)
    live.pragma('wal_autocheckpoint = 0')
    live
      .prepare(
        "INSERT INTO messages (id, conversation_id, role, content, timestamp) VALUES ('late', ?, 'user', 'late words', 99)",
      )
      .run(CHAT)
    // The files as a power cut leaves them: the message is in the log only.
    const crashed = makeDatabase(1)
    made.push(crashed)
    for (const suffix of ['', '-wal']) copyFileSync(fixture.dbPath + suffix, crashed.dbPath + suffix)
    live.close()
    expect(readFileSync(`${crashed.dbPath}-wal`).length).toBeGreaterThan(0)

    expect(drive(crashed, 'reclaim').status).toBe(0)
    expect(readState(crashed.dbPath).result).toMatchObject({ ok: true })
    process.env.SWITCHBOARD_DATA_DIR = crashed.dir
    expect(chat().some((row) => row.id === 'late')).toBe(true)
    const backup = backupInfo(crashed.dbPath)!.path
    expect(existsSync(`${backup}-wal`)).toBe(false)
    expect((dump(backup).messages as Array<{ id: string }>).some((row) => row.id === 'late')).toBe(true)
  })
})
