/**
 * The database a reclaim or a restore replaced. One from a reclaim goes by
 * itself after good starts on three days and seven days with the app open, once
 * the database in use has passed a full check. One from a restore never does:
 * it is the only copy of the messages written between the two.
 */
import { existsSync, readdirSync, rmSync } from 'node:fs'
import { dirname } from 'node:path'
import {
  BACKUP_GOOD_DAYS,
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
import { DatabaseHeldError, lockDatabaseFile } from './lock'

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
  return file ? { file, kind: 'unknown', createdAt: 0, goodDays: [], openMs: 0, liveInode: null } : null
}

/** Whether the database in use is the one the backup was made for. */
function provesBackupSpare(dbPath: string, backup: BackupRecord): boolean {
  return backup.liveInode !== null && backup.liveInode === inodeOf(dbPath)
}

export function backupInfo(dbPath: string, now = Date.now()): DatabaseBackupInfo | null {
  const backup = findBackup(dbPath)
  if (!backup) return null
  const path = siblingPath(dbPath, backup.file)
  return {
    kind: backup.kind,
    bytes: bytesOf(path),
    createdAt: backup.createdAt,
    deletesAfter: mayExpire(dbPath, backup) ? now + Math.max(0, BACKUP_KEEP_MS - backup.openMs) : null,
    path,
  }
}

/** Only a backup from a reclaim may go by itself: every message in it is also in the database in use. */
function mayExpire(dbPath: string, backup: BackupRecord): boolean {
  return backup.kind === 'before-reclaim' && provesBackupSpare(dbPath, backup)
}

const localDay = (now: Date) => [now.getFullYear(), now.getMonth() + 1, now.getDate()].join('-')

/** Call once per start, after the app has opened its database and shown itself. */
export function noteGoodStart(dbPath: string, now = new Date()): void {
  updateRecord(dbPath, (backup) => {
    const day = localDay(now)
    return backup.goodDays.includes(day) ? backup : { ...backup, goodDays: [...backup.goodDays, day] }
  })
}

/** `ms` must come from a clock that does not follow the date, so a changed date cannot age the backup. */
export function noteOpenTime(dbPath: string, ms: number): void {
  if (ms > 0) updateRecord(dbPath, (backup) => ({ ...backup, openMs: backup.openMs + ms }))
}

function updateRecord(dbPath: string, change: (backup: BackupRecord) => BackupRecord): void {
  try {
    const state = readState(dbPath)
    if (state.phase !== 'idle' || !state.backup || !mayExpire(dbPath, state.backup)) return
    const backup = change(state.backup)
    if (backup !== state.backup) writeState(dbPath, { ...state, backup })
  } catch (err) {
    log.warn('could not count this start towards the backup', err)
  }
}

function isExpired(dbPath: string): boolean {
  const { backup, phase } = readState(dbPath)
  if (!backup || phase !== 'idle' || !mayExpire(dbPath, backup)) return false
  return backup.goodDays.length >= BACKUP_GOOD_DAYS && backup.openMs >= BACKUP_KEEP_MS
}

/**
 * Deletes a backup that is no longer needed, after `checkInUse` has read the
 * whole database in use. Any doubt keeps it. Returns whether it was due.
 */
export async function dropExpiredBackup(
  dbPath: string,
  checkInUse: (dbPath: string) => Promise<void> | void,
): Promise<boolean> {
  try {
    if (!isExpired(dbPath)) return false
    const before = inodeOf(dbPath)
    await checkInUse(dbPath)
    if (!isExpired(dbPath) || inodeOf(dbPath) !== before) return true
    log.info('the database in use is sound and the backup is no longer needed, deleting it')
    const result = deleteBackup(dbPath)
    if (!result.ok) log.warn('the expired backup stays', result.error)
  } catch (err) {
    log.error('the database in use could not be proven sound, so its backup stays', err)
  }
  return true
}

export function deleteBackup(dbPath: string): ReclaimActionResult {
  let unlock: (() => void) | null = null
  try {
    unlock = lockDatabaseFile(dbPath)
    const state = readState(dbPath)
    if (state.phase !== 'idle') return { ok: false, error: 'A restart is already waiting to use it.' }
    const backup = findBackup(dbPath)
    if (!backup) return { ok: false, error: 'There is no backup.' }
    for (const suffix of ['', ...SIDECARS]) rmSync(siblingPath(dbPath, backup.file + suffix), { force: true })
    writeState(dbPath, { ...state, backup: undefined })
    return { ok: true }
  } catch (err) {
    log.warn('the backup could not be deleted', err)
    if (err instanceof DatabaseHeldError) return { ok: false, error: err.message }
    return { ok: false, error: 'The backup could not be deleted. Try again.' }
  } finally {
    unlock?.()
  }
}
