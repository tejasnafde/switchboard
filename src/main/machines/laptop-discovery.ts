/**
 * Labs `laptop_discovery` (staged): find the other Switchboard desktops on the
 * same Tailscale tailnet, and the six-digit number both laptops show before a
 * pairing so the person can see they reached each other.
 *
 * The tailnet comes from the local `tailscale status --json`; each online
 * desktop is asked for its certificate on the pairing port, and only those
 * that answer are listed. There is no LAN discovery: nothing in the app
 * speaks mDNS, and a dependency is not added for it.
 */
import { createHash } from 'node:crypto'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { FINGERPRINT_PATTERN, type DiscoveredLaptop, type DiscoveryCandidate } from '@shared/machine-routes'
import { createMainLogger } from '../logger'

export type { DiscoveredLaptop, DiscoveryCandidate }

const log = createMainLogger('machines:laptop-discovery')
const execFileAsync = promisify(execFile)

const TAILSCALE_TIMEOUT_MS = 4_000
const PROBE_TIMEOUT_MS = 2_500
const DESKTOP_OS = new Set(['macos', 'windows', 'linux'])

/**
 * Six digits from both certificates, the same whichever laptop computes it.
 * It shows the person that the two screens reached each other; the pinned
 * certificate, not this number, is what the connection checks.
 */
export function pairingNumber(fingerprintA: string, fingerprintB: string): string {
  if (!FINGERPRINT_PATTERN.test(fingerprintA) || !FINGERPRINT_PATTERN.test(fingerprintB)) {
    throw new Error('not a certificate fingerprint')
  }
  const [low, high] = [fingerprintA, fingerprintB].sort()
  const digest = createHash('sha256').update(`switchboard-laptop-pair-v1\n${low}\n${high}`).digest()
  const value = String(digest.readUInt32BE(0) % 1_000_000).padStart(6, '0')
  return `${value.slice(0, 3)} ${value.slice(3)}`
}

/** Online desktops on the tailnet other than this one, by name, as wss URLs on the pairing port. */
export function tailscaleCandidates(status: unknown, port: number): DiscoveryCandidate[] {
  const peers = (status as { Peer?: unknown } | null)?.Peer
  if (!peers || typeof peers !== 'object') return []
  const out: DiscoveryCandidate[] = []
  for (const raw of Object.values(peers as Record<string, unknown>)) {
    const peer = raw as { HostName?: unknown; TailscaleIPs?: unknown; OS?: unknown; Online?: unknown }
    if (peer.Online !== true || typeof peer.HostName !== 'string') continue
    if (typeof peer.OS !== 'string' || !DESKTOP_OS.has(peer.OS.toLowerCase())) continue
    const ips = Array.isArray(peer.TailscaleIPs) ? peer.TailscaleIPs : []
    const ipv4 = ips.find((ip): ip is string => typeof ip === 'string' && /^100\.\d+\.\d+\.\d+$/.test(ip))
    if (!ipv4) continue
    out.push({ name: peer.HostName, url: `wss://${ipv4}:${port}` })
  }
  return out.sort((a, b) => a.name.localeCompare(b.name))
}

/**
 * The list Add laptop shows: candidates where Switchboard answered with a
 * certificate, never this computer, each with the number both screens show.
 */
export function discoveryList(
  candidates: readonly DiscoveryCandidate[],
  answered: ReadonlyMap<string, string | null>,
  ownFingerprint: string,
  pairedFingerprints: ReadonlySet<string>,
): DiscoveredLaptop[] {
  const out: DiscoveredLaptop[] = []
  for (const candidate of candidates) {
    const fingerprint = answered.get(candidate.url)
    if (!fingerprint || fingerprint === ownFingerprint) continue
    out.push({
      ...candidate,
      fingerprint,
      number: pairingNumber(ownFingerprint, fingerprint),
      paired: pairedFingerprints.has(fingerprint),
    })
  }
  return out
}

/** Read the tailnet and ask every candidate for its certificate. Empty when Tailscale is not running. */
export async function discoverLaptops(input: {
  port: number
  ownFingerprint: string
  pairedFingerprints: ReadonlySet<string>
  observeFingerprint(url: string, timeoutMs: number): Promise<string>
}): Promise<DiscoveredLaptop[]> {
  let status: unknown
  try {
    const { stdout } = await execFileAsync('tailscale', ['status', '--json'], { timeout: TAILSCALE_TIMEOUT_MS })
    status = JSON.parse(stdout)
  } catch (err) {
    log.info('tailscale status is not available', err instanceof Error ? err.message : String(err))
    return []
  }
  const candidates = tailscaleCandidates(status, input.port)
  const answered = new Map<string, string | null>()
  await Promise.all(
    candidates.map(async (c) => {
      try {
        answered.set(c.url, await input.observeFingerprint(c.url, PROBE_TIMEOUT_MS))
      } catch (err) {
        log.debug(`no Switchboard at ${c.name}`, err instanceof Error ? err.message : String(err))
        answered.set(c.url, null)
      }
    }),
  )
  return discoveryList(candidates, answered, input.ownFingerprint, input.pairedFingerprints)
}
