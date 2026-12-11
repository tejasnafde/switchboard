/**
 * The session tokens this desktop holds on paired laptops, one per machine.
 *
 * Stored in the backend settings row `machine.peerSessions` (admin only for
 * every device, `ADMIN_ONLY_SETTING_FAMILIES`), each token encrypted by
 * Electron `safeStorage` (the OS keychain) with the same `\0SBE` sentinel as
 * provider instance env and the bridge device key. With no keychain, or
 * Linux's `basic_text` backend, nothing is stored and pairing refuses. A token
 * is never logged.
 */
import { getSafeStorage } from '../runtime'
import { getSetting, setSetting } from '../db/database'
import type { SafeStorageLike } from '../bridge/device-key'
import { createMainLogger } from '../logger'

const log = createMainLogger('machines:peer-credentials')

export const PEER_SESSIONS_SETTING = 'machine.peerSessions'
const ENC_MAGIC = Buffer.from([0x00, 0x53, 0x42, 0x45])

interface StoredPeerSessions {
  v: 1
  /** machine id -> base64(ENC_MAGIC + ciphertext of the token) */
  sessions: Record<string, string>
}

export interface PeerCredentialDeps {
  getSetting(key: string): string | null
  setSetting(key: string, value: string): void
  safeStorage(): SafeStorageLike | null
}

const defaultDeps: PeerCredentialDeps = { getSetting, setSetting, safeStorage: getSafeStorage }

export class PeerCredentialError extends Error {}

function keychain(deps: PeerCredentialDeps): SafeStorageLike {
  const storage = deps.safeStorage()
  if (!storage?.isEncryptionAvailable() || storage.getSelectedStorageBackend?.() === 'basic_text') {
    throw new PeerCredentialError(
      'This computer has no keychain to keep a laptop pairing in, so pairing is not available.',
    )
  }
  return storage
}

function read(deps: PeerCredentialDeps): StoredPeerSessions {
  const raw = deps.getSetting(PEER_SESSIONS_SETTING)
  if (!raw) return { v: 1, sessions: {} }
  try {
    const parsed = JSON.parse(raw) as StoredPeerSessions
    if (parsed?.v === 1 && parsed.sessions && typeof parsed.sessions === 'object') return parsed
  } catch (err) {
    log.warn('stored laptop pairings are unreadable, treating as none', err)
  }
  return { v: 1, sessions: {} }
}

export function savePeerSession(machineId: string, token: string, deps: PeerCredentialDeps = defaultDeps): void {
  const storage = keychain(deps)
  const blob = Buffer.concat([ENC_MAGIC, storage.encryptString(token)]).toString('base64')
  const stored = read(deps)
  deps.setSetting(PEER_SESSIONS_SETTING, JSON.stringify({ v: 1, sessions: { ...stored.sessions, [machineId]: blob } }))
}

/** The token, or null when none is stored or it no longer decrypts. */
export function loadPeerSession(machineId: string, deps: PeerCredentialDeps = defaultDeps): string | null {
  const blob = read(deps).sessions[machineId]
  if (!blob) return null
  const bytes = Buffer.from(blob, 'base64')
  if (bytes.length <= ENC_MAGIC.length || !bytes.subarray(0, ENC_MAGIC.length).equals(ENC_MAGIC)) {
    log.warn('a stored laptop pairing is not in the encrypted format, ignoring it')
    return null
  }
  try {
    return keychain(deps).decryptString(bytes.subarray(ENC_MAGIC.length))
  } catch (err) {
    log.warn('a stored laptop pairing could not be decrypted', err instanceof Error ? err.message : String(err))
    return null
  }
}

export function deletePeerSession(machineId: string, deps: PeerCredentialDeps = defaultDeps): void {
  const stored = read(deps)
  if (!(machineId in stored.sessions)) return
  const { [machineId]: _removed, ...rest } = stored.sessions
  deps.setSetting(PEER_SESSIONS_SETTING, JSON.stringify({ v: 1, sessions: rest }))
}

/** Whether a laptop pairing can be kept here at all. */
export function peerKeychainReady(deps: PeerCredentialDeps = defaultDeps): boolean {
  try {
    keychain(deps)
    return true
  } catch (err) {
    log.debug('no keychain for laptop pairings', err instanceof Error ? err.message : String(err))
    return false
  }
}
