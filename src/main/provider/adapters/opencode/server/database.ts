/**
 * Switchboard's own OpenCode 2.x database file. On the shared file the user's
 * background OpenCode service repeats a turn whose server died (seen live on
 * 2.6.7), and 2.x converts a 1.x history in place. So ours starts as a copy
 * and the user's file is only ever read.
 *
 * It never holds a sign-in with a refresh token that the user's OpenCode also
 * has: a provider may take each token once, so the one that refreshes second is
 * signed out. Such a provider needs a sign-in of its own here.
 */
import { createHash } from 'node:crypto'
import { chmodSync, existsSync, mkdirSync, renameSync, rmSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import Database from 'better-sqlite3'
import { createMainLogger } from '../../../../logger'
import { perfSpan } from '../../../../perf'
import { userDataDir } from '../../../../runtime'
import { parseOpencodeConfigObject } from '../../opencode-acp-adapter'
import type { OpencodeGeneration } from '../version'
import { opencodeV2ServerEnabled } from '../version'
import { startOpencodeServer } from './process'

const log = createMainLogger('provider:opencode:database')

/** Converting a large 1.x history takes a while, and only happens once. */
const CONVERT_TIMEOUT_MS = 10 * 60_000
const CONVERT_POLL_MS = 250

function dataDir(env: Record<string, string | undefined>): string {
  return join(env.XDG_DATA_HOME || join(env.HOME || homedir(), '.local', 'share'), 'opencode')
}

/** The database the user's own OpenCode opens with this env. */
export function userOpencodeDatabase(env: Record<string, string | undefined>): string {
  return resolve(dataDir(env), env.OPENCODE_DB || 'opencode.db')
}

/** Ours. An account whose env gives OpenCode another data folder keeps its own copy. */
export function ownOpencodeDatabase(env: Record<string, string | undefined>): string {
  const source = userOpencodeDatabase(env)
  const isDefault = source === userOpencodeDatabase({})
  const suffix = isDefault ? '' : `-${createHash('sha256').update(source).digest('hex').slice(0, 12)}`
  return join(userDataDir(), 'opencode', `opencode${suffix}.db`)
}

/** Copies the user's database to ours, unless ours is there already. */
export async function copyOpencodeDatabase(source: string, target: string): Promise<void> {
  if (existsSync(target)) return
  mkdirSync(dirname(target), { recursive: true, mode: 0o700 })
  if (!existsSync(source)) return
  const span = perfSpan('opencode.copy-database')
  const partial = `${target}.partial`
  rmSync(partial, { force: true })
  // SQLite's own backup, so a copy taken while OpenCode writes is still whole.
  const db = new Database(source, { readonly: true, fileMustExist: true })
  try {
    await db.backup(partial)
  } catch (err) {
    rmSync(partial, { force: true })
    throw new Error(`Could not copy your OpenCode history: ${err instanceof Error ? err.message : String(err)}`)
  } finally {
    db.close()
  }
  // It can hold API keys.
  chmodSync(partial, 0o600)
  renameSync(partial, target)
  span.end()
}

/** A table of ours in our copy: the sign-ins that came with it are gone, and any it has now were made in it. */
const OWN_SIGN_INS = 'switchboard_own_sign_ins'

/** Removes what the copy, or OpenCode's import of `auth.json`, brought. `upgraded` says nothing more will come. */
function dropCopiedSignIns(file: string, upgraded = false): void {
  if (!existsSync(file)) return
  const db = new Database(file)
  try {
    const has = (table: string) =>
      db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(table)
    if (has(OWN_SIGN_INS)) return
    // Or the tokens stay readable in the freed pages.
    db.pragma('secure_delete = ON')
    db.transaction(() => {
      if (has('credential')) db.exec("DELETE FROM credential WHERE json_extract(value, '$.type') = 'oauth'")
      // Where 1.x kept its Console sign-in.
      for (const table of ['account', 'control_account']) if (has(table)) db.exec(`DELETE FROM ${table}`)
      if (upgraded) db.exec(`CREATE TABLE ${OWN_SIGN_INS} (done INTEGER)`)
    }).immediate()
  } finally {
    db.close()
  }
}

/**
 * What a user runs to sign in for our chats. `--standalone`, or OpenCode hands
 * it to the background service, which has the user's own database.
 */
export function opencodeSignInCommand(env: Record<string, string | undefined>, platform = process.platform): string {
  const vars = {
    OPENCODE_DB: ownOpencodeDatabase(env),
    OPENCODE_CONFIG_CONTENT: JSON.stringify(NO_AUTOMATIONS),
  }
  const windows = platform === 'win32'
  const set = Object.entries(vars).map(([key, value]) =>
    windows ? `$env:${key}='${value.replaceAll("'", "''")}';` : `${key}='${value.replaceAll("'", `'\\''`)}'`,
  )
  return [...set, 'opencode auth login --standalone'].join(' ')
}

/**
 * One server alone on our database, until OpenCode has brought it to its own
 * version: two processes must not upgrade one file at the same time.
 */
async function upgradeDatabase(bin: string, env: Record<string, string>): Promise<void> {
  const span = perfSpan('opencode.upgrade-database')
  const server = await startOpencodeServer({ bin, cwd: dirname(env.OPENCODE_DB), env })
  try {
    const deadline = Date.now() + CONVERT_TIMEOUT_MS
    for (;;) {
      const state = await server.request<{ status: string; error?: string }>('GET', '/api/experimental/migration/v1')
      if (state.status === 'completed') return
      if (state.status === 'error') throw new Error(`OpenCode could not convert its history: ${state.error}`)
      if (Date.now() > deadline) throw new Error('OpenCode did not finish converting its history')
      await new Promise((wait) => setTimeout(wait, CONVERT_POLL_MS))
    }
  } finally {
    await server.close()
    span.end()
  }
}

/** Keys of the user's own OpenCode server setup, which must not reach a private one. */
const FOREIGN_KEYS = ['OPENCODE_SERVER_PASSWORD', 'OPENCODE_SERVER_USERNAME', 'OPENCODE_PASSWORD']

/**
 * Inline config, which OpenCode reads after every file. Any OpenCode server
 * runs the automations in its database, shell commands included, and ours came
 * with a copy of the user's: their own OpenCode still runs them.
 */
export const NO_AUTOMATIONS = { automations: false }

function withoutAutomations(content: string | undefined): string {
  const theirs = content ? parseOpencodeConfigObject(content, 'OPENCODE_CONFIG_CONTENT') : {}
  if (!theirs) throw new Error('OPENCODE_CONFIG_CONTENT could not be read')
  return JSON.stringify({ ...theirs, ...NO_AUTOMATIONS })
}

async function prepareDatabase(bin: string, source: string, own: Record<string, string>): Promise<void> {
  const file = own.OPENCODE_DB
  await copyOpencodeDatabase(source, file)
  dropCopiedSignIns(file)
  await upgradeDatabase(bin, own)
  dropCopiedSignIns(file, true)
}

/** Once per app run and database. A failure is tried again next time. */
const ready = new Map<string, Promise<void>>()

/** `env` for an OpenCode 2.x process of ours, once our database is there and up to date. */
export async function opencodeV2Env(bin: string, env: Record<string, string>): Promise<Record<string, string>> {
  const target = ownOpencodeDatabase(env)
  const own: Record<string, string> = {
    ...env,
    OPENCODE_DB: target,
    OPENCODE_DISABLE_AUTOUPDATE: '1',
    // OpenCode runs the project's plugins, and reloads them when a file they import changes, so an agent could
    // run code by editing one. While they reload, our own plugin is gone too.
    OPENCODE_CONFIG_PROJECT_DISABLE: '1',
    OPENCODE_CONFIG_CONTENT: withoutAutomations(env.OPENCODE_CONFIG_CONTENT),
  }
  for (const key of FOREIGN_KEYS) delete own[key]
  let done = ready.get(target)
  if (!done) {
    done = prepareDatabase(bin, userOpencodeDatabase(env), own)
    ready.set(target, done)
    done.catch((err: unknown) => {
      log.warn('the OpenCode database is not ready', err)
      ready.delete(target)
    })
  }
  await done
  return own
}

/** The env for a one-off `opencode` command: our database when chats of this binary use it. */
export async function opencodeCommandEnv(
  bin: string,
  env: Record<string, string>,
  generation: OpencodeGeneration,
): Promise<Record<string, string>> {
  return generation === 2 && opencodeV2ServerEnabled() ? opencodeV2Env(bin, env) : env
}
