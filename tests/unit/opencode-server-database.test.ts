import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import Database from 'better-sqlite3'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

let root = ''
const starts: Array<{ env: Record<string, string> }> = []
let migration: { status: string; error?: string } = { status: 'completed' }

vi.mock('../../src/main/logger', () => ({
  createMainLogger: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }),
}))
vi.mock('../../src/main/runtime', () => ({ userDataDir: () => join(root, 'userdata') }))
vi.mock('../../src/main/provider/adapters/opencode/version', () => ({ opencodeV2ServerEnabled: () => true }))
vi.mock('../../src/main/provider/adapters/opencode/server/process', () => ({
  startOpencodeServer: async (input: { env: Record<string, string> }) => {
    starts.push(input)
    return { request: async () => migration, close: async () => {} }
  },
}))
const { opencodeCommandEnv, opencodeV2Env, userOpencodeDatabase } =
  await import('../../src/main/provider/adapters/opencode/server/database')

const env = () => ({ HOME: join(root, 'home'), KEEP: 'yes', OPENCODE_SERVER_PASSWORD: 'theirs' })

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'sb-oc-db-'))
  starts.length = 0
  migration = { status: 'completed' }
})
afterEach(() => rmSync(root, { recursive: true, force: true }))

function userDatabase(): string {
  const file = userOpencodeDatabase(env())
  mkdirSync(join(file, '..'), { recursive: true })
  const db = new Database(file)
  db.exec("CREATE TABLE t (v TEXT); INSERT INTO t VALUES ('theirs')")
  db.close()
  return file
}

/** Runs `use` on the file and closes it: Windows cannot delete an open one. */
function withDatabase<T>(file: string, use: (db: Database.Database) => T): T {
  const db = new Database(file)
  try {
    return use(db)
  } finally {
    db.close()
  }
}
const valueIn = (file: string) => withDatabase(file, (db) => db.prepare('SELECT v FROM t').get())

describe('the OpenCode 2.x database', () => {
  it('starts as a private copy, made once, and never writes the user file', async () => {
    const file = userDatabase()
    const before = readFileSync(file)
    const [own] = await Promise.all([opencodeV2Env('oc', env()), opencodeV2Env('oc', env())])
    expect(own.OPENCODE_DB.startsWith(join(root, 'userdata'))).toBe(true)
    expect(valueIn(own.OPENCODE_DB)).toEqual({ v: 'theirs' })
    if (process.platform !== 'win32') expect(statSync(own.OPENCODE_DB).mode & 0o777).toBe(0o600)
    expect(readFileSync(file).equals(before)).toBe(true)
    expect(starts).toHaveLength(1)

    withDatabase(own.OPENCODE_DB, (db) => db.exec("UPDATE t SET v = 'ours'"))
    const again = await opencodeV2Env('oc', env())
    expect(valueIn(again.OPENCODE_DB)).toEqual({ v: 'ours' })
  })

  it("keeps the account's env but not the user's server password", async () => {
    const own = await opencodeV2Env('oc', env())
    expect(own).toMatchObject({ KEEP: 'yes', OPENCODE_DISABLE_AUTOUPDATE: '1' })
    expect(own).not.toHaveProperty('OPENCODE_SERVER_PASSWORD')
  })

  it('gives an account with its own data folder its own database', async () => {
    const one = await opencodeV2Env('oc', env())
    const two = await opencodeV2Env('oc', { ...env(), XDG_DATA_HOME: join(root, 'other') })
    expect(two.OPENCODE_DB).not.toBe(one.OPENCODE_DB)
  })

  it('fails without leaving a database behind when the copy fails, and tries again', async () => {
    const file = userOpencodeDatabase(env())
    mkdirSync(join(file, '..'), { recursive: true })
    writeFileSync(file, 'not a database at all, just text')
    await expect(opencodeV2Env('oc', env())).rejects.toThrow(/Could not copy your OpenCode history/)
    expect(starts).toHaveLength(0)
    rmSync(file)
    userDatabase()
    const own = await opencodeV2Env('oc', env())
    expect(existsSync(own.OPENCODE_DB)).toBe(true)
  })

  it('refuses to run chats on a history OpenCode could not convert', async () => {
    migration = { status: 'error', error: 'bad row' }
    await expect(opencodeV2Env('oc', env())).rejects.toThrow(/bad row/)
  })

  it('leaves a 1.x command on the user database', async () => {
    const input = env()
    expect(await opencodeCommandEnv('oc', input, 1)).toBe(input)
    expect((await opencodeCommandEnv('oc', input, 2)).OPENCODE_DB).toBeTruthy()
  })
})
