/** What the Database card says and offers, as pure functions over the reported status. */
import { formatBytes } from '@shared/worktree-manager'
import {
  BACKUP_GOOD_DAYS,
  MIN_FREEABLE_BYTES,
  type DatabaseBackupInfo,
  type DatabaseStorageStatus,
  type ReclaimResult,
} from '@shared/storage-reclaim'
import type { ConfirmOptions } from '../ui/confirm'

const day = (at: number) =>
  new Date(at).toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' })
const moment = (at: number) =>
  `${day(at)}, ${new Date(at).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' })}`

export interface DatabaseRowView {
  help: string
  canReclaim: boolean
}

/** `freeable` is undefined while it is measured, and null when that failed. */
export function databaseRowView(status: DatabaseStorageStatus, freeable: number | null | undefined): DatabaseRowView {
  const size = formatBytes(status.bytes)
  if (status.backup) {
    return { help: `${size}. Delete the backup before you reclaim space again.`, canReclaim: false }
  }
  if (freeable === undefined) return { help: `${size}. Measuring what can be freed...`, canReclaim: false }
  if (freeable === null) return { help: `${size}. What can be freed is not known.`, canReclaim: true }
  if (freeable < MIN_FREEABLE_BYTES) return { help: `${size}. There is little to free.`, canReclaim: false }
  return { help: `${size}. About ${formatBytes(freeable)} can be freed.`, canReclaim: true }
}

const ONLY_COPY = 'Messages from after the reclaim, up to when you went back, are only in this file.'

export function backupHelp(backup: DatabaseBackupInfo): string {
  const size = formatBytes(backup.bytes)
  const from = backup.createdAt > 0 ? ` from ${moment(backup.createdAt)}` : ''
  if (backup.kind === 'before-restore') {
    return `${size}${from}. ${ONLY_COPY} It stays until you delete it.`
  }
  const goes =
    backup.deletesAfter === null
      ? 'It stays until you delete it.'
      : `It is deleted by itself after the app has started well on ${BACKUP_GOOD_DAYS} days, not before ${day(backup.deletesAfter)}.`
  return `${size}${from}. The space comes back fully when it is gone. ${goes}`
}

export const RECLAIM_CONFIRM: ConfirmOptions = {
  title: 'Restart and reclaim space?',
  body:
    'Switchboard closes, rewrites its database and opens again. This can take a few minutes. Terminals and agents stop. ' +
    'The current database is kept as a backup. ' +
    'If you go back to an older version of Switchboard later, it cannot show tool details and diffs in old chats.',
  confirmLabel: 'Restart and reclaim',
}

export function restoreConfirm(backup: DatabaseBackupInfo): ConfirmOptions {
  const from = backup.createdAt > 0 ? ` from ${moment(backup.createdAt)}` : ''
  return {
    title: 'Go back to the backup?',
    body:
      `Switchboard restarts on the database${from}. Messages and settings from after that are not in it. ` +
      'They stay in the database you use now, which is kept as the new backup until you delete it.',
    confirmLabel: 'Restart and go back',
  }
}

export function deleteBackupConfirm(backup: DatabaseBackupInfo): ConfirmOptions {
  const frees = `This frees ${formatBytes(backup.bytes)}.`
  const lost =
    backup.kind === 'before-restore'
      ? `${ONLY_COPY} Deleting it deletes those messages for good.`
      : backup.kind === 'unknown'
        ? 'It may hold messages that are nowhere else. You cannot go back to it after that.'
        : 'You cannot go back to it after that.'
  return {
    title: 'Delete the backup?',
    body: `${lost} ${frees}`,
    confirmLabel: 'Delete backup',
    destructive: true,
  }
}

/** One line for the toast after the restart, and for the card. */
export function resultLine(result: ReclaimResult): string {
  if (!result.ok) {
    const what = result.action === 'reclaim' ? 'Space was not reclaimed.' : 'The backup was not restored.'
    return `${what} ${result.error ?? ''}`.trim()
  }
  if (result.action === 'restore') return 'You are back on the backup.'
  return `The database went from ${formatBytes(result.beforeBytes ?? 0)} to ${formatBytes(result.afterBytes ?? 0)}.`
}
