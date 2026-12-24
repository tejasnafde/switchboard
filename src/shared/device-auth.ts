/**
 * Per-device sessions for paired clients.
 *
 * Replaces one shared token that never expired, carried no scopes, could not be
 * revoked per device, and travelled in the URL query string. The QR now carries
 * a one-time pairing code, redeemed once for a session of the device's own, and
 * credentials travel in an `auth` frame.
 *
 * Be precise about what the scopes buy: a phone session cannot spawn a PTY or
 * administer pairings. It CAN do everything the chat surface does, and that
 * surface runs an agent. This is a reduction in blast radius, not a sandbox.
 */
import { AUTO_UPDATE_AGENTS, cliAutoUpdateKey } from './cli-auto-update'
import { KEYBOARD_OVERRIDES_SETTING } from './shortcuts'
import { SETTING_KEEP_FILE_DIFFS } from './file-diff-storage'
import {
  HtmlLiveChannels,
  ProjectLinkChannels,
  ProviderChannels,
  ProviderInstanceChannels,
  PullRequestPhoneChannels,
  PullRequestWriteChannels,
} from './ipc-channels'
import { MACHINE_ALWAYS_ON_OVERRIDE_SETTING } from './project-anchor'
import { PHONE_PR_WRITE_CHANNELS } from './pull-request-phone-writes'
import { governedSettingKey } from './project-settings'
import { LABS_SETTING_KEYS } from './labs'
import { CHAT_MOVE_MAX_MODE_SETTING, CHAT_MOVE_PREFIX } from './chat-move'
import { ACP_COMMAND_AGENT } from './acp-agents'
import type { DeviceIdentity, DevicePlatform } from './device-identity'

/** `terminal` is separate because a PTY is arbitrary code execution and nothing
 *  on the phone needs it. `pr-write` lets a phone post on pull requests as the
 *  user; it is never given at pairing, only granted later from the desktop.
 *  `hub` is what one desktop's hub client holds on another machine's backend:
 *  the `hub-remote:*` channels and nothing else. Only the server token can
 *  carry it, never a pairing or a device grant. */
export type DeviceScope = 'chat' | 'terminal' | 'admin' | 'pr-write' | 'hub' | 'move'

export const DEVICE_SCOPES: readonly DeviceScope[] = ['chat', 'terminal', 'admin', 'pr-write', 'hub', 'move']

export function isDeviceScope(value: unknown): value is DeviceScope {
  return DEVICE_SCOPES.includes(value as DeviceScope)
}

export const PHONE_SCOPES: readonly DeviceScope[] = ['chat']
export const WEB_SCOPES: readonly DeviceScope[] = ['chat']
export const FULL_SCOPES: readonly DeviceScope[] = ['chat', 'terminal', 'admin']

/** What a newly paired laptop holds unless the pairing card unticks it:
 *  chat, chat moves and terminals. `move` opens `chat-move:*`. */
export const LAPTOP_DEFAULT_SCOPES: readonly DeviceScope[] = ['chat', 'move', 'terminal']

/** The boxes a laptop pairing card offers. `chat` is always held; `admin`
 *  and `hub` are never offered, so a paired laptop can neither pair nor
 *  revoke devices on the other one. */
export const LAPTOP_OPTIONAL_SCOPES: readonly DeviceScope[] = ['move', 'terminal', 'pr-write']

/** The scopes a laptop pairing may grant: `chat` plus the ticked optional ones. */
export function laptopPairingScopes(requested: readonly unknown[]): DeviceScope[] {
  const picked = requested.filter((s): s is DeviceScope => isDeviceScope(s) && LAPTOP_OPTIONAL_SCOPES.includes(s))
  return ['chat', ...new Set(picked)]
}

/** Wrong codes a pairing code takes before it is burned. The typed laptop
 *  code is six characters, so its strength is this limit and the expiry. */
export const PAIRING_MAX_FAILED_ATTEMPTS = 5

/** How long after a mutual pairing the new laptop may pair back. */
export const PAIR_BACK_WINDOW_MS = 2 * 60_000

/** Every channel of the hub client starts with this. */
export const HUB_REMOTE_CHANNEL_PREFIX = 'hub-remote:'

/**
 * The scopes a stored device session holds. A device never holds `hub`, and
 * every device holds `chat`: it was the baseline that gated nothing before
 * `hub` existed, so a row written without it keeps the access it had.
 */
export function deviceSessionScopes(stored: readonly unknown[]): DeviceScope[] {
  const scopes = stored.filter((s): s is DeviceScope => isDeviceScope(s) && s !== 'hub')
  return scopes.includes('chat') ? [...new Set(scopes)] : ['chat', ...new Set(scopes)]
}

/**
 * What the server token grants when its auth frame names `scopes`: the asked
 * ones the token holds. `hub` is never part of the token's own set, but an
 * admin token may narrow itself to it.
 */
export function narrowTokenScopes(
  requested: readonly DeviceScope[],
  tokenScopes: readonly DeviceScope[],
): DeviceScope[] {
  const allowed = tokenScopes.includes('admin') ? [...tokenScopes, 'hub'] : tokenScopes
  return [...new Set(requested.filter((s) => allowed.includes(s)))]
}

/**
 * Channel prefixes a scope is REQUIRED for. Anything unlisted is open to any
 * session holding `chat`.
 *
 * Deliberately not deny-by-default: that needs a hand-maintained list of every
 * channel, and missing one breaks a feature silently for paired devices only.
 */
const SCOPE_REQUIRED_PREFIXES: Record<DeviceScope, readonly string[]> = {
  // A clone runs git with a caller's URL; ignored-file reads and writes carry secrets.
  terminal: ['terminal:', 'project-clone:'],
  // Moving a chat carries its history and git changes to another machine.
  move: ['chat-move:'],
  // Without this, a paired device could mint itself another session and revoke
  // every other device. Revocation must be out of reach of a revocable credential.
  // Source control accounts hold a host token. Status is gated too: it names
  // the account, and nothing on the phone configures one.
  // The secret answer carries the value; phones answer on the computer (design 7.3).
  // The bridge allowlist decides which projects Instinct may open.
  // `peer-pairing:` mints laptop pairing cards and joins other laptops.
  // `web-access:` enrolls the broker and approves web browser keys.
  admin: ['mobile-pairing:', 'peer-pairing:', 'source-control:', 'agent-secret:', 'bridge:', 'storage:', 'web-access:'],
  // `chat` is the baseline every session but a hub client has; `isChannelAllowed`
  // requires it for every channel outside `hub-remote:*`.
  chat: [],
  'pr-write': [],
  // Handled before this table in `isChannelAllowed`: admin opens it too.
  hub: [],
}

/** The writes a phone may make on a pull request, plus the account read its
 *  confirm sheet names. Merge, close, reviewers and re-run stay `admin`. */
const PHONE_WRITE_CHANNELS: readonly string[] = [
  ...Object.values(PHONE_PR_WRITE_CHANNELS),
  PullRequestPhoneChannels.WRITE_ACCOUNT,
]

/** Channels that any ONE of the listed scopes opens. */
const SCOPE_ANY_OF_CHANNELS: ReadonlyMap<string, readonly DeviceScope[]> = new Map(
  PHONE_WRITE_CHANNELS.map((ch) => [ch, ['admin', 'pr-write'] as const]),
)

const SCOPE_REQUIRED_CHANNELS: Partial<Record<DeviceScope, readonly string[]>> = {
  terminal: ['app:save-launch-config', ProviderInstanceChannels.TEST_DRAFT, ProjectLinkChannels.WRITE_ANCHOR_FILE],
  // Removing a worktree can delete uncommitted work once a confirm is passed
  // along, and unprotecting one reopens it to cleanup. Nothing on the phone
  // does either.
  // Pull request writes post, approve and merge as the user on GitHub or
  // Bitbucket. The reads stay open; the phone's subset is below.
  admin: [
    'worktree-manager:remove',
    'worktree-manager:set-protection',
    ...Object.values(PullRequestWriteChannels).filter((ch) => !PHONE_WRITE_CHANNELS.includes(ch)),
    // A session link lets two agents message each other past the hop limit,
    // without a card in auto mode. Creating or extending one is consent a
    // phone credential must not be able to grant, like approving a host
    // write; unlinking only takes power away, so it stays open.
    ProviderChannels.LINK_PEER,
    ProviderChannels.EXTEND_PEER_LINK,
    // Spends a banked Codex reset on a paid account, and cannot be undone.
    // The phone has no confirm for it; the usage read stays open.
    ProviderInstanceChannels.CONSUME_RESET,
    // The still image of a live page is what every phone shows for it. Only a
    // desktop renders one; phones read it (LOAD) and ask a desktop to open it.
    HtmlLiveChannels.UPDATE,
  ],
}

/**
 * Settings keys a chat-scoped device must not WRITE.
 *
 * `settings:set` is ungated for ordinary client preferences, but the table
 * also holds the mode a session starts in when the client did not
 * say (the phone routinely does not) and the OAuth client consent runs against.
 * Writable, those let a stolen phone credential grant itself full access.
 * Reads stay open for these: the phone seeds its picker from the mode. The
 * credential rows are in `ADMIN_ONLY_SETTING_FAMILIES`, gated for reads too.
 * The desktop's keyboard shortcuts are not a phone's to change either: the
 * phone has no Keyboard page, and a rebind moves keys under the user's hands.
 * The Labs rows turn on agent tools such as `request_secret`; only the
 * desktop's Labs page switches them.
 */
const ADMIN_ONLY_SETTING_KEYS: readonly string[] = [
  'chat.defaultRuntimeMode',
  // Turning it off makes every later diff card unreviewable and unrevertable,
  // and nothing recovers the contents afterwards.
  SETTING_KEEP_FILE_DIFFS,
  'google.clientId',
  KEYBOARD_OVERRIDES_SETTING,
  MACHINE_ALWAYS_ON_OVERRIDE_SETTING,
  // The widest mode a chat moved here keeps: raising it widens what arrives.
  CHAT_MOVE_MAX_MODE_SETTING,
  ...LABS_SETTING_KEYS,
  // Each one makes the backend run an installer once a day.
  ...AUTO_UPDATE_AGENTS.map(cliAutoUpdateKey),
]

/**
 * Settings rows a chat-scoped device must neither READ nor WRITE, because they
 * hold device credentials or grant access. Writable, `deviceSessions` lets a
 * phone mint itself a session with every scope; readable, `devicePairingCode`
 * lets it pair another device. A name ending in `.` covers the whole family,
 * so a new `mobilePairing.*` or `opencode.env.*` key is protected on arrival.
 * The owners read and write these rows directly, never through `settings:*`.
 */
export const ADMIN_ONLY_SETTING_FAMILIES: readonly string[] = [
  'deviceSessions', // device-sessions.ts: token hashes, scopes, install ids, addresses
  'devicePairingCode', // device-sessions.ts: the live one-time pairing code
  'mobilePairing.', // mobile-server.ts: the endpoint switch, port and legacy shared token
  'pushTokens', // push/registry.ts: every paired device's push token
  'opencode.env.', // opencode/env.ts: provider API keys injected into OpenCode
  'google.clientSecret',
  'bridge.', // bridge/device-key.ts: the Instinct bridge device key (keychain encrypted)
  'webBroker.', // web-endpoint.ts / web-broker-client.ts: broker enrollment, JWKS, approval toggle
  'devices.', // device-panel.ts: which phones and simulators agents may use
  'machine.peerSessions', // machines/peer-credentials.ts: session tokens on paired laptops (keychain encrypted)
]

function inProtectedFamily(key: string): boolean {
  return ADMIN_ONLY_SETTING_FAMILIES.some((family) => (family.endsWith('.') ? key.startsWith(family) : key === family))
}

function adminOnly(scopes: readonly DeviceScope[], key: unknown, keys: readonly string[]): boolean {
  if (typeof key !== 'string') return true // shape errors belong to the handler
  const governed = governedSettingKey(key)
  if (!keys.includes(governed) && !inProtectedFamily(governed)) return true
  return scopes.includes('admin')
}

/** Arg-level, because the channel is legitimately open. Enforced beside the
 *  channel check so no other route reaches the row. A project override is
 *  gated as the setting it overrides: one project's default mode grants as
 *  much as the machine's. */
export function isSettingWriteAllowed(scopes: readonly DeviceScope[], key: unknown): boolean {
  return adminOnly(scopes, key, ADMIN_ONLY_SETTING_KEYS)
}

/** Reads of the credential families only; the other admin-only keys stay readable. */
export function isSettingReadAllowed(scopes: readonly DeviceScope[], key: unknown): boolean {
  return adminOnly(scopes, key, [])
}

/**
 * An account save that sets a launch config or makes a local command account
 * names a program the backend will run, which is what the terminal scope
 * guards. Ordinary account edits stay open.
 */
export function isAccountWriteAllowed(scopes: readonly DeviceScope[], input: unknown): boolean {
  if (!input || typeof input !== 'object') return true // shape errors belong to the handler
  const { agentType, configJson } = input as { agentType?: unknown; configJson?: unknown }
  if (agentType !== ACP_COMMAND_AGENT && configJson === undefined) return true
  return scopes.includes('terminal')
}

/** The frame-level form both hosts enforce: removing a protected key is a write too,
 *  and reading a credential family is gated like writing it. */
export function isSettingsFrameAllowed(scopes: readonly DeviceScope[], channel: string, args: unknown): boolean {
  const list = Array.isArray(args) ? args : []
  if (channel === ProviderInstanceChannels.UPSERT) return isAccountWriteAllowed(scopes, list[0])
  if (channel === ProjectLinkChannels.LINK_FOLDER) {
    const input = list[0]
    if (input && typeof input === 'object' && (input as { writeAnchorFile?: unknown }).writeAnchorFile === true) {
      return scopes.includes('terminal')
    }
    return true
  }
  if (channel === 'settings:set' || channel === 'settings:remove') return isSettingWriteAllowed(scopes, list[0])
  if (channel === 'settings:get') return isSettingReadAllowed(scopes, list[0])
  // (projectPath, settingKey, value?)
  if (channel === 'settings:project-override-set' || channel === 'settings:project-override-remove') {
    return isSettingWriteAllowed(scopes, list[1])
  }
  return true
}

/**
 * Whether a session holding `scopes` may call `channel`, or receive an event
 * named `channel`.
 *
 * `hub-remote:*` needs `hub` or `admin`. Every other channel needs `chat`,
 * which every phone, device session and server token holds, so a session
 * with only `hub` reaches `hub-remote:*` and nothing else.
 */
export function isChannelAllowed(scopes: readonly DeviceScope[], channel: string): boolean {
  if (channel.startsWith(HUB_REMOTE_CHANNEL_PREFIX)) return scopes.includes('hub') || scopes.includes('admin')
  if (!scopes.includes('chat')) return false
  // The owner's own console or SSH session (admin) may move a chat too: it
  // can already read every chat and file a move carries.
  if (channel.startsWith(CHAT_MOVE_PREFIX)) return scopes.includes('move') || scopes.includes('admin')
  for (const [scope, prefixes] of Object.entries(SCOPE_REQUIRED_PREFIXES) as Array<[DeviceScope, readonly string[]]>) {
    if (prefixes.some((prefix) => channel.startsWith(prefix)) && !scopes.includes(scope)) return false
  }
  for (const [scope, channels] of Object.entries(SCOPE_REQUIRED_CHANNELS) as Array<[DeviceScope, readonly string[]]>) {
    if (channels.includes(channel) && !scopes.includes(scope)) return false
  }
  const anyOf = SCOPE_ANY_OF_CHANNELS.get(channel)
  if (anyOf && !anyOf.some((scope) => scopes.includes(scope))) return false
  return true
}

function normalizedPath(path: string): string {
  const absolute = path.startsWith('/')
  const prefix = /^[A-Za-z]:[\\/]/.test(path) ? path.slice(0, 2).toLowerCase() : absolute ? '/' : ''
  const segments: string[] = []
  for (const segment of path
    .replace(/\\/g, '/')
    .replace(/^[A-Za-z]:/, '')
    .split('/')) {
    if (!segment || segment === '.') continue
    if (segment === '..') segments.pop()
    else segments.push(segment)
  }
  return `${prefix}${prefix && prefix !== '/' ? '/' : ''}${segments.join('/')}`.toLowerCase()
}

/** Protect command-bearing repository configuration from chat-only direct file APIs. */
export function isFileMutationAllowed(
  scopes: readonly DeviceScope[],
  repositoryPath: unknown,
  subPath: unknown,
): boolean {
  if (scopes.includes('terminal')) return true
  if (typeof repositoryPath !== 'string' || typeof subPath !== 'string') return true
  const root = normalizedPath(repositoryPath).replace(/\/$/, '')
  const candidate =
    subPath.startsWith('/') || /^[A-Za-z]:[\\/]/.test(subPath)
      ? normalizedPath(subPath)
      : normalizedPath(`${root}/${subPath}`)
  return candidate !== `${root}/.switchboard/launch-config.yaml` && candidate !== `${root}/.switchboard/workspace.yaml`
}

export interface DeviceSession {
  /** Stable id for this device's session; what a revoke targets. */
  id: string
  /** sha256 of the session token. The token itself is never stored. */
  tokenHash: string
  /** Free text so a user with two phones can tell them apart. */
  label: string
  scopes: DeviceScope[]
  createdAt: number
  /** Set on every auth and refreshed at most once a minute while connected. */
  lastSeenAt: number
  revokedAt?: number
  /** Absent for a session paired by a phone that predates device_identity_v1. */
  identity?: DeviceIdentity
  /** Remote address of the latest authenticated connection. */
  lastAddress?: string
  /** Set on the desktop; overrides the name the phone reports. */
  customName?: string
  /** When this device last posted on a pull request (`pr-write`). */
  lastPrWriteAt?: number
  /** When the desktop last granted `pr-write`; inactivity counts from here too. */
  prWriteGrantedAt?: number
  /** RFC 7638 JWK SHA-256 thumbprint for approved web browser keys (`platform: 'web'`). */
  browserKeyId?: string
  /** Set by a mutual laptop pairing: until then the new laptop may call
   *  `peer-link:pair-back` once. Cleared when used. */
  pairBackUntil?: number
  /** A laptop session's install id as it was at pairing. Unlike `identity`,
   *  which every auth may rewrite, this never changes. */
  pairedInstallId?: string
}

/**
 * A `pr-write` grant on a device unseen this long is dropped when it next
 * connects: the same 30 days after which the Devices tab folds it as inactive.
 */
export const PR_WRITE_INACTIVE_MS = 30 * 24 * 60 * 60_000

/** Same bound as the reported identity fields. */
export const DEVICE_NAME_MAX = 128

/** What the desktop calls a device: the user's name, then the phone's own,
 *  then the pairing label. */
export function deviceDisplayName(view: Pick<DeviceSessionView, 'customName' | 'name' | 'label'>): string {
  return view.customName || view.name || view.label
}

export function isRevoked(session: DeviceSession): boolean {
  return session.revokedAt !== undefined
}

/** What the UI may see. The hash is not a secret, but showing it invites
 *  treating it as a user-meaningful identifier. */
export interface DeviceSessionView {
  id: string
  label: string
  scopes: DeviceScope[]
  createdAt: number
  lastSeenAt: number
  revoked: boolean
  /** Optional: absent for older phones and older backends. */
  installId?: string
  name?: string
  manufacturer?: string
  model?: string
  platform?: DevicePlatform
  osVersion?: string
  appVersion?: string
  lastAddress?: string
  customName?: string
  lastPrWriteAt?: number
  /** Approved web browser key thumbprint, if this session belongs to a browser. */
  browserKeyId?: string
  /** In memory only: an authenticated socket for this session is open now. */
  online?: boolean
}

export function toView(session: DeviceSession, online = false): DeviceSessionView {
  return {
    ...session.identity,
    id: session.id,
    label: session.label,
    scopes: session.scopes,
    createdAt: session.createdAt,
    lastSeenAt: session.lastSeenAt,
    revoked: isRevoked(session),
    ...(session.lastAddress ? { lastAddress: session.lastAddress } : {}),
    ...(typeof session.customName === 'string' && session.customName ? { customName: session.customName } : {}),
    ...(typeof session.lastPrWriteAt === 'number' ? { lastPrWriteAt: session.lastPrWriteAt } : {}),
    ...(typeof session.browserKeyId === 'string' && session.browserKeyId ? { browserKeyId: session.browserKeyId } : {}),
    online,
  }
}

/** Short because the flow is "look at a screen, scan it now". A code valid for
 *  hours is a second long-lived credential, which is what this removes. */
export const PAIRING_CODE_TTL_MS = 5 * 60_000

export interface PairingCode {
  code: string
  expiresAt: number
  /** Consumed on first use, so a shoulder-surfed QR is worthless once the
   *  intended device has redeemed it. */
  usedAt?: number
  /** Absent for a phone code. A laptop code carries the scopes its card
   *  ticked and a six-character code a person can type. */
  kind?: 'phone' | 'laptop'
  scopes?: DeviceScope[]
  shortCode?: string
  /** The card's "Pair both ways": the new laptop may pair back once. */
  mutual?: boolean
  failedAttempts?: number
}

export function isPairingCodeUsable(code: PairingCode | null, nowMs: number): boolean {
  return (
    code !== null &&
    code.usedAt === undefined &&
    code.expiresAt > nowMs &&
    (code.failedAttempts ?? 0) < PAIRING_MAX_FAILED_ATTEMPTS
  )
}
