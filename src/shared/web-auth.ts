/**
 * Shared contract for the Switchboard web client's browser-to-machine auth:
 * Origin allowlist, challenge signing payload, RFC 7638 JWK thumbprint input,
 * ticket payload shape, and per-machine browser approval types.
 *
 * Pure module: zero Electron, React, or Node-only imports so desktop main,
 * headless server, Cloud Run broker, and browser app all share one contract.
 */
import type { DeviceIdentity } from './device-identity'

/** Advertised in `ready.capabilities` while `labs.web_client` is on. */
export const WEB_CLIENT_CAPABILITY = 'web_client_v1'

/** Default production broker & static web app origin (same origin, broker under /api). */
export const DEFAULT_WEB_BROKER_ORIGIN = 'https://web.switchboard.tn07.dev'

/** Default HTTP Origin allowlist on the browser-facing WsHost listener. */
export const DEFAULT_WEB_ALLOWED_ORIGINS: readonly string[] = [DEFAULT_WEB_BROKER_ORIGIN]

/** Default loopback port for the dedicated browser-facing WsHost listener (behind tailscale serve). */
export const DEFAULT_WEB_ENDPOINT_PORT = 8769

/** Maximum accepted ticket lifetime (broker mints 60s; machine caps at 120s). */
export const WEB_TICKET_MAX_TTL_SEC = 120

/** Nominal ticket TTL minted by the broker. */
export const WEB_TICKET_TTL_SEC = 60

/** Non-renewable browser session lifetime on a machine (1 hour); browser re-auths in place before expiry. */
export const WEB_SESSION_TTL_MS = 60 * 60_000

/** How long a pending browser approval card stays open before expiring. */
export const BROWSER_APPROVAL_TTL_MS = 10 * 60_000

/** WebSocket close code when a valid ticket belongs to a browser key not yet approved on this machine. */
export const BROWSER_APPROVAL_REQUIRED_CLOSE = 4004

/** WebSocket close code when a browser key was explicitly revoked on this machine.
 *  Distinct from 4001 (transient auth errors like uncached JWKS or expired 1h session)
 *  and 4003 (TLS certificate pin mismatch) so the web app wipes local keys/cache ONLY on 4005. */
export const BROWSER_REVOKED_CLOSE = 4005

export interface EcPublicKeyJwk {
  kty: 'EC'
  crv: 'P-256'
  x: string
  y: string
  kid?: string
  alg?: string
  use?: string
}

export interface WebTicketPayload {
  sub: string
  machineId: string
  browserKeyId: string
  jti: string
  iat: number
  exp: number
  scopes: string[]
}

export interface PendingBrowserApprovalNotice {
  browserKeyId: string
  fingerprint: string
  expiresAt: number
}

export interface PendingBrowserApproval extends PendingBrowserApprovalNotice {
  label: string
  device?: DeviceIdentity
  address?: string
  requestedAt: number
}

export interface WebAccessRoute {
  url: string
  kind: 'tailscale-https'
}

export interface WebAccessStatus {
  flagOn: boolean
  enabled: boolean
  listening: boolean
  port: number | null
  reason: string | null
  brokerOrigin: string
  enrolled: boolean
  machineId: string
  machineLabel: string
  requireBrowserApproval: boolean
  tailscaleHttpsUrl: string | null
  allowedOrigins: string[]
  pendingApprovals: PendingBrowserApproval[]
  lastHeartbeatAt: number | null
}

export interface TailscaleHttpsStatus {
  installed: boolean
  running: boolean
  dnsName: string | null
  httpsUrl: string | null
  serveConfigured: boolean
  error: string | null
}

export interface WebEnrollStartResult {
  code: string
  fingerprint: string
  expiresAt: number
  brokerOrigin: string
}

/** Strict origin equality check against a normalized allowlist. Rejects missing or `"null"` origins. */
export function isOriginAllowed(origin: string | undefined, allowedOrigins: readonly string[]): boolean {
  if (!origin || origin === 'null') return false
  let parsed: URL
  try {
    parsed = new URL(origin)
  } catch {
    return false
  }
  const normalized = parsed.origin
  return allowedOrigins.some((allowed) => {
    try {
      return new URL(allowed).origin === normalized
    } catch {
      return false
    }
  })
}

/** Validate a P-256 EC public JWK shape (never accepts private key fields). */
export function parseEcPublicKeyJwk(raw: unknown): EcPublicKeyJwk | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const value = raw as Record<string, unknown>
  if (value.kty !== 'EC' || value.crv !== 'P-256') return null
  if (typeof value.x !== 'string' || typeof value.y !== 'string') return null
  if (value.x.length < 20 || value.x.length > 128 || value.y.length < 20 || value.y.length > 128) return null
  if ('d' in value && value.d !== undefined) return null
  const jwk: EcPublicKeyJwk = { kty: 'EC', crv: 'P-256', x: value.x, y: value.y }
  if (typeof value.kid === 'string' && value.kid.length <= 128) jwk.kid = value.kid
  if (typeof value.alg === 'string' && value.alg.length <= 32) jwk.alg = value.alg
  if (typeof value.use === 'string' && value.use.length <= 16) jwk.use = value.use
  return jwk
}

/**
 * RFC 7638 canonical JSON string for EC JWK SHA-256 thumbprint calculation.
 * Members are lexicographically ordered: crv, kty, x, y.
 */
export function jwkThumbprintInput(jwk: Pick<EcPublicKeyJwk, 'crv' | 'kty' | 'x' | 'y'>): string {
  return JSON.stringify({ crv: jwk.crv, kty: jwk.kty, x: jwk.x, y: jwk.y })
}

/** Human-readable short fingerprint from a base64url JWK thumbprint (16 chars grouped in 4s). */
export function formatBrowserKeyFingerprint(browserKeyId: string): string {
  const clean = browserKeyId
    .replace(/[^A-Za-z0-9]/g, '')
    .toUpperCase()
    .slice(0, 16)
  return clean.match(/.{1,4}/g)?.join('-') ?? clean
}

/**
 * Normalize a machine endpoint URL (`wss://host.ts.net/?auth=frame` or `https://host.ts.net`)
 * to its canonical origin (`https://host.ts.net`, or `http://127.0.0.1:port` in local tests)
 * for endpoint-bound challenge signing.
 */
export function normalizeEndpointOrigin(rawUrl: string): string | null {
  try {
    const parsed = new URL(rawUrl.trim())
    if (parsed.protocol === 'wss:') parsed.protocol = 'https:'
    else if (parsed.protocol === 'ws:') parsed.protocol = 'http:'
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return null
    return parsed.origin.toLowerCase()
  } catch {
    return null
  }
}

/** Domain-separated payload signed by the browser's WebCrypto ECDSA P-256 private key.
 *  Includes the normalized endpoint origin the browser actually dialled so a compromised
 *  broker cannot point the browser at a relay URL and forward its signature to the machine. */
export function challengeSigningPayload(
  challenge: string,
  machineId: string,
  jti: string,
  endpointOrigin: string,
): string {
  const normalized = normalizeEndpointOrigin(endpointOrigin)
  if (!normalized) throw new Error('Invalid endpoint origin for challenge signing')
  return `sb-web-auth-v1\n${challenge}\n${machineId}\n${jti}\n${normalized}`
}

/** Domain-separated payload signed by a machine's ECDSA P-256 key when heartbeating to the broker. */
export function machineHeartbeatSigningPayload(
  installId: string,
  ts: number,
  routes: readonly WebAccessRoute[],
): string {
  const routeList = routes.map((r) => `${r.kind}:${r.url}`).join(',')
  return `sb-machine-heartbeat-v1\n${installId}\n${ts}\n${routeList}`
}

/** Domain-separated payload signed by a machine when starting enrollment with the broker. */
export function machineEnrollSigningPayload(installId: string, ts: number, publicKeySpki: string): string {
  return `sb-machine-enroll-v1\n${installId}\n${ts}\n${publicKeySpki}`
}

/** v1 reachability rule: Tailscale HTTPS (*.ts.net over https) only. */
export function isAllowedTailscaleHttpsRoute(url: string): boolean {
  try {
    const parsed = new URL(url)
    if (parsed.protocol !== 'https:') return false
    if (!parsed.hostname.endsWith('.ts.net')) return false
    if (parsed.username || parsed.password || parsed.search || parsed.hash) return false
    return true
  } catch {
    return false
  }
}
