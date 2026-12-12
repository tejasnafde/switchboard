/**
 * Device sessions, in the settings table with the rest of the backend's state.
 *
 * Tokens are stored as sha256 hashes: the settings table is a plain SQLite
 * file, and the point of a per-device credential is that compromising the
 * record should not hand over the credential.
 */
import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'
import {
  deviceSessionScopes,
  laptopPairingScopes,
  isPairingCodeUsable,
  PAIR_BACK_WINDOW_MS,
  isRevoked,
  toView,
  DEVICE_NAME_MAX,
  PAIRING_CODE_TTL_MS,
  PR_WRITE_INACTIVE_MS,
  type DeviceScope,
  type DeviceSession,
  type DeviceSessionView,
  type PairingCode,
} from '@shared/device-auth'
import { parseDeviceIdentity, type DeviceIdentity } from '@shared/device-identity'
import { generateShortCode, isPairingShortCode, normalizeShortCode } from '@shared/machine-routes'
import { getSetting, setSetting } from '../db/database'
import { createMainLogger } from '../logger'
import { unregisterSessionDevices } from '../push/registry'

const log = createMainLogger('backend:device-sessions')

const SESSIONS_KEY = 'deviceSessions'
const PAIRING_KEY = 'devicePairingCode'

export function hashToken(token: string): string {
  return createHash('sha256').update(token).digest('hex')
}

/** Constant-time compare of two hex digests of equal length. */
function hashMatches(a: string, b: string): boolean {
  const x = Buffer.from(a, 'hex')
  const y = Buffer.from(b, 'hex')
  return x.length === y.length && x.length > 0 && timingSafeEqual(x, y)
}

export function listSessions(): DeviceSession[] {
  const raw = getSetting(SESSIONS_KEY)
  if (!raw) return []
  try {
    const parsed: unknown = JSON.parse(raw)
    if (!Array.isArray(parsed)) return []
    return (parsed as DeviceSession[]).filter((s) => typeof s?.tokenHash === 'string').map(withValidIdentity)
  } catch {
    // A corrupt row must not lock the user out of their own machine.
    log.warn('device session store is unreadable, treating as empty')
    return []
  }
}

/** Rows written before device_identity_v1 carry no identity and stay valid;
 *  one that does not parse is dropped rather than shown half-formed. */
function withValidIdentity(session: DeviceSession): DeviceSession {
  if (session.identity === undefined) return session
  const identity = parseDeviceIdentity(session.identity)
  if (identity) return { ...session, identity }
  const { identity: _dropped, ...rest } = session
  return rest
}

function saveSessions(sessions: DeviceSession[]): void {
  setSetting(SESSIONS_KEY, JSON.stringify(sessions))
}

/** Revoked devices are left out: a row that stays after Revoke reads as if
 *  Revoke did nothing. `online` holds the session ids with an open,
 *  authenticated socket; it lives in the endpoint's memory, not the store. */
export function listSessionViews(online: ReadonlySet<string> = new Set(), nowMs = Date.now()): DeviceSessionView[] {
  return listSessions()
    .filter((s) => !isRevoked(s))
    .map((s) => ({ ...toView(s, online.has(s.id)), scopes: effectiveScopes(s, nowMs) }))
}

/** What a connection says about the device behind it, recorded on auth. */
export interface DeviceConnectContext {
  device?: DeviceIdentity
  address?: string
}

/** IPv4 peers on a dual-stack listener arrive as `::ffff:a.b.c.d`. */
export function normalizeAddress(address: string | undefined): string | undefined {
  if (!address) return undefined
  return address.startsWith('::ffff:') && address.includes('.') ? address.slice('::ffff:'.length) : address
}

function withContext(session: DeviceSession, context: DeviceConnectContext): DeviceSession {
  const address = normalizeAddress(context.address)
  return {
    ...session,
    ...(context.device ? { identity: context.device } : {}),
    ...(address ? { lastAddress: address } : {}),
  }
}

export interface LaptopPairingOptions {
  kind: 'laptop'
  scopes: readonly DeviceScope[]
  mutual?: boolean
}

/**
 * Mint a pairing code for the QR. Replaces any previous unused one. A laptop
 * code also carries the scopes its card ticked (never `admin` or `hub`) and a
 * six-character code to type.
 */
export function createPairingCode(nowMs: number = Date.now(), laptop?: LaptopPairingOptions): PairingCode {
  const code: PairingCode = {
    code: randomBytes(9).toString('base64url'),
    expiresAt: nowMs + PAIRING_CODE_TTL_MS,
    ...(laptop
      ? {
          kind: 'laptop' as const,
          scopes: laptopPairingScopes(laptop.scopes),
          shortCode: generateShortCode(),
          mutual: laptop.mutual === true,
        }
      : {}),
  }
  setSetting(PAIRING_KEY, JSON.stringify(code))
  return code
}

/** The long code always matches; a laptop code also takes its typed short code. */
function pairingCodeMatches(stored: PairingCode, presented: string): boolean {
  if (hashMatches(hashToken(stored.code), hashToken(presented))) return true
  if (stored.kind !== 'laptop' || !stored.shortCode || !isPairingShortCode(presented)) return false
  return hashMatches(hashToken(stored.shortCode), hashToken(normalizeShortCode(presented)))
}

export function readPairingCode(): PairingCode | null {
  const raw = getSetting(PAIRING_KEY)
  if (!raw) return null
  try {
    return JSON.parse(raw) as PairingCode
  } catch {
    return null
  }
}

export interface RedeemResult {
  ok: boolean
  session?: string
  scopes?: DeviceScope[]
  error?: string
}

/**
 * The code is consumed whether or not the caller keeps the result.
 *
 * A pairing that names an installId an unrevoked session already holds is the
 * same install pairing again (a reinstall, or a re-scan after a lost
 * credential). The old session is revoked through `revokeSession`, so its
 * socket closes and its push tokens go, instead of a duplicate row being left
 * behind. Only a pairing does this: it already needs the one-time QR code, so
 * a known installId alone cannot revoke anything.
 */
export function redeemPairingCode(
  presented: string,
  label: string,
  scopes: DeviceScope[],
  context: DeviceConnectContext = {},
  nowMs: number = Date.now(),
): RedeemResult {
  const stored = readPairingCode()
  if (!isPairingCodeUsable(stored, nowMs) || !stored) {
    return { ok: false, error: 'pairing code expired or already used' }
  }
  if (!pairingCodeMatches(stored, presented)) {
    // Counted for a laptop code, so its typed six-character code cannot be
    // guessed in a loop. A phone code is 72 random bits and is not counted, so
    // junk auths cannot burn a QR before the phone scans it.
    if (stored.kind === 'laptop') {
      setSetting(PAIRING_KEY, JSON.stringify({ ...stored, failedAttempts: (stored.failedAttempts ?? 0) + 1 }))
    }
    return { ok: false, error: 'pairing code not recognised' }
  }
  setSetting(PAIRING_KEY, JSON.stringify({ ...stored, usedAt: nowMs }))
  // A laptop code grants what its card ticked, whatever the endpoint's default.
  scopes = stored.kind === 'laptop' ? laptopPairingScopes(stored.scopes ?? []) : deviceSessionScopes(scopes)

  const token = randomBytes(24).toString('base64url')
  const session = withContext(
    {
      id: randomUUID(),
      tokenHash: hashToken(token),
      label: label.trim() || 'device',
      scopes,
      createdAt: nowMs,
      lastSeenAt: nowMs,
      ...(stored.kind === 'laptop' && stored.mutual ? { pairBackUntil: nowMs + PAIR_BACK_WINDOW_MS } : {}),
      // Fixed at pairing: the identity a session reports changes on every auth,
      // so laptop-to-laptop calls trust this one instead.
      ...(stored.kind === 'laptop' && context.device ? { pairedInstallId: context.device.installId } : {}),
    },
    context,
  )
  const existing = listSessions()
  saveSessions([...existing, session])
  log.info(`paired a new device (${session.label}) with scopes ${scopes.join(',')}`)
  const installId = session.identity?.installId
  if (installId) {
    for (const old of existing) {
      if (old.identity?.installId !== installId || isRevoked(old)) continue
      log.info('a re-paired install replaces its earlier device session')
      // Best effort: the new pairing has already succeeded, and the phone
      // holds a one-time code it cannot use again. A failed cleanup of the old
      // session must not take the minted token away from it.
      try {
        revokeSession(old.id, nowMs)
      } catch (err) {
        log.warn('could not finish revoking the superseded device session', err)
      }
    }
  }
  return { ok: true, session: token, scopes }
}

/**
 * Resolve a presented session token, or null when it is unknown or revoked.
 * Records what the connection says about the device: a phone's name, OS and
 * app version change under a session that outlives them.
 */
export function authenticateSession(
  token: string,
  context: DeviceConnectContext = {},
  nowMs: number = Date.now(),
): DeviceSession | null {
  const presented = hashToken(token)
  const sessions = listSessions()
  const found = sessions.find((s) => hashMatches(s.tokenHash, presented))
  if (!found || isRevoked(found)) return null
  // The list is small and a device connects rarely; lastSeenAt makes the
  // revoke UI usable.
  const updated = withContext({ ...found, lastSeenAt: nowMs, scopes: activeScopes(found, nowMs) }, context)
  saveSessions(sessions.map((s) => (s.id === found.id ? updated : s)))
  if (found.pairedInstallId && laptopSeenListener) {
    try {
      laptopSeenListener(found.pairedInstallId)
    } catch (err) {
      log.warn('the paired laptop listener failed', err)
    }
  }
  return updated
}

/** Refresh lastSeenAt for a session that is still connected. A revoked or
 *  vanished session is left alone: its sockets are closing anyway. */
export function touchSession(id: string, nowMs: number = Date.now()): boolean {
  const sessions = listSessions()
  const target = sessions.find((s) => s.id === id)
  if (!target || isRevoked(target)) return false
  saveSessions(sessions.map((s) => (s.id === id ? { ...s, lastSeenAt: nowMs } : s)))
  return true
}

/**
 * Name a device on this computer, or clear the name with null or blank text so
 * the phone's reported name shows again. Stored on the session, so the phone
 * never sees it and a re-reported identity does not overwrite it.
 */
export function renameSession(id: string, name: string | null): boolean {
  const sessions = listSessions()
  const target = sessions.find((s) => s.id === id)
  if (!target || isRevoked(target)) return false
  const trimmed = (name ?? '').trim().slice(0, DEVICE_NAME_MAX)
  const { customName: _previous, ...rest } = target
  const updated: DeviceSession = trimmed ? { ...rest, customName: trimmed } : rest
  saveSessions(sessions.map((s) => (s.id === id ? updated : s)))
  log.info(trimmed ? 'renamed a device session' : 'cleared a device session name')
  return true
}

/** A pull request write grant does not outlive a month without the device.
 *  The list shows this too, so a lapsed grant never reads as allowed. */
function effectiveScopes(session: DeviceSession, nowMs: number): DeviceScope[] {
  const scopes = deviceSessionScopes(Array.isArray(session.scopes) ? session.scopes : [])
  const since = Math.max(session.lastSeenAt, session.prWriteGrantedAt ?? 0)
  if (!scopes.includes('pr-write') || nowMs - since < PR_WRITE_INACTIVE_MS) return scopes
  return scopes.filter((s) => s !== 'pr-write')
}

function activeScopes(session: DeviceSession, nowMs: number): DeviceScope[] {
  const scopes = effectiveScopes(session, nowMs)
  if (Array.isArray(session.scopes) && session.scopes.includes('pr-write') && !scopes.includes('pr-write'))
    log.info(`dropped pull request writes from inactive device ${session.label}`)
  return scopes
}

/**
 * Notified when a session's scopes change, so live sockets for it take the
 * new set at once: a removed grant must not wait for a reconnect.
 */
let onScopesChanged: ((id: string, scopes: readonly DeviceScope[]) => void) | null = null
const extraScopeChangeListeners = new Set<(id: string, scopes: readonly DeviceScope[]) => void>()

export function setScopeChangeListener(fn: ((id: string, scopes: readonly DeviceScope[]) => void) | null): void {
  onScopesChanged = fn
}

export function addScopeChangeListener(fn: (id: string, scopes: readonly DeviceScope[]) => void): () => void {
  extraScopeChangeListeners.add(fn)
  return () => extraScopeChangeListeners.delete(fn)
}

/**
 * Grant or remove pull request writes for one device. Called from the
 * desktop's admin channel only. A device that is offline takes the grant at
 * its next connect, since scopes are read on every auth.
 */
export function setPrWriteScope(id: string, allowed: boolean, nowMs: number = Date.now()): boolean {
  const sessions = listSessions()
  const target = sessions.find((s) => s.id === id)
  if (!target || isRevoked(target)) return false
  const without = deviceSessionScopes(Array.isArray(target.scopes) ? target.scopes : []).filter((s) => s !== 'pr-write')
  const scopes: DeviceScope[] = allowed ? [...without, 'pr-write'] : without
  saveSessions(
    sessions.map((s) => (s.id === id ? { ...s, scopes, ...(allowed ? { prWriteGrantedAt: nowMs } : {}) } : s)),
  )
  log.info(`${allowed ? 'granted' : 'removed'} pull request writes for device ${target.label}`)
  onScopesChanged?.(id, scopes)
  for (const fn of extraScopeChangeListeners) fn(id, scopes)
  return true
}

/** Stamp a device's last pull request write, for the Devices tab. */
export function recordPrWrite(id: string, nowMs: number = Date.now()): void {
  const sessions = listSessions()
  if (!sessions.some((s) => s.id === id)) return
  saveSessions(sessions.map((s) => (s.id === id ? { ...s, lastPrWriteAt: nowMs } : s)))
}

/**
 * Notified when a session is revoked, so live sockets for it can be closed.
 * Set by whoever owns the listener; a tombstone alone is not revocation.
 */
let onRevoked: ((id: string) => void) | null = null
const extraRevocationListeners = new Set<(id: string) => void>()

export function setRevocationListener(fn: ((id: string) => void) | null): void {
  onRevoked = fn
}

export function addRevocationListener(fn: (id: string) => void): () => void {
  extraRevocationListeners.add(fn)
  return () => extraRevocationListeners.delete(fn)
}

/** Tombstoned: the store keeps when a device was revoked, the list hides it. */
export function revokeSession(id: string, nowMs: number = Date.now()): boolean {
  const sessions = listSessions()
  const target = sessions.find((s) => s.id === id)
  if (!target || isRevoked(target)) return false
  saveSessions(sessions.map((s) => (s.id === id ? { ...s, revokedAt: nowMs } : s)))
  log.info(`revoked device session ${target.label}`)
  try {
    unregisterSessionDevices(id)
  } finally {
    onRevoked?.(id)
    for (const fn of extraRevocationListeners) fn(id)
  }
  return true
}

/**
 * The one pair-back a mutual laptop pairing allows: true once, inside the
 * window, for the session that pairing made. Cleared whether or not the
 * caller succeeds afterwards, so a retry needs a fresh pairing.
 */
export function consumePairBackGrant(id: string, nowMs: number = Date.now()): boolean {
  const sessions = listSessions()
  const target = sessions.find((s) => s.id === id)
  if (!target || isRevoked(target) || target.pairBackUntil === undefined) return false
  const { pairBackUntil, ...rest } = target
  saveSessions(sessions.map((s) => (s.id === id ? rest : s)))
  return pairBackUntil >= nowMs
}

/**
 * A session this machine mints for a laptop it joined with "Pair both ways":
 * no pairing code, because the joining laptop already proved it holds this
 * machine's admin (it ran the join from its own Settings). Laptop scopes only.
 */
export function mintPeerSession(
  label: string,
  scopes: readonly DeviceScope[],
  identity: DeviceIdentity | undefined,
  nowMs: number = Date.now(),
  options: { replaceExisting?: boolean } = {},
): { token: string; id: string; scopes: DeviceScope[] } {
  const token = randomBytes(24).toString('base64url')
  const granted = laptopPairingScopes(scopes)
  const session: DeviceSession = {
    id: randomUUID(),
    tokenHash: hashToken(token),
    label: label.trim().slice(0, DEVICE_NAME_MAX) || 'laptop',
    scopes: granted,
    createdAt: nowMs,
    lastSeenAt: nowMs,
    ...(identity ? { identity, pairedInstallId: identity.installId } : {}),
  }
  const existing = listSessions()
  saveSessions([...existing, session])
  log.info(`minted a paired laptop session (${session.label}) with scopes ${granted.join(',')}`)
  if (identity && options.replaceExisting !== false)
    revokeOtherSessionsForInstall(identity.installId, session.id, nowMs)
  return { token, id: session.id, scopes: granted }
}

/**
 * Revoke every other live session of one install. A pairing that hands over a
 * new session keeps the earlier one until the pairing has finished, so a
 * failed re-pair leaves the working one in place.
 */
export function revokeOtherSessionsForInstall(installId: string, keepId: string, nowMs: number = Date.now()): number {
  let count = 0
  for (const session of listSessions()) {
    if (session.id === keepId || isRevoked(session)) continue
    if ((session.pairedInstallId ?? session.identity?.installId) !== installId) continue
    if (revokeSession(session.id, nowMs)) count++
  }
  return count
}

/**
 * Let a paired laptop hand over a session once more, until `untilMs`: this
 * side asks to finish a pairing that was left one way, and the other laptop
 * confirms it there. The grant is the same one a mutual card stamps.
 */
export function grantPairBack(id: string, untilMs: number): boolean {
  const sessions = listSessions()
  const target = sessions.find((s) => s.id === id)
  if (!target || isRevoked(target) || !target.pairedInstallId) return false
  saveSessions(sessions.map((s) => (s.id === id ? { ...s, pairBackUntil: untilMs } : s)))
  return true
}

let laptopSeenListener: ((installId: string) => void) | null = null

/** Called when a paired laptop's session authenticates, so this side can notice a pairing left one way. */
export function setLaptopSessionSeenListener(fn: ((installId: string) => void) | null): void {
  laptopSeenListener = fn
}

/** Revoke every live session of one install: unpairing a laptop drops its sockets at once. */
export function revokeSessionsForInstall(installId: string, nowMs: number = Date.now()): number {
  let count = 0
  for (const session of listSessions()) {
    const owner = session.pairedInstallId ?? session.identity?.installId
    if (owner !== installId || isRevoked(session)) continue
    if (revokeSession(session.id, nowMs)) count++
  }
  return count
}
