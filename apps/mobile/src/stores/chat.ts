/**
 * Per-thread chat feeds reduced from the RuntimeEvent stream. Mirrors the
 * desktop agent-store semantics but renders as a flat feed (FlatList-friendly)
 * instead of nested message attachments.
 *
 * Thread key = `${connectionId}:${threadId}` - two backends can reuse a
 * threadId without bleed (same reason preload stamps machineId on desktop).
 */
import { isQuietFileDiff } from '@shared/file-diff-storage'
import type { ChatMessage } from '@shared/types'
import type { LoadedSession } from '../lib/api'
import { create } from 'zustand'
import { persist, createJSONStorage } from 'zustand/middleware'
import AsyncStorage from '@react-native-async-storage/async-storage'
import { createDebouncedStorage } from '../lib/debounced-storage'
import type {
  FileDiffOmission,
  ProviderKind,
  RuntimeContentEvent,
  RuntimeEvent,
  RuntimeMode,
  ProviderSessionStatus,
  Question,
  TodoItem,
  UserMessagePillsMeta,
} from '@shared/provider-events'
import type { PeerMessageInitiator } from '@shared/peer-messaging'
import type { OverageScope } from '@shared/claude-rate-limit'
import { applyContentText, mergeContentChunks } from '@shared/content-stream'
import { echoMessageId, expiredRequestNotice } from '@shared/provider-events'
import { transcriptShowsTaskNotification, type SyntheticUserPart } from '@shared/synthetic-message'
import {
  hidesSystemRow,
  splitLegacyCachedItems,
  splitTranscriptUserItem,
  systemRowItem,
  userBubbleBody,
} from '../lib/thread-history'
import {
  applyQueuedTurnEvent,
  queuedRowRemoved,
  seedQueuedTurns,
  type QueuedTurnsByMessage,
} from '@shared/queued-turns'
import type { QueuedTurnSummary } from '@shared/turn-delivery'
import type { HostWriteCard } from '@shared/agent-host-writes'
import type { CodexPermissionView } from '@shared/codex-permission-request'
import { isSecretCardId, type SecretRequestCard } from '@shared/agent-secret-request'
import { isAgentApprovalCardId } from '@shared/agent-approval-cards'
import type { PeerUndelivered } from '@shared/peer-links'
import { parseMergeBackMarker, type MergeBackRow } from '@shared/merge-back'
import { withoutDemo } from '@shared/phone-demo/phone-demo'
import { chatActivity, type ChatActivity } from '../lib/chat-activity'
import {
  applyPendingRequestEvent,
  PENDING_REQUEST_EVENT_TYPES,
  type PendingBlockingEvent,
} from '@shared/pending-requests'

export type FeedItem =
  | {
      kind: 'user'
      id: string
      /** With `pillsMeta`, the display body: its `[[pill:id]]` tokens draw as chips. */
      text: string
      at: number
      images?: string[]
      pillsMeta?: UserMessagePillsMeta
    }
  | {
      kind: 'text'
      id: string
      text: string
      stream: 'assistant' | 'reasoning' | 'plan'
      done: boolean
      durationMs?: number
      /** A subagent's own text: the Agent/Task call it belongs to. */
      parentToolCallId?: string
    }
  | {
      kind: 'tool'
      id: string
      toolName: string
      input: unknown
      output?: string
      state: 'running' | 'done'
      /** A subagent's step: the Agent/Task call it ran inside. */
      parentToolCallId?: string
      isError?: boolean
    }
  | { kind: 'denial'; id: string; toolName: string; reason: string }
  | {
      kind: 'approval'
      id: string
      requestId: string
      toolName: string
      detail: string
      requestType: string
      state: 'pending' | 'approve' | 'deny'
      /** Why the provider asked. */
      reason?: string
      /** A pull request write an agent asked for. */
      hostWrite?: HostWriteCard
      /** A Codex permissions request: every permission and path an approval grants. */
      permissions?: CodexPermissionView
      /** An agent asks for a secret. Read-only here: the phone can only decline it. */
      secretRequest?: SecretRequestCard
      /** Written by releases that kept only this flag for a pull request write; such a card offers Deny only. */
      desktopOnly?: boolean
      closed?: true
    }
  | { kind: 'question'; id: string; requestId: string; questions: Question[]; answers?: string[][] }
  | { kind: 'plan'; id: string; planId: string; markdown: string }
  | {
      kind: 'fileEdit'
      id: string
      relPath: string
      changeKind: 'add' | 'modify' | 'delete'
      oldContent: string
      newContent: string
      /** Set when the desktop kept the line counts only ("Keep file diffs" off). */
      diffOmitted?: FileDiffOmission
    }
  | { kind: 'error'; id: string; message: string }
  /** A closed secret card as its one line (`Saved NAME`, `Declined NAME`, `NAME expired`). `messageId` is its stored row. */
  | {
      kind: 'secretLine'
      id: string
      messageId: string
      requestId: string
      name: string
      state: 'saved' | 'declined' | 'expired'
    }
  /** Non-agent row the UI inserts itself, e.g. "showing last N of M messages". */
  | {
      kind: 'notice'
      id: string
      text: string
      /** The stored agent or account switch marker, which the timeline folds (shared/switch-rows). */
      switchMarker?: string
    }
  /** Provider-generated user-role block, e.g. a background-task notification. */
  | { kind: 'synthetic'; id: string; part: SyntheticUserPart; at?: number }
  /** A message a session link refused, kept for the user to send. `messageId` is its stored row. */
  | { kind: 'undelivered'; id: string; messageId: string; row: PeerUndelivered }
  /** A fork's merge-back card in this (parent) chat. `messageId` is its stored row. */
  | { kind: 'mergeBack'; id: string; messageId: string; row: MergeBackRow }
  /** The provider is retrying a turn; `active` until the turn ends. */
  | { kind: 'retry'; id: string; turnId: string; message: string; active: boolean }
  /** The agent started working in another worktree. One per chat, updated in place. */
  | { kind: 'drift'; id: string; worktreePath: string; branch: string }
  /** A turn refused because its extra-usage pool is unavailable. One per (instance, model). */
  | {
      kind: 'spendBlocked'
      id: string
      instanceId: string | null
      model: string | null
      reason: string | null
      scope: OverageScope
      resetsAtMs: number | null
    }
  /** A message delivered between two chats, on either side. Same id as the stored row. */
  | {
      kind: 'peer'
      id: string
      direction: 'sent' | 'received'
      initiator: PeerMessageInitiator
      peerThreadId: string
      peerLabel: string
      text: string
      at: number
    }
  /** The agent's checklist; an update replaces the row with the same `todoId`. */
  | { kind: 'todo'; id: string; todoId: string; items: TodoItem[] }

export interface ThreadState {
  items: FeedItem[]
  /** Provider + profile the BACKEND says this thread runs on, from any client. */
  provider?: ProviderKind
  instanceId?: string | null
  instanceName?: string | null
  /** Reported by `session.provider`: whether the live session supports steering. */
  canSteer?: boolean
  status: ProviderSessionStatus
  /** What the picker shows: a pending pick, else the chat's mode as the backend reports it. */
  runtimeMode: RuntimeMode
  /** A mode picked on this phone that has not reached the backend (offline,
   *  or Implement's switch out of plan). It rides on the next turn only, so a
   *  turn never resets the chat's mode. */
  pickedMode?: RuntimeMode
  sessionId?: string
  usedTokens?: number
  maxTokens?: number | null
  costUsd?: number
  lastTurnDurationMs?: number
  /** When the agent last finished a turn. `updatedAt` is bumped by every
   *  event, read receipts included, so it cannot stand in for this. */
  lastTurnAt?: number
  /** `statusMark()` when a live event last set `status` this run. Not restored from disk. */
  statusAt?: number
  unread: number
  /** Last time any event touched this thread. Drives cache eviction. */
  updatedAt?: number
  /** Original rows for fork anchors. Kept in memory, omitted from disk cache. */
  historyMessages?: ChatMessage[]
  historyMeta?: LoadedSession['meta']
  /** This backend's gap revision; gaps on another backend leave this thread alone. */
  reseedRevision?: number
  historyLoaded?: boolean
  nextBeforeId?: string | null
  /** Restored from disk or invalidated by a gap; still visible during refresh. */
  cached?: boolean
  /** The chat's title as the backend last reported it (`app:conversation-titled`).
   *  That broadcast says what the chat is called now, so the last one wins.
   *  This run only: it is never cached (`prunePersistedThreads`). */
  title?: string
  /** A model is writing this chat's title. */
  titlePending?: boolean
  /** Messages the backend holds until the running turn ends, by feed row id. Not cached. */
  heldTurns?: QueuedTurnsByMessage
  /** Bumped by every held-message event, so a re-list can tell it raced one. */
  heldRevision?: number
}

/** The backend's open approvals, questions and plans in one chat (Needs you),
 *  whether or not its feed is loaded. */
export interface ThreadPending {
  requests: readonly PendingBlockingEvent[]
  /** Bumped by every change, so a seed can tell it raced one. */
  revision: number
}

/** The cache shows the last thing you were reading offline; it is not an
 *  archive, since the backend owns the transcript and a re-seed pulls more. */
export const MAX_CACHED_THREADS = 20
export const MAX_CACHED_ITEMS = 60

/** The most recently touched threads, each holding only its newest items. */
export function prunePersistedThreads(
  threads: Record<string, ThreadState>,
  maxThreads = MAX_CACHED_THREADS,
  maxItems = MAX_CACHED_ITEMS,
): Record<string, ThreadState> {
  const keep = Object.entries(threads)
    .sort(([, a], [, b]) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0))
    .slice(0, maxThreads)
  const out: Record<string, ThreadState> = {}
  for (const [key, thread] of keep) {
    // The title and its pending mark are this run's: a broadcast says what the
    // chat is called NOW, and a cached one would beat the next list read, which
    // is the newer of the two on a cold start. Native Android holds its copy in
    // memory only for the same reason.
    const {
      heldTurns: _held,
      heldRevision: _revision,
      historyMessages: _history,
      title: _title,
      titlePending: _titlePending,
      ...rest
    } = thread
    out[key] = {
      ...rest,
      // The tail, because a feed renders newest-last and that is what the user
      // was looking at.
      items: thread.items.length > maxItems ? thread.items.slice(-maxItems) : thread.items,
    }
  }
  return out
}

let statusClock = 0

/** Counts live status changes, so a `provider:list-sessions` reply cannot undo a newer one. */
export function statusMark(): number {
  return statusClock
}

export function threadKey(connectionId: string, threadId: string): string {
  return `${connectionId}:${threadId}`
}

export const emptyThread = (): ThreadState => ({
  items: [],
  status: 'connecting',
  runtimeMode: 'sandbox',
  unread: 0,
})

interface ChatState {
  threads: Record<string, ThreadState>
  /** Open cards by thread key. Kept apart from `threads` so a chat nobody
   *  opened gets no feed entry, and never cached. */
  pending: Record<string, ThreadPending>
  /** Thread currently on screen - its events don't bump unread. */
  activeKey: string | null
  setActive: (key: string | null) => void
  /** The chat's own mode (history, a new chat). A pending pick stays on show. */
  setRuntimeMode: (key: string, mode: RuntimeMode) => void
  /** The user picked a mode on this phone. */
  pickRuntimeMode: (key: string, mode: RuntimeMode) => void
  /** The pick reached the backend (applied, or carried by a turn). */
  settlePickedMode: (key: string, mode: RuntimeMode) => void
  /** `id` ties the bubble to its queued message so a failed send can undo it. */
  addUserMessage: (key: string, text: string, images?: string[], id?: string, pillsMeta?: UserMessagePillsMeta) => void
  markQuestionAnswered: (key: string, requestId: string, answers: string[][]) => void
  /** Put back a question card whose answer the backend refused. */
  reopenQuestion: (key: string, requestId: string) => void
  markApprovalResolved: (key: string, requestId: string, decision: 'approve' | 'deny') => void
  /** Put back a card whose answer the backend refused, unless its request.closed has arrived since. */
  reopenApproval: (key: string, requestId: string) => void
  /** A line in the feed that changes nothing else, not even the thread's status. */
  addNotice: (key: string, text: string) => void
  /** `keepIds` survives the replace. History cannot know about a message still
   *  in the outbox, so seeding over one would take the user's bubble down and
   *  let its echo put a second one back. */
  seedItems: (key: string, items: FeedItem[], keepIds?: string[]) => void
  /** Remove an optimistic user bubble whose message will never be sent. */
  removeUserMessage: (key: string, id: string) => void
  /** Replace the open cards with the backend's record, unless a live event
   *  changed them since `revision` was read. False when it did. */
  seedPendingRequests: (key: string, pending: readonly PendingBlockingEvent[], revision: number) => boolean
  /** Replace the held messages with what the backend lists. */
  setHeldTurns: (key: string, turns: readonly QueuedTurnSummary[]) => void
  /** The backend reported this chat's title (`app:conversation-titled`). */
  setTitle: (key: string, title: string, pending: boolean) => void
  /** The chat screen opened with a title its list just read: forget an older report. */
  forgetTitle: (key: string) => void
  /** Queued: coalesced and applied on the next flush tick. */
  ingest: (connectionId: string, event: RuntimeEvent) => void
  /** Unbatched single-event apply. Used by the flush path and by tests. */
  ingestNow: (connectionId: string, event: RuntimeEvent) => void
  /**
   * Bumped whenever a backend told us it could not replay what we missed, so
   * every feed sourced from it is known-incomplete. Screens depend on this so
   * a re-seed actually re-runs instead of being skipped by a once-per-mount
   * guard.
   */
  staleGeneration: number
  /** Mark this backend's history stale and ask screens to refresh it. */
  invalidateConnection: (connectionId: string) => void
  /** Drop every feed of one connection (leaving the demo). */
  forgetConnection: (connectionId: string) => void
}

/**
 * Queue events and drain them on a timer, folding each batch into one set().
 * A streaming agent emits a `content` event per token, and one render per token
 * is what made the feed feel janky. The queue is FIFO, so order holds.
 */
const FLUSH_MS = 50

/** Events a human is waiting on - flushed without waiting for the timer. */
const FLUSH_IMMEDIATELY: ReadonlySet<RuntimeEvent['type']> = new Set([
  'request.opened',
  'request.closed',
  'request.expired',
  'question.asked',
  'question.answered',
  'plan.proposed',
  'turn.completed',
  'turn.queued',
  'turn.dequeued',
  'turn.queue-held',
  'error',
  'status',
])

interface QueuedEvent {
  connectionId: string
  event: RuntimeEvent
}

let queue: QueuedEvent[] = []
let timer: ReturnType<typeof setTimeout> | null = null

function contentIdOf(e: RuntimeEvent): string | null {
  return e.type === 'content' ? `${e.threadId}:${e.messageId}:${e.streamKind}` : null
}

function enqueue(connectionId: string, event: RuntimeEvent): void {
  // Collapse chunks for the same message. Lossless because mergeContentChunks
  // is associative, and safe in place because the feed item is located by id.
  const id = contentIdOf(event)
  if (id !== null && event.type === 'content') {
    for (let i = queue.length - 1; i >= 0; i--) {
      const prev = queue[i]
      if (prev.connectionId === connectionId && contentIdOf(prev.event) === id) {
        const merged = mergeContentChunks(prev.event as RuntimeContentEvent, event)
        queue[i] = {
          connectionId,
          event: { ...event, text: merged.text, append: merged.append },
        }
        return
      }
    }
  }
  queue.push({ connectionId, event })

  if (FLUSH_IMMEDIATELY.has(event.type)) {
    flushQueue()
    return
  }
  if (timer === null) timer = setTimeout(flushQueue, FLUSH_MS)
}

/** Apply everything queued in a single store write. Exported for tests. */
export function flushQueue(): void {
  if (timer !== null) {
    clearTimeout(timer)
    timer = null
  }
  if (queue.length === 0) return
  const batch = queue
  queue = []
  useChatStore.setState((s) => {
    let threads = s.threads
    let pending = s.pending
    for (const q of batch) {
      threads = applyEvent(threads, q.connectionId, q.event, s.activeKey)
      pending = applyPending(pending, q.connectionId, q.event)
    }
    return { threads, pending }
  })
}

/** Drop pending events without applying them. Test/teardown hook. */
export function resetQueue(): void {
  if (timer !== null) {
    clearTimeout(timer)
    timer = null
  }
  queue = []
}

/** Immutable update of one thread. */
function patchThread(
  threads: Record<string, ThreadState>,
  key: string,
  fn: (t: ThreadState) => Partial<ThreadState>,
): Record<string, ThreadState> {
  const t = threads[key] ?? emptyThread()
  return { ...threads, [key]: { ...t, ...fn(t), updatedAt: Date.now() } }
}

/**
 * Replace the item with matching predicate; no-op when absent.
 *
 * Scans from the END. Everything this is used for - the message currently
 * streaming, the tool that just finished, the approval just answered - lives at
 * or near the tail, while scanning forward walked the whole history on every
 * token. On a 2800-message thread that was ~2800 comparisons per delta.
 */
function replaceItem(items: FeedItem[], match: (i: FeedItem) => boolean, patch: (i: FeedItem) => FeedItem): FeedItem[] {
  for (let idx = items.length - 1; idx >= 0; idx--) {
    if (!match(items[idx])) continue
    const next = items.slice()
    next[idx] = patch(items[idx])
    return next
  }
  return items
}

/** Same tail-first reasoning as replaceItem. */
function findFromEnd(items: FeedItem[], match: (i: FeedItem) => boolean): FeedItem | undefined {
  for (let i = items.length - 1; i >= 0; i--) if (match(items[i])) return items[i]
  return undefined
}

/** Replace the item with this id in place, or append it. */
function upsertItem(items: FeedItem[], item: FeedItem): FeedItem[] {
  const at = items.findIndex((i) => i.id === item.id)
  return at === -1 ? [...items, item] : items.map((i, n) => (n === at ? item : i))
}

/** Pure per-event reducer, so a whole batch folds into one set(). */
function reduceEvent(t: ThreadState, event: RuntimeEvent, isActive: boolean): Partial<ThreadState> {
  switch (event.type) {
    case 'content': {
      const id = `m-${event.messageId}-${event.streamKind}`
      const existing = findFromEnd(t.items, (i) => i.id === id)
      if (existing && existing.kind === 'text') {
        return {
          items: replaceItem(
            t.items,
            (i) => i.id === id,
            (i) => {
              const item = i as Extract<FeedItem, { kind: 'text' }>
              return { ...item, text: applyContentText(item.text, event) }
            },
          ),
        }
      }
      const parentToolCallId = event.parentToolCallId
      return {
        items: [
          ...t.items,
          {
            kind: 'text',
            id,
            text: applyContentText(undefined, event),
            stream: event.streamKind,
            done: false,
            ...(parentToolCallId ? { parentToolCallId } : {}),
          },
        ],
        // Mirror the desktop rule (agent-store appendMessage): unread
        // bumps once per assistant MESSAGE, not per turn - counts stay
        // consistent across clients watching the same session. A
        // subagent's text sits inside its agent's row.
        unread: event.streamKind === 'assistant' && !parentToolCallId && !isActive ? t.unread + 1 : t.unread,
      }
    }
    // A turn sent from another client (desktop, second phone). Our own
    // sends carry an origin we recorded, and were added optimistically.
    case 'user.message': {
      // The echo of our own send carries the id we appended optimistically,
      // so this collapses onto it instead of rendering a second bubble.
      const id = echoMessageId(event.origin ?? String(event.at))
      // The backend's context handoff marker, stored just before the turn.
      const marker =
        event.handoffMarker && !t.items.some((i) => i.id === `h-${event.handoffMarker?.id}`)
          ? [systemRowItem(event.handoffMarker.id, event.handoffMarker.text)]
          : []
      const own = t.items.findIndex((i) => i.id === id)
      if (own >= 0) return marker.length ? { items: [...t.items.slice(0, own), ...marker, ...t.items.slice(own)] } : {}
      const { text, pillsMeta } = userBubbleBody(event.text, event.displayBody, event.pillsMeta)
      const images = event.images?.map((image) => image.url)
      // Context-only text is hidden, but images sent with it still show.
      if (text === null && !images?.length) return marker.length ? { items: [...t.items, ...marker] } : {}
      const item = {
        kind: 'user' as const,
        id,
        text: text ?? '',
        at: event.at,
        images: images?.length ? images : undefined,
        ...(pillsMeta ? { pillsMeta } : {}),
      }
      // Same rule as the history load: provider text with no typed display body
      // splits into its own rows, so hub updates leave the bubble. Upserted by
      // id: a turn left with synthetic rows alone has none under the echo id,
      // so a replay of the event would otherwise append them twice.
      const rows = event.displayBody === undefined ? splitTranscriptUserItem(item) : [item]
      return { items: rows.reduce(upsertItem, [...t.items, ...marker]) }
    }
    case 'task.notification': {
      if (t.items.some((i) => i.id === event.messageId)) return {}
      // A replay after a re-seed must not add it back beside the history row.
      const historyRows = t.items.flatMap((i) =>
        i.kind === 'synthetic' && i.id.startsWith('h-') && i.at !== undefined ? [{ part: i.part, at: i.at }] : [],
      )
      if (transcriptShowsTaskNotification(historyRows, event)) return {}
      const { status, summary, taskId, outputFile, toolUseId } = event
      return {
        items: [
          ...t.items,
          {
            kind: 'synthetic',
            id: event.messageId,
            part: {
              kind: 'task-notification',
              status,
              summary,
              taskId,
              outputFile,
              ...(toolUseId ? { toolUseId } : {}),
            },
          },
        ],
      }
    }
    case 'tool.started':
      return {
        items: [
          ...t.items,
          {
            kind: 'tool',
            id: `t-${event.toolId}`,
            toolName: event.toolName,
            input: event.input,
            state: 'running',
            ...(event.parentToolCallId ? { parentToolCallId: event.parentToolCallId } : {}),
          },
        ],
      }
    case 'tool.completed':
      return {
        items: replaceItem(
          t.items,
          (i) => i.id === `t-${event.toolId}`,
          (i) => ({
            ...(i as Extract<FeedItem, { kind: 'tool' }>),
            output: event.output,
            state: 'done' as const,
            ...(event.isError ? { isError: true } : {}),
          }),
        ),
      }
    case 'tool.denied':
      return {
        items: [...t.items, { kind: 'denial', id: `d-${Date.now()}`, toolName: event.toolName, reason: event.reason }],
      }
    case 'request.opened':
      // A live event queued while pending-request recovery ran can land after
      // recovery already added the card.
      if (t.items.some((i) => i.kind === 'approval' && i.requestId === event.requestId)) return {}
      return {
        items: [
          ...t.items,
          {
            kind: 'approval',
            id: `a-${event.requestId}`,
            requestId: event.requestId,
            toolName: event.toolName,
            detail: event.detail,
            requestType: event.requestType,
            state: 'pending',
            ...(event.reason ? { reason: event.reason } : {}),
            ...(event.hostWrite ? { hostWrite: event.hostWrite } : {}),
            ...(event.permissions ? { permissions: event.permissions } : {}),
            ...(event.secretRequest ? { secretRequest: event.secretRequest } : {}),
          },
        ],
      }
    case 'request.closed':
      return {
        items: replaceItem(
          t.items,
          (i) => i.kind === 'approval' && i.requestId === event.requestId,
          (i) => ({ ...(i as Extract<FeedItem, { kind: 'approval' }>), state: event.decision, closed: true }),
        ),
      }
    case 'request.expired':
      // The provider can no longer take an answer: the open card becomes
      // a notice with the reason, so nothing offers buttons that answer nothing.
      return {
        items: t.items.map((i) => {
          // Not by state: an optimistic Approve is still unanswered until request.closed.
          if (i.kind === 'approval' && i.requestId === event.requestId && !i.closed) {
            return { kind: 'notice', id: i.id, text: expiredRequestNotice('approval', event.reason) }
          }
          if (i.kind === 'question' && i.requestId === event.requestId && !i.answers) {
            return { kind: 'notice', id: i.id, text: expiredRequestNotice('question', event.reason) }
          }
          return i
        }),
      }
    case 'question.asked':
      return {
        items: [
          ...t.items,
          { kind: 'question', id: `q-${event.requestId}`, requestId: event.requestId, questions: event.questions },
        ],
      }
    case 'question.answered':
      return {
        items: replaceItem(
          t.items,
          (i) => i.kind === 'question' && i.requestId === event.requestId,
          (i) => ({ ...(i as Extract<FeedItem, { kind: 'question' }>), answers: event.answers }),
        ),
      }
    case 'plan.proposed':
      return {
        items: [
          ...t.items,
          { kind: 'plan', id: `p-${event.planId}`, planId: event.planId, markdown: event.planMarkdown },
        ],
      }
    case 'file.edited':
      if (isQuietFileDiff(event)) return {}
      return {
        items: [
          ...t.items.filter((i) => i.id !== `f-${event.fileEditId}`), // re-edit within a turn coalesces
          {
            kind: 'fileEdit',
            id: `f-${event.fileEditId}`,
            relPath: event.relPath,
            changeKind: event.changeKind,
            oldContent: event.oldContent,
            newContent: event.newContent,
            ...(event.diffOmitted ? { diffOmitted: event.diffOmitted } : {}),
          },
        ],
      }
    case 'turn.completed': {
      // Mark all texts done; stamp duration on the last assistant text.
      const lastIdx = t.items.findLastIndex((i) => i.kind === 'text' && i.stream === 'assistant')
      const items = t.items.map((i, idx) => {
        if (i.kind === 'text') {
          return { ...i, done: true, ...(idx === lastIdx ? { durationMs: event.durationMs } : {}) }
        }
        // A tool card spins while state === 'running'. If tool.completed
        // never arrives (or its id does not match) the spinner never stops,
        // which showed as several cards spinning at once. The turn ending
        // is proof nothing is still running.
        if (i.kind === 'tool' && i.state === 'running') return { ...i, state: 'done' as const }
        if (i.kind === 'retry' && i.active) return { ...i, active: false }
        return i
      })
      return {
        items,
        status: 'idle' as const,
        statusAt: ++statusClock,
        usedTokens: event.usedTokens ?? t.usedTokens,
        maxTokens: event.maxTokens ?? t.maxTokens,
        costUsd: event.costUsd ?? t.costUsd,
        lastTurnDurationMs: event.durationMs,
        lastTurnAt: Date.now(),
      }
    }
    case 'status':
      return {
        status: event.status,
        statusAt: ++statusClock,
        heldTurns: applyQueuedTurnEvent(t.heldTurns ?? {}, event),
        ...(event.status === 'running' ? {} : { items: stopRetries(t.items) }),
      }
    case 'turn.retrying':
      return {
        items: upsertItem(t.items, {
          kind: 'retry',
          id: `r-${event.turnId}`,
          turnId: event.turnId,
          message: event.message,
          active: true,
        }),
      }
    case 'worktree.drift':
      return {
        items: upsertItem(t.items, {
          kind: 'drift',
          id: 'drift',
          worktreePath: event.worktreePath,
          branch: event.branch,
        }),
      }
    case 'spend.blocked': {
      const { instanceId, model, reason, scope, resetsAtMs } = event
      return {
        items: upsertItem(t.items, {
          kind: 'spendBlocked',
          id: `spend:${instanceId}:${model}`,
          instanceId,
          model,
          reason,
          scope,
          resetsAtMs,
        }),
      }
    }
    // The ids are the stored rows' (a received message is a user row, a sent
    // one a system marker), so a history merge lands on this row.
    case 'peer.message':
      return {
        items: upsertItem(t.items, {
          kind: 'peer',
          id: event.direction === 'sent' ? `h-peer_${event.messageId}` : `h-${event.messageId}`,
          direction: event.direction,
          initiator: event.initiator,
          peerThreadId: event.peerThreadId,
          peerLabel: event.peerLabel,
          text: event.text,
          at: event.at,
        }),
      }
    case 'todo.updated':
      return {
        items: upsertItem(t.items, {
          kind: 'todo',
          id: `todo-${event.todoId}`,
          todoId: event.todoId,
          items: event.items,
        }),
      }
    case 'turn.queued':
    case 'turn.queue-held':
      return { heldTurns: applyQueuedTurnEvent(t.heldTurns ?? {}, event), heldRevision: (t.heldRevision ?? 0) + 1 }
    case 'turn.dequeued': {
      const heldTurns = applyQueuedTurnEvent(t.heldTurns ?? {}, event)
      const heldRevision = (t.heldRevision ?? 0) + 1
      // A cancelled or dropped message never reached the agent: its
      // bubble goes, on every client, live or reloaded from history.
      if (!queuedRowRemoved(event.reason)) return { heldTurns, heldRevision }
      const gone = new Set([event.messageId, `h-${event.messageId}`])
      return { heldTurns, heldRevision, items: t.items.filter((i) => !(i.kind === 'user' && gone.has(i.id))) }
    }
    case 'session.provider':
      return {
        provider: event.provider,
        instanceId: event.instanceId,
        instanceName: event.instanceName,
        // Announced from any client, so it supersedes a pick not yet sent.
        ...(event.runtimeMode ? { runtimeMode: event.runtimeMode, pickedMode: undefined } : {}),
        ...(typeof event.canSteer === 'boolean' ? { canSteer: event.canSteer } : {}),
      }
    case 'session':
      return { sessionId: event.sessionId }
    case 'model.unavailable':
      // The backend already fell back to the default; say so in the feed.
      return {
        items: [
          ...t.items,
          {
            kind: 'notice',
            id: `model-unavailable-${Date.now()}`,
            text: `${event.model} is not available on this account any more. This chat now uses the default model.`,
          },
        ],
      }
    case 'context_window':
      // Codex emits maxTokens: null while the model limit is unknown -
      // keep a previously-learned limit instead of blanking the meter.
      return {
        usedTokens: event.usedTokens,
        maxTokens: event.maxTokens ?? t.maxTokens,
        costUsd: event.costUsd ?? t.costUsd,
      }
    case 'error':
      return {
        items: [...t.items, { kind: 'error', id: `e-${Date.now()}`, message: event.message }],
        status: 'error' as const,
        statusAt: ++statusClock,
      }
    // An agent's approval card closed; the desktop shows the same row on reload.
    case 'approval.result': {
      // A secret card's result row is its one line, and the card goes, as a reload shows it.
      if (isSecretCardId(event.requestId)) {
        const line = systemRowItem(event.messageId, event.content)
        if (line.kind !== 'secretLine') return {}
        return {
          items: upsertItem(
            t.items.filter((i) => i.id !== `a-${event.requestId}`),
            line,
          ),
        }
      }
      if (hidesSystemRow(event.content)) return {}
      // Every stored system row rides this event, a parent's child updates
      // included, so it takes the row a reload builds: same rule, same `h-` id.
      // An agent card's row replaces the card, so a resolved approval is one line.
      const kept = isAgentApprovalCardId(event.requestId)
        ? t.items.filter((i) => i.id !== `a-${event.requestId}`)
        : t.items
      return { items: upsertItem(kept, systemRowItem(event.messageId, event.content)) }
    }
    // A link refused a message, or the user sent a kept one: same id as the
    // history row, so a reload and a live event land on one row.
    case 'peer.undelivered': {
      const item: FeedItem = {
        kind: 'undelivered',
        id: `h-${event.messageId}`,
        messageId: event.messageId,
        row: {
          to: event.peerThreadId,
          toLabel: event.peerLabel,
          reason: event.reason,
          text: event.text,
          sent: event.sent,
          ...(event.held ? { held: true } : {}),
        },
      }
      return { items: upsertItem(t.items, item) }
    }
    // A fork's summary card in this (parent) chat: same id as the history
    // row, so a reload and a live event land on one row, and a discarded
    // card goes away.
    case 'merge-back.row': {
      const id = `h-${event.messageId}`
      if (event.content === null) return { items: t.items.filter((i) => i.id !== id) }
      const row = parseMergeBackMarker(event.content)
      if (!row) return {}
      return { items: upsertItem(t.items, { kind: 'mergeBack', id, messageId: event.messageId, row }) }
    }
    // Read on another client. applyEvent already resolved the connection's
    // thread key, so this only has to drop the count.
    case 'thread.read':
      return { unread: 0 }
    default:
      return {}
  }
}

function stopRetries(items: FeedItem[]): FeedItem[] {
  return items.some((i) => i.kind === 'retry' && i.active)
    ? items.map((i) => (i.kind === 'retry' && i.active ? { ...i, active: false } : i))
    : items
}

function applyEvent(
  threads: Record<string, ThreadState>,
  connectionId: string,
  event: RuntimeEvent,
  activeKey: string | null,
): Record<string, ThreadState> {
  const key = threadKey(connectionId, event.threadId)
  return patchThread(threads, key, (t) => reduceEvent(t, event, activeKey === key))
}

function applyPending(
  pending: Record<string, ThreadPending>,
  connectionId: string,
  event: RuntimeEvent,
): Record<string, ThreadPending> {
  if (!PENDING_REQUEST_EVENT_TYPES.has(event.type)) return pending
  const key = threadKey(connectionId, event.threadId)
  const before = pending[key] ?? { requests: [], revision: 0 }
  const requests = applyPendingRequestEvent(before.requests, event)
  // A close still counts when it removes nothing here: a seed in flight may hold that card.
  const closes = event.type !== 'status' || event.status === 'error' || event.status === 'stopped'
  if (requests === before.requests && !closes) return pending
  return { ...pending, [key]: { requests, revision: before.revision + 1 } }
}

/** What the chat needs from the user, for a list row's dot and group. */
export function threadActivity(s: Pick<ChatState, 'threads' | 'pending'>, key: string): ChatActivity {
  return chatActivity({ status: s.threads[key]?.status, pendingRequests: s.pending[key]?.requests })
}

/**
 * Debounced so a streaming turn does not serialize the whole thread map 20
 * times a second on the JS thread while the feed is trying to render.
 */
const cacheStorage = createDebouncedStorage(AsyncStorage)

let resolveCache: () => void = () => undefined
/** Dialling before this can seed a thread only for the rehydrate to land after
 *  and replace it with the stale copy. Waiting is cheaper than reconciling. */
export const chatCacheReady = new Promise<void>((resolve) => {
  resolveCache = resolve
})

export const useChatStore = create<ChatState>()(
  persist(
    (set, get) => ({
      threads: {},
      pending: {},
      activeKey: null,

      setActive: (key) =>
        set((s) => ({
          activeKey: key,
          threads: key && s.threads[key] ? patchThread(s.threads, key, () => ({ unread: 0 })) : s.threads,
        })),

      // Only a chat this phone has a feed for: a title must not add an empty thread to the cache.
      setTitle: (key, title, pending) =>
        set((s) =>
          s.threads[key] ? { threads: patchThread(s.threads, key, () => ({ title, titlePending: pending })) } : {},
        ),

      // A report this phone heard while the chat was closed may be older than
      // the title the list has just read, and nothing on the phone can order
      // the two. The screen opens on what the list read; a report after that
      // is newer by arrival.
      forgetTitle: (key) =>
        set((s) =>
          s.threads[key]?.title === undefined
            ? {}
            : { threads: patchThread(s.threads, key, () => ({ title: undefined, titlePending: false })) },
        ),

      setRuntimeMode: (key, mode) =>
        set((s) => ({ threads: patchThread(s.threads, key, (t) => ({ runtimeMode: t.pickedMode ?? mode })) })),

      pickRuntimeMode: (key, mode) =>
        set((s) => ({ threads: patchThread(s.threads, key, () => ({ runtimeMode: mode, pickedMode: mode })) })),

      settlePickedMode: (key, mode) =>
        set((s) => ({
          threads: patchThread(s.threads, key, (t) => (t.pickedMode === mode ? { pickedMode: undefined } : {})),
        })),

      addUserMessage: (key, text, images, id, pillsMeta) =>
        set((s) => ({
          threads: patchThread(s.threads, key, (t) => ({
            items: [
              ...t.items,
              {
                kind: 'user',
                id: id ?? `u-${Date.now()}`,
                text,
                at: Date.now(),
                images,
                ...(pillsMeta ? { pillsMeta } : {}),
              },
            ],
          })),
        })),

      markQuestionAnswered: (key, requestId, answers) =>
        set((s) => ({
          threads: patchThread(s.threads, key, (t) => ({
            items: replaceItem(
              t.items,
              (i) => i.kind === 'question' && i.requestId === requestId,
              (i) => ({ ...(i as Extract<FeedItem, { kind: 'question' }>), answers }),
            ),
          })),
        })),

      reopenQuestion: (key, requestId) =>
        set((s) => ({
          threads: patchThread(s.threads, key, (t) => ({
            items: replaceItem(
              t.items,
              (i) => i.kind === 'question' && i.requestId === requestId,
              (i) => ({ ...(i as Extract<FeedItem, { kind: 'question' }>), answers: undefined }),
            ),
          })),
        })),

      markApprovalResolved: (key, requestId, decision) =>
        set((s) => ({
          threads: patchThread(s.threads, key, (t) => ({
            items: replaceItem(
              t.items,
              (i) => i.kind === 'approval' && i.requestId === requestId,
              (i) => ({ ...(i as Extract<FeedItem, { kind: 'approval' }>), state: decision }),
            ),
          })),
        })),

      reopenApproval: (key, requestId) =>
        set((s) => ({
          threads: patchThread(s.threads, key, (t) => ({
            items: replaceItem(
              t.items,
              (i) => i.kind === 'approval' && i.requestId === requestId && !i.closed,
              (i) => ({ ...(i as Extract<FeedItem, { kind: 'approval' }>), state: 'pending' }),
            ),
          })),
        })),

      addNotice: (key, text) =>
        set((s) => ({
          threads: patchThread(s.threads, key, (t) => ({
            items: [...t.items, { kind: 'notice', id: `n-${Date.now()}-${t.items.length}`, text }],
          })),
        })),

      removeUserMessage: (key, id) =>
        set((s) => ({ threads: patchThread(s.threads, key, (t) => ({ items: t.items.filter((i) => i.id !== id) })) })),

      seedPendingRequests: (key, requests, revision) => {
        const before = get().pending[key]
        if ((before?.revision ?? 0) !== revision) return false
        if (requests.length > 0 || before?.requests.length) {
          set((s) => ({ pending: { ...s.pending, [key]: { requests, revision } } }))
        }
        return true
      },

      setHeldTurns: (key, turns) =>
        set((s) => ({ threads: patchThread(s.threads, key, () => ({ heldTurns: seedQueuedTurns(turns) })) })),

      seedItems: (key, items, keepIds) =>
        // Clearing `cached` is the point: this feed now came from the backend.
        set((s) => ({
          threads: patchThread(s.threads, key, (t) => {
            // A send can be delivered and still stay queued when the response frame
            // is lost, so history may ALREADY contain the message the outbox is
            // holding. History items are re-keyed `h-<id>`, so the collision is
            // invisible to an id comparison - hence matching on the suffix.
            const seeded = new Set(items.map((i) => i.id))
            const alreadySeeded = (id: string): boolean => seeded.has(id) || seeded.has(`h-${id}`)
            // Kept items go AFTER the history: they are the newest thing the user
            // did, and history by definition predates them.
            const keep = keepIds?.length ? t.items.filter((i) => keepIds.includes(i.id) && !alreadySeeded(i.id)) : []
            return { items: [...items, ...keep], cached: false, historyLoaded: true }
          }),
        })),

      ingest: (connectionId, event) => enqueue(connectionId, event),

      ingestNow: (connectionId, event) =>
        set((s) => ({
          threads: applyEvent(s.threads, connectionId, event, s.activeKey),
          pending: applyPending(s.pending, connectionId, event),
        })),

      staleGeneration: 0,

      forgetConnection: (connectionId) =>
        set((s) => {
          const prefix = `${connectionId}:`
          const threads = Object.fromEntries(Object.entries(s.threads).filter(([key]) => !key.startsWith(prefix)))
          const pending = Object.fromEntries(Object.entries(s.pending).filter(([key]) => !key.startsWith(prefix)))
          return { threads, pending, activeKey: s.activeKey?.startsWith(prefix) ? null : s.activeKey }
        }),

      invalidateConnection: (connectionId) => {
        flushQueue()
        set((s) => {
          const prefix = `${connectionId}:`
          const threads: Record<string, ThreadState> = {}
          for (const [key, thread] of Object.entries(s.threads)) {
            // Keep the displayed feed while replacing its incomplete history.
            threads[key] = key.startsWith(prefix)
              ? { ...thread, historyLoaded: false, cached: true, reseedRevision: (thread.reseedRevision ?? 0) + 1 }
              : thread
          }
          // Open cards may have closed during the gap; the list seeds them again.
          const pending: Record<string, ThreadPending> = {}
          for (const [key, entry] of Object.entries(s.pending)) {
            pending[key] = key.startsWith(prefix) ? { requests: [], revision: entry.revision + 1 } : entry
          }
          return { threads, pending, staleGeneration: s.staleGeneration + 1 }
        })
      },
    }),
    {
      name: 'sb-chat-cache',
      storage: createJSONStorage(() => cacheStorage),
      // 1: history user rows are split into synthetic rows (splitLegacyCachedItems).
      version: 1,
      migrate: (persisted, version) => {
        const state = persisted as { threads?: Record<string, ThreadState> }
        if (version >= 1 || !state?.threads) return state
        return {
          threads: Object.fromEntries(
            Object.entries(state.threads).map(([key, t]) => [
              key,
              { ...t, items: splitLegacyCachedItems(t.items ?? []) },
            ]),
          ),
        }
      },
      // Only the feeds. activeKey and staleGeneration describe this run.
      // The demo's feeds are never written: it keeps nothing on the phone.
      partialize: (s) => ({ threads: prunePersistedThreads(withoutDemo(s.threads)) }),
      onRehydrateStorage: () => (state) => {
        if (!state) {
          resolveCache()
          return
        }
        // 'running' would spin for a turn that finished while the app was
        // closed; 'idle' would claim a connection we have not made.
        state.threads = Object.fromEntries(
          Object.entries(state.threads).map(([key, { statusAt: _statusAt, ...t }]) => [
            key,
            { ...t, status: 'connecting' as const, cached: true },
          ]),
        )
        resolveCache()
      },
    },
  ),
)
