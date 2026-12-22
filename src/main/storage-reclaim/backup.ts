/**
 * The database a reclaim or a restore replaced. It goes by itself only after
 * three good starts and seven days on the database that replaced it.
 */
import { existsSync, readdirSync, rmSync } from 'node:fs'
import { dirname } from 'node:path'
import {
  BACKUP_GOOD_STARTS,
  BACKUP_KEEP_MS,
  type DatabaseBackupInfo,
  type ReclaimActionResult,
} from '@shared/storage-reclaim'
import { createMainLogger } from '../logger'
import {
  backupPrefix,
  bytesOf,
  inodeOf,
  readState,
  siblingPath,
  SIDECARS,
  writeState,
  type BackupRecord,
} from './files'

const log = createMainLogger('storage:backup')

/**
 * The recorded backup, or the newest one on disk when the record is lost.
 * One without a record is never deleted by itself.
 */
export function findBackup(dbPath: string): BackupRecord | null {
  const { backup } = readState(dbPath)
  const live = inodeOf(dbPath)
  const usable = (file: string) => {
    const inode = inodeOf(siblingPath(dbPath, file))
    return inode !== null && inode !== live
  }
  if (backup && usable(backup.file)) return backup
  if (!existsSync(dirname(dbPath))) return null
  const file = readdirSync(dirname(dbPath))
    .filter((name) => /^\d{8}-\d{6}(-\d+)?$/.test(name.slice(backupPrefix(dbPath).length)))
    .filter((name) => name.startsWith(backupPrefix(dbPath)) && usable(name))
    .sort()
    .at(-1)
  return file ? { file, kind: 'before-reclaim', createdAt: 0, goodStarts: 0, liveInode: null } : null
}

/** Whether the database in use is the one the backup was made for. */
function provesBackupSpare(dbPath: string, backup: BackupRecord): boolean {
  return backup.liveInode !== null && backup.liveInode === inodeOf(dbPath)
}

export function backupInfo(dbPath: string): DatabaseBackupInfo | null {
  const backup = findBackup(dbPath)
  if (!backup) return null
  const path = siblingPath(dbPath, backup.file)
  return {
    kind: backup.kind,
    bytes: bytesOf(path),
    createdAt: backup.createdAt,
    deletesAfter: provesBackupSpare(dbPath, backup) ? backup.createdAt + BACKUP_KEEP_MS : null,
    path,
  }
}

/** Call once per start, after the app has opened its database and shown itself. */
export function noteGoodStart(dbPath: string): void {
  try {
    const state = readState(dbPath)
    if (!state.backup || !provesBackupSpare(dbPath, state.backup)) return
    writeState(dbPath, { ...state, backup: { ...state.backup, goodStarts: state.backup.goodStarts + 1 } })
    dropExpiredBackup(dbPath)
  } catch (err) {
    log.warn('could not count this start towards the backup', err)
  }
}

export function dropExpiredBackup(dbPath: string, now = Date.now()): void {
  const { backup, phase } = readState(dbPath)
  if (!backup || phase !== 'idle' || !provesBackupSpare(dbPath, backup)) return
  if (backup.goodStarts < BACKUP_GOOD_STARTS || now - backup.createdAt < BACKUP_KEEP_MS) return
  log.info('the database backup is no longer needed, deleting it', { ageMs: now - backup.createdAt })
  deleteBackup(dbPath)
}

export function deleteBackup(dbPath: string): ReclaimActionResult {
  const state = readState(dbPath)
  if (state.phase !== 'idle') return { ok: false, error: 'A restart is already waiting to use it.' }
  const backup = findBackup(dbPath)
  if (!backup) return { ok: false, error: 'There is no backup.' }
  try {
    for (const suffix of ['', ...SIDECARS]) rmSync(siblingPath(dbPath, backup.file + suffix), { force: true })
    writeState(dbPath, { ...state, backup: undefined })
    return { ok: true }
  } catch (err) {
    log.warn('the backup could not be deleted', err)
    return { ok: false, error: 'The backup could not be deleted. Try again.' }
  }
}
