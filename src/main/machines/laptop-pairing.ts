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
 *  - it is always both ways: the joining laptop mints a session for the
 *    first one and hands it over with its own routes and certificate, once,
 *    inside two minutes of the pairing (`peer-link:pair-back`). The first
 *    laptop dials it back with that session before keeping it. When either
 *    half fails both are rolled back, so no pairing is left one way.
 *
 * A pairing an older build left one way is finished without a code: the side
 * that cannot reach the other grants the session the other already holds one
 * more pair-back (`requestFinishPairing`), and the other side confirms it on
 * its screen (`finishPairing`).
 *
 * Each side then holds the other as a `peer` machine with pinned routes, and
 * its token in the keychain (`peer-credentials.ts`).
 */
import type { DeviceScope, DeviceSession } from '@shared/device-auth'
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
  type OneWayPair,
  type PairingReadiness,
  type PairRequestState,
  type PeerRoutesDescription,
} from '@shared/machine-routes'
import { isRevoked } from '@shared/device-auth'
export type { JoinLaptopInput, JoinLaptopResult, LaptopPairingCard }
import type { Machine } from '@shared/machines'
import type { MobilePairingStatus } from '@shared/types'
import {
  consumePairBackGrant,
  createPairingCode,
  grantPairBack,
  listSessions,
  mintPeerSession,
  revokeOtherSessionsForInstall,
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
/** The first laptop dials the joiner back before it answers a pair-back. */
const REACH_BACK_TIMEOUT_MS = 5_000
const PAIR_BACK_TIMEOUT_MS = 20_000
/**
 * How long a request to finish a one-way pairing stays pending. It is kept on
 * the other laptop's session and pushed again when that laptop connects, so it
 * has to outlast a laptop that sleeps overnight.
 */
export const FINISH_PAIRING_WINDOW_MS = 24 * 60 * 60_000
const MAX_TOKEN_CHARS = 256

export interface PeerClientLike {
  invoke<T = unknown>(channel: string, args?: unknown[], timeoutMs?: number): Promise<T>
  close(): void
}

export interface LaptopPairingDeps {
  endpoint(): MobilePairingStatus
  /** Turn on connections from other devices (the phone endpoint) and return its status. */
  enableConnections(): MobilePairingStatus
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

const CONNECTIONS_OFF = 'Connections from other devices are off on this computer, so the other laptop cannot reach it.'

function listeningEndpoint(deps: LaptopPairingDeps): { port: number; fingerprint: string } {
  const status = deps.endpoint()
  if (!status.listening || !status.port || !status.fingerprint) throw new PairingError(CONNECTIONS_OFF)
  return { port: status.port, fingerprint: status.fingerprint }
}

/** Whether another laptop could reach this one, and the one-line reason when not. */
export function pairingReadiness(deps: LaptopPairingDeps): PairingReadiness {
  if (!deps.keychainReady()) {
    return {
      reachable: false,
      reason: 'no-keychain',
      canEnable: false,
      message: 'This computer has no keychain to keep a laptop pairing in.',
    }
  }
  const status = deps.endpoint()
  if (!status.listening && status.reason === 'not enabled') {
    return { reachable: false, reason: 'off', canEnable: true, message: CONNECTIONS_OFF }
  }
  if (!status.listening || !status.port || !status.fingerprint) {
    return {
      reachable: false,
      reason: 'unavailable',
      canEnable: false,
      message: `Connections from other devices could not start here${status.reason ? `: ${status.reason}` : ''}.`,
    }
  }
  if (localRouteCandidates(deps.interfaces(), status.port).length === 0) {
    return {
      reachable: false,
      reason: 'no-address',
      canEnable: false,
      message: 'This computer has no LAN or Tailscale address another laptop could reach.',
    }
  }
  return { reachable: true }
}

/**
 * The pairing screen's one button: the person started the pairing, so the
 * click is the consent to turn on connections from other devices.
 */
export function enableConnectionsForPairing(deps: LaptopPairingDeps): PairingReadiness {
  const before = pairingReadiness(deps)
  if (before.reachable || !before.canEnable) return before
  deps.enableConnections()
  log.info('turned on connections from other devices for a laptop pairing')
  return pairingReadiness(deps)
}

function requireReachable(deps: LaptopPairingDeps): void {
  const ready = pairingReadiness(deps)
  if (!ready.reachable) throw new PairingError(ready.message)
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
  requireReachable(deps)
  const described = describeLocalRoutes(deps)
  // Always both ways; `input.mutual` is ignored.
  const code = createPairingCode(nowMs, { kind: 'laptop', scopes: input.scopes ?? LAPTOP_DEFAULT_SCOPES, mutual: true })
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

/** Why the other laptop refused the session this one handed over, as the person reads it. */
function pairBackFailure(otherLabel: string, err: unknown): string {
  const text = err instanceof Error ? err.message : String(err)
  if (/not permitted/i.test(text)) {
    return `${otherLabel} did not accept pairing both ways. Make a new card there and try again.`
  }
  if (/no answer in time/i.test(text)) return `${otherLabel} did not answer in time.`
  return text.replace(/^Error: /, '')
}

/**
 * Hand the other laptop a session on this one (`peer-link:pair-back`). The
 * session replaces an earlier one for that install only once the other side
 * kept it; on any failure it is revoked here and the failure thrown.
 */
async function handOverSession(
  deps: LaptopPairingDeps,
  client: PeerClientLike,
  other: { installId: string; label: string },
  scopes: readonly DeviceScope[],
): Promise<void> {
  const ours = describeLocalRoutes(deps)
  const minted = mintPeerSession(other.label, scopes, { installId: other.installId, name: other.label }, Date.now(), {
    replaceExisting: false,
  })
  try {
    await client.invoke('peer-link:pair-back', [{ token: minted.token, description: ours }], PAIR_BACK_TIMEOUT_MS)
  } catch (err) {
    revokeSession(minted.id)
    log.warn(`${other.label} did not keep the session handed over`, err)
    throw new PairingError(`Could not pair both ways: ${pairBackFailure(other.label, err)}`)
  }
  revokeOtherSessionsForInstall(other.installId, minted.id)
}

/**
 * Undo a join whose second half failed: ask the other laptop to drop the
 * session it gave us and its row for us, then revoke every session for it
 * here and drop our row for it (the code already replaced our old session
 * there), so neither side keeps a half.
 */
async function rollbackJoin(
  deps: LaptopPairingDeps,
  client: PeerClientLike,
  described: PeerRoutesDescription | null,
): Promise<void> {
  try {
    await client.invoke('peer-link:unpair', [], 3_000)
  } catch (err) {
    log.warn('could not ask the other laptop to drop the half-made pairing', err)
  }
  if (!described) return
  revokeSessionsForInstall(described.installId)
  const row = findMachineByInstallId(described.installId)
  if (row) await forgetPeerMachine(deps, row)
}

/**
 * Laptop B: redeem the code on laptop A, hand A a session here, and keep A as
 * a machine. Both ways or nothing: B must be reachable before the code is
 * sent, and when A cannot keep B's session the pairing is rolled back on both.
 */
export async function joinLaptop(deps: LaptopPairingDeps, input: JoinLaptopInput): Promise<JoinLaptopResult> {
  requireReachable(deps)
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
  let trusted: PeerRoutesDescription | null = null
  try {
    const described = parsePeerRoutesDescription(await client.invoke('machines:describe-routes'))
    if (!described || described.tlsFingerprint !== target.fingerprint) {
      throw new PairingError('The other laptop described itself with a different certificate.')
    }
    if (described.installId === self.identity.installId) throw new PairingError('That is this computer.')
    trusted = described
    await handOverSession(deps, client, described, input.scopes ?? LAPTOP_DEFAULT_SCOPES)
    const machine = upsertPeerMachine(described, [usedUrl])
    deps.saveToken(machine.id, session)
    log.info(`paired both ways with laptop ${described.label} (${listRoutes(machine.id).length} routes)`)
    deps.connect(machine.id)
    return { machine, pairedBack: true }
  } catch (err) {
    await rollbackJoin(deps, client, trusted)
    throw err
  } finally {
    client.close()
  }
}

function callerSession(): { id: string; installId: string | null } {
  const id = currentBackendRequestContext()?.deviceSessionId
  if (!id) throw new PairingError('not permitted')
  const session = listSessions().find((s) => s.id === id)
  // The install id fixed at pairing, never the one this auth reported.
  return { id, installId: session?.pairedInstallId ?? null }
}

/** Dial the other laptop with the session it handed over; the URL that answered, or null. */
async function reachBack(
  deps: LaptopPairingDeps,
  described: PeerRoutesDescription,
  token: string,
): Promise<string | null> {
  const attempts = described.routes.map(async (route) => {
    const { client } = await deps.openPeer(
      route.url,
      described.tlsFingerprint,
      { session: token },
      REACH_BACK_TIMEOUT_MS,
    )
    client.close()
    return route.url
  })
  try {
    return await Promise.any(attempts)
  } catch (err) {
    log.info(`could not reach ${described.label} back`, err instanceof AggregateError ? err.errors : err)
    return null
  }
}

/**
 * Laptop A: the laptop that just redeemed a mutual card (or one this side
 * asked to finish a one-way pairing) hands over a session on itself. Allowed
 * once per grant and only for the install that paired. This side dials it
 * back with that session first and keeps nothing when that fails, so the
 * joiner rolls back instead of leaving a one-way pair.
 */
export async function handlePairBack(deps: LaptopPairingDeps, input: unknown): Promise<{ ok: true }> {
  const caller = callerSession()
  if (!consumePairBackGrant(caller.id)) throw new PairingError('not permitted')
  const value = (input ?? {}) as { token?: unknown; description?: unknown }
  const described = parsePeerRoutesDescription(value.description)
  if (typeof value.token !== 'string' || !value.token || value.token.length > MAX_TOKEN_CHARS || !described) {
    throw new PairingError('invalid pair-back')
  }
  if (!caller.installId || caller.installId !== described.installId) throw new PairingError('not permitted')
  if (!deps.keychainReady()) throw new PairingError('This computer has no keychain to keep a laptop pairing in.')
  const reached = await reachBack(deps, described, value.token)
  if (!reached) {
    const where = described.routes.map((r) => r.url.slice('wss://'.length)).join(', ') || 'no address'
    throw new PairingError(
      `${deps.self().label} could not reach ${described.label} at ${where}. Check that a firewall there allows Switchboard.`,
    )
  }
  const existed = findMachineByInstallId(described.installId) !== null
  const machine = upsertPeerMachine(described, [])
  try {
    deps.saveToken(machine.id, value.token)
  } catch (err) {
    if (existed) await forgetPeerMachine(deps, machine)
    else deleteMachine(machine.id)
    throw err
  }
  log.info(`${described.label} paired back (reached over ${reached.slice('wss://'.length)})`)
  deps.connect(machine.id)
  return { ok: true }
}

/**
 * A session younger than this is a pairing still in flight: the joiner's own
 * session for the first laptop is used for the reach-back before the joiner
 * saves the machine.
 */
const ONE_WAY_GRACE_MS = 2 * 60_000

/**
 * Laptops that hold a session here while this side holds no machine with a
 * token for them: they can reach this one, this one cannot reach them.
 */
export function listOneWayPairs(deps: LaptopPairingDeps, nowMs: number = Date.now()): OneWayPair[] {
  const reachable = new Set(
    listMachines()
      .filter((m) => m.transportKind === 'peer' && m.installId && deps.loadToken(m.id))
      .map((m) => m.installId!),
  )
  const out = new Map<string, OneWayPair>()
  for (const session of listSessions()) {
    const installId = session.pairedInstallId
    if (!installId || isRevoked(session) || reachable.has(installId)) continue
    if (nowMs - session.createdAt < ONE_WAY_GRACE_MS) continue
    out.set(installId, { installId, name: sessionName(session) })
  }
  return [...out.values()]
}

function liveLaptopSession(installId: string): DeviceSession | null {
  return (
    listSessions()
      .filter((s) => s.pairedInstallId === installId && !isRevoked(s))
      .sort((a, b) => b.createdAt - a.createdAt)[0] ?? null
  )
}

function sessionName(session: DeviceSession): string {
  return session.customName || session.identity?.name || session.label
}

/**
 * The finish request this session holds at `nowMs`. An expired one is
 * cleared and logged, so it is neither answered nor pushed again.
 */
function liveFinishRequest(session: DeviceSession, nowMs: number): boolean {
  if (session.pairBackUntil === undefined || isRevoked(session)) return false
  if (session.pairBackUntil >= nowMs) return true
  consumePairBackGrant(session.id, nowMs)
  log.info(`the request to finish pairing with ${sessionName(session)} expired unanswered`)
  return false
}

/**
 * This side (which cannot reach the other laptop): ask it to finish the
 * pairing. Grants the session it already holds one pair-back; nothing is
 * kept until the other laptop confirms on its screen and this side reaches
 * it back. The ask stays on that session for `FINISH_PAIRING_WINDOW_MS`, so
 * a laptop that is away now gets it on its next connect
 * (`finishRequestOnConnect`). Returns the name the other laptop shows and
 * whether it is connected now.
 */
export function requestFinishPairing(
  deps: LaptopPairingDeps,
  installId: string,
  nowMs: number = Date.now(),
  isOnline: (sessionId: string) => boolean = () => false,
): { name: string; connected: boolean } {
  const session = liveLaptopSession(installId)
  const untilMs = nowMs + FINISH_PAIRING_WINDOW_MS
  if (!session || !grantPairBack(session.id, untilMs)) {
    throw new PairingError('That laptop is not paired with this computer.')
  }
  const connected = isOnline(session.id)
  const name = sessionName(session)
  log.info(
    connected
      ? `asked ${name} to finish pairing both ways; it is connected now`
      : `asked ${name} to finish pairing both ways; it is not connected, so it gets the request on its next connect (until ${new Date(untilMs).toISOString()})`,
  )
  return { name: deps.self().label, connected }
}

/**
 * A paired laptop's session just authenticated: whether it holds a pending
 * finish request, so the caller pushes `peer-link:pair-requested` again. A
 * grant on a session still inside the pairing grace is a mutual card's
 * pair-back in flight, not a finish request.
 */
export function finishRequestOnConnect(
  installId: string,
  nowMs: number = Date.now(),
  isOnline: (sessionId: string) => boolean = () => false,
): { name: string } | null {
  const session = liveLaptopSession(installId)
  if (!session || nowMs - session.createdAt < ONE_WAY_GRACE_MS) return null
  // Already connected: it has the request, and this auth is another socket
  // (its own finishPairing dial), which must not raise the card again.
  if (isOnline(session.id)) return null
  if (!liveFinishRequest(session, nowMs)) return null
  log.info(`${sessionName(session)} connected with a request to finish pairing pending; asking it again`)
  return { name: sessionName(session) }
}

/** The other laptop asks (`peer-link:pair-request`): does this side want it to finish pairing? */
export function pendingPairRequest(deps: LaptopPairingDeps, nowMs: number = Date.now()): PairRequestState {
  const id = currentBackendRequestContext()?.deviceSessionId
  const session = id ? listSessions().find((s) => s.id === id) : undefined
  if (!session?.pairedInstallId || !liveFinishRequest(session, nowMs)) return { requested: false }
  log.info(`${sessionName(session)} picked up the request to finish pairing both ways`)
  return { requested: true, name: deps.self().label }
}

/**
 * The other laptop's log line for a finish request it received or declined:
 * its renderer sees both (`peer-pairing:note-request`), and only main writes
 * the log file.
 */
export function finishRequestNote(machineName: string, event: 'received' | 'declined'): string {
  return event === 'received'
    ? `${machineName} asks this computer to finish pairing both ways`
    : `declined finishing the pairing both ways with ${machineName}`
}

/** The other laptop's Cancel (`peer-link:pair-decline`): drop the caller's pending finish request. */
export function declinePairRequest(_deps: LaptopPairingDeps): { ok: true } {
  const caller = callerSession()
  const session = listSessions().find((s) => s.id === caller.id)
  if (session?.pairedInstallId && session.pairBackUntil !== undefined) {
    consumePairBackGrant(session.id)
    log.info(`${sessionName(session)} declined finishing the pairing both ways`)
  }
  return { ok: true }
}

/**
 * The side that can already reach the other laptop, after the person confirms
 * on its screen: hand it a session here over the stored one. Its own half is
 * left as it was whether or not this succeeds.
 */
export async function finishPairing(
  deps: LaptopPairingDeps,
  machineId: string,
  scopes: readonly DeviceScope[] = LAPTOP_DEFAULT_SCOPES,
): Promise<{ ok: true }> {
  requireReachable(deps)
  const machine = listMachines().find((m) => m.id === machineId && m.transportKind === 'peer')
  const token = machine ? deps.loadToken(machine.id) : null
  if (!machine?.installId || !token) throw new PairingError('That laptop is not paired with this computer.')
  log.info(`confirmed finishing the pairing both ways with ${machine.name}; handing it a session`)
  let lastError: unknown = null
  for (const route of listRoutes(machine.id)) {
    if (!route.tlsFingerprint) continue
    let client: PeerClientLike
    try {
      ;({ client } = await deps.openPeer(route.endpoint, route.tlsFingerprint, { session: token }, JOIN_TIMEOUT_MS))
    } catch (err) {
      lastError = err
      continue
    }
    try {
      await handOverSession(deps, client, { installId: machine.installId, label: machine.name }, scopes)
      log.info(`finished pairing both ways with ${machine.name}`)
      return { ok: true }
    } finally {
      client.close()
    }
  }
  log.warn(`could not reach ${machine.name} to finish pairing`, lastError)
  throw new PairingError(`Could not reach ${machine.name}.`)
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
