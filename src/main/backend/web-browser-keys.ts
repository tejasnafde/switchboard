/**
 * Per-machine browser key approval and device session store for web clients.
 *
 * Approved browser keys are stored as `DeviceSession` rows in `deviceSessions`
 * (`browserKeyId`, `identity.platform === 'web'`, baseline `WEB_SCOPES = ['chat']`),
 * so Settings > Devices lists, renames, grants `pr-write` to, and revokes browsers
 * using the exact same UI and live-socket propagation as paired phones.
 *
 * `requireBrowserApproval` defaults to `true`: an unseen browser key cannot connect
 * until the owner approves its fingerprint on this machine.
 */
import { randomBytes, randomUUID } from 'node:crypto'
import {
  PR_WRITE_INACTIVE_MS,
  WEB_SCOPES,
  deviceSessionScopes,
  isRevoked,
  type DeviceScope,
  type DeviceSession,
} from '@shared/device-auth'
import type { DeviceIdentity } from '@shared/device-identity'
import { BROWSER_APPROVAL_TTL_MS, formatBrowserKeyFingerprint, type PendingBrowserApproval } from '@shared/web-auth'
import { getSetting, setSetting } from '../db/database'
import { hashToken, normalizeAddress } from './device-sessions'
import { createMainLogger } from '../logger'

const log = createMainLogger('backend:web-browser-keys')

const SESSIONS_KEY = 'deviceSessions'
export const WEB_REQUIRE_APPROVAL_SETTING = 'webBroker.requireApproval'

export interface WebBrowserKeyStoreDeps {
  getSetting(key: string): string | null
  setSetting(key: string, value: string): void
  now?(): number
  onPendingChanged?: (pending: PendingBrowserApproval[]) => void
  onSessionRevoked?: (sessionId: string) => void
}

export type BrowserAuthorizationResult =
  | { status: 'approved'; sessionId: string; scopes: DeviceScope[] }
  | { status: 'pending'; pending: PendingBrowserApproval }
  | { status: 'revoked'; error: string }
  | { status: 'rejected'; error: string }

export interface WebBrowserKeyStore {
  requireApproval(): boolean
  setRequireApproval(required: boolean): void
  listPendingApprovals(): PendingBrowserApproval[]
  authorizeBrowserKey(input: {
    browserKeyId: string
    device?: DeviceIdentity
    address?: string
  }): BrowserAuthorizationResult
  approveBrowserKey(browserKeyId: string): DeviceSession | null
  denyBrowserKey(browserKeyId: string): boolean
  revokeBrowserKey(browserKeyId: string): boolean
}

function effectiveBrowserScopes(session: DeviceSession, nowMs: number): DeviceScope[] {
  // Never grant `admin`, `terminal`, or `hub` to a web browser session.
  const base = deviceSessionScopes(Array.isArray(session.scopes) ? session.scopes : []).filter(
    (s) => s === 'chat' || s === 'pr-write',
  )
  const since = Math.max(session.lastSeenAt, session.prWriteGrantedAt ?? 0)
  if (!base.includes('pr-write') || nowMs - since < PR_WRITE_INACTIVE_MS) {
    return base.includes('chat') ? base : ['chat', ...base]
  }
  return ['chat']
}

function browserLabel(device?: DeviceIdentity): string {
  return device?.name?.trim() || 'Unnamed browser'
}

export function createWebBrowserKeyStore(deps: WebBrowserKeyStoreDeps): WebBrowserKeyStore {
  const now = deps.now ?? Date.now
  const pendingMap = new Map<string, PendingBrowserApproval>()

  const readSessions = (): DeviceSession[] => {
    const raw = deps.getSetting(SESSIONS_KEY)
    if (!raw) return []
    try {
      const parsed: unknown = JSON.parse(raw)
      return Array.isArray(parsed) ? (parsed as DeviceSession[]) : []
    } catch (err) {
      log.warn('device session store unreadable while checking browser keys', err)
      return []
    }
  }

  const writeSessions = (sessions: DeviceSession[]): void => {
    deps.setSetting(SESSIONS_KEY, JSON.stringify(sessions))
  }

  const prunePending = (nowMs: number): void => {
    let changed = false
    for (const [key, item] of pendingMap) {
      if (item.expiresAt <= nowMs) {
        pendingMap.delete(key)
        changed = true
      }
    }
    if (changed) deps.onPendingChanged?.([...pendingMap.values()])
  }

  /** A key that got in another way: approving its old card would add a second session. */
  const dropPending = (browserKeyId: string): void => {
    if (pendingMap.delete(browserKeyId)) deps.onPendingChanged?.([...pendingMap.values()])
  }

  const requireApproval = (): boolean => deps.getSetting(WEB_REQUIRE_APPROVAL_SETTING) !== 'false'

  const createApprovedSession = (
    browserKeyId: string,
    device: DeviceIdentity | undefined,
    address: string | undefined,
    nowMs: number,
  ): DeviceSession => {
    const normalizedIdentity: DeviceIdentity | undefined = device ? { ...device, platform: 'web' } : undefined
    const session: DeviceSession = {
      id: randomUUID(),
      // Browser sessions authenticate by ECDSA challenge + broker ticket, never by static token.
      // Store a random unguessable hash so legacy session-token auth can never match this row.
      tokenHash: hashToken(`web-browser:${randomBytes(32).toString('hex')}`),
      label: browserLabel(device),
      scopes: [...WEB_SCOPES],
      createdAt: nowMs,
      lastSeenAt: nowMs,
      browserKeyId,
      ...(normalizedIdentity ? { identity: normalizedIdentity } : {}),
      ...(address ? { lastAddress: normalizeAddress(address) } : {}),
    }
    const existing = readSessions()
    writeSessions([...existing, session])
    log.info(`approved web browser key ${formatBrowserKeyFingerprint(browserKeyId)} (${session.label})`)
    return session
  }

  return {
    requireApproval,

    setRequireApproval(required: boolean): void {
      deps.setSetting(WEB_REQUIRE_APPROVAL_SETTING, String(required))
    },

    listPendingApprovals(): PendingBrowserApproval[] {
      prunePending(now())
      return [...pendingMap.values()].sort((a, b) => b.requestedAt - a.requestedAt)
    },

    authorizeBrowserKey(input): BrowserAuthorizationResult {
      const nowMs = now()
      prunePending(nowMs)
      const sessions = readSessions()
      const matches = sessions.filter((s) => s.browserKeyId === input.browserKeyId)
      const active = matches.find((s) => !isRevoked(s))

      if (active) {
        const scopes = effectiveBrowserScopes(active, nowMs)
        const normalizedAddr = normalizeAddress(input.address)
        const updated: DeviceSession = {
          ...active,
          lastSeenAt: nowMs,
          scopes,
          ...(input.device ? { identity: { ...input.device, platform: 'web' } } : {}),
          ...(normalizedAddr ? { lastAddress: normalizedAddr } : {}),
        }
        writeSessions(sessions.map((s) => (s.id === active.id ? updated : s)))
        dropPending(input.browserKeyId)
        return { status: 'approved', sessionId: updated.id, scopes }
      }

      // If this exact browser key was explicitly revoked before, refuse with
      // explicit `revoked` status (close code 4005) even when requireBrowserApproval
      // is turned off so revocation always sticks and wipes only revoked browsers.
      if (matches.some((s) => isRevoked(s))) {
        return { status: 'revoked', error: 'this browser was revoked on this machine' }
      }

      if (!requireApproval()) {
        const created = createApprovedSession(input.browserKeyId, input.device, input.address, nowMs)
        dropPending(input.browserKeyId)
        return { status: 'approved', sessionId: created.id, scopes: created.scopes }
      }

      const pending: PendingBrowserApproval = {
        browserKeyId: input.browserKeyId,
        fingerprint: formatBrowserKeyFingerprint(input.browserKeyId),
        label: browserLabel(input.device),
        ...(input.device ? { device: { ...input.device, platform: 'web' } } : {}),
        ...(input.address ? { address: normalizeAddress(input.address) } : {}),
        requestedAt: nowMs,
        expiresAt: nowMs + BROWSER_APPROVAL_TTL_MS,
      }
      pendingMap.set(input.browserKeyId, pending)
      deps.onPendingChanged?.([...pendingMap.values()])
      log.info(`queued browser key ${pending.fingerprint} for per-machine approval`)
      return { status: 'pending', pending }
    },

    approveBrowserKey(browserKeyId: string): DeviceSession | null {
      const nowMs = now()
      prunePending(nowMs)
      const pending = pendingMap.get(browserKeyId)
      if (!pending) return null
      pendingMap.delete(browserKeyId)
      const session = createApprovedSession(browserKeyId, pending.device, pending.address, nowMs)
      deps.onPendingChanged?.([...pendingMap.values()])
      return session
    },

    denyBrowserKey(browserKeyId: string): boolean {
      const removed = pendingMap.delete(browserKeyId)
      if (removed) {
        deps.onPendingChanged?.([...pendingMap.values()])
        log.info(`denied pending browser key ${formatBrowserKeyFingerprint(browserKeyId)}`)
      }
      return removed
    },

    revokeBrowserKey(browserKeyId: string): boolean {
      const nowMs = now()
      const sessions = readSessions()
      const target = sessions.find((s) => s.browserKeyId === browserKeyId && !isRevoked(s))
      if (!target) return false
      writeSessions(sessions.map((s) => (s.id === target.id ? { ...s, revokedAt: nowMs } : s)))
      deps.onSessionRevoked?.(target.id)
      log.info(`revoked web browser key ${formatBrowserKeyFingerprint(browserKeyId)}`)
      return true
    },
  }
}

export function createDefaultWebBrowserKeyStore(
  onPendingChanged?: (pending: PendingBrowserApproval[]) => void,
): WebBrowserKeyStore {
  return createWebBrowserKeyStore({
    getSetting,
    setSetting,
    onPendingChanged,
  })
}
