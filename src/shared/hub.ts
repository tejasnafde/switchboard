/**
 * Child chats ("hub"): the pure rules.
 *
 * Any chat can start children. A chat is a child while `hub_children` has an
 * open row for it, and a parent while rows name it as `parent_id`; neither is
 * a chat type. Children report through small wake rows (a summary and a
 * pointer into the child's own transcript), delivered to the parent as one
 * batched turn while it is idle.
 */
import type { RuntimeMode } from './provider-events'
import { RUNTIME_MODES } from './provider-events'
import type { LimitState, SettingReader } from './limit-resume'
import type { PendingBlockingEvent } from './pending-requests'
import type { PrLinkChat } from './pull-request-links'
import { isAgentProvider, type AgentProvider } from './types'

/**
 * Staged flag `hub_children`. Off until children ship on every surface.
 * `SB_HUB_CHILDREN=1` in Switchboard's own env, or the labs setting, turns it
 * on for testing.
 */
export const HUB_CHILDREN_ENABLED = false
export const HUB_CHILDREN_LABS_SETTING = 'labs.hub_children'

export function hubChildrenEnabled(env: NodeJS.ProcessEnv, getSetting: SettingReader): boolean {
  return HUB_CHILDREN_ENABLED || env.SB_HUB_CHILDREN === '1' || getSetting(HUB_CHILDREN_LABS_SETTING) === 'true'
}

/**
 * Staged flag `hub_remote_children`: children on other machines. On only while
 * `hub_children` is on too. `SB_HUB_REMOTE_CHILDREN=1` or the labs setting
 * turns it on for testing. It must be on at both ends: a machine with it off
 * refuses new starts but still answers `hub-remote:describe`.
 */
export const HUB_REMOTE_CHILDREN_ENABLED = false
export const HUB_REMOTE_CHILDREN_LABS_SETTING = 'labs.hub_remote_children'

export function hubRemoteChildrenEnabled(env: NodeJS.ProcessEnv, getSetting: SettingReader): boolean {
  if (!hubChildrenEnabled(env, getSetting)) return false
  return (
    HUB_REMOTE_CHILDREN_ENABLED ||
    env.SB_HUB_REMOTE_CHILDREN === '1' ||
    getSetting(HUB_REMOTE_CHILDREN_LABS_SETTING) === 'true'
  )
}

/**
 * Phones learn the flags from the `ready` frame (`labsFlagCapabilities`):
 * `hub_children_v1` while `hub_children` is on (the hub view, the rows' `hub`
 * field and `hub.children-changed`), `hub_remote_children_v1` while
 * `hub_remote_children` is on too (the view's `remote` field).
 */
export const HUB_CHILDREN_CAPABILITY = 'hub_children_v1'
export const HUB_REMOTE_CHILDREN_CAPABILITY = 'hub_remote_children_v1'

/** Backend setting, default on: at launch the desktop connects the machines that hold open children of its hubs. */
export const HUB_RECONNECT_ON_LAUNCH_SETTING = 'hub.reconnectOnLaunch'

// ─── Stored shapes ──────────────────────────────────────────────

export type HubChildPhase = 'starting' | 'open' | 'settled' | 'failed_start'
export type HubBatchStatus = 'proposed' | 'approved' | 'denied' | 'withdrawn'
export type HubChildLocation = 'worktree' | 'project'
export type HubDepsMode = 'link' | 'clone' | 'install' | 'none'
export type HubWakeKind = 'report' | 'question' | 'blocked' | 'failed' | 'stopped' | 'limited' | 'resumed' | 'restart'

/** Phases in which a child is open: it hears only from its parent and its owner, and cannot be a parent. */
export function isOpenChildPhase(phase: HubChildPhase): boolean {
  return phase === 'starting' || phase === 'open'
}

/**
 * Where in the child's transcript a wake points. `toolCallId` is the provider's
 * id of the `report_to_hub` call; `messageId` and `at` are fallbacks.
 * `transcriptPath` is the provider file when one exists (ACP chats have none).
 */
export interface HubPointer {
  childId: string
  toolCallId?: string
  messageId?: string
  at: number
  transcriptPath?: string
}

/** A stored `pointer_json`, or null when it is not a pointer. */
export function parseHubPointer(json: string | null): HubPointer | null {
  if (!json) return null
  let raw: unknown
  try {
    raw = JSON.parse(json)
  } catch {
    return null
  }
  if (typeof raw !== 'object' || raw === null) return null
  const r = raw as Record<string, unknown>
  if (typeof r.childId !== 'string' || typeof r.at !== 'number') return null
  const opt = (v: unknown) => (typeof v === 'string' ? v : undefined)
  return {
    childId: r.childId,
    toolCallId: opt(r.toolCallId),
    messageId: opt(r.messageId),
    at: r.at,
    transcriptPath: opt(r.transcriptPath),
  }
}

// ─── Settings ───────────────────────────────────────────────────

/** A numeric backend setting: its key, default and accepted range. */
interface NumberSetting {
  key: string
  defaultValue: number
  min: number
  max: number
  /** Stored as `off`: the feature is turned off (null). */
  allowOff?: boolean
}

export const HUB_SETTINGS = {
  runningPerInstance: { key: 'hub.runningPerInstance', defaultValue: 3, min: 1, max: 8 },
  runningPerParent: { key: 'hub.runningPerParent', defaultValue: 6, min: 1, max: 12 },
  idleReapMinutes: { key: 'hub.idleReapMinutes', defaultValue: 20, min: 5, max: 240, allowOff: true },
  minFreeGiB: { key: 'hub.minFreeGiB', defaultValue: 5, min: 1, max: 50 },
  /** Read on a child machine: open and starting children there from other machines' hubs. */
  remoteChildrenPerMachine: { key: 'hub.remoteChildrenPerMachine', defaultValue: 4, min: 1, max: 12 },
} as const satisfies Record<string, NumberSetting>

/** Read on a child machine: the highest mode a child from another machine's hub gets there. */
export const HUB_REMOTE_MAX_MODE_SETTING = 'hub.remoteMaxMode'
export const HUB_REMOTE_MAX_MODE_DEFAULT: RuntimeMode = 'auto'

/** A task's explicit branch seed: the same rule on the desktop and on a child machine. */
export const HUB_BRANCH_RE = /^[A-Za-z0-9._/-]{1,80}$/

export const HUB_CHILD_DEPENDENCIES_SETTING = 'hub.childDependencies'
export const HUB_DEPS_MODES: readonly HubDepsMode[] = ['link', 'clone', 'install', 'none']
/**
 * `hub.children-changed` is published at most this often per parent, trailing
 * edge. The same window `hub-remote:children-changed` uses.
 */
export const HUB_CHANGED_COALESCE_MS = 500

/** Fixed in v1, not a setting row. Children that are starting or open count toward it. */
export const HUB_OPEN_CHILDREN_MAX = 12

/** `open 3 of 12`: how many of the parent's children count toward `HUB_OPEN_CHILDREN_MAX`. */
export function hubOpenChildrenText(open: number): string {
  return `open ${open} of ${HUB_OPEN_CHILDREN_MAX}`
}

/** The refusal at the cap: how many children are open, how many are finished, and how to end those. */
export function hubOpenCapText(open: number, finished: number): string {
  const how =
    finished > 0
      ? `${finished} of them ${finished === 1 ? 'is' : 'are'} finished: settle_children with no childIds ends those and leaves the rest open.`
      : 'None of them is finished: give settle_children the childId of one to end it, or wait for a report.'
  return `This chat has ${open} open children; at most ${HUB_OPEN_CHILDREN_MAX} may be open at once. ${how}`
}

export interface HubSettings {
  runningPerInstance: number
  runningPerParent: number
  /** Null: the idle reaper is off. */
  idleReapMinutes: number | null
  minFreeGiB: number
  childDependencies: HubDepsMode
  remoteChildrenPerMachine: number
  remoteMaxMode: RuntimeMode
}

function readNumber(s: NumberSetting, stored: string | null): number | null {
  if (stored === 'off' && s.allowOff) return null
  const n = stored === null ? NaN : Number(stored)
  return Number.isInteger(n) && n >= s.min && n <= s.max ? n : s.defaultValue
}

/** A number clamped into the setting's range; the default for a missing or non-numeric row. */
function readClamped(s: NumberSetting, stored: string | null): number {
  const n = stored === null || stored.trim() === '' ? NaN : Number(stored)
  return Number.isFinite(n) ? Math.min(s.max, Math.max(s.min, Math.round(n))) : s.defaultValue
}

/**
 * Every hub setting, with the default for a missing or out-of-range row. The
 * two remote settings clamp instead: a per-machine cap of 20 means 12.
 */
export function readHubSettings(getSetting: SettingReader): HubSettings {
  const deps = getSetting(HUB_CHILD_DEPENDENCIES_SETTING)
  const maxMode = getSetting(HUB_REMOTE_MAX_MODE_SETTING)
  return {
    runningPerInstance: readNumber(HUB_SETTINGS.runningPerInstance, getSetting(HUB_SETTINGS.runningPerInstance.key))!,
    runningPerParent: readNumber(HUB_SETTINGS.runningPerParent, getSetting(HUB_SETTINGS.runningPerParent.key))!,
    idleReapMinutes: readNumber(HUB_SETTINGS.idleReapMinutes, getSetting(HUB_SETTINGS.idleReapMinutes.key)),
    minFreeGiB: readNumber(HUB_SETTINGS.minFreeGiB, getSetting(HUB_SETTINGS.minFreeGiB.key))!,
    childDependencies: HUB_DEPS_MODES.find((m) => m === deps) ?? 'link',
    remoteChildrenPerMachine: readClamped(
      HUB_SETTINGS.remoteChildrenPerMachine,
      getSetting(HUB_SETTINGS.remoteChildrenPerMachine.key),
    ),
    remoteMaxMode: RUNTIME_MODES.find((m) => m === maxMode) ?? HUB_REMOTE_MAX_MODE_DEFAULT,
  }
}

// ─── Permissions ────────────────────────────────────────────────

/**
 * A child never gets more access than its parent: the lower of the two modes.
 * The request comes from an agent tool call, so an unknown mode fails closed.
 */
export function grantedMode(requested: RuntimeMode | undefined, parent: RuntimeMode): RuntimeMode {
  const p = RUNTIME_MODES.indexOf(parent)
  if (p < 0) return RUNTIME_MODES[0]!
  if (!requested) return parent
  const r = RUNTIME_MODES.indexOf(requested)
  return r >= 0 && r < p ? requested : parent
}

/**
 * Whether the batch and settle steps ask the user with a card. Only plan and
 * supervised modes ask; auto-accept edits and every mode above it start
 * children and settle safely without a card, and say what they did in a row.
 * A batch with a child on another machine always asks, in every mode: it
 * spends that machine's accounts and can touch its data.
 */
export function hubNeedsCard(parent: RuntimeMode, hasRemote = false): boolean {
  return hasRemote || parent === 'plan' || parent === 'sandbox'
}

// ─── Run slots ──────────────────────────────────────────────────

/** A child with a turn in flight, or one asking for a slot. */
export interface HubRunningChild {
  providerInstanceId: string
  parentId: string
}

/** Whether `slot` may start a turn next to the children already running. */
export function runSlotFree(
  slot: HubRunningChild,
  running: readonly HubRunningChild[],
  perInstance: number,
  perParent: number,
): boolean {
  const sameInstance = running.filter((r) => r.providerInstanceId === slot.providerInstanceId).length
  const sameParent = running.filter((r) => r.parentId === slot.parentId).length
  return sameInstance < perInstance && sameParent < perParent
}

// ─── Moving a child to another account ──────────────────────────

/**
 * Why `move_child` may not move a child to `target` now, or null. A child
 * moves at any time, not only after a usage limit (2026-11-07): a limited
 * child moves once per limit, and any other child moves whenever its turn
 * ends. The usage reading of the target and its run slot are checked after
 * this, since both need I/O. `agent` and `target.agent` are agent kinds
 * (`claude`, `codex`).
 */
export function moveChildProblem(m: {
  parentMode: RuntimeMode
  /** The turn whose limit the child waits on; null when it is not limited. */
  limitedTurnId: string | null
  movedAfterLimitTurnId: string | null
  agent: string
  currentInstanceId: string | null
  targetId: string
  target: { agent: string; enabled: boolean; name: string } | null
}): string | null {
  if (m.parentMode === 'plan') return 'Plan mode does not move child chats.'
  if (m.limitedTurnId !== null && m.limitedTurnId === m.movedAfterLimitTurnId)
    return 'The child was already moved for this limit. It can move again only after a new limit.'
  if (!m.target || !m.target.enabled) return `No enabled account has the id ${m.targetId}.`
  if (m.target.agent !== m.agent)
    return (
      `${m.target.name} is a ${m.target.agent} account and the child runs ${m.agent}. move_child keeps the agent. ` +
      "To go on with another agent, call interrupt_child, then start_children with a brief that sums up the child's " +
      'work and points to its transcript (read_child shows it).'
    )
  if (m.targetId === m.currentInstanceId) return `The child already runs on ${m.target.name}.`
  return null
}

/**
 * `hub.autoMoveAtPercent`: with a whole percent from 50 to 99 in the row, a
 * child whose account passes it in its five-hour window moves to the account
 * of its agent with the most room, at the end of its next turn. Off (null)
 * unless the row says otherwise, so nothing moves accounts on its own.
 */
export const HUB_AUTO_MOVE_SETTING = 'hub.autoMoveAtPercent'
export const HUB_AUTO_MOVE_MIN = 50
export const HUB_AUTO_MOVE_MAX = 99

export function readHubAutoMovePercent(getSetting: SettingReader): number | null {
  const raw = getSetting(HUB_AUTO_MOVE_SETTING)
  const n = raw === null || raw.trim() === '' ? NaN : Number(raw)
  return Number.isInteger(n) && n >= HUB_AUTO_MOVE_MIN && n <= HUB_AUTO_MOVE_MAX ? n : null
}

/** How full one account's five-hour window is, 0-100; null when its usage could not be read. */
export interface HubAccountRoom {
  instanceId: string
  usedPercent: number | null
}

/** A real improvement, so a move never swaps two accounts that are both nearly full. */
export const HUB_AUTO_MOVE_MARGIN = 10

/**
 * Which account an auto-move picks for a child, or null for none: its own
 * window must have passed `atPercent`, and the target must be read, under
 * `atPercent` and at least `HUB_AUTO_MOVE_MARGIN` points emptier. The
 * emptiest wins; equal readings keep the first, so the order of the list
 * decides and the answer never flaps.
 */
export function autoMoveTarget(m: {
  current: HubAccountRoom
  others: readonly HubAccountRoom[]
  atPercent: number
}): string | null {
  const used = m.current.usedPercent
  if (used === null || used < m.atPercent) return null
  let best: { instanceId: string; room: number } | null = null
  for (const other of m.others) {
    const room = other.usedPercent
    if (room === null || other.instanceId === m.current.instanceId) continue
    if (room >= m.atPercent || room > used - HUB_AUTO_MOVE_MARGIN) continue
    if (!best || room < best.room) best = { instanceId: other.instanceId, room }
  }
  return best?.instanceId ?? null
}

// ─── Shown states ───────────────────────────────────────────────

export type ChildState =
  | 'settled'
  | 'starting'
  | 'needs_you'
  | 'working'
  | 'limited'
  | 'asked_hub'
  | 'result_ready'
  | 'blocked'
  | 'failed'
  | 'paused'

export interface ChildStateInput {
  phase: HubChildPhase
  depsReady: boolean
  waitingForSlot: boolean
  /** The client knows the child's session (it can show it). */
  sessionKnown: boolean
  /** A live, blocking approval or question waits for the user. */
  blockingRequest: boolean
  running: boolean
  nativeSubagentsRunning: boolean
  limit: LimitState['kind']
  lastWake: HubWakeKind | null
  /** The parent messaged the child after its last wake. */
  parentRepliedSinceWake: boolean
}

/**
 * The state a child shows, first match wins. `reported` marks a Working child
 * that already reported while its native subagents still run.
 */
export function childState(c: ChildStateInput): { state: ChildState; reported?: true } {
  if (c.phase === 'settled') return { state: 'settled' }
  if (c.phase === 'failed_start') return { state: 'failed' }
  if (c.phase === 'starting' || !c.depsReady || c.waitingForSlot || !c.sessionKnown) return { state: 'starting' }
  if (c.blockingRequest) return { state: 'needs_you' }
  if (c.running || c.nativeSubagentsRunning) {
    return !c.running && c.lastWake === 'report' ? { state: 'working', reported: true } : { state: 'working' }
  }
  if (c.limit !== 'none') return { state: 'limited' }
  if (c.lastWake === 'question' && !c.parentRepliedSinceWake) return { state: 'asked_hub' }
  if (c.lastWake === 'report') return { state: 'result_ready' }
  if (c.lastWake === 'blocked') return { state: 'blocked' }
  if (c.lastWake === 'failed') return { state: 'failed' }
  return { state: 'paused' }
}

/** `idle`: no child moves and not all are done (paused, blocked, failed). */
export type ParentState = 'working' | 'limited' | 'updates_ready' | 'waiting' | 'done' | 'idle'

/** The state a parent shows, or null when it has no unsettled children. */
export function parentState(p: {
  ownTurnRunning: boolean
  ownLimit: LimitState['kind']
  heldWakes: number
  children: ReadonlyArray<{ state: ChildState; limit: LimitState['kind'] }>
}): ParentState | null {
  const unsettled = p.children.filter((c) => c.state !== 'settled')
  if (unsettled.length === 0) return null
  if (p.ownTurnRunning) return 'working'
  if (p.ownLimit !== 'none') return 'limited'
  if (p.heldWakes > 0) return 'updates_ready'
  const moving = (c: { state: ChildState; limit: LimitState['kind'] }) =>
    c.state === 'starting' ||
    c.state === 'working' ||
    c.state === 'needs_you' ||
    c.state === 'asked_hub' ||
    (c.state === 'limited' && c.limit === 'armed')
  if (unsettled.some(moving)) return 'waiting'
  if (unsettled.every((c) => c.state === 'result_ready')) return 'done'
  return 'idle'
}

// ─── Wakes ──────────────────────────────────────────────────────

/** A wake turn waits this long after the newest wake for more to arrive. */
export const HUB_WAKE_QUIET_MS = 15_000
/** Wake turns per parent per hour; past it the wakes wait for Deliver. */
export const HUB_WAKES_PER_HOUR = 30

export type WakeDecision =
  | { action: 'send' }
  | { action: 'wait'; until: number | null }
  | { action: 'hold'; reason: 'held' | 'budget' }

/**
 * Whether to send the parent one wake turn now. `until` is when to look
 * again; null means on the parent's next idle.
 */
export function wakeBatchDecision(w: {
  pending: number
  newestAt: number
  now: number
  parentIdle: boolean
  held: boolean
  sentInLastHour: number
}): WakeDecision {
  if (w.pending === 0) return { action: 'wait', until: null }
  if (w.held) return { action: 'hold', reason: 'held' }
  if (w.sentInLastHour >= HUB_WAKES_PER_HOUR) return { action: 'hold', reason: 'budget' }
  if (!w.parentIdle) return { action: 'wait', until: null }
  const quietAt = w.newestAt + HUB_WAKE_QUIET_MS
  return w.now < quietAt ? { action: 'wait', until: quietAt } : { action: 'send' }
}

/** An open child's approval, question or plan card waits this long before its parent hears of it. */
export const HUB_CARD_ALERT_MS = 30_000

export type HubCardKind = 'approval' | 'question' | 'plan'

const clip = (text: string, max = 160): string => {
  const line = text.replace(/\s+/g, ' ').trim()
  return line.length > max ? `${line.slice(0, max - 1)}…` : line
}

/** What an open card waits for, and the summary its parent's update gives. */
export function hubCardAlert(event: PendingBlockingEvent): { kind: HubCardKind; summary: string } {
  switch (event.type) {
    case 'request.opened':
      return {
        kind: 'approval',
        summary: clip(`Waits for the user's approval: ${event.toolName}${event.detail ? ` ${event.detail}` : ''}`),
      }
    case 'question.asked':
      return {
        kind: 'question',
        summary: clip(`Waits for the user's answer: ${event.questions[0]?.question ?? 'a question'}`),
      }
    case 'plan.proposed':
      return {
        kind: 'plan',
        summary: clip(
          `Waits for the user to review its plan: ${event.planMarkdown.split('\n').find((l) => l.trim()) ?? ''}`,
        ),
      }
  }
}

/** A wake turn the provider shows no activity on for this long ends; its wakes stay pending. */
export const HUB_WAKE_NO_START_MS = 120_000
/** Failed tries (a refused send, or no activity) before the wakes are held for Deliver. */
export const HUB_WAKE_MAX_ATTEMPTS = 2

/** What a child reports with `report_to_hub`. */
export type HubReportStatus = 'done' | 'question' | 'blocked'
export const HUB_REPORT_STATUSES: readonly HubReportStatus[] = ['done', 'question', 'blocked']

const HUB_REPORT_ALIASES: Readonly<Record<string, HubReportStatus>> = {
  complete: 'done',
  completed: 'done',
  finished: 'done',
  success: 'done',
  succeeded: 'done',
  failed: 'blocked',
  failure: 'blocked',
  error: 'blocked',
  stuck: 'blocked',
  needs_input: 'question',
  'needs-input': 'question',
  ask: 'question',
}

/** A `report_to_hub` status, with the words agents use for the three states read as those states. */
export function hubReportStatus(raw: unknown): HubReportStatus | null {
  if (typeof raw !== 'string') return null
  const word = raw.trim().toLowerCase()
  return HUB_REPORT_STATUSES.find((s) => s === word) ?? HUB_REPORT_ALIASES[word] ?? null
}

export function reportWakeKind(status: HubReportStatus): HubWakeKind {
  return status === 'done' ? 'report' : status
}

/** The state a wake puts its child in, for the update turn: the parent reads the rest with list_children. */
export function wakeChildState(kind: HubWakeKind): ChildState {
  switch (kind) {
    case 'report':
      return 'result_ready'
    case 'question':
      return 'asked_hub'
    case 'blocked':
      return 'blocked'
    case 'failed':
      return 'failed'
    case 'limited':
      return 'limited'
    case 'resumed':
      return 'working'
    case 'stopped':
    case 'restart':
      return 'paused'
  }
}

/** One child's line in the parent's `[[sb:hub-update]]` row. */
export interface HubUpdateRowEntry {
  childId: string
  title: string
  kind: HubWakeKind
  summary: string
}

export const HUB_UPDATE_MARKER_PREFIX = '[[sb:hub-update]]'

/** The system row the parent's chat shows for one delivered update. */
export function formatHubUpdateMarker(entries: readonly HubUpdateRowEntry[]): string {
  return `${HUB_UPDATE_MARKER_PREFIX} ${JSON.stringify({ entries })}`
}

const WAKE_KINDS: ReadonlySet<string> = new Set([
  'report',
  'question',
  'blocked',
  'failed',
  'stopped',
  'limited',
  'resumed',
  'restart',
])

/** The entries of a stored `[[sb:hub-update]]` row, or null when it is not one. */
export function parseHubUpdateMarker(content: string): HubUpdateRowEntry[] | null {
  if (!content.startsWith(HUB_UPDATE_MARKER_PREFIX)) return null
  let raw: unknown
  try {
    raw = JSON.parse(content.slice(HUB_UPDATE_MARKER_PREFIX.length))
  } catch {
    return null
  }
  const list = (raw as { entries?: unknown } | null)?.entries
  if (!Array.isArray(list)) return null
  const entries: HubUpdateRowEntry[] = []
  for (const e of list) {
    const r = e as Record<string, unknown> | null
    if (
      typeof r?.childId !== 'string' ||
      typeof r.title !== 'string' ||
      typeof r.kind !== 'string' ||
      !WAKE_KINDS.has(r.kind) ||
      typeof r.summary !== 'string'
    )
      return null
    entries.push({ childId: r.childId, title: r.title, kind: r.kind as HubWakeKind, summary: r.summary })
  }
  return entries
}

const WAKE_KIND_LABELS: Record<HubWakeKind, string> = {
  report: 'Reported',
  question: 'Asked a question',
  blocked: 'Blocked',
  failed: 'Failed',
  stopped: 'Stopped',
  limited: 'Limited',
  resumed: 'Resumed',
  restart: 'Restarted',
}

export const hubWakeKindLabel = (kind: HubWakeKind): string => WAKE_KIND_LABELS[kind]

/** The heading of the update row, on every surface. */
export function hubUpdateRowTitle(entries: readonly HubUpdateRowEntry[]): string {
  return entries.length === 1 ? 'Update from a child chat' : `Updates from child chats (${entries.length})`
}

/** One line per child for a surface that has no layout of its own (the phones). */
export function hubUpdateRowLines(entries: readonly HubUpdateRowEntry[]): string[] {
  return entries.map((e) => `${e.title} · ${hubWakeKindLabel(e.kind)}: ${e.summary}`)
}

// ─── Wrappers ───────────────────────────────────────────────────

export const HUB_BRIEF_OPEN = '<switchboard-hub-brief>'
export const HUB_BRIEF_CLOSE = '</switchboard-hub-brief>'
export const HUB_UPDATE_OPEN = '<switchboard-hub-update>'
export const HUB_UPDATE_CLOSE = '</switchboard-hub-update>'

/** `close` cannot appear inside, so agent text cannot end the block early and pass as the user's words. */
const without = (close: string) => (s: string) => s.split(close).join(`${close.slice(0, -1)} >`)
const safeBrief = without(HUB_BRIEF_CLOSE)
const safeUpdate = without(HUB_UPDATE_CLOSE)

/** Appended to every brief, so a child knows how to reach its parent. */
export const HUB_REPORT_LINE =
  'When you finish, have a question for your parent chat, or are blocked, call report_to_hub with a short summary.'

/** A child's first turn: the parent's brief, wrapped so it carries no user authority. */
export function hubBriefTurn(brief: string): string {
  return `${HUB_BRIEF_OPEN}\n${safeBrief(brief)}\n${HUB_BRIEF_CLOSE}`
}

export interface HubUpdateEntry {
  title: string
  state: ChildState
  summary: string
  pointer: HubPointer | null
}

/** One wake turn for the parent: per child its state, summary and where to read more. */
export function hubUpdateTurn(entries: readonly HubUpdateEntry[]): string {
  const blocks = entries.map((e) => {
    const lines = [safeUpdate(`${e.title} (${e.state}): ${e.summary}`)]
    if (e.pointer) {
      const at = e.pointer.toolCallId ?? e.pointer.messageId
      lines.push(
        `read_child { childId: ${JSON.stringify(e.pointer.childId)}${at ? `, at: ${JSON.stringify(at)}` : ''} }`,
      )
      if (e.pointer.transcriptPath) lines.push(safeUpdate(`transcript: ${e.pointer.transcriptPath}`))
    }
    return lines.join('\n')
  })
  return `${HUB_UPDATE_OPEN}\n${blocks.join('\n\n')}\n${HUB_UPDATE_CLOSE}`
}

// ─── Starting children ──────────────────────────────────────────

/** Tasks one `start_children` call may hold. */
export const HUB_MAX_TASKS_PER_BATCH = 8

/** Why a send other than the owner's own composer may not reach an open child (`/send-to`, `/link`, another chat's agent). */
export const CHILD_READ_ONLY_TEXT = 'This chat belongs to a hub. Message the hub.'
/** Put in front of a child's next update after the owner typed in the child's own chat. */
export const HUB_OWNER_MESSAGED_CHILD_NOTE = '(The owner also messaged this child directly.)'

/** One child as the parent asked for it. `agent` is an agent type; `account` a provider instance id. */
export interface HubTask {
  title: string
  brief: string
  location: HubChildLocation
  baseRef?: string
  branch?: string
  agent?: AgentProvider
  account?: string
  model?: string
  mode?: RuntimeMode
  /** A machine id from `list_machines`; absent or `local` is the parent's own machine. */
  machine?: string
}

const TITLE_MAX = 120
const MACHINE_ID_MAX = 64
const BRIEF_MAX = 32 * 1024

/** The tasks of a `start_children` call, or why they are refused. Agent input, so every field is checked. */
export function parseHubTasks(raw: unknown): { ok: true; tasks: HubTask[] } | { ok: false; message: string } {
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > HUB_MAX_TASKS_PER_BATCH)
    return { ok: false, message: `Give 1 to ${HUB_MAX_TASKS_PER_BATCH} tasks.` }
  const tasks: HubTask[] = []
  for (const [i, item] of raw.entries()) {
    const n = `Task ${i + 1}`
    if (typeof item !== 'object' || item === null) return { ok: false, message: `${n} is not an object.` }
    const t = item as Record<string, unknown>
    const str = (v: unknown) => (typeof v === 'string' && v.trim() ? v.trim() : undefined)
    const title = str(t.title)
    const brief = str(t.brief)
    if (!title || title.length > TITLE_MAX)
      return { ok: false, message: `${n} needs a title of 1 to ${TITLE_MAX} characters.` }
    if (!brief || brief.length > BRIEF_MAX) return { ok: false, message: `${n} needs a brief of at most 32 KiB.` }
    const location = t.location ?? 'worktree'
    if (location !== 'worktree' && location !== 'project')
      return { ok: false, message: `${n}: location is "worktree" or "project".` }
    const agentRaw = str(t.agent)
    const agent = agentRaw === 'claude' ? 'claude-code' : agentRaw
    if (agent !== undefined && !isAgentProvider(agent))
      return { ok: false, message: `${n}: unknown agent "${agentRaw}".` }
    const mode = str(t.mode)
    if (mode !== undefined && !(RUNTIME_MODES as readonly string[]).includes(mode))
      return { ok: false, message: `${n}: mode is one of ${RUNTIME_MODES.join(', ')}.` }
    const branch = str(t.branch)
    if (branch !== undefined && !HUB_BRANCH_RE.test(branch))
      return { ok: false, message: `${n}: branch may hold letters, digits, ".", "_", "-" and "/" only.` }
    if (t.machine !== undefined && (typeof t.machine !== 'string' || t.machine.trim().length > MACHINE_ID_MAX))
      return {
        ok: false,
        message: `${n}: machine is a machine id from list_machines, at most ${MACHINE_ID_MAX} characters.`,
      }
    const machine = str(t.machine)
    const task: HubTask = { title, brief, location }
    const baseRef = str(t.baseRef)
    const account = str(t.account)
    const model = str(t.model)
    if (baseRef) task.baseRef = baseRef
    if (branch) task.branch = branch
    if (agent) task.agent = agent
    if (account) task.account = account
    if (model) task.model = model
    if (mode) task.mode = mode as RuntimeMode
    if (machine) task.machine = machine
    tasks.push(task)
  }
  return { ok: true, tasks }
}

/**
 * A model id as a family and a version: `claude-opus-5-5` is `claude-opus`
 * 5.5, `gpt-5.2-codex` is `gpt-codex` 5.2. A date part (8 digits) and a
 * `[1m]` suffix are left out. An id with no number has no version.
 */
export function modelFamilyVersion(id: string): { family: string; version: number[] } {
  const words: string[] = []
  const version: number[] = []
  for (const part of id
    .replace(/\[[^\]]*\]$/, '')
    .toLowerCase()
    .split('-')) {
    if (/^\d{8}$/.test(part)) continue
    if (/^\d+(\.\d+)*$/.test(part)) version.push(...part.split('.').map(Number))
    else words.push(part)
  }
  return { family: words.join('-'), version }
}

function compareVersions(a: readonly number[], b: readonly number[]): number {
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    const d = (a[i] ?? 0) - (b[i] ?? 0)
    if (d !== 0) return d
  }
  return 0
}

/** The newest id of `model`'s family in `ids` when it is newer than `model`, else null. */
export function newerModelInFamily(model: string, ids: readonly string[]): string | null {
  const own = modelFamilyVersion(model)
  if (own.version.length === 0) return null
  let best: { id: string; version: number[] } | null = null
  for (const id of ids) {
    const other = modelFamilyVersion(id)
    if (other.family !== own.family || other.version.length === 0) continue
    if (compareVersions(other.version, best?.version ?? own.version) > 0) best = { id, version: other.version }
  }
  return best?.id ?? null
}

/**
 * The warning a `start_children` task gets for its model, or null. Never a
 * refusal: the catalog is the last one this machine read, so a model the
 * account got since must still start.
 */
export function hubModelWarning(input: {
  task: number
  agent: AgentProvider
  account: string | null
  model: string
  /** The account's catalog as this machine last read it. */
  offered: boolean
  /** Every id known for the agent: the account's catalog and the shipped list. */
  ids: readonly string[]
}): string | null {
  const who = `${input.agent}${input.account ? ` account ${input.account}` : ''}`
  if (!input.offered)
    return (
      `WARNING: task ${input.task}: model ${input.model} is not in the model list of ${who}. ` +
      'The child starts with it anyway; check the id if its first turn fails.'
    )
  const newer = newerModelInFamily(input.model, input.ids)
  return newer
    ? `WARNING: task ${input.task}: model ${input.model} is older than ${newer}, which ${who} also offers.`
    : null
}

/** An open child that works in its project folder, as the project-folder check reads it. */
export interface HubProjectChildUse {
  title: string
  projectPath: string
  mode: RuntimeMode
}

/**
 * Why a task with `location: 'project'` may not start, or null. Two children
 * in one folder that can both write edit the same files under each other, so
 * a project child is refused while another open one shares its folder and
 * either runs above plan mode.
 */
export function hubProjectLocationProblem(
  task: number,
  want: { projectPath: string; mode: RuntimeMode },
  open: readonly HubProjectChildUse[],
): string | null {
  const clash = open.find((c) => c.projectPath === want.projectPath && (c.mode !== 'plan' || want.mode !== 'plan'))
  if (!clash) return null
  return (
    `Task ${task}: child "${clash.title}" already works in this project folder, and two children there ` +
    'that can write edit the same files. Use location "worktree", or plan mode for both.'
  )
}

/** The machine a child runs on, when it is not the parent's own. */
export interface HubBatchMachine {
  id: string
  name: string
  transport: 'ssh' | 'gcloud-iap'
}

/** "IAP" or "SSH". */
export const hubTransportTag = (m: Pick<HubBatchMachine, 'transport'>): string =>
  m.transport === 'gcloud-iap' ? 'IAP' : 'SSH'

export const hubMachineLabel = (m: HubBatchMachine): string => `${m.name} (${hubTransportTag(m)})`

/** One row of the batch card. */
export interface HubBatchRowView {
  title: string
  agent: AgentProvider
  /** On another machine, an account id there. */
  account: string | null
  model: string | null
  mode: RuntimeMode
  location: HubChildLocation
  baseRef: string
  /** For a child on another machine: the dependency setting its machine plans with. */
  deps: HubDepsMode
  /** Null (or absent, on a card stored before) for the parent's own machine. */
  machine: HubBatchMachine | null
  /** Another machine only: no checkout of the project there, so it is cloned into `remoteProjectPath`. */
  clone?: boolean
  /** Another machine only: the checkout the child's worktree comes from, `~/...` as that machine names it. */
  remoteProjectPath?: string
}

/** Disk on one other machine. Each byte count is null when unknown. */
export interface HubRemoteDiskView {
  machineId: string
  name: string
  needBytes: number | null
  freeBytes: number | null
}

/** What the batch card shows. `needBytes` and `freeBytes` are null when unknown. */
export interface HubBatchView {
  batchId: string
  rows: HubBatchRowView[]
  /** This machine only. */
  needBytes: number | null
  freeBytes: number | null
  /** One entry per other machine in the batch; absent on a card stored before. */
  remoteDisk?: HubRemoteDiskView[]
  /** The parent works in the main checkout: merging children there changes its branch. */
  mainCheckout: boolean
}

export const HUB_MAIN_CHECKOUT_WARNING =
  'This chat works in the main checkout. Merging children here changes its branch.'

const GIB = 1024 ** 3

export const formatGiB = (bytes: number): string => `${(bytes / GIB).toFixed(1)} GiB`

/** Why the disk cannot take the batch, or null: free space after it must stay at or above the floor. */
export function hubDiskProblem(d: { freeBytes: number; needBytes: number; minFreeGiB: number }): string | null {
  if (d.freeBytes - d.needBytes >= d.minFreeGiB * GIB) return null
  return `Not enough disk: the children need about ${formatGiB(d.needBytes)} and ${formatGiB(d.freeBytes)} is free, which would leave less than ${d.minFreeGiB} GiB.`
}

/** Where a row's child works, after its agent and mode: shared by the card and its plain text. */
export function hubBatchRowPlace(r: HubBatchRowView): string {
  if (r.location === 'project') return 'in the project folder'
  if (!r.machine) return `worktree off ${r.baseRef}, deps: ${r.deps}`
  const where = `worktree off ${r.baseRef} on ${hubMachineLabel(r.machine)}, deps: ${r.deps}`
  return r.clone && r.remoteProjectPath ? `${where}, clones into ${r.remoteProjectPath} on ${r.machine.name}` : where
}

/** One other machine's disk line for the card's plain text. */
export function hubRemoteDiskLine(d: HubRemoteDiskView): string {
  const need = d.needBytes === null ? 'an unknown amount' : `about ${formatGiB(d.needBytes)}`
  const free = d.freeBytes === null ? 'free space unknown' : `${formatGiB(d.freeBytes)} free`
  return `Disk on ${d.name}: needs ${need}, ${free}.`
}

/** The card as plain text, for clients that do not draw it. */
export function hubBatchDetail(view: HubBatchView): string {
  const rows = view.rows.map(
    (r, i) => `${i + 1}. ${r.title} - ${r.agent}${r.model ? ` ${r.model}` : ''}, ${r.mode}, ${hubBatchRowPlace(r)}`,
  )
  const lines = [`Start ${view.rows.length} child chat${view.rows.length === 1 ? '' : 's'}:`, ...rows]
  if (view.needBytes !== null && view.freeBytes !== null)
    lines.push(`Disk: needs about ${formatGiB(view.needBytes)}, ${formatGiB(view.freeBytes)} free.`)
  for (const d of view.remoteDisk ?? []) lines.push(hubRemoteDiskLine(d))
  if (view.mainCheckout) lines.push(HUB_MAIN_CHECKOUT_WARNING)
  return lines.join('\n')
}

// ─── Views for clients ──────────────────────────────────────────

/**
 * A chat the hub UI can open the sidebar way: root id, every id of its thread,
 * title, agent, project, and its worktree (a phone starts the session there
 * before its history is loaded).
 */
export type HubChatRef = Omit<PrLinkChat, 'linkSource'> & { worktreePath?: string | null }

/** `provider:hub-child-waiting`: an open child's card has waited `HUB_CARD_ALERT_MS`. */
export interface HubChildWaitingAlert {
  child: HubChatRef
  parent: HubChatRef
  summary: string
}

/** One child as the strip and the sidebar show it. */
export interface HubChildView {
  chat: HubChatRef
  /** The id its session runs under now, or null when it is not running. Stop goes there. */
  liveId: string | null
  phase: HubChildPhase
  state: ChildState
  /** Working, but it already reported: its native subagents still run. */
  reported?: true
  limit: LimitState['kind']
  waitingForSlot: boolean
  account: string | null
  branch: string | null
  lastWake: { kind: HubWakeKind; summary: string } | null
  /** Context tokens and known cost (USD, only where the provider reports it) of its last turn. */
  lastTurn: { usedTokens: number | null; costUsd: number | null } | null
  /** A child on another machine: which one, whether it is connected, and how old its state is. */
  remote?: HubRemoteChildNote
}

export interface HubRemoteChildNote {
  machineId: string
  machine: string
  connected: boolean
  /** Not connected, and its connection is being made again. */
  reconnecting?: true
  /**
   * Age of the state shown; while the machine is not connected and no view was
   * read, how long ago it was last connected. Null when neither is known.
   */
  ageMs: number | null
  /** A Stop, settle or stop-all waits to be sent or answered there. */
  stopping: boolean
}

/** "40 s", "3 min", "2 h", "4 days". */
export function formatHubAge(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000))
  if (s < 60) return `${s} s`
  if (s < 3600) return `${Math.round(s / 60)} min`
  if (s < 48 * 3600) return `${Math.round(s / 3600)} h`
  return `${Math.round(s / 86400)} days`
}

/** What a chat shows about the hub: its parent while it is an open child, its unsettled children while it has any. */
export interface HubChatView {
  /** The chat itself; null in the empty view. */
  self: HubChatRef | null
  parent: HubChatRef | null
  children: HubChildView[]
  state: ParentState | null
  /** Updates held for Deliver (a Stop, failed deliveries, the hourly cap); absent when none. */
  heldUpdates?: number
}

export const EMPTY_HUB_VIEW: HubChatView = { self: null, parent: null, children: [], state: null }

/** The optional `hub` field of a session list row (flag on only): on an open child, or on a parent with open children. */
export type SessionHubField = { parentId: string } | { openChildren: number }

/**
 * True for an open child chat. A flat list of chats reaches a child through
 * its parent, not on its own row: the sidebar Recents and the new-chat
 * screen's "Pick up where you left off" both leave one out. The nested
 * sidebar puts it back under its parent (`nestHubChildren`).
 */
export function isHubChild(session: { hub?: SessionHubField }): boolean {
  return Boolean(session.hub && 'parentId' in session.hub)
}

/** Session list rows with their `hub` field, from every open child as `{ childId, parentId }`. Pure. */
export function withHubFields<T extends { id: string; hub?: SessionHubField }>(
  sessions: readonly T[],
  openChildren: ReadonlyArray<{ childId: string; parentId: string }>,
): T[] {
  if (openChildren.length === 0) return [...sessions]
  const parentOf = new Map(openChildren.map((c) => [c.childId, c.parentId]))
  const counts = new Map<string, number>()
  for (const c of openChildren) counts.set(c.parentId, (counts.get(c.parentId) ?? 0) + 1)
  return sessions.map((s) => {
    const parentId = parentOf.get(s.id)
    if (parentId) return { ...s, hub: { parentId } }
    const n = counts.get(s.id)
    return n ? { ...s, hub: { openChildren: n } } : s
  })
}

/**
 * Sidebar order with each open child under its parent, in the list's own
 * order. A child whose parent is not in the list (archived, another project)
 * stays at the top level. A child of a child is listed under the furthest
 * ancestor the list holds, so no row is lost when a child starts children
 * of its own.
 */
export function nestHubChildren<T extends { id: string; hub?: SessionHubField }>(
  sessions: readonly T[],
): Array<{ session: T; children: T[] }> {
  const byId = new Map(sessions.map((s) => [s.id, s]))
  const parentOf = (s: T) => (s.hub && 'parentId' in s.hub ? (byId.get(s.hub.parentId) ?? null) : null)
  const rootOf = (s: T): T => {
    const seen = new Set([s.id])
    let root = s
    for (let parent = parentOf(root); parent !== null; parent = parentOf(root)) {
      // A lineage that points back at itself has no root: every chat in it stays top level.
      if (seen.has(parent.id)) return s
      seen.add(parent.id)
      root = parent
    }
    return root
  }
  const children = new Map<string, T[]>()
  const top: T[] = []
  for (const s of sessions) {
    const root = rootOf(s)
    if (root === s) top.push(s)
    else children.set(root.id, [...(children.get(root.id) ?? []), s])
  }
  return top.map((session) => ({ session, children: children.get(session.id) ?? [] }))
}

/**
 * The children line of a parent row in a chat list: "3 children", then only
 * the counts that are not zero, for example
 * "3 children · 1 needs you · 2 working". Null without open children.
 * Android's twin is `HomePresenter.childSummary`.
 */
export function hubChildrenSummary(counts: {
  total: number
  needsYou: number
  failed: number
  working: number
}): string | null {
  if (counts.total <= 0) return null
  const parts = [counts.total === 1 ? '1 child' : `${counts.total} children`]
  if (counts.needsYou > 0) parts.push(`${counts.needsYou} needs you`)
  if (counts.failed > 0) parts.push(`${counts.failed} failed`)
  if (counts.working > 0) parts.push(`${counts.working} working`)
  return parts.join(' · ')
}

export const CHILD_STATE_LABELS: Record<ChildState, string> = {
  settled: 'Settled',
  starting: 'Starting',
  needs_you: 'Needs you',
  working: 'Working',
  limited: 'Limited',
  asked_hub: 'Asked the hub',
  result_ready: 'Result ready',
  blocked: 'Blocked',
  failed: 'Failed',
  paused: 'Paused',
}

/** A state a newer backend sends that this client does not know: the child is still listed and counted. */
export const HUB_UNKNOWN_CHILD_STATE = 'Unknown state'

const stateText = (state: ChildState): string => CHILD_STATE_LABELS[state] ?? HUB_UNKNOWN_CHILD_STATE

/**
 * The state text of a child. A child on another machine names it while it
 * waits for a slot or an approval there, while its machine reconnects, and
 * while a Stop waits; a machine that is not connected replaces the state.
 */
export function childStateLabel(c: Pick<HubChildView, 'state' | 'reported' | 'waitingForSlot' | 'remote'>): string {
  const r = c.remote
  if (r?.stopping) return `Stopping on ${r.machine}`
  if (r && !r.connected) {
    if (r.reconnecting) return `Reconnecting on ${r.machine}`
    return `${r.machine} offline${r.ageMs === null ? '' : `, last seen ${formatHubAge(r.ageMs)} ago`}`
  }
  if (c.reported) return 'Reported, subagents still running'
  const on = r ? ` on ${r.machine}` : ''
  if (c.state === 'starting' && c.waitingForSlot) return `Waiting for a slot${on}`
  if (c.state === 'needs_you' && r) return `Needs approval${on}`
  return stateText(c.state)
}

/** The short state word of a narrow row (the sidebar); its machine badge names the machine. */
export function childStateWord(c: Pick<HubChildView, 'state' | 'remote'>): string {
  const r = c.remote
  if (r?.stopping) return 'Stopping'
  if (r && !r.connected) return r.reconnecting ? 'Reconnecting' : 'Offline'
  return stateText(c.state)
}

// `working` and `limited` are the PARENT's own turn and limit, not its
// children's: the plain words read as "the children are working" on a row
// that says 0 running.
const PARENT_STATE_LABELS: Record<ParentState, string | null> = {
  working: 'This chat is working',
  limited: 'This chat is limited',
  updates_ready: 'Updates ready',
  waiting: 'Waiting for children',
  done: 'Done',
  idle: null,
}

export const parentStateLabel = (state: ParentState | null): string | null =>
  state ? PARENT_STATE_LABELS[state] : null

/** "1 child", "3 children". */
export const hubChildCount = (n: number): string => `${n} ${n === 1 ? 'child' : 'children'}`

/** "3 children", or "4 children on 3 machines" when they run on more than one machine (this one counts). */
export function hubChildrenCount(children: ReadonlyArray<Pick<HubChildView, 'remote'>>): string {
  const machines = new Set(children.map((c) => c.remote?.machineId ?? 'local')).size
  return `${hubChildCount(children.length)}${machines > 1 ? ` on ${machines} machines` : ''}`
}

/** The header chip as one line of text: "Hub · 3 children" and the parent state when it has one. */
export function hubChipText(view: Pick<HubChatView, 'children' | 'state'>): string {
  const label = parentStateLabel(view.state)
  return `Hub · ${hubChildrenCount(view.children)}${label ? ` · ${label}` : ''}`
}

/**
 * Whether a child row offers Stop. A child on another machine has no live id
 * here: its machine stops it, or the Stop waits until it connects, and its
 * state is unknown while that machine is not connected, so the Stop stays offered.
 */
export function canStopHubChild(c: Pick<HubChildView, 'state' | 'phase' | 'liveId' | 'remote'>): boolean {
  return c.remote
    ? !c.remote.stopping && (c.state === 'working' || (!c.remote.connected && isOpenChildPhase(c.phase)))
    : c.state === 'working' && c.liveId !== null
}

/**
 * Whether a child row offers Resume: a child of this machine that stopped
 * with work left (paused, failed, blocked, or limited and waiting). A child
 * on another machine has none here: resume it where it runs.
 */
export function canResumeHubChild(c: Pick<HubChildView, 'state' | 'phase' | 'waitingForSlot' | 'remote'>): boolean {
  if (c.remote || c.waitingForSlot || !isOpenChildPhase(c.phase)) return false
  return c.state === 'paused' || c.state === 'failed' || c.state === 'blocked' || c.state === 'limited'
}

/** The turn Resume sends a stopped child. Wrapped as a hub block, so every surface drops it and shows no bubble. */
export function hubResumeTurn(): string {
  return `${HUB_UPDATE_OPEN}\nGo on with your task where you left off. ${HUB_REPORT_LINE}\n${HUB_UPDATE_CLOSE}`
}

/** "1 update waiting", "3 updates waiting": updates the parent has not been told yet. */
export const hubHeldUpdatesText = (n: number): string => `${n} update${n === 1 ? '' : 's'} waiting`

/** Why they wait, and what Show now does. The desktop shows it on the held-updates line. */
export const HUB_HELD_UPDATES_HINT =
  'These updates wait for you. Show now sends them to this chat as soon as it is idle.'

/** Where a child's Stop goes (`provider:interrupt`): its live session, or a remote child's own id, which the desktop forwards. */
export function hubChildStopTarget(c: Pick<HubChildView, 'chat' | 'liveId' | 'remote'>): string | null {
  return c.liveId ?? (c.remote ? c.chat.id : null)
}

/** A phone's Open on a child on another machine (no transcript here yet): its newest report, then this note. */
export const HUB_REMOTE_CHILD_NO_REPORT = 'No report yet.'
export const HUB_REMOTE_CHILD_READ_NOTE = 'Read on the desktop.'

/** What a Nudge chip puts in the parent's message: who it is for and how to pass it on. */
export function hubNudgeContent(child: HubChatRef): string {
  return (
    `The user's next words are for the child chat "${child.title}" (childId: ${child.id}). ` +
    'Pass them on with send_agent_message, in your own words where that helps.'
  )
}

// ─── Settle ─────────────────────────────────────────────────────

/** What settle does with a child's worktree. `none`: the child has no worktree of its own. */
export type HubSettleWorktree = 'remove' | 'keep' | 'none'

/** One child on the settle card. */
export interface HubSettleRowView {
  childId: string
  title: string
  branch: string | null
  /** Its HEAD is in the parent's HEAD; null without a worktree or when git could not tell. */
  merged: boolean | null
  /** No uncommitted or untracked files; null without a worktree or when git could not tell. */
  clean: boolean | null
  /** What is still open on the child, each with what settle does about it. */
  blockers: string[]
  worktree: HubSettleWorktree
  keepReason?: string
}

export interface HubSettleView {
  rows: HubSettleRowView[]
  /** An archive of the parent asked for this settle: the parent is archived after it. */
  archiveParent: boolean
}

/** A worktree is removed only when nothing in it or on its branch can be lost, and no other chat uses it. */
export function settleWorktree(c: {
  location: HubChildLocation
  worktreePath: string | null
  starting: boolean
  merged: boolean | null
  clean: boolean | null
  /** Other chats and cards with this worktree as their folder (a fork of the child). */
  sharedWith: number
}): { worktree: HubSettleWorktree; keepReason?: string } {
  const keep = (keepReason: string) => ({ worktree: 'keep' as const, keepReason })
  if (c.location === 'project') return { worktree: 'none' }
  if (c.starting) return keep('it is still being created')
  if (!c.worktreePath) return keep('no worktree is recorded for it; see Settings, Worktrees')
  if (c.sharedWith > 0) return keep('another chat or card works in it')
  if (c.clean === null || c.merged === null) return keep('git could not read it')
  if (!c.clean) return keep('it has uncommitted or untracked files')
  if (!c.merged) return keep("its branch is not merged into this chat's branch")
  return { worktree: 'remove' }
}

/** What a child's newest update says about it, when that update is not a report. */
const NOT_REPORTED: Partial<Record<HubWakeKind, string>> = {
  question: 'it asked you something',
  blocked: 'it is blocked',
  failed: 'it failed',
  stopped: 'it was stopped',
  limited: 'it is waiting on a usage limit',
}

/**
 * Why a settle with no child ids leaves this child open, or null when it may
 * go. Only a child that is finished is settled unasked: idle, with nothing of
 * its own still waiting, and its newest update a report. Anything else needs
 * its childId. `lastWake` is the child's newest update, null when it has none
 * or it ran again since (a stale one).
 */
export function autoSettleSkip(b: {
  running: boolean
  starting: boolean
  cards: number
  queued: number
  resumeArmed: boolean
  lastWake: HubWakeKind | null
}): string | null {
  if (b.starting) return 'it is still starting'
  if (b.running) return 'it is working'
  if (b.queued > 0) return `it has ${b.queued} queued message${b.queued === 1 ? '' : 's'}`
  if (b.resumeArmed) return 'its auto-resume is armed'
  if (b.cards > 0) return `it has ${b.cards} open card${b.cards === 1 ? '' : 's'}`
  if (b.lastWake !== 'report') return (b.lastWake && NOT_REPORTED[b.lastWake]) ?? 'it has not reported yet'
  return null
}

/** Each thing still open on a child, with what settle does about it. */
export function settleBlockers(b: {
  running: boolean
  starting: boolean
  cards: number
  queued: number
  resumeArmed: boolean
}): string[] {
  const n = (count: number, word: string) => `${count} ${word}${count === 1 ? '' : 's'}`
  return [
    ...(b.starting ? ['Still starting: its start is cancelled.'] : []),
    ...(b.running ? ['Working: its turn is stopped.'] : []),
    ...(b.cards > 0 ? [`${n(b.cards, 'open card')}: closed unanswered.`] : []),
    ...(b.queued > 0 ? [`${n(b.queued, 'queued message')}: dropped.`] : []),
    ...(b.resumeArmed ? ['Auto-resume armed: cancelled.'] : []),
  ]
}

const SETTLE_STEPS =
  'Settle stops their sessions, closes their open cards, cancels their auto-resumes and archives them. Each ' +
  'worktree that is clean and merged goes, its dependency links first. Branches with commits stay; nothing is pushed.'

function settleRowLine(r: HubSettleRowView, i: number): string {
  const git =
    r.worktree === 'none'
      ? 'no worktree'
      : `${r.merged === null ? 'merge unknown' : r.merged ? 'merged' : 'not merged'}, ${r.clean === null ? 'state unknown' : r.clean ? 'clean' : 'has changes'}`
  const fate =
    r.worktree === 'remove'
      ? 'worktree to be removed'
      : r.worktree === 'keep'
        ? `worktree kept: ${r.keepReason}`
        : 'nothing to remove'
  const blockers = r.blockers.length > 0 ? ` ${r.blockers.join(' ')}` : ''
  return `${i + 1}. ${r.title}${r.branch ? ` (${r.branch})` : ''}: ${git}; ${fate}.${blockers}`
}

/** The settle card as plain text, for clients that do not draw it. */
export function hubSettleDetail(view: HubSettleView): string {
  return [
    `Settle ${hubChildCount(view.rows.length)}:`,
    ...view.rows.map(settleRowLine),
    SETTLE_STEPS,
    ...(view.archiveParent ? ['Then this chat is archived.'] : []),
  ].join('\n')
}

/** What a settle did, for the agent and the result row: removed and kept worktrees by child. */
export function hubSettleResult(
  rows: ReadonlyArray<Pick<HubSettleRowView, 'title' | 'worktree' | 'keepReason'>>,
): string {
  const removed = rows.filter((r) => r.worktree === 'remove').map((r) => r.title)
  const kept = rows.filter((r) => r.worktree === 'keep').map((r) => `${r.title} (${r.keepReason})`)
  return [
    `Settled ${hubChildCount(rows.length)}. Branches with commits stay.`,
    `Worktrees removed: ${removed.length > 0 ? removed.join(', ') : 'none'}.`,
    ...(kept.length > 0 ? [`Worktrees kept: ${kept.join('; ')}.`] : []),
  ].join('\n')
}
