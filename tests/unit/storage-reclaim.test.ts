import {
  chmodSync,
  closeSync,
  existsSync,
  linkSync,
  mkdirSync,
  openSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
  writeSync,
} from 'node:fs'
import { dirname, join } from 'node:path'
import Database from 'better-sqlite3'
import { afterEach, describe, expect, it } from 'vitest'
import {
  closeDb,
  getDb,
  getMessagesForConversation,
  holdDbClosed,
  releaseDb,
  saveMessage,
  searchMessages,
  setFileDiffStatus,
} from '../../src/main/db/database'
import { decodeStoredText, isCompactDatabase, packBytes, unpackBytes } from '../../src/main/db/column-codec'
import {
  assertStoredMessagesReadable,
  getMessageByIdInFamily,
  readNewestDatabaseMessages,
} from '../../src/main/db/messages'
import { vacuumSlice } from '../../src/main/db/incremental-vacuum'
import { envelopeIsWhole, slimEnvelope } from '../../src/main/db/envelope-slim'
import { SqliteTurnAcceptanceStore } from '../../src/main/db/turn-acceptance'
import {
  backupInfo,
  deleteBackup,
  dropExpiredBackup,
  noteGoodStart,
  noteOpenTime,
} from '../../src/main/storage-reclaim/backup'
import { databaseCommand, runDatabaseCommand } from '../../src/main/storage-reclaim/cli'
import { compareDatabases, DatabasesDifferError } from '../../src/main/storage-reclaim/compare'
import { inodeOf, readState, workPaths, writeState } from '../../src/main/storage-reclaim/files'
import {
  assertRoom,
  checkBackup,
  checkInUse,
  estimateFreeable,
  rewriteDatabase,
} from '../../src/main/storage-reclaim/rewrite'
import {
  reclaimErrorText,
  requestReclaim,
  runPendingReclaim,
  type ReclaimWorker,
} from '../../src/main/storage-reclaim/run'
import { settleClosedDatabase } from '../../src/main/storage-reclaim/swap'
import { BACKUP_KEEP_MS } from '../../src/shared/storage-reclaim'
import { CHAT, CHAT_ROWS, dump, filesIn, IMAGE, makeDatabase, toolCalls, type Fixture } from './helpers/reclaim-fixture'

const inProcess: ReclaimWorker = { rewrite: (path, runId) => rewriteDatabase(path, runId), checkBackup }
let made: Fixture[] = []

afterEach(() => {
  releaseDb()
  closeDb()
  for (const { dir } of made) rmSync(dir, { recursive: true, force: true })
  made = []
})

function database(): Fixture {
  const fixture = makeDatabase()
  made.push(fixture)
  return fixture
}

/** Overwrites three pages in the middle of the file. */
function damage(dbPath: string) {
  const fd = openSync(dbPath, 'r+')
  writeSync(fd, Buffer.alloc(4096 * 3, 7), 0, 4096 * 3, 4096 * 40)
  closeSync(fd)
}

async function reclaim(dbPath: string, worker = inProcess) {
  expect(requestReclaim(dbPath, 'reclaim', 'dark')).toEqual({ ok: true })
  await runPendingReclaim(dbPath, worker)
  return readState(dbPath).result!
}

const envelopes = (dbPath: string) =>
  Object.fromEntries(
    (dump(dbPath).mobile_turn_acceptances as Array<{ origin: string; envelope_json: string | null }>).map((row) => [
      row.origin,
      row.envelope_json,
    ]),
  )

describe('a lock file that cannot be used', () => {
  const thrown = (run: () => unknown) => {
    try {
      run()
    } catch (err) {
      return reclaimErrorText(err)
    }
  }

  it.each(['garbage', 'a folder'])('%s: says so, and does not call the database damaged', async (kind) => {
    const { dbPath } = database()
    const rows = dump(dbPath)
    const lock = join(dirname(dbPath), 'storage-reclaim.lock')
    rmSync(lock, { force: true })
    if (kind === 'garbage') writeFileSync(lock, 'not a lock '.repeat(1000))
    else mkdirSync(lock)

    const text = 'Switchboard could not lock the database, so nothing was changed.'
    expect(thrown(() => requestReclaim(dbPath, 'reclaim', 'dark'))).toContain(text)
    expect(deleteBackup(dbPath)).toMatchObject({ ok: false, error: expect.stringContaining(text) })
    const lines: string[] = []
    expect(await runDatabaseCommand(databaseCommand(['--reclaim-space'])!, dbPath, null, (l) => lines.push(l))).toBe(1)
    expect(lines).toEqual([expect.stringContaining(text)])
    expect(dump(dbPath)).toEqual(rows)
    // It must not keep the app from opening.
    expect(() => getDb()).not.toThrow()
  })
})

describe('a reclaim', () => {
  it('keeps every value of every table, and only stores some of them smaller', async () => {
    const { dbPath } = database()
    const before = dump(dbPath)
    const result = await reclaim(dbPath)
    expect(result.ok).toBe(true)
    expect(result.afterBytes!).toBeLessThan(result.beforeBytes!)

    const after = dump(dbPath)
    const unpacked = (after.messages as Array<Record<string, unknown>>).map((row) => ({
      ...row,
      tool_calls: decodeStoredText(row.tool_calls as string | Buffer | null),
      attachments_json: decodeStoredText(row.attachments_json as string | Buffer | null),
    }))
    expect(unpacked).toEqual(before.messages)
    expect((after.messages as Array<{ tool_calls: unknown }>).some((row) => Buffer.isBuffer(row.tool_calls))).toBe(true)
    for (const table of Object.keys(before)) {
      if (['messages', 'mobile_turn_acceptances', 'db_markers'].includes(table)) continue
      expect(after[table], table).toEqual(before[table])
    }
    expect(dump(backupInfo(dbPath)!.path)).toEqual(before)
  })

  it('removes from a stored turn only what its message holds', async () => {
    const { dbPath } = database()
    const before = envelopes(dbPath)
    await reclaim(dbPath)
    const after = envelopes(dbPath)
    expect(JSON.parse(after.same!)).toEqual({ version: 1, images: [{ mimeType: 'image/png' }] })
    expect(JSON.parse(after.named!)).toEqual({ version: 1, images: [{ name: 'a.png' }] })
    expect(JSON.parse(after['other-image']!).images).toEqual([{ url: IMAGE }])
    expect(JSON.parse(after.context!)).toEqual({ version: 1, providerText: 'original text' })
    expect(JSON.parse(after.handoff!).handoff).toEqual({ expectedFrom: 'a', markerId: 'k', markerText: 'moved' })
    for (const kept of ['no-message', 'waiting', 'broken', 'empty']) expect(after[kept]).toBe(before[kept])
  })

  it('leaves the search answers as they were', async () => {
    const { dbPath } = database()
    const ids = () => searchMessages('hello').map((hit) => hit.messageId)
    const before = [ids(), searchMessages('word299').map((hit) => hit.messageId)]
    closeDb()
    await reclaim(dbPath)
    expect([ids(), searchMessages('word299').map((hit) => hit.messageId)]).toEqual(before)
    saveMessage('m299', CHAT, 'user', 'replaced text')
    expect(searchMessages('word299')).toEqual([])
    expect(searchMessages('replaced')).toHaveLength(1)
  })

  it('gives the new file the mode of the old one', async () => {
    const { dbPath } = database()
    await reclaim(dbPath)
    expect(statSync(dbPath).mode).toBe(statSync(backupInfo(dbPath)!.path).mode)
  })
})

describe('a reclaim that must not replace anything', () => {
  const untouched = (fixture: Fixture, before: unknown) => {
    expect(dump(fixture.dbPath)).toEqual(before)
    expect(filesIn(fixture.dir)).toEqual(['storage-reclaim.json', 'switchboard.db'])
  }

  /** Changes one value in the new file after it was built, as a bug would. */
  const spoil =
    (sql: string): ReclaimWorker['rewrite'] =>
    (path, runId) => {
      const report = rewriteDatabase(path, runId)
      const { link, next } = workPaths(path, runId)
      const db = new Database(next)
      db.exec(sql)
      db.close()
      linkSync(path, link)
      compareDatabases(link, next)
      return report
    }

  it.each([
    ['a lost message', "DELETE FROM messages WHERE id = 'm7'"],
    ['a changed message', "UPDATE messages SET content = content || ' ' WHERE id = 'm7'"],
    [
      'a changed packed value',
      "UPDATE messages SET tool_calls = (SELECT tool_calls FROM messages WHERE id = 'm9') WHERE id = 'm7'",
    ],
    ['a changed type', "UPDATE messages SET images = x'00' WHERE id = 'm7'"],
    ['a lost setting', "INSERT INTO settings (key, value) VALUES ('new', '1')"],
    ['a changed chat', "UPDATE conversations SET title = 'chat'"],
    ['a moved counter', 'UPDATE message_revisions SET revision = revision + 1'],
    ['a lost stored turn', "UPDATE mobile_turn_acceptances SET envelope_json = '{}' WHERE origin = 'no-message'"],
    ['a lost handoff', "UPDATE mobile_turn_acceptances SET envelope_json = '{\"version\":1}' WHERE origin = 'handoff'"],
    ['a changed turn state', "UPDATE mobile_turn_acceptances SET state = 'completed' WHERE origin = 'waiting'"],
    ['a missing trigger', 'DROP TRIGGER messages_fts_insert'],
    ['a stale search row', 'DELETE FROM messages_fts WHERE rowid = 7'],
  ])('%s', async (_name, sql) => {
    const fixture = database()
    const before = dump(fixture.dbPath)
    const result = await reclaim(fixture.dbPath, { ...inProcess, rewrite: spoil(sql) })
    expect(result).toMatchObject({ ok: false, error: expect.stringContaining('did not match') })
    untouched(fixture, before)
  })

  it('stops when another connection has the database open', async () => {
    const fixture = database()
    const other = new Database(fixture.dbPath)
    other.prepare('SELECT count(*) FROM messages').get()
    const result = await reclaim(fixture.dbPath)
    expect(result).toMatchObject({ ok: false, error: expect.stringContaining('Another program') })
    other.close()
    expect(backupInfo(fixture.dbPath)).toBeNull()
  })

  it.skipIf(process.platform === 'win32')('stops when the database is a link to another place', async () => {
    const { dir, dbPath } = database()
    const real = join(dir, 'elsewhere.db')
    renameSync(dbPath, real)
    symlinkSync(real, dbPath)
    expect(await reclaim(dbPath)).toMatchObject({ ok: false, error: expect.stringContaining('a link') })
    expect(getMessagesForConversation(CHAT)).toHaveLength(CHAT_ROWS)
  })

  it('stops when the database was written during the rewrite', async () => {
    const fixture = database()
    const result = await reclaim(fixture.dbPath, {
      ...inProcess,
      rewrite: (path, runId) => {
        const report = rewriteDatabase(path, runId)
        const other = new Database(path)
        other.exec("INSERT INTO settings (key, value) VALUES ('written', 'meanwhile')")
        other.close()
        return report
      },
    })
    expect(result).toMatchObject({ ok: false, error: expect.stringContaining('changed while') })
    expect(getDb().prepare("SELECT value FROM settings WHERE key = 'written'").pluck().get()).toBe('meanwhile')
  })

  it('stops on a damaged database, and says so', async () => {
    const fixture = database()
    damage(fixture.dbPath)
    expect(await reclaim(fixture.dbPath)).toMatchObject({ ok: false, error: expect.stringContaining('has damage') })
    expect(filesIn(fixture.dir)).toEqual(['storage-reclaim.json', 'switchboard.db'])
  })

  it('stops when only a full check sees the damage in the old file', async () => {
    const { dbPath } = database()
    const db = new Database(dbPath)
    db.unsafeMode(true)
    // An index that lost its entries: every row can still be read and compared.
    const index = db.prepare("SELECT rootpage FROM sqlite_master WHERE name = 'idx_probe'")
    db.exec('CREATE INDEX idx_probe ON messages(role)')
    db.pragma('writable_schema = ON')
    const root = index.pluck().get()
    db.exec("CREATE INDEX idx_empty ON messages(role) WHERE role = 'nobody'")
    db.prepare(
      "UPDATE sqlite_master SET rootpage = (SELECT rootpage FROM sqlite_master WHERE name = 'idx_empty') WHERE name = 'idx_probe'",
    ).run()
    db.prepare("DELETE FROM sqlite_master WHERE name = 'idx_empty'").run()
    expect(root).toBeGreaterThan(0)
    db.close()
    expect(await reclaim(dbPath)).toMatchObject({ ok: false, error: expect.stringContaining('has damage') })
  })

  it('says why when ANALYZE has left statistics in the file', async () => {
    const { dbPath } = database()
    const db = new Database(dbPath)
    db.exec('ANALYZE')
    db.close()
    expect(await reclaim(dbPath)).toMatchObject({ ok: false, error: expect.stringContaining('ANALYZE') })
  })

  it('says how much disk space is missing', () => {
    const gb = 1024 ** 3
    expect(() => assertRoom(2 * gb, 2 * gb)).toThrow('it needs 2.4 GB and 2.0 GB is free')
    expect(() => assertRoom(3 * gb, 2 * gb)).not.toThrow()
    expect(() => assertRoom(3 * gb, 2 * gb, 2 * gb)).toThrow('it needs 4.4 GB')
  })

  it('drops a request no restart followed', async () => {
    const { dbPath } = database()
    requestReclaim(dbPath, 'reclaim', 'dark')
    await runPendingReclaim(dbPath, inProcess, { now: Date.now() + 11 * 60_000 })
    expect(readState(dbPath)).toMatchObject({ phase: 'idle', result: { ok: false } })
    expect(isCompactDatabase(getDb())).toBe(false)
  })

  it('refuses a second reclaim while a backup is kept, and holds the database closed', async () => {
    const { dbPath } = database()
    await reclaim(dbPath)
    expect(requestReclaim(dbPath, 'reclaim', 'dark')).toMatchObject({ ok: false })
    holdDbClosed()
    expect(() => getDb()).toThrow('being rewritten')
  })
})

describe('the backup', () => {
  const day = (n: number) => new Date(2026, 0, n, 12)
  const sound = () => {}
  const old = (dbPath: string) => {
    for (const n of [1, 2, 3]) noteGoodStart(dbPath, day(n))
    noteOpenTime(dbPath, BACKUP_KEEP_MS)
  }

  it('goes after good starts on three days and seven days open, not before', async () => {
    const { dbPath } = database()
    await reclaim(dbPath)
    noteOpenTime(dbPath, BACKUP_KEEP_MS)
    for (let i = 0; i < 5; i++) noteGoodStart(dbPath, day(1))
    noteGoodStart(dbPath, day(2))
    expect(await dropExpiredBackup(dbPath, sound)).toBe(false)
    noteGoodStart(dbPath, day(3))
    expect(await dropExpiredBackup(dbPath, sound)).toBe(true)
    expect(backupInfo(dbPath)).toBeNull()
    expect(filesIn(made[0].dir)).toEqual(['storage-reclaim.json', 'switchboard.db'])
  })

  it('is never brought closer to its end by a changed date', async () => {
    const { dbPath } = database()
    await reclaim(dbPath)
    noteOpenTime(dbPath, BACKUP_KEEP_MS - 1000)
    for (const at of [day(1), new Date(2031, 5, 1), new Date(1999, 5, 1), day(2)]) noteGoodStart(dbPath, at)
    noteOpenTime(dbPath, -5 * BACKUP_KEEP_MS)
    expect(await dropExpiredBackup(dbPath, sound)).toBe(false)
    expect(backupInfo(dbPath, day(1).getTime())!.deletesAfter).toBe(day(1).getTime() + 1000)
  })

  it('stays when the database in use is damaged or could not be checked', async () => {
    const { dbPath } = database()
    await reclaim(dbPath)
    old(dbPath)
    getDb()
    expect(() => checkInUse(dbPath)).not.toThrow()
    closeDb()
    damage(dbPath)
    expect(() => checkInUse(dbPath)).toThrow()
    expect(await dropExpiredBackup(dbPath, checkInUse)).toBe(true)
    expect(backupInfo(dbPath)).not.toBeNull()
    await dropExpiredBackup(dbPath, () => Promise.reject(new Error('the process died')))
    expect(backupInfo(dbPath)).not.toBeNull()
  })

  it('from a restore never goes by itself: it alone holds the messages written in between', async () => {
    const { dbPath } = database()
    await reclaim(dbPath)
    getDb()
    saveMessage('between', CHAT, 'user', 'written after the reclaim')
    closeDb()
    requestReclaim(dbPath, 'restore', 'dark')
    await runPendingReclaim(dbPath, inProcess)
    expect(backupInfo(dbPath)).toMatchObject({ kind: 'before-restore', deletesAfter: null })
    old(dbPath)
    expect(await dropExpiredBackup(dbPath, sound)).toBe(false)
    const kept = dump(backupInfo(dbPath)!.path).messages as Array<{ id: string }>
    expect(kept.some((m) => m.id === 'between')).toBe(true)
  })

  it('stays when another database took the place of the reclaimed one', async () => {
    const { dbPath } = database()
    await reclaim(dbPath)
    // What `getDb` does with a corrupt file.
    renameSync(dbPath, `${dbPath}.corrupt-1`)
    getDb()
    old(dbPath)
    expect(await dropExpiredBackup(dbPath, sound)).toBe(false)
    expect(backupInfo(dbPath)).toMatchObject({ deletesAfter: null })
  })

  it('is found again when its record is lost, and then only the user deletes it', async () => {
    const { dbPath } = database()
    await reclaim(dbPath)
    writeState(dbPath, { phase: 'idle' })
    expect(backupInfo(dbPath)).toMatchObject({ kind: 'unknown', deletesAfter: null })
    old(dbPath)
    expect(await dropExpiredBackup(dbPath, sound)).toBe(false)
    expect(deleteBackup(dbPath)).toEqual({ ok: true })
    expect(backupInfo(dbPath)).toBeNull()
  })

  it('can be put back by hand in two steps', async () => {
    const { dir, dbPath } = database()
    const before = dump(dbPath)
    await reclaim(dbPath)
    getDb()
    closeDb()
    const backup = backupInfo(dbPath)!.path
    // 1. Move the database files away. 2. Rename the backup.
    for (const suffix of ['', '-wal', '-shm']) {
      if (existsSync(dbPath + suffix)) renameSync(dbPath + suffix, join(dir, `moved${suffix}`))
    }
    renameSync(backup, dbPath)
    expect(dump(dbPath)).toEqual(before)
    expect(isCompactDatabase(getDb())).toBe(false)
    noteGoodStart(dbPath)
    expect(backupInfo(dbPath)).toBeNull()
    expect(getMessagesForConversation(CHAT)).toHaveLength(CHAT_ROWS)
  })

  it('is not used when it is damaged', async () => {
    const { dbPath } = database()
    await reclaim(dbPath)
    writeFileSync(backupInfo(dbPath)!.path, 'not a database')
    const live = inodeOf(dbPath)
    expect(requestReclaim(dbPath, 'restore', 'dark')).toEqual({ ok: true })
    await runPendingReclaim(dbPath, inProcess)
    expect(readState(dbPath).result).toMatchObject({ action: 'restore', ok: false })
    expect(inodeOf(dbPath)).toBe(live)
  })
})

describe('after a reclaim', () => {
  const stored = (id: string, column: string) =>
    getDb().prepare(`SELECT typeof(${column}) FROM messages WHERE id = ?`).pluck().get(id)

  it('packs new rows, and before it does not', async () => {
    const { dbPath } = database()
    saveMessage('plain', CHAT, 'assistant', 'x', toolCalls(1))
    expect(stored('plain', 'tool_calls')).toBe('text')
    closeDb()
    await reclaim(dbPath)
    saveMessage('packed', CHAT, 'assistant', 'x', toolCalls(1))
    expect(stored('packed', 'tool_calls')).toBe('blob')
    const byId = new Map(getMessagesForConversation(CHAT).map((row) => [row.id, row.tool_calls]))
    expect(byId.get('packed')).toBe(byId.get('plain'))
  })

  it('answers the database-first reads the same as before', async () => {
    const { dbPath } = database()
    const read = () => ({
      newest: readNewestDatabaseMessages([CHAT], 500).messages,
      one: getMessageByIdInFamily([CHAT], 'm20'),
    })
    const before = read()
    expect(before.one?.fileDiff).toBeDefined()
    expect(before.newest.some((message) => message.toolCalls?.length)).toBe(true)
    closeDb()
    await reclaim(dbPath)
    expect(stored('m20', 'attachments_json')).toBe('blob')
    expect(read()).toEqual(before)
  })

  it('records an accepted diff in a packed row', async () => {
    const { dbPath } = database()
    await reclaim(dbPath)
    expect(stored('m20', 'attachments_json')).toBe('blob')
    expect(setFileDiffStatus(CHAT, 'm20', 'accepted')).toBe(true)
    const row = getMessagesForConversation(CHAT).find((m) => m.id === 'm20')!
    expect(JSON.parse(row.attachments_json!).fileDiff).toMatchObject({ status: 'accepted', filePath: '/p/a.ts' })
    expect(setFileDiffStatus(CHAT, 'm21', 'accepted')).toBe(false)
  })

  it('stores an accepted turn without its second copy, with the handoff', async () => {
    const { dbPath } = database()
    await reclaim(dbPath)
    const store = new SqliteTurnAcceptanceStore(getDb)
    const key = { clientScope: 'desktop', threadId: CHAT, origin: 'new' }
    const images = [{ url: IMAGE, mimeType: 'image/png', name: 'b.png' }]
    getDb().prepare("DELETE FROM mobile_turn_acceptances WHERE origin = 'waiting'").run()
    const sent = JSON.stringify({ version: 1, threadId: CHAT, origin: 'new', providerText: 'hi', images })
    store.reserveEnvelope(key, 'h', sent, 'u-new', 5)
    store.beginDispatch(key, 'h')
    const handoff = { expectedFrom: 'x', markerId: 'mk', markerText: 'moved here' }
    store.completeUserTurn(key, 'h', {
      messageId: 'u-new',
      providerText: 'hi',
      imagesJson: JSON.stringify(images),
      acceptedAt: 6,
      handoff,
    })
    const row = store.readCanonicalUserTurn(key)!
    expect(JSON.parse(row.envelopeJson!)).toEqual({
      version: 1,
      images: [{ mimeType: 'image/png', name: 'b.png' }],
      handoff,
    })
    expect(JSON.parse(row.imagesJson!)).toEqual(images)
    expect(store.reserveEnvelope(key, 'h', sent, 'u-new', 7)).toMatchObject({ kind: 'duplicate', state: 'completed' })
  })

  it('returns freed pages to the disk in slices', async () => {
    const { dbPath } = database()
    await reclaim(dbPath)
    const db = getDb()
    const pages = () => Number(db.pragma('page_count', { simple: true }))
    const before = pages()
    db.prepare('DELETE FROM messages').run()
    let slices = 0
    while (vacuumSlice(db, 0)) slices++
    expect(Number(db.pragma('freelist_count', { simple: true }))).toBe(0)
    expect(pages()).toBeLessThan(before - 20)
    expect(slices).toBeLessThan(50)
  })
})

it('a changed image URL in a stored turn is not taken for the one the message holds', () => {
  const twin = {
    threadId: 't',
    origin: 'o',
    content: 'x',
    images: JSON.stringify([{ url: IMAGE }]),
    displayBody: null,
    pillsMeta: null,
  }
  const original = JSON.stringify({ images: [{ url: IMAGE, name: 'a.png' }] })
  expect(envelopeIsWhole(original, slimEnvelope(original, twin)!, twin)).toBe(true)
  const changed = JSON.stringify({ images: [{ url: 'data:image/png;base64,AAAA', name: 'a.png' }] })
  expect(envelopeIsWhole(original, changed, twin)).toBe(false)
})

it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
  'a folder that cannot be written stops the run and still opens the database',
  async () => {
    const { dir, dbPath } = database()
    requestReclaim(dbPath, 'reclaim', 'dark')
    chmodSync(join(dir, 'data'), 0o500)
    try {
      await expect(runPendingReclaim(dbPath, inProcess)).rejects.toThrow()
    } finally {
      chmodSync(join(dir, 'data'), 0o700)
    }
    expect(getMessagesForConversation(CHAT)).toHaveLength(CHAT_ROWS)
  },
)

describe('an unreadable packed value', () => {
  it('reads as absent, and does not stop the chat from opening', () => {
    database()
    const packed = packBytes(Buffer.from(toolCalls(1)))!
    getDb()
      .prepare("UPDATE messages SET tool_calls = ? WHERE id = 'm7'")
      .run(packed.subarray(0, packed.length - 9))
    const row = getMessagesForConversation(CHAT).find((m) => m.id === 'm7')!
    expect(row.tool_calls).toBeNull()
    // A copy of the chat must not leave it out silently.
    expect(() => assertStoredMessagesReadable([CHAT])).toThrow('not copied')
    getDb().prepare("UPDATE messages SET tool_calls = ? WHERE id = 'm7'").run(packed)
    expect(() => assertStoredMessagesReadable([CHAT])).not.toThrow()
  })
})

it.each([300, 70_000, 3_000_000])('a frame of %d bytes reads back whole, and a cut one is refused', (size) => {
  const raw = Buffer.from(Array.from({ length: size }, (_, i) => 97 + ((i * i) % 23)))
  const packed = packBytes(raw)!
  expect(unpackBytes(packed).equals(raw)).toBe(true)
  for (const kept of [5, packed.length >> 1, packed.length - 1]) {
    expect(() => unpackBytes(packed.subarray(0, kept))).toThrow()
  }
})

describe('the server command', () => {
  it('reclaims, reports and restores on a stopped server only', async () => {
    const { dbPath } = database()
    const lines: string[] = []
    const run = (flag: string, pid: number | null = null) =>
      runDatabaseCommand(databaseCommand([flag])!, dbPath, pid, (line) => lines.push(line))
    expect(databaseCommand(['--port', '1'])).toBeNull()
    expect(await run('--reclaim-space', 42)).toBe(1)
    expect(lines.at(-1)).toContain('Stop it first')
    expect(await run('--check-database', 42)).toBe(0)
    expect(await run('--reclaim-space')).toBe(0)
    expect(await run('--database-status')).toBe(0)
    expect(lines.at(-1)).toContain('.backup-')
    expect(await run('--restore-backup')).toBe(0)
    expect(lines.at(-1)).toContain('only in that file')
    expect(isCompactDatabase(getDb())).toBe(false)
    closeDb()
    expect(await run('--delete-backup')).toBe(0)
  })
})

it('settling a closed database leaves its bytes alone when there is no log', () => {
  const { dbPath } = database()
  const before = statSync(dbPath, { bigint: true }).mtimeNs
  settleClosedDatabase(dbPath)
  expect(statSync(dbPath, { bigint: true }).mtimeNs).toBe(before)
  expect(estimateFreeable(dbPath)).toBeGreaterThan(0)
  expect(DatabasesDifferError.prototype).toBeInstanceOf(Error)
})
