/**
 * Transparent per-row zstd compression for large JSON text columns in SQLite
 * (`messages.tool_calls`, `messages.attachments_json`).
 *
 * Stored values are self-describing:
 * - Legacy or small rows stay plain UTF-8 TEXT (`typeof(col) = 'text'`).
 * - Compressed rows are raw RFC 8878 zstd frames stored as SQLite BLOB
 *   (`typeof(col) = 'blob'`), starting with the 4-byte magic `28 b5 2f fd`.
 *   SQLite TEXT affinity never coerces bound BLOB buffers to TEXT, so no
 *   base64 wrapper or schema migration is needed.
 *
 * Readers ALWAYS decode both formats so a rollback or flag toggle never loses
 * readability. Writers compress ONLY when explicitly enabled (off by default:
 * stored format changes are high-risk and opt-in until the owner decides to
 * ship).
 */
import type Database from 'better-sqlite3'
import { constants as zlibConstants, zstdCompressSync, zstdDecompressSync } from 'node:zlib'

export type StoredColumnValue = string | Buffer | Uint8Array | null | undefined

/** Standard RFC 8878 zstd frame magic (little-endian 0xFD2FB528). */
export const ZSTD_MAGIC = Buffer.from([0x28, 0xb5, 0x2f, 0xfd])

/** Settings key and env override for opting in to compressed column writes and backfill. */
export const COMPRESS_COLUMNS_SETTING = 'storage.compressColumns'
export const COMPRESS_COLUMNS_ENV = 'SB_DB_COMPRESS_COLUMNS'

/** Rows smaller than this rarely benefit after frame overhead and stay plain TEXT. */
export const DEFAULT_MIN_COMPRESS_BYTES = 256
const DEFAULT_ZSTD_LEVEL = 3

const ZSTD_OPTIONS = {
  params: {
    [zlibConstants.ZSTD_c_compressionLevel]: DEFAULT_ZSTD_LEVEL,
  },
}

const settingStmtByDb = new WeakMap<Database.Database, Database.Statement>()

function readSettingValue(db: Database.Database, key: string): string | null {
  let stmt = settingStmtByDb.get(db)
  if (!stmt) {
    stmt = db.prepare('SELECT value FROM settings WHERE key = ?')
    settingStmtByDb.set(db, stmt)
  }
  try {
    const row = stmt.get(key) as { value: string } | undefined
    return row?.value ?? null
  } catch {
    return null
  }
}

/**
 * Off by default. Enabled when `SB_DB_COMPRESS_COLUMNS=1` or when the
 * `storage.compressColumns` settings row is `'true'`.
 */
export function isColumnCompressionEnabled(db: Database.Database, env: NodeJS.ProcessEnv = process.env): boolean {
  if (env[COMPRESS_COLUMNS_ENV] === '1') return true
  if (env[COMPRESS_COLUMNS_ENV] === '0') return false
  return readSettingValue(db, COMPRESS_COLUMNS_SETTING) === 'true'
}

export function isZstdCompressedBuffer(value: unknown): value is Buffer | Uint8Array {
  if (!Buffer.isBuffer(value) && !(value instanceof Uint8Array)) return false
  return (
    value.length >= 4 &&
    value[0] === ZSTD_MAGIC[0] &&
    value[1] === ZSTD_MAGIC[1] &&
    value[2] === ZSTD_MAGIC[2] &&
    value[3] === ZSTD_MAGIC[3]
  )
}

/**
 * Compress a UTF-8 string into a zstd BLOB when it is at least `minBytes` and
 * strictly shrinks; otherwise return the original string unchanged.
 */
export function encodeCompressedText(value: string | null, opts: { minBytes?: number } = {}): string | Buffer | null {
  if (value === null) return null
  if (typeof zstdCompressSync !== 'function') return value
  const minBytes = opts.minBytes ?? DEFAULT_MIN_COMPRESS_BYTES
  const raw = Buffer.from(value, 'utf8')
  if (raw.length < minBytes) return value
  const compressed = zstdCompressSync(raw, ZSTD_OPTIONS)
  return compressed.length < raw.length ? compressed : value
}

/**
 * Decode either a plain TEXT column or a zstd-compressed BLOB back into the
 * exact UTF-8 string that was written.
 */
export function decodeStoredText(value: StoredColumnValue): string | null {
  if (value === null || value === undefined) return null
  if (typeof value === 'string') return value
  if (isZstdCompressedBuffer(value)) {
    return zstdDecompressSync(value).toString('utf8')
  }
  return Buffer.from(value).toString('utf8')
}

/** Encode for storage if column compression is enabled on `db`, else keep plain TEXT. */
export function encodeColumnForStorage(
  db: Database.Database,
  value: string | null,
  env: NodeJS.ProcessEnv = process.env,
): string | Buffer | null {
  if (value === null) return null
  if (!isColumnCompressionEnabled(db, env)) return value
  return encodeCompressedText(value)
}
