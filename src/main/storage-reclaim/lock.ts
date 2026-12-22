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

/** Another process works on the database file now. */
export class DatabaseHeldError extends Error {
  constructor() {
    super('Another Switchboard process is working on the database file. Wait until it is done, then try again.')
  }
}

/** Takes the lock and returns how to give it back. Throws `DatabaseHeldError` when another holder keeps it. */
export function lockDatabaseFile(dbPath: string, waitMs = WAIT_MS): () => void {
  const lock = new Database(join(dirname(dbPath), 'storage-reclaim.lock'), { timeout: waitMs })
  try {
    lock.exec('BEGIN EXCLUSIVE')
  } catch (err) {
    lock.close()
    if (String((err as { code?: unknown }).code).startsWith('SQLITE_BUSY')) throw new DatabaseHeldError()
    throw err
  }
  return () => {
    lock.close()
  }
}
