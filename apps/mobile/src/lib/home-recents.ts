/**
 * Home > Recents: the newest chats across every paired machine, with what each
 * one needs. The same rules as native Android's `HomePresenter`
 * (ui/home/HomePresentation.kt): attention outranks Failed, which outranks
 * Working, then the rest, each newest first. An unread chat is not a state of
 * its own: the row draws its count, so an unread chat never reads as a
 * finished one.
 *
 * A chat's status comes only from this run: live events, plus the backend's
 * `provider:list-sessions` reply, and only while its machine is connected. A
 * status restored from disk is never shown, so a turn that ended while the app
 * was closed cannot read Working. The cached feed names an open approval or
 * question only for a chat whose status is live this run; a plan is never
 * read from it.
 *
 * Snooze (`@shared/chat-snooze`, only from a backend with `chat_snooze_v1`): a
 * snoozed chat leaves Recents for the Snoozed shelf whatever its live status,
 * until it wakes; a woken chat sorts first in its status and shows Woke until
 * its Thread screen opens.
 *
 * Settle (`@shared/chat-settle`, offered only by a backend with
 * `chat_settle_v1`): an idle row takes Settle from the same sheet.
 */
import type { Project } from '@shared/types'
import { formatRelativeTime } from '@shared/format'
import { withoutDemo } from '@shared/phone-demo/phone-demo'
import { canSettleStatus, isSettled } from '@shared/chat-settle'
import {
  compareSnoozeWake,
  isSnoozed,
  isWoke,
  type ConversationSnoozedEvent,
  type WakeReason,
} from '@shared/chat-snooze'
import { parseBridgeOriginMarker, type BridgeOriginMarker } from '@shared/bridge'
import { hubChildrenSummary, nestHubChildren, type SessionHubField } from '@shared/hub'
import type { SessionMoveField } from '@shared/chat-move'
import type { FeedItem, ThreadState } from '../stores/chat'
import { parseMoveField, phoneMoveKey, phoneMoveVisibility } from './chat-move'

export const HOME_RECENT_PAGE_SIZE = 5

export type HomeRecentStatus = 'Approval' | 'Input' | 'Working' | 'Failed'

/** One chat from a machine's project list, kept for Home. */
export interface RecentSession {
  id: string
  title: string
  startedAt: number
  projectPath: string
  projectName: string
  worktreePath?: string | null
  worktreeBranch?: string | null
  /** Settled on a desktop: Home leaves the chat out while it is idle. */
  settledAt?: number | null
  /** Snooze and the Woke marker; absent from an older backend. */
  snoozedUntil?: number | null
  snoozedAt?: number | null
  snoozePr?: string | null
  snoozeRev?: number
  wokeAt?: number | null
  wokeReason?: WakeReason | null
  wokePrSummary?: string | null
  /** What the agent did on its last turn, stored by the backend. */
  statusLine?: string | null
  /** Started or messaged through the Instinct bridge; absent on other chats and from an older backend. */
  bridgeOrigin?: BridgeOriginMarker
  /** Child chats: its parent while it is an open child, its open child count while it has any. */
  hub?: SessionHubField
  /** Moved to or from another machine (`lib/chat-move.ts`); absent otherwise. */
  move?: SessionMoveField
}

/** A `provider:list-sessions` reply, with the `statusMark()` taken before asking. */
export interface LiveStatuses {
  mark: number
  statuses: Record<string, string>
}

export interface HomeMachine {
  connectionId: string
  label: string
  connected: boolean
  sessions: RecentSession[]
  live?: LiveStatuses
  /** The backend has `chat_snooze_v1`; without it every snooze field is ignored. */
  snooze?: boolean
  /** The backend has `chat_settle_v1`. */
  settle?: boolean
  /** The backend's install id: moved chats are matched across machines by it. */
  installId?: string | null
}

export interface HomeRecentRow extends RecentSession {
  connectionId: string
  connectionLabel: string
  status: HomeRecentStatus | null
  unread: number
  /** Its machine can snooze it. */
  snoozable: boolean
  /** Its machine takes Settle. */
  settleable?: boolean
  /** Woke from a snooze and not opened since, itself or in one of its open children. */
  woke: boolean
  /** A copy of a moved chat that was edited on both machines: both rows stay, marked. */
  diverged?: boolean
  /**
   * Its open children, most urgent first. A child is never its own Recents row
   * while its parent is in the list, so `status` and `startedAt` here are the
   * family's: the most urgent state, and the newest activity.
   */
  children: HomeRecentRow[]
}

export interface HomeRecentsPage {
  items: HomeRecentRow[]
  total: number
  /** The Snoozed shelf: the soonest wake first, PR-only last. */
  snoozed: HomeRecentRow[]
}

type ThreadActivity = Pick<ThreadState, 'items' | 'status' | 'statusAt' | 'unread'>

/** Every chat of a project list, once each, in project order. */
export function sessionsFromProjects(projects: Project[]): RecentSession[] {
  const seen = new Set<string>()
  const out: RecentSession[] = []
  for (const project of projects) {
    for (const session of project.sessions) {
      if (seen.has(session.id)) continue
      seen.add(session.id)
      out.push({
        id: session.id,
        title: session.title,
        startedAt: session.startedAt,
        projectPath: project.path,
        projectName: project.name,
        worktreePath: session.worktreePath,
        worktreeBranch: session.worktreeBranch,
        settledAt: session.settledAt,
        snoozedUntil: session.snoozedUntil,
        snoozedAt: session.snoozedAt,
        snoozePr: session.snoozePr,
        snoozeRev: session.snoozeRev,
        wokeAt: session.wokeAt,
        wokeReason: session.wokeReason,
        wokePrSummary: session.wokePrSummary,
        statusLine: session.statusLine,
        bridgeOrigin: parseBridgeOriginMarker(session.bridgeOrigin),
        hub: session.hub,
        move: parseMoveField(session.move),
      })
    }
  }
  return out
}

/**
 * A settle or unsettle broadcast applied to one machine's chats, matched by
 * id. Null when no chat has that id (the row is listed under a rotated id),
 * so the caller reads the list again.
 */
export function withSettled(
  sessions: RecentSession[],
  conversationId: string,
  settledAt: number | null,
): RecentSession[] | null {
  if (!sessions.some((session) => session.id === conversationId)) return null
  return sessions.map((session) => (session.id === conversationId ? { ...session, settledAt } : session))
}

/**
 * The title the backend reported for one chat, applied to a machine's cached
 * rows. The broadcast says what the chat is called now, so it replaces what
 * the row carries. Unchanged when no row has that id.
 */
export function withTitle(sessions: RecentSession[], conversationId: string, title: string): RecentSession[] {
  const row = sessions.find((session) => session.id === conversationId)
  if (!row || row.title === title) return sessions
  return sessions.map((session) => (session.id === conversationId ? { ...session, title } : session))
}

/** The `max` most recently started chats. */
export function newestSessions(sessions: RecentSession[], max: number): RecentSession[] {
  return [...sessions].sort((a, b) => b.startedAt - a.startedAt).slice(0, max)
}

/** The status this run knows for a chat, or null. */
export function liveStatus(
  threadId: string,
  thread: ThreadActivity | undefined,
  live: LiveStatuses | undefined,
): string | null {
  const at = thread?.statusAt
  // A status a live event set after the reply was asked for beats the reply.
  if (live && !(at !== undefined && at > live.mark)) return live.statuses[threadId] ?? null
  return thread && at !== undefined ? thread.status : null
}

function attention(items: FeedItem[]): HomeRecentStatus | null {
  if (items.some((i) => i.kind === 'approval' && i.state === 'pending' && !i.closed)) return 'Approval'
  if (items.some((i) => i.kind === 'question' && i.answers === undefined)) return 'Input'
  return null
}

export function recentStatus(
  threadId: string,
  thread: ThreadActivity | undefined,
  machine: Pick<HomeMachine, 'connected' | 'live'>,
): HomeRecentStatus | null {
  const status = machine.connected ? liveStatus(threadId, thread, machine.live)?.toLowerCase() : undefined
  // A provider that errored or stopped leaves nothing open.
  const needs =
    machine.connected && thread?.statusAt !== undefined && status !== 'error' && status !== 'stopped'
      ? attention(thread.items)
      : null
  if (needs) return needs
  switch (status) {
    case 'running':
    case 'thinking':
    case 'streaming':
    case 'working':
    case 'connecting':
    case 'retrying':
      return 'Working'
    case 'error':
    case 'failed':
      return 'Failed'
    default:
      return null
  }
}

const PRIORITY: Record<HomeRecentStatus, number> = { Approval: 4, Input: 3, Failed: 2, Working: 1 }

export function homeRecents(
  machines: HomeMachine[],
  threads: Record<string, ThreadActivity>,
  limit = HOME_RECENT_PAGE_SIZE,
): HomeRecentsPage {
  const moved = phoneMoveVisibility(
    machines.map((m) => ({
      connectionId: m.connectionId,
      installId: m.installId,
      connected: m.connected,
      rows: m.sessions.map((s) => ({ id: s.id, updatedAt: s.startedAt, move: s.move })),
    })),
  )
  const all: HomeRecentRow[] = machines.flatMap((machine) =>
    machine.sessions.flatMap<HomeRecentRow>((session) => {
      const key = phoneMoveKey(machine.connectionId, session.id)
      if (moved.hidden.has(key)) return []
      const thread = threads[`${machine.connectionId}:${session.id}`]
      const snoozable = machine.snooze === true
      return {
        ...session,
        title: session.title.trim() === '' ? 'Untitled chat' : session.title,
        connectionId: machine.connectionId,
        connectionLabel: machine.label,
        status: recentStatus(session.id, thread, machine),
        unread: thread?.unread ?? 0,
        snoozable,
        settleable: machine.settle === true,
        woke: snoozable && isWoke({ snoozedAt: session.snoozedAt ?? null, wokeAt: session.wokeAt ?? null }),
        ...(moved.diverged.has(key) ? { diverged: true } : {}),
        children: [],
      }
    }),
  )
  const snoozed = all
    .filter(isShelved)
    .sort((a, b) =>
      compareSnoozeWake({ snoozedUntil: a.snoozedUntil ?? null }, { snoozedUntil: b.snoozedUntil ?? null }),
    )
  // An open child is reached through its parent, as the desktop sidebar reaches it. A snoozed or
  // settled chat leaves first, so its children stay reachable on rows of their own.
  const listed = all.filter(isListed)
  const rows = machines.flatMap((machine) =>
    nestHubChildren(listed.filter((row) => row.connectionId === machine.connectionId)).map(({ session, children }) =>
      withChildren(session, children),
    ),
  )
  rows.sort(
    (a, b) =>
      (b.status ? PRIORITY[b.status] : 0) - (a.status ? PRIORITY[a.status] : 0) ||
      Number(b.woke) - Number(a.woke) ||
      Number(b.unread > 0) - Number(a.unread > 0) ||
      b.startedAt - a.startedAt,
  )
  return { items: rows.slice(0, Math.max(0, limit)), total: rows.length, snoozed }
}

function rank(status: HomeRecentStatus | null): number {
  return status ? PRIORITY[status] : 0
}

/** A parent carries its children: their order, the most urgent state of the family and its newest activity. */
function withChildren(parent: HomeRecentRow, children: HomeRecentRow[]): HomeRecentRow {
  if (children.length === 0) return parent
  const ordered = [...children].sort((a, b) => rank(b.status) - rank(a.status) || b.startedAt - a.startedAt)
  const status = ordered.reduce((best, child) => (rank(child.status) > rank(best) ? child.status : best), parent.status)
  return {
    ...parent,
    children: ordered,
    status,
    unread: parent.unread + ordered.reduce((total, child) => total + Math.max(0, child.unread), 0),
    startedAt: Math.max(parent.startedAt, ...ordered.map((child) => child.startedAt)),
    woke: parent.woke || ordered.some((child) => child.woke),
  }
}

/** "3 children · 1 needs you · 2 working", or null when the chat has no open children. */
export function childSummary(row: Pick<HomeRecentRow, 'children'>): string | null {
  return hubChildrenSummary({
    total: row.children.length,
    needsYou: row.children.filter((child) => child.status === 'Approval' || child.status === 'Input').length,
    failed: row.children.filter((child) => child.status === 'Failed').length,
    working: row.children.filter((child) => child.status === 'Working').length,
  })
}

/** A child waits for the user: its parent opens its children on its own. */
export function childNeedsYou(row: Pick<HomeRecentRow, 'children'>): boolean {
  return row.children.some((child) => child.status === 'Approval' || child.status === 'Input')
}

/** Not in the Snoozed shelf, and not settled: a settled chat leaves "Done recently" only, so it still shows working. */
function isListed(row: HomeRecentRow): boolean {
  return !isShelved(row) && !(row.status === null && isSettled(row.settledAt))
}

function isShelved(row: HomeRecentRow): boolean {
  return row.snoozable && isSnoozed({ snoozedAt: row.snoozedAt ?? null })
}

/** A chat that needs the user cannot be snoozed: the open card or the error would wake it at once. */
export function canSnooze(row: HomeRecentRow): boolean {
  return row.snoozable && row.status !== 'Approval' && row.status !== 'Input' && row.status !== 'Failed'
}

/** An idle chat can be settled, as the desktop's "Done recently" rows can. */
export function canSettle(row: HomeRecentRow): boolean {
  return row.settleable === true && canSettleStatus(row.status)
}

/**
 * A machine's chat list after a snooze broadcast or answer; the same list when
 * it names none of them or is older than what the list holds (a broadcast can
 * land after a newer answer). A snooze clears the settled mark on the backend,
 * so it clears the held one too.
 */
export function withSnoozeEvent(sessions: RecentSession[], event: ConversationSnoozedEvent): RecentSession[] {
  const { conversationId, title: _title, prSummary, ...state } = event
  const held = sessions.find((s) => s.id === conversationId)
  if (!held || (held.snoozeRev ?? 0) > state.snoozeRev) return sessions
  const next = { ...held, ...state, wokePrSummary: prSummary ?? null }
  if (state.snoozedAt !== null) next.settledAt = null
  return sessions.map((s) => (s === held ? next : s))
}

const WEEK_MS = 7 * 24 * 3_600_000

/** A row's time when it has no status: relative for a week, then a short date. Seconds or milliseconds, like Android. */
export function homeRelativeTime(startedAt: number, now = Date.now()): string {
  if (startedAt <= 0) return ''
  const at = startedAt < 10_000_000_000 ? startedAt * 1000 : startedAt
  return now - at < WEEK_MS
    ? formatRelativeTime(at)
    : new Date(at).toLocaleDateString(undefined, { dateStyle: 'short' })
}

/** What `stores/recents.ts` writes to disk: each machine's newest chats, never the demo's. */
export function persistedRecents(
  sessions: Record<string, RecentSession[]>,
  max: number,
): Record<string, RecentSession[]> {
  return Object.fromEntries(Object.entries(withoutDemo(sessions)).map(([id, list]) => [id, newestSessions(list, max)]))
}
