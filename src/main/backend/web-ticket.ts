/**
 * Local verification of short-lived, key-bound broker tickets and browser
 * WebCrypto P-256 challenge signatures.
 *
 * Security invariants:
 * - Only ES256 (ECDSA P-256 + SHA-256) tickets signed by a pinned broker JWKS key are accepted.
 * - Ticket TTL must be <= WEB_TICKET_MAX_TTL_SEC (120 s) and unexpired.
 * - Every `jti` is single-use via a bounded, TTL-evicted replay cache.
 * - Ticket `scopes` may only contain `chat`; `admin`, `terminal`, `hub`, or `pr-write`
 *   in ticket claims are rejected unconditionally.
 * - `browserKeyId` must equal the RFC 7638 SHA-256 thumbprint of `browserPublicKeyJwk`,
 *   and `challengeSig` must verify over `challengeSigningPayload(challenge, machineId, jti)`.
 */
import { createHash, createPublicKey, sign as cryptoSign, verify as cryptoVerify, type KeyObject } from 'node:crypto'
import { WEB_SCOPES, type DeviceScope } from '@shared/device-auth'
import {
  WEB_TICKET_MAX_TTL_SEC,
  challengeSigningPayload,
  jwkThumbprintInput,
  normalizeEndpointOrigin,
  parseEcPublicKeyJwk,
  type EcPublicKeyJwk,
  type WebTicketPayload,
} from '@shared/web-auth'

const CLOCK_SKEW_SEC = 30
const MAX_REPLAY_ENTRIES = 10_000

/** RFC 7638 SHA-256 JWK thumbprint (base64url) for an EC P-256 public key. */
export function computeJwkThumbprint(jwk: Pick<EcPublicKeyJwk, 'crv' | 'kty' | 'x' | 'y'>): string {
  return createHash('sha256').update(jwkThumbprintInput(jwk), 'utf8').digest('base64url')
}

/** Bounded single-use JTI replay cache with expiration eviction. */
export class JtiReplayCache {
  private readonly seen = new Map<string, number>()

  /** Records `jti` until `expiresAtMs`. Returns false if already seen (replay). */
  consume(jti: string, expiresAtMs: number, nowMs = Date.now()): boolean {
    this.prune(nowMs)
    const existing = this.seen.get(jti)
    if (existing !== undefined && existing > nowMs) return false
    if (this.seen.size >= MAX_REPLAY_ENTRIES) {
      const oldest = this.seen.keys().next().value
      if (oldest !== undefined) this.seen.delete(oldest)
    }
    this.seen.set(jti, expiresAtMs)
    return true
  }

  private prune(nowMs: number): void {
    for (const [key, exp] of this.seen) {
      if (exp <= nowMs) this.seen.delete(key)
    }
  }
}

export interface VerifyWebTicketInput {
  ticket: string
  browserPublicKeyJwk: EcPublicKeyJwk
  challenge: string
  challengeSig: string
  expectedMachineId: string
  /** Normalized Tailscale HTTPS origin of this machine; prevents broker MitM relay attacks. */
  expectedEndpointOrigin: string
  brokerKeys: readonly EcPublicKeyJwk[]
  replayCache: JtiReplayCache
  nowMs?: number
}

export type VerifyWebTicketResult =
  | {
      ok: true
      sub: string
      machineId: string
      browserKeyId: string
      jti: string
      scopes: DeviceScope[]
    }
  | { ok: false; error: string }

function decodeBase64UrlJson(segment: string): Record<string, unknown> | null {
  try {
    const text = Buffer.from(segment, 'base64url').toString('utf8')
    const parsed: unknown = JSON.parse(text)
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null
    return parsed as Record<string, unknown>
  } catch {
    return null
  }
}

function parseTicketPayload(raw: Record<string, unknown>): WebTicketPayload | null {
  if (
    typeof raw.sub !== 'string' ||
    !raw.sub ||
    typeof raw.machineId !== 'string' ||
    !raw.machineId ||
    typeof raw.browserKeyId !== 'string' ||
    !raw.browserKeyId ||
    typeof raw.jti !== 'string' ||
    !raw.jti ||
    typeof raw.iat !== 'number' ||
    typeof raw.exp !== 'number' ||
    !Array.isArray(raw.scopes) ||
    raw.scopes.some((s) => typeof s !== 'string')
  ) {
    return null
  }
  return {
    sub: raw.sub,
    machineId: raw.machineId,
    browserKeyId: raw.browserKeyId,
    jti: raw.jti,
    iat: raw.iat,
    exp: raw.exp,
    scopes: raw.scopes as string[],
  }
}

function ecJwkToKeyObject(jwk: EcPublicKeyJwk): KeyObject | null {
  try {
    return createPublicKey({
      key: { kty: 'EC', crv: 'P-256', x: jwk.x, y: jwk.y },
      format: 'jwk',
    })
  } catch {
    return null
  }
}

function verifyEs256Signature(key: KeyObject, signingInput: string, sigB64Url: string): boolean {
  const sig = Buffer.from(sigB64Url, 'base64url')
  if (sig.length !== 64) return false
  try {
    return cryptoVerify('sha256', Buffer.from(signingInput, 'utf8'), { key, dsaEncoding: 'ieee-p1363' }, sig)
  } catch {
    return false
  }
}

/** Verify a broker-minted ES256 ticket and the browser's P-256 challenge signature. */
export function verifyWebTicket(input: VerifyWebTicketInput): VerifyWebTicketResult {
  const nowMs = input.nowMs ?? Date.now()
  const nowSec = Math.floor(nowMs / 1000)

  const parts = input.ticket.split('.')
  if (parts.length !== 3) return { ok: false, error: 'malformed web ticket' }
  const [headerSeg, payloadSeg, sigSeg] = parts
  const header = decodeBase64UrlJson(headerSeg)
  if (!header || header.alg !== 'ES256') return { ok: false, error: 'unsupported ticket algorithm' }
  const kid = typeof header.kid === 'string' ? header.kid : undefined

  const rawPayload = decodeBase64UrlJson(payloadSeg)
  if (!rawPayload) return { ok: false, error: 'unparseable ticket payload' }
  const payload = parseTicketPayload(rawPayload)
  if (!payload) return { ok: false, error: 'incomplete ticket claims' }

  if (payload.machineId !== input.expectedMachineId) {
    return { ok: false, error: 'ticket machine mismatch' }
  }
  if (payload.exp <= nowSec) {
    return { ok: false, error: 'ticket expired' }
  }
  if (payload.iat > nowSec + CLOCK_SKEW_SEC) {
    return { ok: false, error: 'ticket issued in the future' }
  }
  if (payload.exp - payload.iat <= 0 || payload.exp - payload.iat > WEB_TICKET_MAX_TTL_SEC) {
    return { ok: false, error: 'ticket lifetime exceeds maximum' }
  }

  // Broker tickets can ONLY request WEB_SCOPES (`['chat']`). Any elevated scope
  // claim is rejected unconditionally regardless of a valid broker signature.
  if (payload.scopes.length === 0 || payload.scopes.some((s) => !(WEB_SCOPES as readonly string[]).includes(s))) {
    return { ok: false, error: 'ticket requests disallowed scopes' }
  }

  const candidateKeys = kid ? input.brokerKeys.filter((k) => !k.kid || k.kid === kid) : input.brokerKeys
  if (candidateKeys.length === 0) {
    return { ok: false, error: 'no matching broker signing key' }
  }

  const signingInput = `${headerSeg}.${payloadSeg}`
  const brokerVerified = candidateKeys.some((jwk) => {
    const key = ecJwkToKeyObject(jwk)
    return key ? verifyEs256Signature(key, signingInput, sigSeg) : false
  })
  if (!brokerVerified) {
    return { ok: false, error: 'invalid broker ticket signature' }
  }

  const browserJwk = parseEcPublicKeyJwk(input.browserPublicKeyJwk)
  if (!browserJwk) return { ok: false, error: 'invalid browser public key' }
  const computedThumbprint = computeJwkThumbprint(browserJwk)
  if (computedThumbprint !== payload.browserKeyId) {
    return { ok: false, error: 'browser key does not match ticket binding' }
  }

  const browserKey = ecJwkToKeyObject(browserJwk)
  if (!browserKey) return { ok: false, error: 'unusable browser public key' }
  const expectedOrigin = normalizeEndpointOrigin(input.expectedEndpointOrigin)
  if (!expectedOrigin) return { ok: false, error: 'machine endpoint origin is not configured' }
  const challengeText = challengeSigningPayload(input.challenge, payload.machineId, payload.jti, expectedOrigin)
  if (!verifyEs256Signature(browserKey, challengeText, input.challengeSig)) {
    return { ok: false, error: 'invalid browser challenge signature' }
  }

  // Record jti only after all cryptographic checks succeed so unauthenticated
  // callers cannot pollute the replay cache.
  const replayExpiryMs = (payload.exp + CLOCK_SKEW_SEC) * 1000
  if (!input.replayCache.consume(payload.jti, replayExpiryMs, nowMs)) {
    return { ok: false, error: 'ticket jti already used (replay detected)' }
  }

  return {
    ok: true,
    sub: payload.sub,
    machineId: payload.machineId,
    browserKeyId: computedThumbprint,
    jti: payload.jti,
    scopes: [...WEB_SCOPES],
  }
}

/** Sign an ES256 web ticket (used by the broker and unit tests). */
export function signWebTicketForTest(payload: WebTicketPayload, privateKey: KeyObject, kid?: string): string {
  const header = Buffer.from(JSON.stringify({ alg: 'ES256', typ: 'JWT', ...(kid ? { kid } : {}) })).toString(
    'base64url',
  )
  const body = Buffer.from(JSON.stringify(payload)).toString('base64url')
  const signingInput = `${header}.${body}`
  const sig = cryptoSign('sha256', Buffer.from(signingInput, 'utf8'), {
    key: privateKey,
    dsaEncoding: 'ieee-p1363',
  }).toString('base64url')
  return `${signingInput}.${sig}`
}
