/**
 * Pairing two laptops that both run Switchboard. Each serves the same phone
 * endpoint (`MobileEndpoint`, wss on one port, self-signed certificate), so a
 * laptop is paired the way a phone is, with three differences:
 *
 *  - the card ticks the scopes (chat always; moves, terminals and pull
 *    request writes optional; never admin);
 *  - besides the link (and its QR) the card shows a six-character code to
 *    type with an address. Before a typed code is sent the joining laptop
 *    shows the certificate check of the machine it actually reached, and the
 *    person compares it with the card;
 *  - "Pair both ways": the joining laptop mints a session for the first one
 *    and hands it over with its own routes and certificate, once, inside two
 *    minutes of the pairing (`peer-link:pair-back`).
 *
 * Each side then holds the other as a `peer` machine with pinned routes, and
 * its token in the keychain (`peer-credentials.ts`).
 */
import type { DeviceScope } from '@shared/device-auth'
import type { PairingOutcome } from '@shared/analytics-envelope'
import { trackAnalyticsEvent } from '../analytics'
import { LAPTOP_DEFAULT_SCOPES } from '@shared/device-auth'
import type { DeviceIdentity } from '@shared/device-identity'
import {
  buildLaptopPairingLink,
  fingerprintCheck,
  isPairingShortCode,
  isSecureRouteUrl,
  localRouteCandidates,
  normalizeShortCode,
  parseLaptopPairingLink,
  parsePeerRoutesDescription,
  type InterfaceAddress,
  type JoinLaptopInput,
  type JoinLaptopResult,
  type LaptopPairingCard,
  type PeerRoutesDescription,
} from '@shared/machine-routes'
export type { JoinLaptopInput, JoinLaptopResult, LaptopPairingCard }
import type { Machine } from '@shared/machines'
import type { MobilePairingStatus } from '@shared/types'
import {
  consumePairBackGrant,
  createPairingCode,
  listSessions,
  mintPeerSession,
  revokeSession,
  revokeSessionsForInstall,
} from '../backend/device-sessions'
import { currentBackendRequestContext } from '../backend/request-context'
import { createMachine, deleteMachine, findMachineByInstallId, listMachines, updateMachine } from '../db/machines'
import { listRoutes, replaceAnnouncedRoutes } from '../db/machine-routes'
import { createMainLogger } from '../logger'

const log = createMainLogger('machines:laptop-pairing')

export const PEER_PAIRING_PORT_DEFAULT = 8765
const JOIN_TIMEOUT_MS = 8_000
const MAX_TOKEN_CHARS = 256

export interface PeerClientLike {
  invoke<T = unknown>(channel: string, args?: unknown[], timeoutMs?: number): Promise<T>
  close(): void
}

export interface LaptopPairingDeps {
  endpoint(): MobilePairingStatus
  self(): { identity: DeviceIdentity; label: string; alwaysOn: boolean }
  interfaces(): Record<string, readonly InterfaceAddress[] | undefined>
  openPeer(
    url: string,
    fingerprint: string,
    auth: { session?: string; pairing?: string; label?: string; device?: DeviceIdentity },
    timeoutMs: number,
  ): Promise<{ client: PeerClientLike; session?: string; scopes: string[] }>
  observeFingerprint(url: string): Promise<string>
  keychainReady(): boolean
  saveToken(machineId: string, token: string): void
  loadToken(machineId: string): string | null
  deleteToken(machineId: string): void
  /** Start supervising and dial the machine. */
  connect(machineId: string): void
  /** Stop supervising and close its relay. */
  forget(machineId: string): Promise<void>
}

export class PairingError extends Error {
  /** How a failed join is counted (`pairing` analytics); unset counts as `failed`. */
  constructor(
    message: string,
    readonly outcome?: Extract<PairingOutcome, 'rejected' | 'unreachable'>,
  ) {
    super(message)
  }
}

/**
 * A paired laptop is changed or removed only from this desktop or an admin
 * session: `machines:*` is open to every paired device, and removing a peer
 * revokes sessions on both sides.
 */
export function requireLocalOrAdmin(): void {
  const context = currentBackendRequestContext()
  if (context?.transport === 'remote' && !context.deviceScopes?.includes('admin')) {
    throw new Error('not permitted: paired laptops are managed on this computer')
  }
}

/** Peer rows are made only by pairing, never by a create or update call. */
export function withoutPeerFields<T extends { transportKind?: unknown; installId?: unknown }>(input: T): T {
  if (input.transportKind === 'peer') throw new Error('paired laptops are added by pairing')
  const { installId: _dropped, ...rest } = input
  return rest as T
}

function listeningEndpoint(deps: LaptopPairingDeps): { port: number; fingerprint: string } {
  const status = deps.endpoint()
  if (!status.listening || !status.port || !status.fingerprint) {
    throw new PairingError(
      'Turn on connections from other devices first (Settings > Devices), so the other laptop can reach this one.',
    )
  }
  return { port: status.port, fingerprint: status.fingerprint }
}

/** What this machine tells a paired laptop about itself: `machines:describe-routes`. */
export function describeLocalRoutes(deps: LaptopPairingDeps): PeerRoutesDescription {
  const { port, fingerprint } = listeningEndpoint(deps)
  const self = deps.self()
  return {
    installId: self.identity.installId,
    label: self.label,
    alwaysOn: self.alwaysOn,
    tlsFingerprint: fingerprint,
    routes: localRouteCandidates(deps.interfaces(), port),
  }
}

/** Laptop A: mint the card. Replaces any unused pairing code, phone or laptop. */
export function createLaptopPairingCard(
  deps: LaptopPairingDeps,
  input: { scopes?: readonly DeviceScope[]; mutual?: boolean },
  nowMs: number = Date.now(),
): LaptopPairingCard {
  const described = describeLocalRoutes(deps)
  if (described.routes.length === 0) {
    throw new PairingError('This computer has no LAN or Tailscale address another laptop could reach.')
  }
  const code = createPairingCode(nowMs, {
    kind: 'laptop',
    scopes: input.scopes ?? LAPTOP_DEFAULT_SCOPES,
    mutual: input.mutual !== false,
  })
  return {
    code: code.code,
    shortCode: code.shortCode!,
    expiresAt: code.expiresAt,
    fingerprint: described.tlsFingerprint,
    fingerprintCheck: fingerprintCheck(described.tlsFingerprint),
    routes: described.routes,
    link: buildLaptopPairingLink({
      urls: described.routes.map((r) => r.url),
      fingerprint: described.tlsFingerprint,
      code: code.code,
      name: described.label,
    }),
    scopes: code.scopes ?? ['chat'],
    mutual: code.mutual === true,
    name: described.label,
  }
}

/** `192.168.1.5`, `laptop.local:9000` or `wss://host:port`, as a wss route URL. */
export function addressToRouteUrl(address: string): string | null {
  const text = address.trim()
  if (!text) return null
  const withScheme = /^[a-z]+:\/\//i.test(text) ? text : `wss://${text}`
  let url: URL
  try {
    url = new URL(withScheme)
  } catch (err) {
    log.debug('not an address', err instanceof Error ? err.message : String(err))
    return null
  }
  if (url.protocol !== 'wss:') return null
  const port = url.port || String(PEER_PAIRING_PORT_DEFAULT)
  const candidate = `wss://${url.hostname}:${port}`
  return isSecureRouteUrl(candidate) ? candidate : null
}

/** Laptop B, typed-code path, step one: the certificate check of what the address reaches. */
export async function inspectAddress(
  deps: LaptopPairingDeps,
  address: string,
): Promise<{ url: string; fingerprint: string; fingerprintCheck: string }> {
  const url = addressToRouteUrl(address)
  if (!url) throw new PairingError('Enter an address such as 192.168.1.5 or laptop.local:8765.')
  let fingerprint: string
  try {
    fingerprint = await deps.observeFingerprint(url)
  } catch (err) {
    log.info('no certificate at the typed address', err)
    throw new PairingError(
      `Nothing answered at ${url.slice('wss://'.length)}. Check the address and that Switchboard is open there.`,
    )
  }
  return { url, fingerprint, fingerprintCheck: fingerprintCheck(fingerprint) }
}

function resolveJoinTarget(input: JoinLaptopInput): { urls: string[]; fingerprint: string; code: string } {
  if (input.link) {
    const parsed = parseLaptopPairingLink(input.link)
    if (!parsed) throw new PairingError('That is not a Switchboard pairing link.')
    return { urls: parsed.urls, fingerprint: parsed.fingerprint, code: parsed.code }
  }
  const url = input.address ? addressToRouteUrl(input.address) : null
  if (!url) throw new PairingError('Enter the address of the other laptop.')
  if (!input.code || !isPairingShortCode(input.code)) throw new PairingError('Enter the six-character code.')
  if (!input.confirmedFingerprint || !/^[0-9a-f]{64}$/.test(input.confirmedFingerprint)) {
    throw new PairingError('Check the certificate first.')
  }
  return { urls: [url], fingerprint: input.confirmedFingerprint, code: normalizeShortCode(input.code) }
}

function hostOf(url: string): string {
  return new URL(url).hostname
}

/** Create or refresh the machine row and routes for a described laptop. */
function upsertPeerMachine(described: PeerRoutesDescription, extraUrls: readonly string[]): Machine {
  const now = Date.now()
  const host = hostOf(described.routes[0]?.url ?? extraUrls[0] ?? 'wss://unknown:1')
  const existing = findMachineByInstallId(described.installId)
  const machine = existing
    ? (updateMachine(
        existing.id,
        { name: described.label, transportKind: 'peer', reportedAlwaysOn: described.alwaysOn },
        now,
      ) ?? existing)
    : createMachine(
        {
          name: described.label,
          // An older build reads this column as an ssh host; it fails to
          // connect there and nothing else breaks.
          sshHost: host,
          transportKind: 'peer',
          installId: described.installId,
          reportedAlwaysOn: described.alwaysOn,
        },
        now,
      )
  const announced = new Set(described.routes.map((r) => r.url))
  const extra = extraUrls.filter((u) => !announced.has(u)).map((url) => ({ kind: 'direct-wss' as const, url }))
  replaceAnnouncedRoutes(machine.id, described.routes, described.tlsFingerprint, extra)
  return machine
}

/** Laptop B: redeem the code on laptop A and keep it as a machine. */
export async function joinLaptop(deps: LaptopPairingDeps, input: JoinLaptopInput): Promise<JoinLaptopResult> {
  if (!deps.keychainReady()) {
    throw new PairingError('This computer has no keychain to keep a laptop pairing in.')
  }
  const target = resolveJoinTarget(input)
  try {
    const result = await redeemOnLaptop(deps, input, target)
    trackAnalyticsEvent('pairing', { kind: 'laptop', outcome: 'paired' })
    trackAnalyticsEvent('machine_linked', { kind: 'laptop' })
    return result
  } catch (err) {
    trackAnalyticsEvent('pairing', {
      kind: 'laptop',
      outcome: err instanceof PairingError && err.outcome ? err.outcome : 'failed',
    })
    throw err
  }
}

async function redeemOnLaptop(
  deps: LaptopPairingDeps,
  input: JoinLaptopInput,
  target: ReturnType<typeof resolveJoinTarget>,
): Promise<JoinLaptopResult> {
  const self = deps.self()
  let opened: Awaited<ReturnType<LaptopPairingDeps['openPeer']>> | null = null
  let usedUrl: string | null = null
  let lastError: unknown = null
  for (const url of target.urls) {
    try {
      opened = await deps.openPeer(
        url,
        target.fingerprint,
        { pairing: target.code, label: self.label, device: self.identity },
        JOIN_TIMEOUT_MS,
      )
      usedUrl = url
      break
    } catch (err) {
      lastError = err
      const code = (err as { code?: string }).code
      if (code === 'pin_mismatch') {
        throw new PairingError(
          'The laptop at that address shows a different certificate than the card. Nothing was sent.',
        )
      }
      if (code === 'unauthorized') {
        throw new PairingError('The code was not accepted. Make a new card and try again.', 'rejected')
      }
    }
  }
  if (!opened || !usedUrl || !opened.session) {
    log.warn('could not reach the laptop on any route', lastError)
    throw new PairingError('Could not reach the other laptop on any of its addresses.', 'unreachable')
  }
  const { client, session } = opened
  try {
    const described = parsePeerRoutesDescription(await client.invoke('machines:describe-routes'))
    if (!described || described.tlsFingerprint !== target.fingerprint) {
      throw new PairingError('The other laptop described itself with a different certificate.')
    }
    if (described.installId === self.identity.installId) throw new PairingError('That is this computer.')
    const machine = upsertPeerMachine(described, [usedUrl])
    deps.saveToken(machine.id, session)
    log.info(`paired with laptop ${described.label} (${listRoutes(machine.id).length} routes)`)

    let pairedBack = false
    let note: string | undefined
    if (input.mutual !== false) {
      const back = await pairBack(deps, client, described, input.scopes ?? LAPTOP_DEFAULT_SCOPES)
      pairedBack = back.ok
      note = back.note
    }
    deps.connect(machine.id)
    return { machine, pairedBack, ...(note ? { note } : {}) }
  } finally {
    client.close()
  }
}

async function pairBack(
  deps: LaptopPairingDeps,
  client: PeerClientLike,
  other: PeerRoutesDescription,
  scopes: readonly DeviceScope[],
): Promise<{ ok: boolean; note?: string }> {
  let ours: PeerRoutesDescription
  try {
    ours = describeLocalRoutes(deps)
  } catch (err) {
    log.info('not pairing back: this computer is not reachable', err instanceof Error ? err.message : String(err))
    return { ok: false, note: `Turn on connections from other devices here so ${other.label} can reach this computer.` }
  }
  const minted = mintPeerSession(other.label, scopes, {
    installId: other.installId,
    name: other.label,
  })
  try {
    await client.invoke('peer-link:pair-back', [{ token: minted.token, description: ours }])
    return { ok: true }
  } catch (err) {
    revokeSession(minted.id)
    log.warn('pairing back failed', err)
    return { ok: false, note: `${other.label} could not pair back. Pair from there to reach this computer.` }
  }
}

function callerSession(): { id: string; installId: string | null } {
  const id = currentBackendRequestContext()?.deviceSessionId
  if (!id) throw new PairingError('not permitted')
  const session = listSessions().find((s) => s.id === id)
  // The install id fixed at pairing, never the one this auth reported.
  return { id, installId: session?.pairedInstallId ?? null }
}

/**
 * Laptop A: the laptop that just redeemed a mutual card hands over a session
 * on itself. Allowed once per pairing, inside two minutes, and only for the
 * install that paired.
 */
export function handlePairBack(deps: LaptopPairingDeps, input: unknown): { ok: true } {
  const caller = callerSession()
  if (!consumePairBackGrant(caller.id)) throw new PairingError('not permitted')
  const value = (input ?? {}) as { token?: unknown; description?: unknown }
  const described = parsePeerRoutesDescription(value.description)
  if (typeof value.token !== 'string' || !value.token || value.token.length > MAX_TOKEN_CHARS || !described) {
    throw new PairingError('invalid pair-back')
  }
  if (!caller.installId || caller.installId !== described.installId) throw new PairingError('not permitted')
  if (!deps.keychainReady()) throw new PairingError('This computer has no keychain to keep a laptop pairing in.')
  const machine = upsertPeerMachine(described, [])
  deps.saveToken(machine.id, value.token)
  log.info(`${described.label} paired back`)
  deps.connect(machine.id)
  return { ok: true }
}

/** Laptop A: the other laptop removed this pairing; drop it here too. */
export async function handleUnpair(deps: LaptopPairingDeps): Promise<{ ok: true }> {
  const caller = callerSession()
  const machine = caller.installId ? findMachineByInstallId(caller.installId) : null
  if (machine) await forgetPeerMachine(deps, machine)
  // After the reply: revoking closes the socket this request came on.
  setImmediate(() => revokeSession(caller.id))
  return { ok: true }
}

async function forgetPeerMachine(deps: LaptopPairingDeps, machine: Machine): Promise<void> {
  await deps.forget(machine.id)
  deps.deleteToken(machine.id)
  deleteMachine(machine.id)
}

/**
 * Remove a paired laptop from this computer: revoke its session here (its
 * sockets close at once), tell it to drop ours, and forget it.
 */
export async function removePeerMachine(deps: LaptopPairingDeps, machineId: string): Promise<void> {
  const machine = listMachines().find((m) => m.id === machineId)
  if (!machine) return
  if (machine.installId) revokeSessionsForInstall(machine.installId)
  const token = deps.loadToken(machine.id)
  if (token) {
    for (const route of listRoutes(machine.id)) {
      if (!route.tlsFingerprint) continue
      try {
        const { client } = await deps.openPeer(route.endpoint, route.tlsFingerprint, { session: token }, 3_000)
        try {
          await client.invoke('peer-link:unpair', [], 3_000)
        } finally {
          client.close()
        }
        break
      } catch (err) {
        log.info(`could not tell ${machine.name} about the removal over ${route.kind}`, err)
      }
    }
  }
  await forgetPeerMachine(deps, machine)
}
