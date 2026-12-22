/** Settings > Storage & data > Database: what the desktop reports about reclaiming its space. */

/** What the kept file is: the database before a reclaim, or the one a restore replaced. */
export type DatabaseBackupKind = 'before-reclaim' | 'before-restore'

export interface DatabaseBackupInfo {
  kind: DatabaseBackupKind
  bytes: number
  createdAt: number
  /** When it may be deleted by itself at the earliest, or null when only the user deletes it. */
  deletesAfter: number | null
  /** Full path, for restoring by hand. */
  path: string
}

export type ReclaimAction = 'reclaim' | 'restore'

export interface ReclaimResult {
  action: ReclaimAction
  ok: boolean
  at: number
  beforeBytes?: number
  afterBytes?: number
  /** One plain sentence. Set when `ok` is false. */
  error?: string
}

export interface DatabaseStorageStatus {
  /** The database file and its write-ahead log. */
  bytes: number
  /** Roughly what a reclaim frees. Null when it could not be estimated. */
  freeableBytes: number | null
  backup: DatabaseBackupInfo | null
  /** How the last reclaim or restore ended. Null once the user dismissed it. */
  lastResult: ReclaimResult | null
}

export type ReclaimActionResult = { ok: true } | { ok: false; error: string }

/** The backup goes after this many good starts AND this long. */
export const BACKUP_GOOD_STARTS = 3
export const BACKUP_KEEP_MS = 7 * 24 * 60 * 60_000
/** Less than this is not worth a restart. */
export const MIN_FREEABLE_BYTES = 50 * 1024 * 1024
