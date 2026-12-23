/** Settings > Storage & data > Database: what the desktop reports about reclaiming its space. */

/**
 * What the kept file is: the database before a reclaim, the one a restore
 * replaced (the only copy of the messages written between the two), or
 * `unknown` when its record is lost.
 */
export type DatabaseBackupKind = 'before-reclaim' | 'before-restore' | 'unknown'

export interface DatabaseBackupInfo {
  kind: DatabaseBackupKind
  bytes: number
  createdAt: number
  /** It is not deleted by itself before this, or null when only the user deletes it. */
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
  backup: DatabaseBackupInfo | null
  /** How the last reclaim or restore ended. Null once the user dismissed it. */
  lastResult: ReclaimResult | null
}

export type ReclaimActionResult = { ok: true } | { ok: false; error: string }

/** A backup from a reclaim goes after good starts on this many days AND this long with the app open. */
export const BACKUP_GOOD_DAYS = 3
export const BACKUP_KEEP_MS = 7 * 24 * 60 * 60_000
/** Less than this is not worth a restart. */
export const MIN_FREEABLE_BYTES = 50 * 1024 * 1024
