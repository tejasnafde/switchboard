/**
 * Per-row zstd for the two large JSON columns, `messages.tool_calls` and
 * `messages.attachments_json`.
 *
 * A stored value describes itself: plain rows are TEXT, packed rows are one
 * zstd frame in a BLOB. Readers accept both, always. Writers pack only in a
 * database that a reclaim has rewritten (the `compact_v1` marker), because an
 * app version from before this cannot read a packed value: a database nobody
 * reclaimed can always be opened by an older version.
 */
import type Database from 'better-sqlite3'
import { constants as zlibConstants, zstdCompressSync, zstdDecompressSync } from 'node:zlib'
import { createMainLogger } from '../logger'

const log = createMainLogger('db:codec')

export type StoredColumnValue = string | Buffer | null | undefined

/** The `db_markers` row a reclaim leaves in the file it writes. */
export const COMPACT_MARKER = 'compact_v1'
/** The `auto_vacuum` mode a reclaim gives the file it writes. */
export const INCREMENTAL_VACUUM = 2
/** Below this a frame rarely pays for itself. */
export const MIN_PACK_BYTES = 256

const ZSTD_MAGIC = Buffer.from([0x28, 0xb5, 0x2f, 0xfd])
const ZSTD_OPTIONS = { params: { [zlibConstants.ZSTD_c_compressionLevel]: 3 } }

/** False on a Node older than 22.15, which a headless server may run on. */
export function canPackColumns(): boolean {
  return typeof zstdCompressSync === 'function' && typeof zstdDecompressSync === 'function'
}

/** One zstd frame of `raw`, or null when it is small or does not shrink. */
export function packBytes(raw: Buffer): Buffer | null {
  if (raw.length < MIN_PACK_BYTES) return null
  const packed = zstdCompressSync(raw, ZSTD_OPTIONS)
  return packed.length < raw.length ? packed : null
}

/** The unpacked size a zstd frame states in its header, or null when it states none (RFC 8878, 3.1.1.1). */
function statedSize(frame: Buffer): number | null {
  const descriptor = frame.length > 4 ? frame[4] : 0
  const sizeFlag = descriptor >> 6
  const singleSegment = (descriptor >> 5) & 1
  const at = 5 + (singleSegment ? 0 : 1) + [0, 1, 2, 4][descriptor & 3]
  if (sizeFlag === 0 || frame.length < at + 2 ** sizeFlag) return null
  if (sizeFlag === 1) return frame.readUInt16LE(at) + 256
  return sizeFlag === 2 ? frame.readUInt32LE(at) : Number(frame.readBigUInt64LE(at))
}

/** The bytes `packBytes` was given. Throws on anything that is not a whole zstd frame. */
export function unpackBytes(packed: Buffer): Buffer {
  if (!packed.subarray(0, 4).equals(ZSTD_MAGIC)) throw new Error('stored value is not a zstd frame')
  const raw = zstdDecompressSync(packed)
  // Node 22 returns what it could read of a cut frame, even nothing, and does not throw.
  const stated = statedSize(packed)
  if (stated === null ? raw.length < MIN_PACK_BYTES : raw.length !== stated) {
    throw new Error('stored value is not a whole zstd frame')
  }
  return raw
}

/**
 * The text of a stored column. An unreadable value is logged and read as
 * absent, so one bad row cannot keep a whole chat from opening.
 */
export function decodeStoredText(value: StoredColumnValue): string | null {
  if (value === null || value === undefined) return null
  if (typeof value === 'string') return value
  try {
    return unpackBytes(value).toString('utf8')
  } catch (err) {
    log.warn('a packed message column could not be read', { bytes: value.length, err: String(err) })
    return null
  }
}

const compactByDb = new WeakMap<Database.Database, boolean>()

/**
 * Damage in this one table must not cost the whole database. The file header
 * answers instead: only a reclaim turns incremental vacuum on.
 */
function hasCompactMarker(db: Database.Database): boolean {
  try {
    return Boolean(db.prepare('SELECT 1 FROM db_markers WHERE name = ?').get(COMPACT_MARKER))
  } catch (err) {
    if (!String((err as { code?: unknown }).code).startsWith('SQLITE_CORRUPT')) throw err
    const compact = db.pragma('auto_vacuum', { simple: true }) === INCREMENTAL_VACUUM
    log.error('db_markers is damaged, reading from the file header whether a reclaim wrote this database', {
      compact,
      err: String(err),
    })
    return compact
  }
}

/** True when a reclaim wrote this file. Read once per connection: only a closed database gets the marker. */
export function isCompactDatabase(db: Database.Database): boolean {
  let compact = compactByDb.get(db)
  if (compact === undefined) {
    const hasMarkers = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'db_markers'").get()
    compact = Boolean(hasMarkers) && hasCompactMarker(db)
    compactByDb.set(db, compact)
  }
  return compact
}

/** What to store for a new value: packed in a compact database, else the text itself. */
export function encodeColumnForStorage(db: Database.Database, value: string | null): string | Buffer | null {
  if (value === null || !isCompactDatabase(db) || !canPackColumns()) return value
  return packBytes(Buffer.from(value, 'utf8')) ?? value
}
