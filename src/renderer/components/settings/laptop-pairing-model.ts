/**
 * Rules for Settings > Devices > Laptops, kept out of the dialogs so they are
 * tested without React: the scope boxes, the countdown, how a typed code is
 * shown, when Join may be pressed, and what a paired laptop's row says.
 */
import type { DeviceScope } from '@shared/device-auth'
import { LAPTOP_DEFAULT_SCOPES } from '@shared/device-auth'
import { isPairingShortCode, parseLaptopPairingLink, type RouteKind } from '@shared/machine-routes'

export interface ScopeOption {
  scope: DeviceScope
  label: string
  detail: string
  /** Chat is always held, shown ticked and disabled. */
  locked?: boolean
}

export const LAPTOP_SCOPE_OPTIONS: readonly ScopeOption[] = [
  { scope: 'chat', label: 'Chats', detail: 'Read and continue chats, start new ones.', locked: true },
  { scope: 'move', label: 'Move chats', detail: 'Move a chat and its git changes between the two.' },
  { scope: 'terminal', label: 'Terminals', detail: 'Open terminals and clone projects here.' },
  { scope: 'pr-write', label: 'Pull request writes', detail: 'Post on pull requests as you.' },
]

export function defaultLaptopScopes(): DeviceScope[] {
  return [...LAPTOP_DEFAULT_SCOPES]
}

export function toggleScope(scopes: readonly DeviceScope[], scope: DeviceScope, on: boolean): DeviceScope[] {
  if (scope === 'chat') return [...scopes]
  const without = scopes.filter((s) => s !== scope)
  return on ? [...without, scope] : without
}

/** `ABC234` as `ABC-234`, easier to read across a desk. */
export function formatShortCode(code: string): string {
  return code.length === 6 ? `${code.slice(0, 3)}-${code.slice(3)}` : code
}

export function secondsLeft(expiresAt: number, nowMs: number): number {
  return Math.max(0, Math.ceil((expiresAt - nowMs) / 1000))
}

export function formatCountdown(seconds: number): string {
  const m = Math.floor(seconds / 60)
  const s = seconds % 60
  return `${m}:${String(s).padStart(2, '0')}`
}

export type JoinMode = 'link' | 'code'

export interface JoinForm {
  mode: JoinMode
  link: string
  address: string
  code: string
  /** The certificate the typed address answered with, once checked. */
  checkedFingerprint: string | null
  /** The person ticked "the check matches the card". */
  checkConfirmed: boolean
}

export function canJoin(form: JoinForm): boolean {
  if (form.mode === 'link') return parseLaptopPairingLink(form.link) !== null
  return (
    form.address.trim().length > 0 &&
    isPairingShortCode(form.code) &&
    form.checkedFingerprint !== null &&
    form.checkConfirmed
  )
}

const ROUTE_LABEL: Record<RouteKind, string> = {
  lan: 'LAN',
  tailscale: 'Tailscale',
  'direct-wss': 'typed address',
  ssh: 'SSH',
  'gcloud-iap': 'IAP',
}

export function routeLabel(kind: RouteKind): string {
  return ROUTE_LABEL[kind]
}

/** The status line of a paired laptop's row. */
export function laptopStatusText(input: {
  status: string | undefined
  alwaysOn: boolean
  lastError: string | null
}): string {
  if (input.status === 'connected') return 'Connected'
  if (input.status === 'connecting') return 'Connecting'
  if (input.status === 'error' && input.lastError) return input.lastError
  return input.alwaysOn ? 'Offline' : 'Asleep'
}

/** What the side that cannot reach a paired laptop shows. */
export function oneWayPromptText(name: string): string {
  return `${name} can see this computer, but this computer cannot see ${name}. Finish pairing?`
}

/**
 * What the asking side shows once the request is sent. A laptop that is not
 * connected gets it on its next connect while the ask lasts (24 hours,
 * `FINISH_PAIRING_WINDOW_MS`).
 */
export function oneWayWaitingText(name: string, connected: boolean): string {
  return connected
    ? `Confirm on ${name} to finish pairing.`
    : `${name} is not connected now. It will be asked when it next connects, within 24 hours.`
}

/** What the other laptop shows when asked to finish pairing. */
export function pairRequestPromptText(name: string): string {
  return `Pair with ${name}? It can then reach this computer too.`
}

/**
 * The label of the pairing screen's main button: when this computer cannot be
 * reached and the fix is turning connections on, the one button does both.
 */
export function pairButtonLabel(action: string, readiness: { reachable: boolean; canEnable?: boolean } | null): string {
  if (readiness && !readiness.reachable && readiness.canEnable) return `Turn on connections and ${action.toLowerCase()}`
  return action
}

/** Peer machines that just became connected: the ones to ask whether they want pairing finished. */
export function newlyConnected(
  before: Readonly<Record<string, string | undefined>>,
  after: Readonly<Record<string, string | undefined>>,
  peerIds: ReadonlySet<string>,
): string[] {
  return Object.keys(after).filter((id) => peerIds.has(id) && after[id] === 'connected' && before[id] !== 'connected')
}
