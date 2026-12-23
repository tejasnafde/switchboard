/**
 * The process that rewrites, checks or measures the database for the desktop.
 * Its own process, so the progress window stays alive and a crash in here
 * leaves the app, and the old database, as they were.
 */
import {
  checkBackup,
  checkInUse,
  estimateFreeable,
  rewriteDatabase,
  type RewriteProgress,
  type RewriteReport,
} from './rewrite'
import { ReclaimRefusedError } from './swap'
import { reclaimErrorText } from './run'

export type WorkerJob =
  | { kind: 'rewrite'; dbPath: string; runId: string }
  | { kind: 'check-backup'; dbPath: string; backupPath: string; runId: string }
  | { kind: 'estimate'; dbPath: string }
  | { kind: 'check-in-use'; dbPath: string }

export type WorkerMessage =
  | { type: 'progress'; progress: RewriteProgress }
  | { type: 'done'; result: RewriteReport | number | null }
  /** `text` is for the user, `detail` for the log. */
  | { type: 'failed'; text: string; detail: string }

function run(job: WorkerJob, send: (message: WorkerMessage) => void): RewriteReport | number | null {
  if (job.kind === 'estimate') return estimateFreeable(job.dbPath)
  if (job.kind === 'check-in-use') {
    checkInUse(job.dbPath)
    return null
  }
  if (job.kind === 'rewrite') {
    return rewriteDatabase(job.dbPath, job.runId, (progress) => send({ type: 'progress', progress }))
  }
  checkBackup(job.dbPath, job.backupPath, job.runId)
  return null
}

process.parentPort.once('message', ({ data }) => {
  const send = (message: WorkerMessage) => process.parentPort.postMessage(message)
  try {
    send({ type: 'done', result: run(data as WorkerJob, send) })
  } catch (err) {
    const detail = err instanceof ReclaimRefusedError ? err.message : String((err as Error)?.stack ?? err)
    send({ type: 'failed', text: reclaimErrorText(err), detail })
  }
})
