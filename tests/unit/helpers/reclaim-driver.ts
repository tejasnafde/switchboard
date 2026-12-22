/**
 * Runs one reclaim or restore in a process of its own, which kills itself at
 * the named step. Bundled and started by `storage-reclaim-crash.test.ts`.
 * argv: database path, action, step ('' for none), signal ('SIGSTOP' freezes
 * it there, alive).
 */
import { checkBackup, rewriteDatabase } from '../../../src/main/storage-reclaim/rewrite'
import { requestReclaim, runPendingReclaim } from '../../../src/main/storage-reclaim/run'
import type { ReclaimAction } from '../../../src/shared/storage-reclaim'

const [dbPath, action, killAt, signal = 'SIGKILL'] = process.argv.slice(2)
const step = (name: string) => {
  if (name === killAt) process.kill(process.pid, signal)
}

const requested = requestReclaim(dbPath, action as ReclaimAction, 'dark')
if (!requested.ok) throw new Error(requested.error)
step('requested')
void runPendingReclaim(
  dbPath,
  {
    rewrite: (path, runId) => rewriteDatabase(path, runId, undefined, step),
    checkBackup: (path, backup, runId) => {
      step('check-backup')
      checkBackup(path, backup, runId)
    },
  },
  { step },
)
