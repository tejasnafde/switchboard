/**
 * Phones reaching a remote machine directly.
 *
 * A machine the desktop set up over SSH serves its backend on loopback behind
 * the tunnel, so a phone cannot reach it. Its phone listener binds the
 * machine's Tailscale address (and optionally one more chosen interface) with
 * the install's pinned TLS certificate, and only TLS: a phone is never served
 * plain ws:// off loopback. It is off until the desktop turns it on, and the
 * setting lives on the remote machine, in its own settings table.
 *
 * Pure rules only; the listener is `main/backend/remote-phone-endpoint.ts`.
 */
import { withCertPin } from './transport-security'

/** Settings row on the remote machine. In the admin-only `mobilePairing.` family. */
export const REMOTE_PHONE_SETTING = 'mobilePairing.remote'

/** Not 8765 (the backend), 8766 (the IAP TCP listener) or 8767 (the workbench bridge). */
export const DEFAULT_REMOTE_PHONE_PORT = 8768

/** QR parameter naming the machine, so a phone labels it without typing. */
export const PAIR_NAME_PARAM = 'name'

export const PAIR_NAME_MAX = 64

export interface RemotePhoneConfig {
  enabled: boolean
  /** One more interface to listen on besides Tailscale, by name. */
  iface: string | null
  port: number
}

export const DEFAULT_REMOTE_PHONE_CONFIG: RemotePhoneConfig = {
  enabled: false,
  iface: null,
  port: DEFAULT_REMOTE_PHONE_PORT,
}

export type PhoneRouteKind = 'tailscale' | 'lan'

/** An address a phone could dial on this machine. */
export interface PhoneInterface {
  iface: string
  address: string
  kind: PhoneRouteKind
}

export interface RemotePhoneStatus {
  config: RemotePhoneConfig
  /** Interfaces this machine has, to offer as the extra one. */
  available: PhoneInterface[]
  /** Addresses the listener is bound to now. Empty while off. */
  listening: PhoneInterface[]
  /** sha256 of the TLS certificate, or null when there is none (then nothing listens). */
  fingerprint: string | null
  /** Why nothing listens, when enabled. */
  reason: string | null
}

export interface RemotePhonePairing {
  /** The QR payload: the same shape a desktop's QR has, plus `name`. */
  url: string
  code: string
  expiresAt: number
  address: string
  fingerprint: string
  label: string
}

function isPort(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value > 1024 && value < 65536
}

/** A stored row read back; anything unreadable is the off default. */
export function parseRemotePhoneConfig(raw: string | null): RemotePhoneConfig {
  if (!raw) return DEFAULT_REMOTE_PHONE_CONFIG
  try {
    const checked = checkRemotePhoneConfig(JSON.parse(raw))
    return typeof checked === 'string' ? DEFAULT_REMOTE_PHONE_CONFIG : checked
  } catch {
    return DEFAULT_REMOTE_PHONE_CONFIG
  }
}

/** A config from the desktop, or the reason it is refused. */
export function checkRemotePhoneConfig(input: unknown): RemotePhoneConfig | string {
  if (typeof input !== 'object' || input === null) return 'not a config'
  const { enabled, iface, port } = input as Record<string, unknown>
  if (typeof enabled !== 'boolean') return 'enabled must be true or false'
  if (iface !== null && iface !== undefined && (typeof iface !== 'string' || !/^[\w.:@-]{1,32}$/.test(iface)))
    return 'not an interface name'
  const resolvedPort = port ?? DEFAULT_REMOTE_PHONE_PORT
  if (!isPort(resolvedPort)) return 'port must be between 1025 and 65535'
  return { enabled, iface: typeof iface === 'string' ? iface : null, port: resolvedPort }
}

/** Tailscale hands out IPv4 addresses from the CGNAT range 100.64.0.0/10. */
export function isTailscaleAddress(address: string): boolean {
  const parts = address.split('.').map(Number)
  if (parts.length !== 4 || parts.some((p) => !Number.isInteger(p) || p < 0 || p > 255)) return false
  return parts[0] === 100 && parts[1] >= 64 && parts[1] <= 127
}

interface InterfaceAddress {
  address: string
  family: string | number
  internal: boolean
}

/** IPv4, not loopback, not link-local: what a phone could dial. */
export function listPhoneInterfaces(
  interfaces: Record<string, readonly InterfaceAddress[] | undefined>,
): PhoneInterface[] {
  const out: PhoneInterface[] = []
  for (const [iface, addrs] of Object.entries(interfaces)) {
    for (const addr of addrs ?? []) {
      const ipv4 = addr.family === 'IPv4' || addr.family === 4
      if (!ipv4 || addr.internal || addr.address.startsWith('169.254.')) continue
      out.push({ iface, address: addr.address, kind: isTailscaleAddress(addr.address) ? 'tailscale' : 'lan' })
    }
  }
  return out
}

/**
 * Where the listener binds: the first Tailscale address, then the first
 * address of the chosen interface. Never a wildcard and never loopback.
 */
export function phoneBindAddresses(available: readonly PhoneInterface[], config: RemotePhoneConfig): PhoneInterface[] {
  if (!config.enabled) return []
  const out: PhoneInterface[] = []
  const tailscale = available.find((a) => a.kind === 'tailscale')
  if (tailscale) out.push(tailscale)
  const extra = config.iface ? available.find((a) => a.iface === config.iface) : undefined
  if (extra && !out.some((a) => a.address === extra.address)) out.push(extra)
  return out
}

/** Printable, single line, bounded; empty when nothing printable is left. */
export function cleanPairName(value: string): string {
  return value
    .replace(/[\p{Cc}\p{Cf}]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, PAIR_NAME_MAX)
}

export function pairNameLabel(raw: string, fallback: string): string {
  return cleanPairName(raw) || cleanPairName(fallback) || 'Remote machine'
}

/**
 * The QR payload. Like the desktop's: `ws://` with the pin, so a phone that
 * knows `fp` dials wss:// on the same port. A remote phone listener serves
 * TLS only, so a QR without a fingerprint is never made.
 */
export function remotePhonePairingUrl(opts: {
  address: string
  port: number
  code: string
  fingerprint: string
  label: string
}): string {
  const name = encodeURIComponent(opts.label)
  return withCertPin(`ws://${opts.address}:${opts.port}?pair=${opts.code}&${PAIR_NAME_PARAM}=${name}`, opts.fingerprint)
}
