/**
 * OpenCode provider API keys at rest. Each key is a settings row sealed with
 * the provider-instance env helper (safeStorage, else SWITCHBOARD_SECRET):
 * `opencode.env.sealed.<KEY>` holds base64 of `encryptEnv({ value })`.
 *
 * Older versions stored `opencode.env.<KEY>` as plain text. A plain row wins
 * over the sealed one (it is either not migrated yet or was written with no
 * way to encrypt), and `migrateOpencodeKeys` seals it at startup. Both rows
 * stay under the admin-only `opencode.env.` settings family.
 *
 * Downgrade: a version from before this file reads only the plain rows, so
 * after the migration it finds no OpenCode keys and they must be entered again.
 */
import { getDb } from './database'
import { canEncryptEnv, clearDecryptedEnvCache, decryptEnv, encryptEnv } from './provider-instances'
import { createMainLogger as createLogger } from '../logger'

const log = createLogger('db:opencode-keys')

const PLAIN_PREFIX = 'opencode.env.'
const SEALED_PREFIX = 'opencode.env.sealed.'

export const plainKeyName = (key: string): string => `${PLAIN_PREFIX}${key}`
export const sealedKeyName = (key: string): string => `${SEALED_PREFIX}${key}`

/** The env var name a `settings:*` key addresses, or null when it is not an OpenCode key row. */
export function opencodeKeyFromSetting(settingKey: string): string | null {
  if (!settingKey.startsWith(PLAIN_PREFIX) || settingKey.startsWith(SEALED_PREFIX)) return null
  const key = settingKey.slice(PLAIN_PREFIX.length)
  return key.length > 0 ? key : null
}

function getRow(name: string): string | null {
  const row = getDb().prepare('SELECT value FROM settings WHERE key = ?').get(name) as { value: string } | undefined
  return row?.value ?? null
}

function openSealed(stored: string): string | null {
  const value = decryptEnv(Buffer.from(stored, 'base64')).value
  return typeof value === 'string' ? value : null
}

export function readOpencodeKey(key: string): string | null {
  const plain = getRow(plainKeyName(key))
  if (plain !== null) return plain
  const sealed = getRow(sealedKeyName(key))
  if (sealed === null) return null
  const value = openSealed(sealed)
  if (value === null) log.warn(`stored OpenCode key ${key} could not be decrypted, skipping it`)
  return value
}

/**
 * Seal `value` into the sealed row, check it reads back, then drop the plain
 * row, in one transaction: a quit or a failed check leaves the plain row.
 * Returns false (plain row untouched) when there is no way to encrypt.
 */
function sealInto(key: string, value: string): boolean {
  if (!canEncryptEnv()) return false
  clearDecryptedEnvCache()
  const db = getDb()
  db.transaction(() => {
    db.prepare('INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)').run(
      sealedKeyName(key),
      encryptEnv({ value }).toString('base64'),
    )
    const stored = getRow(sealedKeyName(key))
    if (stored === null || openSealed(stored) !== value) throw new Error(`sealed copy of ${key} did not read back`)
    db.prepare('DELETE FROM settings WHERE key = ?').run(plainKeyName(key))
  })()
  return true
}

/** The `settings:set` path for an OpenCode key: sealed, or plain text when nothing can encrypt. */
export function writeOpencodeKey(key: string, value: string): void {
  if (sealInto(key, value)) return
  log.warn(`no safeStorage and no SWITCHBOARD_SECRET, storing OpenCode key ${key} as plain text`)
  getDb().prepare('INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)').run(plainKeyName(key), value)
}

export function removeOpencodeKey(key: string): void {
  getDb().prepare('DELETE FROM settings WHERE key IN (?, ?)').run(plainKeyName(key), sealedKeyName(key))
  clearDecryptedEnvCache()
}

/** Seal every plain-text OpenCode key row. Safe to run on every start. Returns how many it sealed. */
export function migrateOpencodeKeys(): number {
  const rows = getDb().prepare("SELECT key, value FROM settings WHERE key LIKE 'opencode.env.%'").all() as Array<{
    key: string
    value: string
  }>
  const plain = rows.flatMap((r) => {
    const key = opencodeKeyFromSetting(r.key)
    return key ? [{ key, value: r.value }] : []
  })
  if (plain.length === 0) return 0
  if (!canEncryptEnv()) {
    log.warn(`no safeStorage and no SWITCHBOARD_SECRET, leaving ${plain.length} OpenCode key(s) as plain text`)
    return 0
  }
  let sealed = 0
  for (const { key, value } of plain) {
    try {
      if (sealInto(key, value)) sealed++
    } catch (err) {
      // The message names the key only; never the value.
      log.warn(`kept OpenCode key ${key} as plain text: ${err instanceof Error ? err.message : 'seal failed'}`)
    }
  }
  if (sealed > 0) log.info(`sealed ${sealed} plain-text OpenCode key(s)`)
  return sealed
}
