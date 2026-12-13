/**
 * Machine-side broker enrollment, JWKS pinning, Tailscale HTTPS helper, and
 * sparse 10-minute route heartbeats for the Switchboard web client.
 *
 * Security boundaries:
 * - Desktop reuses its existing keychain-encrypted ECDSA P-256 keypair (`bridge.device`).
 * - Headless servers mint and store an ECDSA P-256 keypair mode 0600 at
 *   `~/.switchboard-server/device-key.json`.
 * - v1 reachability is Tailscale HTTPS only (`https://<host>.<tailnet>.ts.net`).
 *   No Tailscale Funnel and no Cloudflare Tunnel in v1.
 * - Never sends credentials, file paths, repo names, or chat transcripts to the broker.
 */
import { execFile } from 'node:child_process'
import { createHash, createPrivateKey, generateKeyPairSync, sign as cryptoSign } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { promisify } from 'node:util'
import {
  DEFAULT_WEB_BROKER_ORIGIN,
  isAllowedTailscaleHttpsRoute,
  machineEnrollSigningPayload,
  machineHeartbeatSigningPayload,
  parseEcPublicKeyJwk,
  type EcPublicKeyJwk,
  type TailscaleHttpsStatus,
  type WebAccessRoute,
  type WebEnrollStartResult,
} from '@shared/web-auth'
import { enrollDeviceKey, loadDeviceSigner, readDeviceKey } from '../bridge/device-key'
import { getSetting, removeSetting, setSetting } from '../db/database'
import { createMainLogger } from '../logger'

const log = createMainLogger('backend:web-broker-client')
const execFileAsync = promisify(execFile)

export const WEB_BROKER_ORIGIN_SETTING = 'webBroker.origin'
export const WEB_BROKER_ENROLLED_SETTING = 'webBroker.enrolled'
export const WEB_BROKER_JWKS_SETTING = 'webBroker.jwks'
export const WEB_BROKER_ROUTE_SETTING = 'webBroker.tailscaleRoute'
export const WEB_BROKER_LAST_HEARTBEAT_SETTING = 'webBroker.lastHeartbeatAt'

export const WEB_HEARTBEAT_INTERVAL_MS = 10 * 60_000
const FETCH_TIMEOUT_MS = 10_000
const TAILSCALE_TIMEOUT_MS = 10_000

export interface MachineSigningIdentity {
  machineId: string
  publicKeySpkiBase64: string
  fingerprint: string
  sign(text: string): string
}

interface HeadlessStoredKey {
  v: 1
  machineId: string
  publicKeySpki: string
  privateKeyPkcs8: string
  createdAt: string
}

function spkiFingerprint(publicKeySpkiBase64: string): string {
  return createHash('sha256').update(Buffer.from(publicKeySpkiBase64, 'base64')).digest('hex').slice(0, 16)
}

/** Load or create the headless server's mode 0600 ECDSA P-256 keypair. */
export function loadOrCreateHeadlessDeviceKey(
  machineId: string,
  keyPath = join(homedir(), '.switchboard-server', 'device-key.json'),
): MachineSigningIdentity {
  if (existsSync(keyPath)) {
    const raw = readFileSync(keyPath, 'utf8')
    const parsed = JSON.parse(raw) as Partial<HeadlessStoredKey>
    if (parsed.v === 1 && typeof parsed.publicKeySpki === 'string' && typeof parsed.privateKeyPkcs8 === 'string') {
      const privateKey = createPrivateKey({
        key: Buffer.from(parsed.privateKeyPkcs8, 'base64'),
        format: 'der',
        type: 'pkcs8',
      })
      const effectiveId = parsed.machineId || machineId
      return {
        machineId: effectiveId,
        publicKeySpkiBase64: parsed.publicKeySpki,
        fingerprint: spkiFingerprint(parsed.publicKeySpki),
        sign: (text) =>
          cryptoSign('sha256', Buffer.from(text, 'utf8'), { key: privateKey, dsaEncoding: 'ieee-p1363' }).toString(
            'base64',
          ),
      }
    }
    throw new Error(`Unreadable headless device key at ${keyPath}`)
  }

  const { publicKey, privateKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' })
  const publicKeySpki = publicKey.export({ format: 'der', type: 'spki' }).toString('base64')
  const privateKeyPkcs8 = privateKey.export({ format: 'der', type: 'pkcs8' }).toString('base64')
  const stored: HeadlessStoredKey = {
    v: 1,
    machineId,
    publicKeySpki,
    privateKeyPkcs8,
    createdAt: new Date().toISOString(),
  }
  mkdirSync(dirname(keyPath), { recursive: true })
  writeFileSync(keyPath, JSON.stringify(stored, null, 2), { mode: 0o600 })
  log.info('generated headless ECDSA P-256 device key', { fingerprint: spkiFingerprint(publicKeySpki) })
  return {
    machineId,
    publicKeySpkiBase64: publicKeySpki,
    fingerprint: spkiFingerprint(publicKeySpki),
    sign: (text) =>
      cryptoSign('sha256', Buffer.from(text, 'utf8'), { key: privateKey, dsaEncoding: 'ieee-p1363' }).toString(
        'base64',
      ),
  }
}

/** Load or enroll the desktop's existing safeStorage-backed `bridge.device` keypair. */
export function loadOrCreateDesktopDeviceKey(machineId: string, label: string): MachineSigningIdentity {
  const existing = readDeviceKey() ?? enrollDeviceKey(machineId, label)
  const signer = loadDeviceSigner()
  if (!signer) throw new Error('Desktop device key could not be loaded from keychain.')
  return {
    machineId: existing.machineId,
    publicKeySpkiBase64: existing.publicKey,
    fingerprint: existing.fingerprint,
    sign: (text) => signer.sign(text),
  }
}

/** Normalized broker origin (always https, or http://localhost for local dev). */
export function readBrokerOrigin(): string {
  const raw = getSetting(WEB_BROKER_ORIGIN_SETTING)?.trim()
  if (!raw) return DEFAULT_WEB_BROKER_ORIGIN
  try {
    const parsed = new URL(raw)
    if (parsed.protocol === 'https:' || parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1') {
      return parsed.origin
    }
  } catch (err) {
    log.warn('invalid webBroker.origin setting, falling back to default', err)
  }
  return DEFAULT_WEB_BROKER_ORIGIN
}

export function setBrokerOrigin(origin: string): string {
  const parsed = new URL(origin.trim())
  if (parsed.protocol !== 'https:' && parsed.hostname !== 'localhost' && parsed.hostname !== '127.0.0.1') {
    throw new Error('Broker origin must use https:// (or http://localhost for local development).')
  }
  setSetting(WEB_BROKER_ORIGIN_SETTING, parsed.origin)
  return parsed.origin
}

export function readCachedBrokerJwks(): EcPublicKeyJwk[] {
  const raw = getSetting(WEB_BROKER_JWKS_SETTING)
  if (!raw) return []
  try {
    const parsed: unknown = JSON.parse(raw)
    if (!Array.isArray(parsed)) return []
    return parsed.map((k) => parseEcPublicKeyJwk(k)).filter((k): k is EcPublicKeyJwk => k !== null)
  } catch (err) {
    log.warn('cached broker JWKS unreadable', err)
    return []
  }
}

/** Fetch and pin the broker's public JWKS keys from `<brokerOrigin>/api/jwks.json`. */
export async function refreshBrokerJwks(brokerOrigin = readBrokerOrigin()): Promise<EcPublicKeyJwk[]> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS)
  try {
    const res = await fetch(`${brokerOrigin}/api/jwks.json`, {
      headers: { Accept: 'application/json' },
      signal: controller.signal,
    })
    if (!res.ok) throw new Error(`Broker JWKS request failed with HTTP ${res.status}`)
    const body = (await res.json()) as { keys?: unknown[] }
    const keys = Array.isArray(body.keys)
      ? body.keys.map((k) => parseEcPublicKeyJwk(k)).filter((k): k is EcPublicKeyJwk => k !== null)
      : []
    if (keys.length === 0) throw new Error('Broker returned no valid EC P-256 keys in JWKS')
    setSetting(WEB_BROKER_JWKS_SETTING, JSON.stringify(keys))
    return keys
  } finally {
    clearTimeout(timer)
  }
}

/** Detect Tailscale CLI, running state, MagicDNS hostname, and whether `tailscale serve` is configured. */
export async function detectTailscaleHttps(expectedPort?: number): Promise<TailscaleHttpsStatus> {
  try {
    const { stdout } = await execFileAsync('tailscale', ['status', '--json'], { timeout: TAILSCALE_TIMEOUT_MS })
    const status = JSON.parse(stdout) as {
      BackendState?: string
      Self?: { DNSName?: string }
    }
    const running = status.BackendState === 'Running'
    const rawDns = status.Self?.DNSName?.replace(/\.$/, '') ?? null
    const dnsName = rawDns && rawDns.endsWith('.ts.net') ? rawDns : null
    const httpsUrl = dnsName ? `https://${dnsName}` : null
    let serveConfigured = false
    if (running && httpsUrl) {
      try {
        const serveOut = await execFileAsync('tailscale', ['serve', 'status', '--json'], {
          timeout: TAILSCALE_TIMEOUT_MS,
        })
        const text = serveOut.stdout
        serveConfigured = expectedPort
          ? text.includes(`127.0.0.1:${expectedPort}`) || text.includes(`localhost:${expectedPort}`)
          : text.includes('127.0.0.1:')
      } catch (err) {
        log.debug('tailscale serve status probe failed', err)
      }
    }
    return {
      installed: true,
      running,
      dnsName,
      httpsUrl,
      serveConfigured,
      error: running
        ? httpsUrl
          ? null
          : 'Tailscale MagicDNS / HTTPS hostname is not configured.'
        : 'Tailscale is not running.',
    }
  } catch (err) {
    const errno = err as NodeJS.ErrnoException
    if (errno.code === 'ENOENT') {
      return {
        installed: false,
        running: false,
        dnsName: null,
        httpsUrl: null,
        serveConfigured: false,
        error: 'Tailscale CLI was not found on PATH.',
      }
    }
    return {
      installed: true,
      running: false,
      dnsName: null,
      httpsUrl: null,
      serveConfigured: false,
      error: err instanceof Error ? err.message : String(err),
    }
  }
}

/**
 * Configure `tailscale serve --bg http://127.0.0.1:<port>` (HTTPS on 443, tailnet only).
 * The old `serve --bg https / <target>` form fails on current Tailscale (seen on 1.106).
 * Strictly private tailnet HTTPS (v1 rule: never enables Tailscale Funnel).
 */
export async function configureTailscaleServe(port: number): Promise<TailscaleHttpsStatus> {
  if (!Number.isInteger(port) || port < 1024 || port > 65535) {
    throw new Error('Invalid local port for tailscale serve.')
  }
  await execFileAsync('tailscale', ['serve', '--bg', `http://127.0.0.1:${port}`], {
    timeout: TAILSCALE_TIMEOUT_MS,
  })
  const status = await detectTailscaleHttps(port)
  if (status.httpsUrl && isAllowedTailscaleHttpsRoute(status.httpsUrl)) {
    setSetting(WEB_BROKER_ROUTE_SETTING, status.httpsUrl)
  }
  return status
}

export function readStoredTailscaleRoute(): string | null {
  const raw = getSetting(WEB_BROKER_ROUTE_SETTING)?.trim()
  return raw && isAllowedTailscaleHttpsRoute(raw) ? raw : null
}

/** Start machine enrollment at the broker and return the 5-minute owner confirmation code. */
export async function startBrokerEnrollment(params: {
  identity: MachineSigningIdentity
  label: string
  kind: 'desktop' | 'server'
  alwaysOn: boolean
  brokerOrigin?: string
}): Promise<WebEnrollStartResult> {
  const brokerOrigin = params.brokerOrigin ?? readBrokerOrigin()
  const ts = Date.now()
  const signature = params.identity.sign(
    machineEnrollSigningPayload(params.identity.machineId, ts, params.identity.publicKeySpkiBase64),
  )
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS)
  try {
    const res = await fetch(`${brokerOrigin}/api/machines/enroll/start`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({
        installId: params.identity.machineId,
        publicKeySpki: params.identity.publicKeySpkiBase64,
        label: params.label,
        kind: params.kind,
        alwaysOn: params.alwaysOn,
        ts,
        signature,
      }),
      signal: controller.signal,
    })
    if (!res.ok) {
      const errText = await res.text().catch(() => '')
      throw new Error(`Broker enrollment start failed (${res.status}): ${errText || res.statusText}`)
    }
    const data = (await res.json()) as { code: string; fingerprint: string; expiresAt: number }
    setSetting(WEB_BROKER_ENROLLED_SETTING, 'true')
    await refreshBrokerJwks(brokerOrigin).catch((err) => {
      log.warn('could not fetch broker JWKS during enrollment start', err)
    })
    return {
      code: data.code,
      fingerprint: data.fingerprint,
      expiresAt: data.expiresAt,
      brokerOrigin,
    }
  } finally {
    clearTimeout(timer)
  }
}

/** Send a signed sparse heartbeat (metadata + Tailscale HTTPS route only) to the broker. */
export async function sendBrokerHeartbeat(params: {
  identity: MachineSigningIdentity
  label: string
  kind: 'desktop' | 'server'
  alwaysOn: boolean
  routes: WebAccessRoute[]
  brokerOrigin?: string
}): Promise<boolean> {
  if (getSetting(WEB_BROKER_ENROLLED_SETTING) !== 'true') return false
  const brokerOrigin = params.brokerOrigin ?? readBrokerOrigin()
  const validRoutes = params.routes.filter((r) => r.kind === 'tailscale-https' && isAllowedTailscaleHttpsRoute(r.url))
  const ts = Date.now()
  const signature = params.identity.sign(machineHeartbeatSigningPayload(params.identity.machineId, ts, validRoutes))
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS)
  try {
    const res = await fetch(`${brokerOrigin}/api/machines/heartbeat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({
        installId: params.identity.machineId,
        label: params.label,
        kind: params.kind,
        alwaysOn: params.alwaysOn,
        routes: validRoutes,
        ts,
        signature,
      }),
      signal: controller.signal,
    })
    if (!res.ok) {
      log.warn(`broker heartbeat rejected with HTTP ${res.status}`)
      return false
    }
    setSetting(WEB_BROKER_LAST_HEARTBEAT_SETTING, String(ts))
    return true
  } catch (err) {
    log.warn('broker heartbeat failed', err)
    return false
  } finally {
    clearTimeout(timer)
  }
}

export function unlinkFromBroker(): void {
  removeSetting(WEB_BROKER_ENROLLED_SETTING)
  removeSetting(WEB_BROKER_JWKS_SETTING)
  removeSetting(WEB_BROKER_LAST_HEARTBEAT_SETTING)
}
