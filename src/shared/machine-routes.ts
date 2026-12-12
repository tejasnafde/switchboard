/**
 * Routes to one machine, and the laptop pairing payloads that carry them.
 *
 * A machine is reachable over several routes (LAN, Tailscale, a typed
 * address, SSH, IAP). Each machine is identified by its install id and its
 * leaf certificate fingerprint, so a second route to the same machine never
 * makes a second machine row. Direct routes are always `wss://` to the
 * machine's phone endpoint and pinned to that fingerprint; plain `ws://` off
 * loopback is never dialled.
 *
 * Pure: the connection supervisor, the pairing flow and the Settings dialogs
 * all read these rules.
 */

import type { DeviceScope } from './device-auth'
import type { Machine } from './machines'

/** Advertised in `ready` while `labs.multi_device_routes` is on. */
export const MACHINE_ROUTES_CAPABILITY = 'machine_routes_v1'

export type RouteKind = 'lan' | 'tailscale' | 'direct-wss' | 'ssh' | 'gcloud-iap'

export const ROUTE_KINDS: readonly RouteKind[] = ['lan', 'tailscale', 'direct-wss', 'ssh', 'gcloud-iap']

/** Kinds the supervisor dials itself, as pinned wss. SSH and IAP rows record
 *  the tunnel a machine already uses; the tunnel manager dials those. */
export const DIRECT_ROUTE_KINDS: readonly RouteKind[] = ['lan', 'tailscale', 'direct-wss']

export function isRouteKind(value: unknown): value is RouteKind {
  return ROUTE_KINDS.includes(value as RouteKind)
}

export interface MachineRoute {
  id: string
  machineId: string
  kind: RouteKind
  /** Lower dials first. */
  priority: number
  /** `wss://host:port` for a direct route; the ssh alias or host for a tunnel. */
  endpoint: string
  /** SHA-256 of the machine's leaf certificate, lowercase hex. Null for a tunnel. */
  tlsFingerprint: string | null
  lastOkAt: number | null
  cooldownUntil: number | null
}

/** A route as a machine announces it: no ids, no state. */
export interface AnnouncedRoute {
  kind: RouteKind
  url: string
}

/** Answer of `machines:describe-routes`. */
export interface PeerRoutesDescription {
  installId: string
  label: string
  alwaysOn: boolean
  tlsFingerprint: string
  routes: AnnouncedRoute[]
}

const PRIORITY: Record<RouteKind, number> = {
  lan: 10,
  tailscale: 20,
  'direct-wss': 30,
  ssh: 40,
  'gcloud-iap': 50,
}

export function defaultRoutePriority(kind: RouteKind): number {
  return PRIORITY[kind]
}

/** A route that failed is skipped this long, so a stale office LAN address is
 *  not dialled on every retry after leaving the office. */
export const ROUTE_COOLDOWN_MS = 5 * 60_000

/** How often a machine on a slower route checks whether a faster one is back. */
export const ROUTE_UPGRADE_INTERVAL_MS = 60_000

/** A probe after wake that gets no answer in this long counts as dead. */
export const ROUTE_PROBE_TIMEOUT_MS = 3_000

export function routeCooldownUntil(nowMs: number): number {
  return nowMs + ROUTE_COOLDOWN_MS
}

/** Direct routes the supervisor may dial now, fastest first. */
export function orderRoutes(routes: readonly MachineRoute[], nowMs: number): MachineRoute[] {
  return routes
    .filter((r) => DIRECT_ROUTE_KINDS.includes(r.kind))
    .filter((r) => r.cooldownUntil === null || r.cooldownUntil <= nowMs)
    .sort((a, b) => a.priority - b.priority || a.id.localeCompare(b.id))
}

function ipv4Parts(address: string): number[] | null {
  const parts = address.split('.')
  if (parts.length !== 4) return null
  const nums = parts.map((p) => (/^\d{1,3}$/.test(p) ? Number(p) : NaN))
  return nums.every((n) => n >= 0 && n <= 255) ? nums : null
}

/**
 * Which kind of route an interface address gives, or null when it is not one
 * to announce: loopback, link-local and public addresses are left out.
 */
export function classifyAddress(address: string): 'lan' | 'tailscale' | null {
  const v4 = ipv4Parts(address)
  if (v4) {
    const [a, b] = v4
    if (a === 100 && b >= 64 && b <= 127) return 'tailscale'
    if (a === 10) return 'lan'
    if (a === 192 && b === 168) return 'lan'
    if (a === 172 && b >= 16 && b <= 31) return 'lan'
    return null
  }
  const lower = address.toLowerCase()
  if (lower.startsWith('fd7a:115c:a1e0:')) return 'tailscale'
  return null
}

export interface InterfaceAddress {
  address: string
  family: string | number
  internal: boolean
}

function hostForUrl(address: string): string {
  return address.includes(':') ? `[${address}]` : address
}

/** This machine's announced routes, from `os.networkInterfaces()`. */
export function localRouteCandidates(
  interfaces: Record<string, readonly InterfaceAddress[] | undefined>,
  port: number,
): AnnouncedRoute[] {
  const out: AnnouncedRoute[] = []
  for (const addrs of Object.values(interfaces)) {
    for (const addr of addrs ?? []) {
      if (addr.internal) continue
      const kind = classifyAddress(addr.address)
      if (!kind) continue
      const url = `wss://${hostForUrl(addr.address)}:${port}`
      if (!out.some((r) => r.url === url)) out.push({ kind, url })
    }
  }
  return out.sort((a, b) => PRIORITY[a.kind] - PRIORITY[b.kind])
}

/** `wss://host:port` and nothing more: no credentials, path or query. */
export function isSecureRouteUrl(raw: string): boolean {
  let url: URL
  try {
    url = new URL(raw)
  } catch {
    return false
  }
  if (url.protocol !== 'wss:') return false
  if (url.username || url.password || url.search || url.hash) return false
  if (url.pathname !== '' && url.pathname !== '/') return false
  return url.hostname.length > 0 && url.port.length > 0
}

export const FINGERPRINT_PATTERN = /^[0-9a-f]{64}$/

// ── Pairing codes ──

/** No 0/O, 1/I/L: the code is read off one screen and typed on another. */
const SHORT_CODE_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789'
export const SHORT_CODE_LENGTH = 6

/** The typed code. Brute force is bounded by `PAIRING_MAX_FAILED_ATTEMPTS`
 *  and the five-minute expiry, not by its length. */
export function generateShortCode(random: (n: number) => Uint8Array = defaultRandom): string {
  const out: string[] = []
  // Rejection sampling keeps every character equally likely.
  const limit = 256 - (256 % SHORT_CODE_ALPHABET.length)
  while (out.length < SHORT_CODE_LENGTH) {
    for (const byte of random(SHORT_CODE_LENGTH * 2)) {
      if (byte >= limit) continue
      out.push(SHORT_CODE_ALPHABET[byte % SHORT_CODE_ALPHABET.length])
      if (out.length === SHORT_CODE_LENGTH) break
    }
  }
  return out.join('')
}

function defaultRandom(n: number): Uint8Array {
  const bytes = new Uint8Array(n)
  globalThis.crypto.getRandomValues(bytes)
  return bytes
}

export function normalizeShortCode(input: string): string {
  return input.replace(/[\s-]/g, '').toUpperCase()
}

export function isPairingShortCode(input: string): boolean {
  const code = normalizeShortCode(input)
  return code.length === SHORT_CODE_LENGTH && [...code].every((c) => SHORT_CODE_ALPHABET.includes(c))
}

/**
 * What a person compares on both screens before a typed code is sent: the
 * first 80 bits of the certificate fingerprint, in five groups. The joining
 * laptop shows the check of the machine it actually reached, so a machine in
 * the middle must present a certificate whose hash starts with the same 80
 * bits, which cannot be ground out in the five minutes a code lives (a 32-bit
 * check could be, in seconds).
 */
export const FINGERPRINT_CHECK_HEX = 20

export function fingerprintCheck(fingerprint: string): string {
  const head = fingerprint.slice(0, FINGERPRINT_CHECK_HEX).toUpperCase()
  return (head.match(/.{1,4}/g) ?? []).join('-')
}

// ── Pairing link (the QR and the copyable text) ──

const LINK_SCHEME = 'switchboard-pair:'

export interface LaptopPairingLink {
  urls: string[]
  fingerprint: string
  code: string
  name?: string
}

export function buildLaptopPairingLink(link: LaptopPairingLink): string {
  const params = new URLSearchParams()
  params.set('v', '1')
  for (const url of link.urls) params.append('u', url)
  params.set('fp', link.fingerprint)
  params.set('code', link.code)
  if (link.name) params.set('name', link.name)
  return `${LINK_SCHEME}?${params.toString()}`
}

export function parseLaptopPairingLink(raw: string): LaptopPairingLink | null {
  const text = raw.trim()
  if (!text.startsWith(LINK_SCHEME)) return null
  const query = text.slice(LINK_SCHEME.length).replace(/^\/*\?/, '')
  const params = new URLSearchParams(query)
  if (params.get('v') !== '1') return null
  const fingerprint = (params.get('fp') ?? '').toLowerCase()
  const code = params.get('code') ?? ''
  const urls = params.getAll('u')
  if (!FINGERPRINT_PATTERN.test(fingerprint) || !code || urls.length === 0) return null
  if (!urls.every(isSecureRouteUrl)) return null
  const name = params.get('name')?.trim()
  return { urls, fingerprint, code, ...(name ? { name: name.slice(0, 128) } : {}) }
}

export function parsePeerRoutesDescription(raw: unknown): PeerRoutesDescription | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const d = raw as Record<string, unknown>
  if (typeof d.installId !== 'string' || !/^[A-Za-z0-9-]{8,64}$/.test(d.installId)) return null
  if (typeof d.tlsFingerprint !== 'string' || !FINGERPRINT_PATTERN.test(d.tlsFingerprint)) return null
  const label = typeof d.label === 'string' && d.label.trim() ? d.label.trim().slice(0, 128) : d.installId
  const routes = Array.isArray(d.routes)
    ? d.routes.flatMap((r): AnnouncedRoute[] => {
        if (!r || typeof r !== 'object') return []
        const { kind, url } = r as Record<string, unknown>
        if (!isRouteKind(kind) || !DIRECT_ROUTE_KINDS.includes(kind)) return []
        if (typeof url !== 'string' || !isSecureRouteUrl(url)) return []
        return [{ kind, url }]
      })
    : []
  return {
    installId: d.installId,
    label,
    alwaysOn: d.alwaysOn === true,
    tlsFingerprint: d.tlsFingerprint,
    routes,
  }
}

// ── Pairing calls (desktop Settings <-> main) ──

export interface LaptopPairingCard {
  code: string
  shortCode: string
  expiresAt: number
  fingerprint: string
  fingerprintCheck: string
  routes: AnnouncedRoute[]
  link: string
  scopes: DeviceScope[]
  mutual: boolean
  name: string
}

export interface JoinLaptopInput {
  /** The card's link (or what its QR holds). */
  link?: string
  /** Typed path: an address, the short code, and the fingerprint the person confirmed. */
  address?: string
  code?: string
  confirmedFingerprint?: string
  /** Ignored: pairing is always both ways. Kept so an older renderer's call still parses. */
  mutual?: boolean
  /** What the other laptop may do here when pairing both ways. */
  scopes?: readonly DeviceScope[]
}

export interface JoinLaptopResult {
  machine: Machine
  /** Always true: a pairing that cannot go both ways is rolled back and throws. */
  pairedBack: boolean
}

/**
 * Whether the other laptop could reach this one. Laptop pairing is both ways
 * or nothing, so both screens check this before any code is shown or sent.
 * `canEnable`: the one fix is turning on connections from other devices,
 * which the pairing screen offers as a single button.
 */
export type PairingReadiness =
  | { reachable: true }
  | {
      reachable: false
      reason: 'off' | 'unavailable' | 'no-address' | 'no-keychain'
      canEnable: boolean
      message: string
    }

/** A laptop that can reach this one while this one cannot reach it. */
export interface OneWayPair {
  installId: string
  name: string
}

/** What a paired laptop answers when asked whether it wants to finish pairing. */
export type PairRequestState = { requested: false } | { requested: true; name: string }

/** A tailnet machine that might run Switchboard (Labs `laptop_discovery`). */
export interface DiscoveryCandidate {
  name: string
  url: string
}

/** A Switchboard desktop that answered on the tailnet. */
export interface DiscoveredLaptop extends DiscoveryCandidate {
  fingerprint: string
  /** The number both screens show, `482 913`. */
  number: string
  /** Already paired with this computer (same certificate). */
  paired: boolean
}
