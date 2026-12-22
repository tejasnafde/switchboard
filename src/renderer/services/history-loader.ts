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

const MAX_RECONCILE_RETRIES = 3
const RECONCILE_RETRY_BASE_MS = 500
const SEMANTIC_LIVE_MATCH_WINDOW_MS = 60_000

interface HistoryResponse extends ChatLoadDiagnostics {
  messages?: ChatMessage[]
  nextBeforeId?: string | null
  cursorReset?: boolean
  reconcile?: boolean
  idAliases?: Record<string, string>
}

interface PendingReconcile {
  attempts: number
  retryTimer: ReturnType<typeof setTimeout> | null
}

const inFlight = new Map<string, Promise<unknown>>()
/** Sessions still awaiting a clean transcript reconciliation after a database-first open. */
const pendingReconciles = new Map<string, PendingReconcile>()
/** Sessions that already prepended older pages while reconciliation was pending. */
const prependedOlderSessions = new Set<string>()
/** Per-session mapping between canonical transcript ids and preserved provisional DB row keys. */
const shownToCanonical = new Map<string, Map<string, string>>()
const canonicalToShown = new Map<string, Map<string, string>>()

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
    a.turnDurationMs !== b.turnDurationMs ||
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

function withPreservedKey(canonical: ChatMessage, shown: ChatMessage): ChatMessage {
  const keepId = shown.id !== canonical.id ? shown.id : canonical.id
  const images =
    keepId !== canonical.id && canonical.images?.some((image) => image.ref?.messageId === canonical.id)
      ? canonical.images.map((image) =>
          image.ref?.messageId === canonical.id ? { ...image, ref: { ...image.ref, messageId: keepId } } : image,
        )
      : canonical.images
  const fileDiff =
    canonical.fileDiff &&
    shown.fileDiff &&
    canonical.fileDiff.fileEditId === shown.fileDiff.fileEditId &&
    canonical.fileDiff.status === 'pending' &&
    shown.fileDiff.status !== 'pending'
      ? { ...canonical.fileDiff, status: shown.fileDiff.status }
      : canonical.fileDiff
  const turnDurationMs = canonical.turnDurationMs ?? shown.turnDurationMs
  const candidate: ChatMessage = {
    ...canonical,
    id: keepId,
    ...(images !== canonical.images ? { images } : {}),
    ...(fileDiff !== canonical.fileDiff ? { fileDiff } : {}),
    ...(turnDurationMs !== undefined ? { turnDurationMs } : {}),
  }
  return sameMessageContent(shown, candidate) ? shown : candidate
}

function matchesSemantically(shown: ChatMessage, canonical: ChatMessage): boolean {
  if (shown.role !== canonical.role) return false
  if (Boolean(shown.reasoning) !== Boolean(canonical.reasoning)) return false
  if (shown.toolCalls?.length && canonical.toolCalls?.length) {
    const canonicalToolIds = new Set(canonical.toolCalls.map((call) => call.id))
    if (shown.toolCalls.every((call) => canonicalToolIds.has(call.id))) return true
  }
  if (shown.content !== canonical.content) return false
  return Math.abs(shown.timestamp - canonical.timestamp) <= SEMANTIC_LIVE_MATCH_WINDOW_MS
}

export type ReconciliationPlan =
  | { kind: 'replace'; messages: ChatMessage[]; nextCursor: string | null; keyMap: Map<string, string> }
  | { kind: 'cursor-only'; nextCursor: string | null; keyMap: Map<string, string> }
  | { kind: 'unchanged'; keyMap: Map<string, string> }
  | { kind: 'skip'; reason: 'live-turn' | 'empty' }

/**
 * Reconcile the currently rendered session rows against a canonical disk+DB
 * newest window. Preserves rendered row keys (`shown.id`) for matched messages
 * so `MessageList` does not remount rows, keeps already-loaded older pages,
 * keeps live-only cards and any live-appended rows not yet reflected in disk,
 * and skips only while a live turn is actively running.
 */
export function planHistoryReconciliation(
  currentMessages: readonly ChatMessage[],
  canonicalMessages: readonly ChatMessage[],
  options: {
    isLive: boolean
    currentCursor: string | null
    nextCursor: string | null
    idAliases?: Readonly<Record<string, string>>
    existingShownToCanonical?: ReadonlyMap<string, string>
    liveIds?: ReadonlySet<string>
    preserveOlderPrefix?: boolean
  },
): ReconciliationPlan {
  if (options.isLive) return { kind: 'skip', reason: 'live-turn' }
  if (currentMessages.length === 0) return { kind: 'skip', reason: 'empty' }

  const canonicalIds = new Set(canonicalMessages.map((message) => message.id))
  const resolveCanonical = (id: string): string =>
    options.idAliases?.[id] ?? options.existingShownToCanonical?.get(id) ?? id

  // Pair each canonical row with at most one currently-shown row so every
  // rendered row keeps its React key (`shown.id`).
  const canonicalToShownRow = new Map<string, ChatMessage>()
  const matchedShownIds = new Set<string>()
  const claim = (canonicalId: string, shown: ChatMessage) => {
    if (canonicalToShownRow.has(canonicalId) || matchedShownIds.has(shown.id)) return
    canonicalToShownRow.set(canonicalId, shown)
    matchedShownIds.add(shown.id)
  }

  // Pass 1: exact id matches first.
  for (const shown of currentMessages) {
    if (canonicalIds.has(shown.id)) claim(shown.id, shown)
  }
  // Pass 2: backend `idAliases` and previously-recorded reconciliation aliases.
  for (const shown of currentMessages) {
    if (matchedShownIds.has(shown.id)) continue
    const target = resolveCanonical(shown.id)
    if (canonicalIds.has(target)) claim(target, shown)
  }
  // Pass 3: semantic fallback for live-appended or unaliased rows (e.g. a
  // user/assistant row written to disk without a DB alias).
  for (const shown of currentMessages) {
    if (matchedShownIds.has(shown.id) || isLiveOnlyCard(shown)) continue
    const hit = canonicalMessages.find(
      (canonical) => !canonicalToShownRow.has(canonical.id) && matchesSemantically(shown, canonical),
    )
    if (hit) claim(hit.id, shown)
  }

  // Keep already-loaded older pages strictly before the first matched row of
  // the canonical window only when older pages were explicitly prepended and
  // connect contiguously (`firstMatchedIndex > 0`), so a stale DB tail that is
  // disjoint from a newer disk window never creates a gap in history.
  const firstMatchedIndex = currentMessages.findIndex((shown) => matchedShownIds.has(shown.id))
  const windowStartTs = canonicalMessages[0]?.timestamp ?? Infinity
  const olderPrefix: ChatMessage[] = []
  if (options.preserveOlderPrefix && firstMatchedIndex > 0) {
    for (let i = 0; i < firstMatchedIndex; i++) {
      const shown = currentMessages[i]
      if (matchedShownIds.has(shown.id) || isLiveOnlyCard(shown)) continue
      if (shown.timestamp <= windowStartTs) olderPrefix.push(shown)
    }
  }

  // Stabilize canonical rows using their matched shown keys.
  const usedIds = new Set(olderPrefix.map((message) => message.id))
  const keyMap = new Map<string, string>() // canonicalId -> shownId (only when different)
  const stabilized: ChatMessage[] = []
  for (const canonical of canonicalMessages) {
    const shown = canonicalToShownRow.get(canonical.id)
    if (shown && !usedIds.has(shown.id)) {
      const merged = withPreservedKey(canonical, shown)
      stabilized.push(merged)
      usedIds.add(merged.id)
      if (merged.id !== canonical.id) keyMap.set(canonical.id, merged.id)
    } else {
      stabilized.push(canonical)
      usedIds.add(canonical.id)
    }
  }

  // Keep live-only UI cards (approval/question/plan) and any live-appended
  // messages not yet present in canonical history.
  const liveExtras: ChatMessage[] = []
  for (const shown of currentMessages) {
    if (matchedShownIds.has(shown.id) || usedIds.has(shown.id)) continue
    if (isLiveOnlyCard(shown) || options.liveIds?.has(shown.id)) {
      liveExtras.push(shown)
      usedIds.add(shown.id)
    }
  }

  const nextMessages = [...olderPrefix, ...stabilized, ...liveExtras]
  // If older pages are already loaded above the canonical window, keep the
  // cursor that points before `olderPrefix[0]` instead of jumping forward.
  const nextCursor = olderPrefix.length > 0 ? options.currentCursor : options.nextCursor

  if (sameMessageList(currentMessages, nextMessages)) {
    return options.currentCursor === nextCursor
      ? { kind: 'unchanged', keyMap }
      : { kind: 'cursor-only', nextCursor, keyMap }
  }
  return { kind: 'replace', messages: nextMessages, nextCursor, keyMap }
}

function recordKeyMap(sessionId: string, keyMap: ReadonlyMap<string, string>): void {
  if (keyMap.size === 0) return
  let c2s = canonicalToShown.get(sessionId)
  let s2c = shownToCanonical.get(sessionId)
  if (!c2s) canonicalToShown.set(sessionId, (c2s = new Map()))
  if (!s2c) shownToCanonical.set(sessionId, (s2c = new Map()))
  for (const [canonicalId, shownId] of keyMap) {
    c2s.set(canonicalId, shownId)
    s2c.set(shownId, canonicalId)
  }
}

/** Map a canonical transcript id to the row key currently rendered in `sessionId`. */
export function shownMessageId(sessionId: string, messageId: string): string {
  return canonicalToShown.get(sessionId)?.get(messageId) ?? messageId
}

/** Map a rendered provisional row key back to its canonical transcript id when known. */
export function canonicalMessageId(sessionId: string, messageId: string): string {
  return shownToCanonical.get(sessionId)?.get(messageId) ?? messageId
}

/** True while a session is still showing a database-first window awaiting transcript reconciliation. */
export function hasUnreconciledHistory(sessionId: string): boolean {
  return pendingReconciles.has(sessionId)
}

/** Clear pending reconciliation state and key aliases once canonical messages replace or evict the session. */
export function clearReconcileState(sessionId: string): void {
  const entry = pendingReconciles.get(sessionId)
  if (entry?.retryTimer) clearTimeout(entry.retryTimer)
  pendingReconciles.delete(sessionId)
  prependedOlderSessions.delete(sessionId)
  shownToCanonical.delete(sessionId)
  canonicalToShown.delete(sessionId)
}

/** Wait for an in-flight background reconciliation on `sessionId`, if any. */
export async function waitForHistoryReconcile(sessionId: string): Promise<void> {
  const running = inFlight.get(`reconcile:${sessionId}`)
  if (running) await running
}

function scheduleReconcileRetry(sessionId: string, entry: PendingReconcile): void {
  if (entry.attempts >= MAX_RECONCILE_RETRIES) return
  if (entry.retryTimer) clearTimeout(entry.retryTimer)
  const delay = RECONCILE_RETRY_BASE_MS * entry.attempts
  entry.retryTimer = setTimeout(() => {
    entry.retryTimer = null
    if (!pendingReconciles.has(sessionId)) return
    const session = useAgentStore.getState().sessions.find((s) => s.id === sessionId)
    if (!session || session.messages.length === 0) {
      clearReconcileState(sessionId)
      return
    }
    if (session.status === 'running' || session.status === 'thinking') return
    void runHistoryReconcile(sessionId)
  }, delay)
}

function runHistoryReconcile(sessionId: string): Promise<void> {
  return once(`reconcile:${sessionId}`, async () => {
    const span = perfSpan('chat.reconcile', { thread: sessionId })
    const entry = pendingReconciles.get(sessionId)
    if (entry?.retryTimer) {
      clearTimeout(entry.retryTimer)
      entry.retryTimer = null
    }
    try {
      const resp = (await window.api.app.loadSessionById(sessionId, NEWEST_HISTORY_WINDOW)) as HistoryResponse | null
      if (!resp || resp.loadStatus === 'error' || resp.loadStatus === 'missing' || !Array.isArray(resp.messages)) {
        const pending = pendingReconciles.get(sessionId)
        if (pending) {
          pending.attempts += 1
          scheduleReconcileRetry(sessionId, pending)
        }
        span.end({ outcome: 'load-error' })
        return
      }
      const store = useAgentStore.getState()
      const session = store.sessions.find((s) => s.id === sessionId)
      if (!session || session.messages.length === 0) {
        clearReconcileState(sessionId)
        span.end({ outcome: 'evicted' })
        return
      }
      const nextCursor = resp.nextBeforeId ?? null
      const plan = planHistoryReconciliation(session.messages, resp.messages, {
        isLive: session.status === 'running' || session.status === 'thinking',
        currentCursor: session.olderHistoryCursor ?? null,
        nextCursor,
        idAliases: resp.idAliases,
        existingShownToCanonical: shownToCanonical.get(sessionId),
        liveIds: liveAppendedIds(sessionId),
        preserveOlderPrefix: prependedOlderSessions.has(sessionId),
      })
      if (plan.kind === 'replace') {
        recordKeyMap(sessionId, plan.keyMap)
        store.setMessages(sessionId, plan.messages, plan.nextCursor)
        const pending = pendingReconciles.get(sessionId)
        if (pending?.retryTimer) clearTimeout(pending.retryTimer)
        pendingReconciles.delete(sessionId)
        prependedOlderSessions.delete(sessionId)
        trimHistoryToBudget(sessionId)
        span.end({ ...resp.timing, outcome: 'replaced', messages: plan.messages.length })
      } else if (plan.kind === 'cursor-only') {
        recordKeyMap(sessionId, plan.keyMap)
        // Keeps the exact `session.messages` array reference so MessageList does not re-render.
        store.setMessages(sessionId, session.messages, plan.nextCursor)
        const pending = pendingReconciles.get(sessionId)
        if (pending?.retryTimer) clearTimeout(pending.retryTimer)
        pendingReconciles.delete(sessionId)
        prependedOlderSessions.delete(sessionId)
        span.end({ ...resp.timing, outcome: 'unchanged', messages: session.messages.length })
      } else if (plan.kind === 'unchanged') {
        recordKeyMap(sessionId, plan.keyMap)
        const pending = pendingReconciles.get(sessionId)
        if (pending?.retryTimer) clearTimeout(pending.retryTimer)
        pendingReconciles.delete(sessionId)
        prependedOlderSessions.delete(sessionId)
        span.end({ ...resp.timing, outcome: 'unchanged', messages: session.messages.length })
      } else {
        if (plan.reason === 'empty') clearReconcileState(sessionId)
        // `live-turn`: keep marked in `pendingReconciles`; store subscription retries when the turn settles.
        span.end({ ...resp.timing, outcome: `skipped-${plan.reason}` })
      }
    } catch (err) {
      const pending = pendingReconciles.get(sessionId)
      if (pending) {
        pending.attempts += 1
        scheduleReconcileRetry(sessionId, pending)
      }
      span.end({ outcome: 'error' })
      log.warn('background history reconciliation failed', { sessionId, err })
    }
  })
}

/**
 * Reconcile a database-first newest window against the full indexed disk+DB
 * window in the background. If skipped during a live turn, retries automatically
 * when the turn ends; if the read fails, retries with a bounded attempt cap.
 */
export function scheduleHistoryReconcile(sessionId: string, _provisionalMessages?: ChatMessage[]): Promise<void> {
  const existing = pendingReconciles.get(sessionId)
  if (!existing) {
    pendingReconciles.set(sessionId, { attempts: 0, retryTimer: null })
  }
  return runHistoryReconcile(sessionId)
}

/** Trigger a deferred reconciliation once a running/thinking chat becomes idle. */
export function retryPendingReconcile(sessionId: string): Promise<void> | null {
  if (!pendingReconciles.has(sessionId)) return null
  const session = useAgentStore.getState().sessions.find((s) => s.id === sessionId)
  if (!session || session.messages.length === 0) {
    clearReconcileState(sessionId)
    return null
  }
  if (session.status === 'running' || session.status === 'thinking') return null
  return runHistoryReconcile(sessionId)
}

// Watch session status transitions so any reconcile skipped during a live turn
// runs automatically as soon as the turn finishes, and eviction cleans up.
useAgentStore.subscribe((state, prev) => {
  if (pendingReconciles.size === 0 && shownToCanonical.size === 0) return
  for (const sessionId of [...pendingReconciles.keys()]) {
    const now = state.sessions.find((s) => s.id === sessionId)
    if (!now || now.messages.length === 0) {
      clearReconcileState(sessionId)
      continue
    }
    const before = prev.sessions.find((s) => s.id === sessionId)
    const wasLive = before?.status === 'running' || before?.status === 'thinking'
    const isLive = now.status === 'running' || now.status === 'thinking'
    if (wasLive && !isLive) {
      void runHistoryReconcile(sessionId)
    }
  }
  for (const sessionId of [...shownToCanonical.keys()]) {
    const now = state.sessions.find((s) => s.id === sessionId)
    if (!now || now.messages.length === 0) {
      shownToCanonical.delete(sessionId)
      canonicalToShown.delete(sessionId)
    }
  }
})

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
    const requestBeforeId = canonicalMessageId(sessionId, cursor)
    const span = perfSpan('chat.load-older', { thread: sessionId })
    try {
      const resp = (await window.api.app.loadSessionById(sessionId, {
        ...NEWEST_HISTORY_WINDOW,
        beforeId: requestBeforeId,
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
      if (applied && older.length > 0 && pendingReconciles.has(sessionId)) {
        prependedOlderSessions.add(sessionId)
      }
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
    if (!cursor && !pendingReconciles.has(sessionId)) return holdsAllRows(sessionId)
    const span = perfSpan('chat.load-full', { thread: sessionId })
    try {
      const resp = (await window.api.app.loadSessionById(sessionId, {
        imageRefs: true,
        toolPreviews: true,
        reasoning: true,
      })) as HistoryResponse
      const full = resp?.messages ?? []
      // An older window may have landed meanwhile; cut at the row shown now.
      const current = cursorOf(sessionId)
      if (!current) {
        if (!pendingReconciles.has(sessionId)) {
          span.end({ outcome: 'stale' })
          return holdsAllRows(sessionId)
        }
        const session = useAgentStore.getState().sessions.find((s) => s.id === sessionId)
        if (!session) {
          span.end({ outcome: 'stale' })
          return false
        }
        if (session.status !== 'running' && session.status !== 'thinking') {
          const plan = planHistoryReconciliation(session.messages, full, {
            isLive: false,
            currentCursor: null,
            nextCursor: null,
            idAliases: resp?.idAliases,
            existingShownToCanonical: shownToCanonical.get(sessionId),
            liveIds: liveAppendedIds(sessionId),
          })
          if (plan.kind === 'replace') {
            recordKeyMap(sessionId, plan.keyMap)
            useAgentStore.getState().setMessages(sessionId, plan.messages, null)
          } else if (plan.kind === 'unchanged' || plan.kind === 'cursor-only') {
            recordKeyMap(sessionId, plan.keyMap)
          }
          const pending = pendingReconciles.get(sessionId)
          if (pending?.retryTimer) clearTimeout(pending.retryTimer)
          pendingReconciles.delete(sessionId)
          span.end({ outcome: 'loaded', messages: full.length })
          return true
        }
        // Running turn on a short unreconciled DB window: prepend rows strictly before the first shown row.
        const firstShown = session.messages[0]
        const firstCanonical = firstShown
          ? (resp?.idAliases?.[firstShown.id] ?? canonicalMessageId(sessionId, firstShown.id))
          : null
        const older = firstCanonical ? olderThan(full, firstCanonical) : null
        if (older && older.length > 0) {
          useAgentStore.getState().setMessages(sessionId, [...older, ...session.messages], null)
          prependedOlderSessions.add(sessionId)
        }
        span.end({ outcome: 'loaded', messages: older?.length ?? 0 })
        return holdsAllRows(sessionId)
      }
      const resolvedCursor = resp?.idAliases?.[current] ?? canonicalMessageId(sessionId, current)
      const older = olderThan(full, resolvedCursor)
      if (!older) {
        log.warn('full history does not hold the oldest shown row', { sessionId })
        span.end({ outcome: 'cursor-missing' })
        return false
      }
      const applied = useAgentStore.getState().prependOlderMessages(sessionId, current, older, null)
      if (applied && older.length > 0 && pendingReconciles.has(sessionId)) {
        prependedOlderSessions.add(sessionId)
      }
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
