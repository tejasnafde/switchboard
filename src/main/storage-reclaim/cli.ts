/**
 * The same for the headless server, which has no Settings page of its own:
 * stop the server, run it once with one of these flags, start it again.
 *
 *   --database-status  --reclaim-space  --restore-backup  --delete-backup
 */
import { existsSync } from 'node:fs'
import type { ReclaimAction } from '@shared/storage-reclaim'
import { backupInfo, deleteBackup } from './backup'
import { bytesOf, readState } from './files'
import { checkBackup, estimateFreeable, rewriteDatabase } from './rewrite'
import { requestReclaim, runPendingReclaim } from './run'
import { recoverReclaim } from './swap'

const COMMANDS = ['--database-status', '--reclaim-space', '--restore-backup', '--delete-backup'] as const
type DatabaseCommand = (typeof COMMANDS)[number]

export function databaseCommand(argv: readonly string[]): DatabaseCommand | null {
  return COMMANDS.find((command) => argv.includes(command)) ?? null
}

const mb = (bytes: number) => `${Math.round(bytes / 1024 ** 2)} MB`

/** Runs one command and returns the exit code. `serverPid` is a server that still runs on this data. */
export async function runDatabaseCommand(
  command: DatabaseCommand,
  dbPath: string,
  serverPid: number | null,
  print: (line: string) => void,
): Promise<number> {
  if (!existsSync(dbPath)) {
    print(`There is no database at ${dbPath}.`)
    return 1
  }
  if (serverPid !== null) {
    print(`The server is running (pid ${serverPid}). Stop it first.`)
    return 1
  }
  recoverReclaim(dbPath)
  if (command === '--database-status') {
    print(`Database: ${mb(bytesOf(dbPath))}. A reclaim frees about ${mb(estimateFreeable(dbPath))}.`)
    const backup = backupInfo(dbPath)
    print(backup ? `Backup: ${mb(backup.bytes)}, ${backup.path}` : 'No backup.')
    return 0
  }
  if (command === '--delete-backup') {
    const result = deleteBackup(dbPath)
    print(result.ok ? 'Backup deleted.' : result.error)
    return result.ok ? 0 : 1
  }
  const action: ReclaimAction = command === '--reclaim-space' ? 'reclaim' : 'restore'
  const requested = requestReclaim(dbPath, action, 'dark')
  if (!requested.ok) {
    print(requested.error)
    return 1
  }
  let stage = ''
  await runPendingReclaim(dbPath, {
    rewrite: (path, runId) =>
      rewriteDatabase(path, runId, (progress) => {
        if (progress.stage !== stage) print(`${(stage = progress.stage)}...`)
      }),
    checkBackup,
  })
  const { result } = readState(dbPath)
  if (!result?.ok) {
    print(result?.error ?? 'It did not finish. Your database is unchanged.')
    return 1
  }
  print(`Done: ${mb(result.beforeBytes ?? 0)} before, ${mb(result.afterBytes ?? 0)} now.`)
  print(`The previous database is kept at ${backupInfo(dbPath)?.path}. Messages from now on are not in it.`)
  return 0
}
