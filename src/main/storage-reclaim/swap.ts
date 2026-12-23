/**
 * Puts another database file in the place of the current one, keeping the
 * current one, so that a stop at any point leaves a whole database in use.
 *
 * 1. The state says `swapping`, with both names.
 * 2. The current file gets a second name (a hard link). Nothing has changed yet.
 * 3. The incoming file is renamed onto the database's name, in one step.
 * 4. The state says how it ended.
 *
 * There is no moment without a database. After a stop, the inodes tell which
 * side of step 3 it was on, whatever the state managed to say.
 */
import { existsSync, linkSync, lstatSync, renameSync, rmSync, statSync } from 'node:fs'
import { basename } from 'node:path'
import Database from 'better-sqlite3'
import type { ReclaimAction } from '@shared/storage-reclaim'
import { createMainLogger } from '../logger'
import {
  backupPrefix,
  bytesOf,
  fsyncFolderOf,
  inodeOf,
  readState,
  removeWorkFiles,
  siblingPath,
  SIDECARS,
  writeState,
  type ReclaimState,
} from './files'

const log = createMainLogger('storage:reclaim')

/** A reason the user can read. Every other error is reported in general words. */
export class ReclaimRefusedError extends Error {}

export const DAMAGED = 'The database has damage, so it was not rewritten. It is unchanged.'
const IN_USE = 'Another program has the database open. Close it and try again.'
const INTERRUPTED: Record<ReclaimAction, string> = {
  reclaim: 'It stopped before it finished. Your database is unchanged.',
  restore: 'It stopped before it finished. The database you were using is unchanged.',
}

/** Test seam: called before each step, so a test can kill the process there. */
export type StepHook = (step: string) => void

/** What a file looks like while nobody writes to it. */
export interface FilePrint {
  inode: string
  size: string
  mtime: string
}

export function printOf(dbPath: string): FilePrint {
  const s = statSync(dbPath, { bigint: true })
  return { inode: String(s.ino), size: String(s.size), mtime: String(s.mtimeNs) }
}

/**
 * Moves what a crash left in the write-ahead log into the database, as every
 * start of the app does, and proves nobody else has it open: SQLite removes
 * the log when the last connection closes. From here on the file is not
 * opened for writing again.
 */
export function settleClosedDatabase(dbPath: string): FilePrint {
  // A rename would replace the link, not the file it points to.
  if (lstatSync(dbPath).isSymbolicLink()) {
    throw new ReclaimRefusedError('The database is a link to another place, so it cannot be replaced.')
  }
  if (SIDECARS.some((suffix) => existsSync(dbPath + suffix))) {
    const db = new Database(dbPath, { fileMustExist: true, timeout: 2000 })
    try {
      const [checkpoint] = db.pragma('wal_checkpoint(TRUNCATE)') as Array<{ busy: number }>
      if (checkpoint?.busy) throw new ReclaimRefusedError(IN_USE)
    } finally {
      db.close()
    }
  }
  assertNotOpened(dbPath)
  return printOf(dbPath)
}

function assertNotOpened(dbPath: string): void {
  if (SIDECARS.some((suffix) => existsSync(dbPath + suffix))) throw new ReclaimRefusedError(IN_USE)
}

function backupName(dbPath: string): string {
  const stamp = new Date().toISOString().replace(/[-:]/g, '').replace('T', '-').slice(0, 15)
  let name = `${backupPrefix(dbPath)}${stamp}`
  for (let n = 2; existsSync(siblingPath(dbPath, name)); n++) name = `${backupPrefix(dbPath)}${stamp}-${n}`
  return name
}

/**
 * Puts `incoming` in place of the database, which `expected` describes, and
 * keeps the old one as the backup. Throws with the old database still in place.
 */
export function swapIn(
  dbPath: string,
  incoming: string,
  action: ReclaimAction,
  expected: FilePrint,
  step: StepHook = () => {},
): void {
  const keepAs = backupName(dbPath)
  const kept = siblingPath(dbPath, keepAs)
  step('swap:state')
  writeState(dbPath, {
    ...readState(dbPath),
    phase: 'swapping',
    swap: { action, incoming: basename(incoming), keepAs, beforeBytes: bytesOf(dbPath) },
  })
  try {
    step('swap:link')
    linkSync(dbPath, kept)
    fsyncFolderOf(dbPath)
    step('swap:rename')
    assertNotOpened(dbPath)
    const now = printOf(dbPath)
    if (now.inode !== expected.inode || now.size !== expected.size || now.mtime !== expected.mtime) {
      throw new ReclaimRefusedError('The database changed while it was being rewritten. Nothing was replaced.')
    }
    renameSync(incoming, dbPath)
  } catch (err) {
    if (inodeOf(dbPath) === inodeOf(kept)) rmSync(kept, { force: true })
    throw err
  }
  step('swap:sync')
  fsyncFolderOf(dbPath)
  step('swap:finish')
  finishSwap(dbPath, readState(dbPath))
}

/** The rename happened: the kept file is the backup now. */
function finishSwap(dbPath: string, state: ReclaimState): void {
  const { action, keepAs, beforeBytes } = state.swap!
  const at = Date.now()
  writeState(dbPath, {
    phase: 'idle',
    backup: {
      file: keepAs,
      kind: action === 'reclaim' ? 'before-reclaim' : 'before-restore',
      createdAt: at,
      goodDays: [],
      openMs: 0,
      liveInode: inodeOf(dbPath),
    },
    result: { action, ok: true, at, beforeBytes, afterBytes: bytesOf(dbPath) },
  })
  removeWorkFiles(dbPath)
}

/** Ends a run that did not replace anything. An existing backup stays recorded. */
export function failRun(dbPath: string, action: ReclaimAction, error: string): void {
  removeWorkFiles(dbPath)
  writeState(dbPath, {
    phase: 'idle',
    backup: readState(dbPath).backup,
    result: { action, ok: false, at: Date.now(), error },
  })
}

/**
 * Finishes or undoes what a stopped process left, before the database opens.
 * The file under the database's name is whole on both sides, so a failure here
 * is logged and the app still opens it. The caller holds the lock
 * (`lockDatabaseFile`), so whoever wrote this state is not running any more.
 */
export function recoverReclaim(dbPath: string): void {
  try {
    const state = readState(dbPath)
    if (state.phase === 'swapping' && state.swap) {
      const kept = siblingPath(dbPath, state.swap.keepAs)
      const live = inodeOf(dbPath)
      const keptInode = inodeOf(kept)
      if (live !== null && keptInode !== null && keptInode !== live) {
        log.info('finishing a database swap that was interrupted', { action: state.swap.action })
        finishSwap(dbPath, state)
        return
      }
      // Two names for one file: the rename never ran.
      if (live !== null && keptInode === live) rmSync(kept, { force: true })
    }
    if (state.phase === 'running' || state.phase === 'swapping') {
      const action = state.swap?.action ?? state.request?.action ?? 'reclaim'
      log.warn('a reclaim or restore was interrupted, the database in use is unchanged', { action })
      failRun(dbPath, action, INTERRUPTED[action])
    }
  } catch (err) {
    log.error('could not clean up after an interrupted reclaim', err)
  }
}
