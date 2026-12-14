/**
 * Per-browser WebCrypto ECDSA P-256 identity (`extractable: false`).
 *
 * - When `remember` is true: the non-extractable CryptoKey handle and installId
 *   live in IndexedDB (`switchboard-web-keys`).
 * - When `remember` is false (shared/public browser): keys stay in memory only
 *   and vanish on tab close.
 */
import type { DeviceIdentity } from '@shared/device-identity'
import {
  challengeSigningPayload,
  formatBrowserKeyFingerprint,
  jwkThumbprintInput,
  type EcPublicKeyJwk,
} from '@shared/web-auth'

const KEY_DB_NAME = 'switchboard-web-keys'
const KEY_STORE_NAME = 'identity'
const KEY_RECORD_ID = 'current'
export const REMEMBER_PREF_KEY = 'sb_web_remember_browser'

export interface BrowserKeyIdentity {
  installId: string
  browserKeyId: string
  fingerprint: string
  publicKeyJwk: EcPublicKeyJwk
  privateKey: CryptoKey
  remembered: boolean
}

interface StoredKeyRecord {
  installId: string
  browserKeyId: string
  publicKeyJwk: EcPublicKeyJwk
  privateKey: CryptoKey
}

let memoryIdentity: BrowserKeyIdentity | null = null

function bytesToBase64Url(bytes: Uint8Array): string {
  let binary = ''
  for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i])
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

async function computeWebJwkThumbprint(jwk: EcPublicKeyJwk): Promise<string> {
  const data = new TextEncoder().encode(jwkThumbprintInput(jwk))
  const digest = await crypto.subtle.digest('SHA-256', data)
  return bytesToBase64Url(new Uint8Array(digest))
}

function openKeyDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(KEY_DB_NAME, 1)
    req.onupgradeneeded = () => {
      if (!req.result.objectStoreNames.contains(KEY_STORE_NAME)) {
        req.result.createObjectStore(KEY_STORE_NAME)
      }
    }
    req.onsuccess = () => resolve(req.result)
    req.onerror = () => reject(req.error ?? new Error('Failed to open browser key DB'))
  })
}

async function readStoredIdentity(): Promise<StoredKeyRecord | null> {
  if (typeof indexedDB === 'undefined') return null
  const db = await openKeyDb()
  try {
    return await new Promise<StoredKeyRecord | null>((resolve, reject) => {
      const tx = db.transaction(KEY_STORE_NAME, 'readonly')
      const req = tx.objectStore(KEY_STORE_NAME).get(KEY_RECORD_ID)
      req.onsuccess = () => resolve((req.result as StoredKeyRecord | undefined) ?? null)
      req.onerror = () => reject(req.error ?? new Error('Failed to read browser key'))
    })
  } finally {
    db.close()
  }
}

async function writeStoredIdentity(record: StoredKeyRecord): Promise<void> {
  if (typeof indexedDB === 'undefined') return
  const db = await openKeyDb()
  try {
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(KEY_STORE_NAME, 'readwrite')
      tx.objectStore(KEY_STORE_NAME).put(record, KEY_RECORD_ID)
      tx.oncomplete = () => resolve()
      tx.onerror = () => reject(tx.error ?? new Error('Failed to store browser key'))
    })
  } finally {
    db.close()
  }
}

export async function clearStoredBrowserKey(): Promise<void> {
  memoryIdentity = null
  if (typeof indexedDB === 'undefined') return
  await new Promise<void>((resolve) => {
    const req = indexedDB.deleteDatabase(KEY_DB_NAME)
    req.onsuccess = () => resolve()
    req.onerror = () => resolve()
    req.onblocked = () => resolve()
  })
}

export function getRememberBrowserPref(): boolean {
  try {
    return localStorage.getItem(REMEMBER_PREF_KEY) !== 'false'
  } catch {
    return false
  }
}

export function setRememberBrowserPref(remember: boolean): void {
  try {
    localStorage.setItem(REMEMBER_PREF_KEY, String(remember))
  } catch {
    // Private browsing mode may block localStorage; memory-only fallback still works.
  }
}

async function generateEphemeralIdentity(remembered: boolean): Promise<BrowserKeyIdentity> {
  const pair = await crypto.subtle.generateKey(
    { name: 'ECDSA', namedCurve: 'P-256' },
    false, // non-extractable private key!
    ['sign', 'verify'],
  )
  const exported = (await crypto.subtle.exportKey('jwk', pair.publicKey)) as JsonWebKey
  const publicKeyJwk: EcPublicKeyJwk = {
    kty: 'EC',
    crv: 'P-256',
    x: exported.x!,
    y: exported.y!,
  }
  const browserKeyId = await computeWebJwkThumbprint(publicKeyJwk)
  const installId = `web-${crypto.randomUUID().slice(0, 24)}`
  return {
    installId,
    browserKeyId,
    fingerprint: formatBrowserKeyFingerprint(browserKeyId),
    publicKeyJwk,
    privateKey: pair.privateKey,
    remembered,
  }
}

/** Load or generate the browser's non-extractable ECDSA P-256 identity. */
export async function loadOrCreateBrowserKey(remember: boolean): Promise<BrowserKeyIdentity> {
  if (memoryIdentity && memoryIdentity.remembered === remember) {
    return memoryIdentity
  }
  if (!remember) {
    await clearStoredBrowserKey()
    memoryIdentity = await generateEphemeralIdentity(false)
    return memoryIdentity
  }
  const existing = await readStoredIdentity().catch(() => null)
  if (existing && existing.privateKey && existing.publicKeyJwk && existing.browserKeyId) {
    memoryIdentity = {
      ...existing,
      fingerprint: formatBrowserKeyFingerprint(existing.browserKeyId),
      remembered: true,
    }
    return memoryIdentity
  }
  const created = await generateEphemeralIdentity(true)
  await writeStoredIdentity({
    installId: created.installId,
    browserKeyId: created.browserKeyId,
    publicKeyJwk: created.publicKeyJwk,
    privateKey: created.privateKey,
  }).catch(() => {
    // If IndexedDB is unavailable, keep working in memory for this session.
  })
  memoryIdentity = created
  return created
}

/** Sign the machine's WebSocket challenge (bound to the dialled endpoint origin)
 *  with the non-extractable WebCrypto private key. */
export async function signWebAuthChallenge(
  identity: BrowserKeyIdentity,
  challenge: string,
  machineId: string,
  jti: string,
  endpointOrigin: string,
): Promise<string> {
  const payload = new TextEncoder().encode(challengeSigningPayload(challenge, machineId, jti, endpointOrigin))
  const sig = await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, identity.privateKey, payload)
  return bytesToBase64Url(new Uint8Array(sig))
}

/** Build `device_identity_v1` metadata with `platform: 'web'`. */
export function buildBrowserDeviceIdentity(identity: BrowserKeyIdentity): DeviceIdentity {
  const ua = typeof navigator !== 'undefined' ? navigator.userAgent : ''
  const browser = /Edg\//.test(ua)
    ? 'Edge'
    : /Chrome\//.test(ua)
      ? 'Chrome'
      : /Firefox\//.test(ua)
        ? 'Firefox'
        : /Safari\//.test(ua)
          ? 'Safari'
          : 'Browser'
  const os = /Mac OS X/.test(ua)
    ? 'macOS'
    : /Windows/.test(ua)
      ? 'Windows'
      : /iPhone|iPad/.test(ua)
        ? 'iOS'
        : /Android/.test(ua)
          ? 'Android'
          : /Linux/.test(ua)
            ? 'Linux'
            : 'Web'
  return {
    installId: identity.installId,
    name: `${browser} on ${os}`,
    model: browser,
    platform: 'web',
    osVersion: os,
    appVersion: 'web-v1',
  }
}
