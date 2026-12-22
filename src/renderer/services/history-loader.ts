import type { ChatMessage } from '@shared/types'
import type { HistoryLoadOptions } from '@shared/phone-history-window'
import type { ChatLoadDiagnostics } from '@shared/perf-chat'
import { liveAppendedIds, useAgentStore } from '../stores/agent-store'
import { createRendererLogger } from '../logger'
import { perfSpan } from '../perf'
import { DESKTOP_HISTORY_WINDOW, olderThan } from './history-window'
import { HISTORY_MEMORY_BUDGET, planHistoryTrim, type HistoryMemoryBudget } from './history-memory-budget'

const log = createRendererLogger('chat:history')

/** The desktop opens a chat with its newest window, images by reference and
 * long tool calls as previews. A backend without `history_window_v1`,
 * `history_image_refs_v1` or `history_tool_previews_v1` ignores these and
 * answers in full, which renders as before. */
export const NEWEST_HISTORY_WINDOW: HistoryLoadOptions = {
  window: true,
  limit: DESKTOP_HISTORY_WINDOW,
  imageRefs: true,
  toolPreviews: true,
  reasoning: true,
}

/** Fast initial open: read the newest window from SQLite first and reconcile with transcripts afterwards. */
export const FAST_NEWEST_HISTORY_WINDOW: HistoryLoadOptions = {
  ...NEWEST_HISTORY_WINDOW,
  preferDatabase: true,
}

interface HistoryResponse extends ChatLoadDiagnostics {
  messages?: ChatMessage[]
  nextBeforeId?: string | null
  cursorReset?: boolean
  reconcile?: boolean
}

const inFlight = new Map<string, Promise<unknown>>()
/** Sessions currently showing a database-first window that has not yet reconciled with disk transcripts. */
const unreconciledSessions = new Set<string>()

function cursorOf(sessionId: string): string | null {
  return useAgentStore.getState().sessions.find((s) => s.id === sessionId)?.olderHistoryCursor ?? null
}

/** The store holds every row of the chat: it is there and has no older window left. */
function holdsAllRows(sessionId: string): boolean {
  const session = useAgentStore.getState().sessions.find((s) => s.id === sessionId)
  return Boolean(session) && !session?.olderHistoryCursor
}

function once<T>(key: string, run: () => Promise<T>): Promise<T> {
  const running = inFlight.get(key)
  if (running) return running as Promise<T>
  const next = run().finally(() => inFlight.delete(key))
  inFlight.set(key, next)
  return next
}

function isLiveOnlyCard(message: ChatMessage): boolean {
  return Boolean(message.approval || message.question || message.plan)
}

function sameMessageContent(a: ChatMessage, b: ChatMessage): boolean {
  if (
    a.id !== b.id ||
    a.role !== b.role ||
    a.content !== b.content ||
    a.timestamp !== b.timestamp ||
    a.displayBody !== b.displayBody ||
    Boolean(a.reasoning) !== Boolean(b.reasoning) ||
    a.reasoning?.durationMs !== b.reasoning?.durationMs ||
    a.fileDiff?.fileEditId !== b.fileDiff?.fileEditId ||
    a.fileDiff?.status !== b.fileDiff?.status ||
    (a.toolCalls?.length ?? 0) !== (b.toolCalls?.length ?? 0) ||
    (a.images?.length ?? 0) !== (b.images?.length ?? 0)
  ) {
    return false
  }
  if (a.toolCalls && b.toolCalls) {
    for (let i = 0; i < a.toolCalls.length; i++) {
      const ta = a.toolCalls[i]
      const tb = b.toolCalls[i]
      if (
        ta.id !== tb.id ||
        ta.name !== tb.name ||
        ta.input !== tb.input ||
        ta.output !== tb.output ||
        ta.isError !== tb.isError ||
        ta.parentToolCallId !== tb.parentToolCallId ||
        ta.preview !== tb.preview
      ) {
        return false
      }
    }
  }
  if (a.images && b.images) {
    for (let i = 0; i < a.images.length; i++) {
      const ia = a.images[i]
      const ib = b.images[i]
      if (ia.url !== ib.url || ia.ref?.messageId !== ib.ref?.messageId || ia.ref?.index !== ib.ref?.index) {
        return false
      }
    }
  }
  return true
}

function sameMessageList(a: readonly ChatMessage[], b: readonly ChatMessage[]): boolean {
  return a.length === b.length && a.every((message, index) => sameMessageContent(message, b[index]))
}

export type ReconciliationPlan =
  | { kind: 'replace'; messages: ChatMessage[] }
  | { kind: 'unchanged' }
  | { kind: 'skip'; reason: 'live-turn' | 'replaced' | 'live-appended' }

/**
 * Decide how a canonical disk+DB window replaces a database-first window.
 * Pure so every race (live turns, user sends, recovered pending cards, resolved
 * diff cards, eviction, older-page prepends) is verified deterministically.
 */
export function planHistoryReconciliation(
  currentMessages: readonly ChatMessage[],
  provisionalMessages: readonly ChatMessage[],
  canonicalMessages: readonly ChatMessage[],
  options: { isLive: boolean; currentCursor: string | null; nextCursor: string | null },
): ReconciliationPlan {
  if (options.isLive) return { kind: 'skip', reason: 'live-turn' }
  if (currentMessages.length < provisionalMessages.length) return { kind: 'skip', reason: 'replaced' }
  for (let i = 0; i < provisionalMessages.length; i++) {
    if (currentMessages[i].id !== provisionalMessages[i].id) {
      return { kind: 'skip', reason: 'replaced' }
    }
  }
  const extra = currentMessages.slice(provisionalMessages.length)
  if (extra.some((message) => !isLiveOnlyCard(message))) {
    return { kind: 'skip', reason: 'live-appended' }
  }

  // Carry over any changed-file card status resolved while reconciliation ran.
  const resolvedDiffs = new Map<string, NonNullable<ChatMessage['fileDiff']>['status']>()
  for (let i = 0; i < provisionalMessages.length; i++) {
    const before = provisionalMessages[i].fileDiff
    const after = currentMessages[i].fileDiff
    if (before && after && before.status !== after.status) {
      resolvedDiffs.set(after.fileEditId, after.status)
    }
  }
  const merged =
    resolvedDiffs.size === 0
      ? [...canonicalMessages]
      : canonicalMessages.map((message) => {
          const updated = message.fileDiff ? resolvedDiffs.get(message.fileDiff.fileEditId) : undefined
          return updated && message.fileDiff && updated !== message.fileDiff.status
            ? { ...message, fileDiff: { ...message.fileDiff, status: updated } }
            : message
        })

  if (extra.length > 0) {
    const existingIds = new Set(merged.map((message) => message.id))
    for (const card of extra) {
      if (!existingIds.has(card.id)) merged.push(card)
    }
  }

  if (options.currentCursor === options.nextCursor && sameMessageList(currentMessages, merged)) {
    return { kind: 'unchanged' }
  }
  return { kind: 'replace', messages: merged }
}

/** True while a session is still showing a database-first window awaiting transcript reconciliation. */
export function hasUnreconciledHistory(sessionId: string): boolean {
  return unreconciledSessions.has(sessionId)
}

/** Clear any unreconciled marker once canonical messages replace the session. */
export function clearReconcileState(sessionId: string): void {
  unreconciledSessions.delete(sessionId)
}

/** Wait for an in-flight background reconciliation on `sessionId`, if any. */
export async function waitForHistoryReconcile(sessionId: string): Promise<void> {
  const running = inFlight.get(`reconcile:${sessionId}`)
  if (running) await running
}

/**
 * Reconcile a database-first newest window against the full indexed disk+DB
 * window in the background. Never overwrites live turns, user sends, or a
 * session whose messages were already replaced or evicted.
 */
export function scheduleHistoryReconcile(sessionId: string, provisionalMessages: ChatMessage[]): Promise<void> {
  unreconciledSessions.add(sessionId)
  return once(`reconcile:${sessionId}`, async () => {
    const span = perfSpan('chat.reconcile', { thread: sessionId })
    try {
      const resp = (await window.api.app.loadSessionById(sessionId, NEWEST_HISTORY_WINDOW)) as HistoryResponse | null
      if (!resp || resp.loadStatus === 'error' || resp.loadStatus === 'missing' || !Array.isArray(resp.messages)) {
        span.end({ outcome: 'load-error' })
        return
      }
      const store = useAgentStore.getState()
      const session = store.sessions.find((s) => s.id === sessionId)
      if (!session || session.messages.length === 0) {
        unreconciledSessions.delete(sessionId)
        span.end({ outcome: 'evicted' })
        return
      }
      const nextCursor = resp.nextBeforeId ?? null
      const plan = planHistoryReconciliation(session.messages, provisionalMessages, resp.messages, {
        isLive: session.status === 'running' || session.status === 'thinking',
        currentCursor: session.olderHistoryCursor ?? null,
        nextCursor,
      })
      if (plan.kind === 'replace') {
        store.setMessages(sessionId, plan.messages, nextCursor)
        unreconciledSessions.delete(sessionId)
        trimHistoryToBudget(sessionId)
        span.end({ ...resp.timing, outcome: 'replaced', messages: plan.messages.length })
      } else if (plan.kind === 'unchanged') {
        unreconciledSessions.delete(sessionId)
        span.end({ ...resp.timing, outcome: 'unchanged', messages: session.messages.length })
      } else {
        if (plan.reason === 'replaced') unreconciledSessions.delete(sessionId)
        span.end({ ...resp.timing, outcome: `skipped-${plan.reason}` })
      }
    } catch (err) {
      span.end({ outcome: 'error' })
      log.warn('background history reconciliation failed', { sessionId, err })
    }
  })
}

/**
 * Load the window before the oldest shown row. No-op when all is loaded.
 * Then trims to the memory budget, which waits while a view is scrolled up.
 */
export function loadOlderHistory(sessionId: string): Promise<void> {
  return loadOlderWindow(sessionId).then(() => {
    trimHistoryToBudget(sessionId)
  })
}

function loadOlderWindow(sessionId: string): Promise<void> {
  return once(`older:${sessionId}`, async () => {
    await waitForHistoryReconcile(sessionId)
    const cursor = cursorOf(sessionId)
    if (!cursor) return
    const span = perfSpan('chat.load-older', { thread: sessionId })
    try {
      const resp = (await window.api.app.loadSessionById(sessionId, {
        ...NEWEST_HISTORY_WINDOW,
        beforeId: cursor,
      })) as HistoryResponse
      if (resp?.cursorReset) {
        // The oldest shown row is gone from the backend's history, and the
        // answer is its newest window. Start over from that window (keeping
        // live rows) so paging continues from a row the backend still has.
        log.warn('older history cursor no longer found', { sessionId })
        const store = useAgentStore.getState()
        const newest = resp.messages ?? []
        const rebased = store.rebaseHistoryWindow(sessionId, cursor, newest, resp.nextBeforeId ?? null)
        // No shown row is in that window, so nothing lines up: stop paging.
        if (!rebased) store.prependOlderMessages(sessionId, cursor, [], null)
        span.end({ outcome: rebased ? 'cursor-reset' : 'cursor-reset-stopped', messages: newest.length })
        return
      }
      const older = resp?.messages ?? []
      const applied = useAgentStore
        .getState()
        .prependOlderMessages(sessionId, cursor, older, resp?.nextBeforeId ?? null)
      span.end({ outcome: applied ? 'loaded' : 'stale', messages: older.length })
    } catch (err) {
      span.end({ outcome: 'error' })
      log.warn('older history load failed', { sessionId, err })
    }
  })
}

/**
 * Load every row older than the shown window, for search, export and handoff.
 * Resolves true only when the store then holds the whole chat, so a caller
 * that needs every row (a handoff preamble, a jump to an old row) can stop.
 */
export function ensureFullHistory(sessionId: string): Promise<boolean> {
  return once(`full:${sessionId}`, async () => {
    await waitForHistoryReconcile(sessionId)
    const cursor = cursorOf(sessionId)
    if (!cursor && !unreconciledSessions.has(sessionId)) return holdsAllRows(sessionId)
    const span = perfSpan('chat.load-full', { thread: sessionId })
    try {
      const resp = (await window.api.app.loadSessionById(sessionId, {
        imageRefs: true,
        toolPreviews: true,
        reasoning: true,
      })) as HistoryResponse
      // An older window may have landed meanwhile; cut at the row shown now.
      const current = cursorOf(sessionId)
      if (!current) {
        if (!unreconciledSessions.has(sessionId)) {
          span.end({ outcome: 'stale' })
          return holdsAllRows(sessionId)
        }
        const session = useAgentStore.getState().sessions.find((s) => s.id === sessionId)
        if (session && session.status !== 'running' && session.status !== 'thinking' && Array.isArray(resp?.messages)) {
          useAgentStore.getState().setMessages(sessionId, resp.messages, null)
          unreconciledSessions.delete(sessionId)
          span.end({ outcome: 'loaded', messages: resp.messages.length })
          return true
        }
        span.end({ outcome: 'stale' })
        return holdsAllRows(sessionId)
      }
      const older = olderThan(resp?.messages ?? [], current)
      if (!older) {
        log.warn('full history does not hold the oldest shown row', { sessionId })
        span.end({ outcome: 'cursor-missing' })
        return false
      }
      const applied = useAgentStore.getState().prependOlderMessages(sessionId, current, older, null)
      if (applied) unreconciledSessions.delete(sessionId)
      span.end({ outcome: applied ? 'loaded' : 'stale', messages: older.length })
      return holdsAllRows(sessionId)
    } catch (err) {
      span.end({ outcome: 'error' })
      log.warn('full history load failed', { sessionId, err })
      return holdsAllRows(sessionId)
    }
  })
}

/** What one message list shows of a chat: its first rendered row, and whether it follows the bottom. */
export interface HistoryView {
  firstMessageId: string | null
  following: boolean
}

const views = new Map<string, Map<symbol, HistoryView>>()
const holds = new Map<string, number>()

/** Report a list's view of a chat; trims never drop that row or anything after it. */
export function reportHistoryView(sessionId: string, token: symbol, view: HistoryView): void {
  let byList = views.get(sessionId)
  if (!byList) views.set(sessionId, (byList = new Map()))
  byList.set(token, view)
}

/** The list no longer shows the chat. A chat no list shows is trimmed now. */
export function forgetHistoryView(sessionId: string, token: symbol): void {
  const byList = views.get(sessionId)
  if (!byList?.delete(token)) return
  if (byList.size > 0) return
  views.delete(sessionId)
  trimHistoryToBudget(sessionId)
}

/** Keep every loaded row while a reader of the whole chat (cmd+F) is open. Returns the release. */
export function holdFullHistory(sessionId: string): () => void {
  holds.set(sessionId, (holds.get(sessionId) ?? 0) + 1)
  let released = false
  return () => {
    if (released) return
    released = true
    const left = (holds.get(sessionId) ?? 1) - 1
    if (left > 0) holds.set(sessionId, left)
    else holds.delete(sessionId)
  }
}

/**
 * Drop the oldest turns of a chat that holds more than its memory budget,
 * and mark it as having older history, so a scroll to the top loads them
 * again. Waits while a load or a jump to a row is in flight, while a full
 * reader holds the chat, and while any view of it is scrolled up (so no view
 * moves). Never drops a shown row. Returns the number of rows dropped.
 */
export function trimHistoryToBudget(sessionId: string, budget: HistoryMemoryBudget = HISTORY_MEMORY_BUDGET): number {
  if (
    holds.has(sessionId) ||
    inFlight.has(`older:${sessionId}`) ||
    inFlight.has(`full:${sessionId}`) ||
    inFlight.has(`reconcile:${sessionId}`)
  )
    return 0
  const store = useAgentStore.getState()
  if (store.pendingScrollToMessage?.sessionId === sessionId) return 0
  const session = store.sessions.find((s) => s.id === sessionId)
  if (!session) return 0
  let protectFrom = session.messages.length
  for (const view of views.get(sessionId)?.values() ?? []) {
    if (!view.following) return 0
    if (!view.firstMessageId) continue
    const at = session.messages.findIndex((message) => message.id === view.firstMessageId)
    if (at < 0) return 0
    protectFrom = Math.min(protectFrom, at)
  }
  const count = planHistoryTrim(session.messages, { protectFrom, liveIds: liveAppendedIds(sessionId), budget })
  if (count === 0 || !store.dropOldestMessages(sessionId, count)) return 0
  log.info('history trimmed to budget', { sessionId, dropped: count, kept: session.messages.length - count })
  return count
}
