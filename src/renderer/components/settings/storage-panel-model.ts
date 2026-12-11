/**
 * What the Storage panel shows, as pure functions over a measured usage.
 *
 * The panel itself only renders: every string and every decision about what
 * a row offers is here, so the copy and the rules are unit-tested without a
 * backend.
 */
import { formatBytes } from '@shared/worktree-manager'
import {
  isClearableStorageId,
  isRemovableStorageId,
  storageRows,
  storageTotalBytes,
  type StorageItemId,
  type StorageUsage,
} from '@shared/storage-usage'

export type StorageRowAction = 'none' | 'clear' | 'remove'

export interface StorageRowView {
  id: StorageItemId
  label: string
  description: string
  /** The folders it measures, newline-free, for the row's title attribute. */
  paths: string[]
  /** "1.3 GB", or "Not measured" when the probe failed. */
  size: string
  bytes: number
  action: StorageRowAction
  /** False for an empty folder: there is nothing to free. */
  actionEnabled: boolean
}

export function storageRowViews(usage: StorageUsage): StorageRowView[] {
  return storageRows(usage).map((row) => {
    const action: StorageRowAction = isClearableStorageId(row.id)
      ? 'clear'
      : isRemovableStorageId(row.id)
        ? 'remove'
        : 'none'
    return {
      id: row.id,
      label: row.label,
      description: row.description,
      paths: row.paths,
      size: row.bytes === null ? 'Not measured' : formatBytes(row.bytes),
      bytes: row.bytes ?? 0,
      action,
      actionEnabled: action !== 'none' && (row.bytes ?? 0) > 0,
    }
  })
}

export function storageTotalLabel(usage: StorageUsage): string {
  return `${formatBytes(storageTotalBytes(usage))} in total`
}

/**
 * The confirm dialog for a Clear. It promises no size: a cache row measures
 * more than Clear empties, so the only honest figure is the one the action
 * reports once it has run.
 */
export function clearConfirmCopy(row: StorageRowView): { title: string; body: string; confirmLabel: string } {
  const stays =
    row.id === 'ideCache'
      ? 'Switchboard closes the embedded editor first, and empties its caches only. Its settings, extensions and open files are not touched, and it opens again as before.'
      : 'Only cached files go. Your chats, settings and projects are not touched.'
  return {
    title: `Clear the ${row.label.toLowerCase()}?`,
    body: `${stays} Switchboard fills the cache again as you work.`,
    confirmLabel: 'Clear',
  }
}

/** The confirm dialog for a Remove. Says the feature downloads it again. */
export function removeConfirmCopy(row: StorageRowView): { title: string; body: string; confirmLabel: string } {
  const again =
    row.id === 'codeServer'
      ? 'Switchboard closes the embedded editor and downloads it again the next time you open it, which needs a network connection.'
      : 'Switchboard downloads the dictation program and its models again the next time you dictate, which needs a network connection.'
  return {
    title: `Remove ${row.label.toLowerCase()}?`,
    body: `This frees ${row.size}. ${again}`,
    confirmLabel: 'Remove',
  }
}

/** What the panel says once an action has run. */
export function freedLine(freedBytes: number | null): string {
  if (freedBytes === null) return 'Done. Switchboard could not measure how much that freed.'
  return freedBytes > 0 ? `Freed ${formatBytes(freedBytes)}.` : 'There was nothing left to free.'
}
