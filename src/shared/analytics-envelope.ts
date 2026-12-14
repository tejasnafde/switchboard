/**
 * Pure envelope builder for the anonymous usage counts Switchboard posts to
 * the tn07 analytics Worker (tn07-site/workers/analytics). One builder for
 * every TypeScript client: the desktop main process, the web client and the
 * Expo phone app. Android has a Kotlin port (`platform/analytics/
 * AnalyticsEnvelope.kt`) checked against `tests/fixtures/analytics-cases.json`.
 *
 * The Worker validates every field against a closed list. `analyticsSchema()`
 * is that list as data: `tests/fixtures/analytics-schema.json` is its copy, and
 * the Worker loads the same file. Anything not listed is dropped before it
 * leaves the device; the install id is the only identifier that is sent.
 */

import { GENERIC_ACP_AGENTS } from './acp-agents'
import { SECRET_ANSWER_SECONDS_BUCKETS, SECRET_TTLS } from './agent-secret-request'
import { SNOOZE_PRESET_KINDS, SNOOZE_SURFACES, TRACKED_WAKE_REASONS } from './chat-snooze'
import { CLAUDE_MODELS, CODEX_MODELS, OPENCODE_MODELS } from './models'
import type { TurnUsage } from './spend'

export const ANALYTICS_EVENT_NAMES = [
  'app_launched',
  'session_started',
  'turn_completed',
  'tour_completed',
  'tour_skipped',
  'crash_reported',
  'secret_request.opened',
  'secret_request.extended',
  'secret_request.answered',
  'secret_request.closed',
  'secret_request.refused',
  'secret_request.masked',
  'chat_snoozed',
  'chat_woke',
  'snooze_undone',
  'chat_moved',
  'pairing',
  'web_signed_in',
  'machine_linked',
  'agent_switched',
  'run_on_chosen',
] as const

export type AnalyticsEventName = (typeof ANALYTICS_EVENT_NAMES)[number]

/** Event names the desktop renderer may report through `AnalyticsChannels.TRACK`. */
export const RENDERER_ANALYTICS_EVENTS: ReadonlySet<string> = new Set<AnalyticsEventName>([
  'tour_completed',
  'tour_skipped',
  'snooze_undone',
  'run_on_chosen',
])

export const ANALYTICS_ENDPOINT = 'https://analytics.tn07.dev/v1/events'
export const ANALYTICS_PRODUCT = 'switchboard'

export const ANALYTICS_SURFACES = ['desktop', 'web', 'ios', 'android'] as const
export type AnalyticsSurface = (typeof ANALYTICS_SURFACES)[number]

export type AnalyticsPlatform = 'macos' | 'windows' | 'web' | 'ios' | 'android_expo' | 'android_native'
export type AnalyticsEnvironment = 'production' | 'development'

/** The platforms each surface may claim. The Worker refuses any other pair. */
export const SURFACE_PLATFORMS: Readonly<Record<AnalyticsSurface, readonly AnalyticsPlatform[]>> = {
  desktop: ['macos', 'windows'],
  web: ['web'],
  ios: ['ios'],
  android: ['android_expo', 'android_native'],
}

/**
 * What each surface sends. Work done by a machine (a session, a turn, a move,
 * an agent switch) is counted once, by the desktop or server that does it,
 * whichever client asked for it. A pairing is counted by the side that joins,
 * since only it sees a failure to reach the other side.
 */
export const SURFACE_EVENTS: Readonly<Record<AnalyticsSurface, readonly AnalyticsEventName[]>> = {
  desktop: ANALYTICS_EVENT_NAMES.filter((e) => e !== 'web_signed_in'),
  web: ['app_launched', 'web_signed_in', 'pairing', 'machine_linked'],
  ios: ['app_launched', 'pairing'],
  android: ['app_launched', 'pairing'],
}

/** Free text with a shape check; mirrors the Worker's `app_version` rule. */
export const APP_VERSION_PATTERN = /^\d+\.\d+\.\d+/
export const APP_VERSION_MAX_LENGTH = 32
export const INSTALL_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/

/** Agents as the provider wire names them (`claude`, not `claude-code`). */
export const ANALYTICS_PROVIDERS = ['claude', 'codex', 'opencode', ...GENERIC_ACP_AGENTS] as const

/** A model id from the built-in catalog, `default` when none was picked, `other` for anything else. */
export const ANALYTICS_MODELS: readonly string[] = [
  'default',
  'other',
  ...[...CLAUDE_MODELS, ...CODEX_MODELS, ...OPENCODE_MODELS].map((m) => m.id),
]

/** Input (cached included) plus output tokens of one turn. */
export const TOKENS_BUCKETS = ['<10k', '10k-100k', '100k-1m', '>1m'] as const
export type TokensBucket = (typeof TOKENS_BUCKETS)[number]

export const TURN_OUTCOMES = ['ok', 'error', 'interrupted', 'limit'] as const
export type TurnOutcome = (typeof TURN_OUTCOMES)[number]

export const CHAT_MOVE_OUTCOMES = ['moved', 'failed'] as const
export const PAIRING_KINDS = ['laptop', 'phone', 'web'] as const
export const PAIRING_OUTCOMES = ['paired', 'rejected', 'unreachable', 'failed'] as const
export type PairingOutcome = (typeof PAIRING_OUTCOMES)[number]
/** `web`: a desktop or server linked to a web account from the web client. */
export const MACHINE_LINK_KINDS = ['ssh', 'iap', 'laptop', 'web'] as const
export const RUN_ON_TARGETS = ['local', 'laptop', 'ssh', 'iap', 'server'] as const
export type RunOnTarget = (typeof RUN_ON_TARGETS)[number]

/** A closed list of values, or the `app_version` shape check. */
type PropertyRule = readonly string[] | 'app_version'

const BOOLEAN = ['true', 'false'] as const

/**
 * Each event's properties and the values each may take. Never a prompt, a
 * path, a name, an exact token count or a cost; a secret request never
 * carries the secret's name, title, instructions, value, length or a hash.
 */
const EVENT_PROPERTIES: Readonly<Record<AnalyticsEventName, Readonly<Record<string, PropertyRule>>>> = {
  app_launched: { arch: ['arm64', 'x64'], translated: BOOLEAN, app_version: 'app_version' },
  session_started: { provider: ANALYTICS_PROVIDERS, model: ANALYTICS_MODELS },
  turn_completed: {
    provider: ANALYTICS_PROVIDERS,
    model: ANALYTICS_MODELS,
    tokens_bucket: TOKENS_BUCKETS,
    outcome: TURN_OUTCOMES,
  },
  tour_completed: {},
  tour_skipped: {},
  crash_reported: { kind: ['renderer_gone', 'child_process_gone', 'uncaught'] },
  'secret_request.opened': { agentKind: ANALYTICS_PROVIDERS, ttlBucket: SECRET_TTLS, remote: BOOLEAN },
  'secret_request.extended': { count: ['1', '2', '3', 'more'] },
  'secret_request.answered': { outcome: ['saved', 'declined'], secondsBucket: SECRET_ANSWER_SECONDS_BUCKETS },
  'secret_request.closed': { outcome: ['expired', 'withdrawn', 'archived', 'deleted'] },
  'secret_request.refused': { reason: ['plan', 'child', 'cap', 'invalid'] },
  'secret_request.masked': { where: ['tool', 'text', 'diff'] },
  chat_snoozed: { kind: SNOOZE_PRESET_KINDS, target: SNOOZE_SURFACES },
  chat_woke: { kind: TRACKED_WAKE_REASONS },
  snooze_undone: { kind: ['snooze', 'wake'] },
  chat_moved: { outcome: CHAT_MOVE_OUTCOMES },
  pairing: { kind: PAIRING_KINDS, outcome: PAIRING_OUTCOMES },
  web_signed_in: {},
  machine_linked: { kind: MACHINE_LINK_KINDS },
  agent_switched: { from: ANALYTICS_PROVIDERS, to: ANALYTICS_PROVIDERS },
  run_on_chosen: { target: RUN_ON_TARGETS },
}

export interface AnalyticsContext {
  enabled: boolean
  environment: AnalyticsEnvironment
  surface: AnalyticsSurface
  /** null on platforms the Worker does not list (linux). */
  platform: AnalyticsPlatform | null
  installId: string
}

export interface AnalyticsEnvelope {
  event: AnalyticsEventName
  event_version: 1
  product: typeof ANALYTICS_PRODUCT
  surface: AnalyticsSurface
  environment: 'production'
  authority: 'client'
  platform: AnalyticsPlatform
  install_id: string
  properties: Record<string, string>
}

export function isAnalyticsEventName(value: unknown): value is AnalyticsEventName {
  return typeof value === 'string' && Object.prototype.hasOwnProperty.call(EVENT_PROPERTIES, value)
}

export function analyticsPlatformFor(processPlatform: string): AnalyticsPlatform | null {
  if (processPlatform === 'darwin') return 'macos'
  if (processPlatform === 'win32') return 'windows'
  return null
}

/** Keep only the properties the event declares, with values the Worker accepts. */
export function whitelistAnalyticsProperties(
  event: AnalyticsEventName,
  properties: Record<string, unknown>,
): Record<string, string> {
  const out: Record<string, string> = {}
  for (const [key, rule] of Object.entries(EVENT_PROPERTIES[event])) {
    const value = properties[key]
    if (typeof value !== 'string') continue
    if (rule === 'app_version') {
      if (value.length <= APP_VERSION_MAX_LENGTH && APP_VERSION_PATTERN.test(value)) out[key] = value
      continue
    }
    if (rule.includes(value)) out[key] = value
  }
  return out
}

/**
 * Returns null when nothing must be sent: analytics off, not a production
 * build, a platform the surface may not claim, an event the surface does not
 * send, or an install id the Worker would refuse.
 */
export function buildAnalyticsEnvelope(
  ctx: AnalyticsContext,
  event: AnalyticsEventName,
  properties: Record<string, unknown> = {},
): AnalyticsEnvelope | null {
  if (!ctx.enabled) return null
  if (ctx.environment !== 'production') return null
  if (!ctx.platform || !SURFACE_PLATFORMS[ctx.surface]?.includes(ctx.platform)) return null
  if (!SURFACE_EVENTS[ctx.surface].includes(event)) return null
  if (!INSTALL_ID_PATTERN.test(ctx.installId)) return null
  return {
    event,
    event_version: 1,
    product: ANALYTICS_PRODUCT,
    surface: ctx.surface,
    environment: 'production',
    authority: 'client',
    platform: ctx.platform,
    install_id: ctx.installId,
    properties: whitelistAnalyticsProperties(event, properties),
  }
}

/** The wire provider name for an agent type or provider kind; null for anything unknown. */
export function analyticsProvider(agent: string | null | undefined): string | null {
  if (agent === 'claude-code') return 'claude'
  return agent && (ANALYTICS_PROVIDERS as readonly string[]).includes(agent) ? agent : null
}

/**
 * The catalog id of a model, `default` when none was picked, else `other`.
 * A context-window tag (`[1m]`) or a dated snapshot suffix (`-20251001`) is
 * dropped first, so a resolved id still matches its catalog row.
 */
export function analyticsModel(model: string | null | undefined): string {
  if (!model) return 'default'
  const base = model
    .trim()
    .replace(/\[[^\]]*\]$/, '')
    .replace(/-\d{8}$/, '')
  return base !== 'default' && base !== 'other' && ANALYTICS_MODELS.includes(base) ? base : 'other'
}

export function tokensBucket(tokens: number): TokensBucket {
  if (tokens < 10_000) return '<10k'
  if (tokens < 100_000) return '10k-100k'
  if (tokens < 1_000_000) return '100k-1m'
  return '>1m'
}

/** A limit (usage or a full context) wins over the user's Stop, which wins over an error. */
export function turnOutcome(turn: { limit: boolean; interrupted: boolean; errored: boolean }): TurnOutcome {
  if (turn.limit) return 'limit'
  if (turn.interrupted) return 'interrupted'
  if (turn.errored) return 'error'
  return 'ok'
}

/** Every input token (cached reads and writes included) plus output; undefined when the agent reported none. */
export function turnTokensBucket(usage: TurnUsage | undefined): TokensBucket | undefined {
  if (!usage) return undefined
  return tokensBucket(usage.inputTokens + usage.cacheReadTokens + usage.cacheWriteTokens + usage.outputTokens)
}

export interface AnalyticsSchema {
  product: string
  surfaces: Record<string, readonly string[]>
  surfaceEvents: Record<string, readonly string[]>
  events: Record<string, Record<string, readonly string[] | 'app_version'>>
}

/** The closed lists as data, for the fixture the Worker and the Android port read. */
export function analyticsSchema(): AnalyticsSchema {
  return {
    product: ANALYTICS_PRODUCT,
    surfaces: { ...SURFACE_PLATFORMS },
    surfaceEvents: { ...SURFACE_EVENTS },
    events: Object.fromEntries(
      Object.entries(EVENT_PROPERTIES).map(([event, props]) => [
        event,
        Object.fromEntries(Object.entries(props).map(([k, rule]) => [k, rule === 'app_version' ? rule : [...rule]])),
      ]),
    ),
  }
}
