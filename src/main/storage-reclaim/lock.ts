/**
 * One process at a time may rewrite, swap, restore, clean up or open the
 * database. The lock is SQLite's own, on an empty file next to it, so the
 * system drops it when its process dies: no stored pid that another process
 * can get later.
 *
 * Never open that file another way in here: closing any handle to it drops
 * the lock on macOS and Linux.
 */
import { dirname, join } from 'node:path'
import Database from 'better-sqlite3'

const WAIT_MS = 2000
const LOCK_FILE = 'storage-reclaim.lock'

/** Another process works on the database file now. */
export class DatabaseHeldError extends Error {
  constructor() {
    super('Another Switchboard process is working on the database file. Wait until it is done, then try again.')
  }
}

/** The lock file itself cannot be used. Says nothing about the database. */
export class LockFailedError extends Error {
  constructor(cause: unknown) {
    super(
      `Switchboard could not lock the database, so nothing was changed. Quit Switchboard, delete ${LOCK_FILE} next to the database, then try again.`,
      { cause },
    )
  }
}

/** Both have a text for the user. */
export function isLockError(err: unknown): err is DatabaseHeldError | LockFailedError {
  return err instanceof DatabaseHeldError || err instanceof LockFailedError
}

/**
 * Takes the lock and returns how to give it back. Throws `DatabaseHeldError`
 * when another holder keeps it, `LockFailedError` when it cannot be taken.
 */
export function lockDatabaseFile(dbPath: string, waitMs = WAIT_MS): () => void {
  let lock: Database.Database | null = null
  try {
    lock = new Database(join(dirname(dbPath), LOCK_FILE), { timeout: waitMs })
    lock.exec('BEGIN EXCLUSIVE')
  } catch (err) {
    lock?.close()
    if (String((err as { code?: unknown }).code).startsWith('SQLITE_BUSY')) throw new DatabaseHeldError()
    throw new LockFailedError(err)
  }
  const held = lock
  return () => {
    held.close()
  }
}
