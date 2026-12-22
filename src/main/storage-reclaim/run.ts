/**
 * Runs a requested reclaim or restore on the closed database. The host calls
 * it before anything opens the database: the desktop at start, before its
 * window, and the headless server from its own command.
 */
import type { ReclaimAction, ReclaimActionResult } from '@shared/storage-reclaim'
import { createMainLogger } from '../logger'
import { findBackup } from './backup'
import { DatabasesDifferError } from './compare'
import { readState, siblingPath, workPaths, writeState } from './files'
import { DatabaseHeldError, lockDatabaseFile } from './lock'
import type { RewriteReport } from './rewrite'
import {
  DAMAGED,
  failRun,
  ReclaimRefusedError,
  recoverReclaim,
  settleClosedDatabase,
  swapIn,
  type StepHook,
} from './swap'

const log = createMainLogger('storage:reclaim')

/** A click that no restart followed must not surprise the user days later. */
const REQUEST_VALID_MS = 10 * 60_000

/** The slow, read-only part. The desktop runs it in a process of its own. */
export interface ReclaimWorker {
  rewrite(dbPath: string, runId: string): Promise<RewriteReport> | RewriteReport
  checkBackup(dbPath: string, backupPath: string, runId: string): Promise<void> | void
}

export function requestReclaim(dbPath: string, action: ReclaimAction, theme: string): ReclaimActionResult {
  const unlock = lockDatabaseFile(dbPath)
  try {
    const state = readState(dbPath)
    if (state.phase !== 'idle') return { ok: false, error: 'A restart for this is already waiting.' }
    const backup = findBackup(dbPath)
    if (action === 'reclaim' && backup) return { ok: false, error: 'Delete the backup of the last reclaim first.' }
    if (action === 'restore' && !backup) return { ok: false, error: 'There is no backup.' }
    writeState(dbPath, { ...state, phase: 'requested', request: { action, at: Date.now(), theme }, result: undefined })
    return { ok: true }
  } finally {
    unlock()
  }
}

/** Takes the request back when the restart could not start. */
export function cancelRequest(dbPath: string): void {
  const state = readState(dbPath)
  if (state.phase === 'requested') writeState(dbPath, { ...state, phase: 'idle', request: undefined })
}

/** The request waiting for this start, if any. */
export function pendingRequest(dbPath: string): { action: ReclaimAction; theme: string } | null {
  const { phase, request } = readState(dbPath)
  return phase === 'requested' && request ? request : null
}

/**
 * How it ended is in the state file. Throws when another process works on the
 * database, or when that file cannot be written: nothing was replaced then.
 */
export async function runPendingReclaim(
  dbPath: string,
  worker: ReclaimWorker,
  opts: { step?: StepHook; now?: number } = {},
): Promise<void> {
  const unlock = lockDatabaseFile(dbPath)
  try {
    await runLocked(dbPath, worker, opts)
  } finally {
    unlock()
  }
}

async function runLocked(
  dbPath: string,
  worker: ReclaimWorker,
  opts: { step?: StepHook; now?: number },
): Promise<void> {
  recoverReclaim(dbPath)
  const state = readState(dbPath)
  const request = pendingRequest(dbPath)
  if (!request) return
  const { action } = request
  if ((opts.now ?? Date.now()) - state.request!.at > REQUEST_VALID_MS) {
    failRun(dbPath, action, 'The app did not restart in time, so nothing was changed. Try again.')
    return
  }
  // From here a stop reads as interrupted: one click never starts a second run.
  writeState(dbPath, { ...state, phase: 'running' })
  const start = Date.now()
  log.info('started', { action })
  try {
    opts.step?.('settle')
    const print = settleClosedDatabase(dbPath)
    const runId = String(start)
    if (action === 'reclaim') {
      const report = await worker.rewrite(dbPath, runId)
      log.info('rewritten and compared', report)
      swapIn(dbPath, workPaths(dbPath, runId).next, action, print, opts.step)
    } else {
      const backup = findBackup(dbPath)
      if (!backup) throw new ReclaimRefusedError('The backup is gone.')
      const path = siblingPath(dbPath, backup.file)
      settleClosedDatabase(path)
      await worker.checkBackup(dbPath, path, runId)
      swapIn(dbPath, path, action, print, opts.step)
    }
    log.info('finished', { action, ms: Date.now() - start })
  } catch (err) {
    log.error('stopped without replacing the database', { action, ms: Date.now() - start, err })
    // The rename may have run before the error: then this finishes it.
    if (readState(dbPath).phase === 'swapping') recoverReclaim(dbPath)
    if (!readState(dbPath).result?.ok) failRun(dbPath, action, reclaimErrorText(err))
  }
}

export function reclaimErrorText(err: unknown): string {
  if (err instanceof ReclaimRefusedError || err instanceof DatabaseHeldError) return err.message
  const unchanged = 'Your database is unchanged.'
  if (err instanceof DatabasesDifferError) return `The new copy did not match, so it was deleted. ${unchanged}`
  const code = (err as { code?: unknown } | null)?.code
  if (code === 'SQLITE_CORRUPT' || code === 'SQLITE_NOTADB') return DAMAGED
  if (code === 'ENOSPC' || code === 'SQLITE_FULL') return `The disk is full. ${unchanged}`
  return `Something went wrong. ${unchanged} The log has the details.`
}
