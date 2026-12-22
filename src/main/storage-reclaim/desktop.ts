/// <reference types="electron-vite/node" />
/**
 * The desktop side of Settings > Storage & data > Database: the channels, the
 * worker process and the progress window.
 *
 * The channels are on `ipcMain` only, never on the backend host, so no phone,
 * paired laptop, web client or agent tool can reach them.
 */
import { app, ipcMain, utilityProcess } from 'electron'
import { DatabaseStorageChannels } from '@shared/ipc-channels'
import type { DatabaseStorageStatus, ReclaimAction, ReclaimActionResult } from '@shared/storage-reclaim'
import { getDb, getDbPath, getSetting, holdDbClosed, releaseDb } from '../db/database'
import { createMainLogger } from '../logger'
import { noteQuitSource } from '../quit-source'
import { backupInfo, deleteBackup } from './backup'
import { bytesOf, readState, writeState } from './files'
import { openProgressWindow, type ProgressWindow } from './progress-window'
import { assertRoom, freeBytesAt, liveBytesOf, type RewriteProgress, type RewriteReport } from './rewrite'
import type { WorkerJob, WorkerMessage } from './rewrite-process'
import workerPath from './rewrite-process?modulePath'
import { cancelRequest, pendingRequest, reclaimErrorText, requestReclaim, runPendingReclaim } from './run'
import { ReclaimRefusedError } from './swap'

const log = createMainLogger('storage:reclaim')

const running = new Set<Electron.UtilityProcess>()
let stoppedByQuit = false

function runWorker(job: WorkerJob, onProgress: (p: RewriteProgress) => void = () => {}): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const child = utilityProcess.fork(workerPath, [], { serviceName: 'Switchboard database' })
    running.add(child)
    child.on('message', (message: WorkerMessage) => {
      if (message.type === 'progress') return onProgress(message.progress)
      if (message.type === 'done') resolve(message.result)
      else {
        log.warn('the database worker failed', { job: job.kind, detail: message.detail })
        reject(new ReclaimRefusedError(message.text))
      }
      child.kill()
    })
    child.on('exit', (code) => {
      running.delete(child)
      // A no-op after `done` or `failed`.
      reject(
        stoppedByQuit
          ? new ReclaimRefusedError('You quit before it finished. Your database is unchanged.')
          : new Error(`the database worker stopped with code ${code}`),
      )
    })
    child.postMessage(job)
  })
}

export function stopReclaimWorkers(): void {
  stoppedByQuit = true
  for (const child of running) child.kill()
}

/**
 * Runs what the last session asked for, with the database held closed.
 * Returns the progress window, to close once the app has a window of its own.
 */
export async function runPendingReclaimOnDesktop(background: boolean): Promise<ProgressWindow | null> {
  const dbPath = getDbPath()
  const request = pendingRequest(dbPath)
  if (!request) return null
  let window: ProgressWindow | null = null
  try {
    holdDbClosed()
    window = openProgressWindow(request.action, request.theme, background)
    await runPendingReclaim(dbPath, {
      rewrite: (path, runId) =>
        runWorker({ kind: 'rewrite', dbPath: path, runId }, (p) => window?.update(p)) as Promise<RewriteReport>,
      checkBackup: async (path, backupPath, runId) => {
        await runWorker({ kind: 'check-backup', dbPath: path, backupPath, runId })
      },
    })
  } catch (err) {
    // The app must open whatever happened: the database in use is whole.
    log.error('the reclaim could not run', err)
    try {
      cancelRequest(dbPath)
    } catch (cancelErr) {
      log.warn('the request could not be taken back', cancelErr)
    }
  } finally {
    releaseDb()
  }
  return window
}

/** For `startStorageUpkeep`: reads the whole database in use before its backup may go. */
export async function checkInUseOnDesktop(dbPath: string): Promise<void> {
  await runWorker({ kind: 'check-in-use', dbPath })
}

let estimate: { forBytes: number; value: Promise<number | null> } | null = null

/** One measurement per database size: it reads the whole message table. */
function freeableBytes(dbPath: string): Promise<number | null> {
  const forBytes = bytesOf(dbPath)
  if (estimate?.forBytes !== forBytes) {
    const value = runWorker({ kind: 'estimate', dbPath }).then(
      (bytes) => bytes as number,
      (err) => {
        log.warn('could not estimate what a reclaim frees', err)
        estimate = null
        return null
      },
    )
    estimate = { forBytes, value }
  }
  return estimate!.value
}

export function registerDatabaseStorageHandlers(deps: { runningTurns: () => number }): void {
  const restart = (action: ReclaimAction): ReclaimActionResult => {
    const dbPath = getDbPath()
    try {
      if (deps.runningTurns() > 0) {
        return { ok: false, error: 'An agent is working. Wait until it finishes, or stop it.' }
      }
      if (action === 'reclaim') assertRoom(freeBytesAt(dbPath), liveBytesOf(getDb()))
      const requested = requestReclaim(dbPath, action, getSetting('theme') ?? 'dark')
      if (!requested.ok) return requested
      noteQuitSource('relaunch', action === 'reclaim' ? 'reclaim database space' : 'restore the database backup')
      app.relaunch()
      app.quit()
      return { ok: true }
    } catch (err) {
      log.warn('the restart did not start', err)
      try {
        cancelRequest(dbPath)
      } catch (cancelErr) {
        log.warn('the request could not be taken back', cancelErr)
      }
      return { ok: false, error: reclaimErrorText(err) }
    }
  }

  const handle = (channel: string, run: () => unknown) => {
    ipcMain.removeHandler(channel)
    ipcMain.handle(channel, run)
  }
  handle(DatabaseStorageChannels.FREEABLE, () => freeableBytes(getDbPath()))
  handle(DatabaseStorageChannels.STATUS, (): DatabaseStorageStatus => {
    const dbPath = getDbPath()
    return {
      bytes: bytesOf(dbPath) + bytesOf(`${dbPath}-wal`),
      backup: backupInfo(dbPath),
      lastResult: readState(dbPath).result ?? null,
    }
  })
  handle(DatabaseStorageChannels.RECLAIM, () => restart('reclaim'))
  handle(DatabaseStorageChannels.RESTORE, () => restart('restore'))
  handle(DatabaseStorageChannels.DELETE_BACKUP, () => deleteBackup(getDbPath()))
  handle(DatabaseStorageChannels.DISMISS_RESULT, () => {
    const dbPath = getDbPath()
    const state = readState(dbPath)
    if (state.phase === 'idle') writeState(dbPath, { ...state, result: undefined })
  })
}
