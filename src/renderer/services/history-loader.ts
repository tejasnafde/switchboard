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
const MAX_BRIDGE_PAGES = 20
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
  /** True when a reconcile would drop rows protected by a scrolled-up view or hold. */
  waitingForView: boolean
  /** Canonical ids loaded through the merged path (`loadOlderHistory` / `ensureFullHistory`) while pending. */
  provenCanonicalIds: Set<string>
  /** Shown ids corresponding to `provenCanonicalIds`. */
  provenShownIds: Set<string>
  /** Canonical id of the newest row in the contiguous proven prefix. */
  provenPrefixEndCanonicalId: string | null
  /** Shown id of `provenPrefixEndCanonicalId` in `session.messages`. */
  provenPrefixEndShownId: string | null
  /**
   * When the proven prefix came from `loadOlderHistory(beforeId: cursor)`, the
   * shown id immediately after `provenPrefixEndShownId`. Null for `ensureFullHistory`.
   */
  provenRightNeighborShownId: string | null
}

function createPendingReconcile(): PendingReconcile {
  return {
    attempts: 0,
    retryTimer: null,
    waitingForView: false,
    provenCanonicalIds: new Set(),
    provenShownIds: new Set(),
    provenPrefixEndCanonicalId: null,
    provenPrefixEndShownId: null,
    provenRightNeighborShownId: null,
  }
}

const inFlight = new Map<string, Promise<unknown>>()
/** Sessions still awaiting a clean transcript reconciliation after a database-first open. */
const pendingReconciles = new Map<string, PendingReconcile>()
/** Per-session mapping between canonical transcript ids and preserved provisional DB row keys. */
const shownToCanonical = new Map<string, Map<string, string>>()
const canonicalToShown = new Map<string, Map<string, string>>()

function cursorOf(sessionId: string): string | null {
  return useAgentStore.getState().sessions.find((s) => s.id === sessionId)?.olderHistoryCursor ?? null
}

/** The store holds every row of the chat: it is there and has no older window left. */
function holdsAllRows(sessionId: string): boolean {
  const session = useAgentStore.getState().sessions.find((s) => s.id === sessionId)
  return Boolean(session) && !session?.olderHistoryCursor && !session?.historyUnloaded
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
    /**
     * Proven canonical shown ids strictly before `canonicalMessages[0]` whose
     * continuity with `canonicalMessages[0]` has been verified. Only rows in
     * this set may stay in `olderPrefix`; provisional DB rows never leak into it.
     */
    allowedPrefixIds?: ReadonlySet<string>
    /**
     * When true (live `ensureFullHistory`), keep matched `liveIds` rows untouched
     * so in-flight streaming content and tool calls are never overwritten.
     */
    preserveLiveContent?: boolean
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

  // Keep only proven older rows before the first matched row when the caller
  // has verified that the proven prefix connects contiguously to `canonicalMessages[0]`.
  const firstMatchedIndex = currentMessages.findIndex((shown) => matchedShownIds.has(shown.id))
  const prefixLimit = firstMatchedIndex >= 0 ? firstMatchedIndex : currentMessages.length
  const olderPrefix: ChatMessage[] = []
  if (options.allowedPrefixIds && options.allowedPrefixIds.size > 0) {
    for (let i = 0; i < prefixLimit; i++) {
      const shown = currentMessages[i]
      if (matchedShownIds.has(shown.id) || isLiveOnlyCard(shown)) continue
      if (options.allowedPrefixIds.has(shown.id)) olderPrefix.push(shown)
    }
  }

  // Stabilize canonical rows using their matched shown keys.
  const usedIds = new Set(olderPrefix.map((message) => message.id))
  const keyMap = new Map<string, string>() // canonicalId -> shownId (only when different)
  const stabilized: ChatMessage[] = []
  for (const canonical of canonicalMessages) {
    const shown = canonicalToShownRow.get(canonical.id)
    if (shown && !usedIds.has(shown.id)) {
      const merged =
        options.preserveLiveContent && options.liveIds?.has(shown.id) ? shown : withPreservedKey(canonical, shown)
      stabilized.push(merged)
      usedIds.add(merged.id)
      if (merged.id !== canonical.id) keyMap.set(canonical.id, merged.id)
    } else {
      stabilized.push(canonical)
      usedIds.add(canonical.id)
    }
  }

  const baseMessages = [...olderPrefix, ...stabilized]
  const keptIds = new Set(baseMessages.map((message) => message.id))

  // Place each live-only card (approval/question/plan) and each unmatched
  // live-appended row after its nearest earlier row that was kept, and after
  // the older canonical rows behind it that were never shown (a turn only the
  // transcript has, in a read that predates the live turn).
  const shownIds = new Set(currentMessages.map((message) => message.id))
  const baseIndex = new Map(baseMessages.map((message, index) => [message.id, index]))
  const extrasAfter = new Map<string, ChatMessage[]>()
  const extrasBefore = new Map<string, ChatMessage[]>()
  const trailingExtras: ChatMessage[] = []
  let lastKept = -1
  for (let i = 0; i < currentMessages.length; i++) {
    const shown = currentMessages[i]
    if (keptIds.has(shown.id)) {
      lastKept = baseIndex.get(shown.id)!
      continue
    }
    if (usedIds.has(shown.id)) continue
    if (!isLiveOnlyCard(shown) && !options.liveIds?.has(shown.id)) continue
    usedIds.add(shown.id)
    if (lastKept >= 0) {
      for (let next = baseMessages[lastKept + 1]; next; next = baseMessages[lastKept + 1]) {
        if (shownIds.has(next.id) || next.timestamp > shown.timestamp) break
        lastKept++
      }
      const lastKeptId = baseMessages[lastKept].id
      let bucket = extrasAfter.get(lastKeptId)
      if (!bucket) extrasAfter.set(lastKeptId, (bucket = []))
      bucket.push(shown)
    } else {
      let nextKeptId: string | null = null
      for (let j = i + 1; j < currentMessages.length; j++) {
        if (keptIds.has(currentMessages[j].id)) {
          nextKeptId = currentMessages[j].id
          break
        }
      }
      if (nextKeptId !== null) {
        let bucket = extrasBefore.get(nextKeptId)
        if (!bucket) extrasBefore.set(nextKeptId, (bucket = []))
        bucket.push(shown)
      } else {
        trailingExtras.push(shown)
      }
    }
  }

  const nextMessages: ChatMessage[] = []
  for (const message of baseMessages) {
    const before = extrasBefore.get(message.id)
    if (before) nextMessages.push(...before)
    nextMessages.push(message)
    const after = extrasAfter.get(message.id)
    if (after) nextMessages.push(...after)
  }
  if (trailingExtras.length > 0) nextMessages.push(...trailingExtras)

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

type BridgeOutcome =
  | {
      kind: 'connected'
      messages: ChatMessage[]
      aliases: Record<string, string>
      keepPrefix: boolean
      reachedStart: boolean
    }
  | { kind: 'unconnected'; messages: ChatMessage[]; aliases: Record<string, string> }

/**
 * When older canonical pages were loaded during a skipped/pending reconcile,
 * verify that the newest canonical window touches that proven prefix without a
 * gap. If provisional DB rows (and possibly disk-only turns) sit between them,
 * fetch the intervening canonical pages before reconciling.
 */
async function bridgeProvenPrefix(
  sessionId: string,
  currentMessages: readonly ChatMessage[],
  canonicalMessages: ChatMessage[],
  nextBeforeId: string | null,
  idAliases: Readonly<Record<string, string>> | undefined,
  pending: PendingReconcile | undefined,
): Promise<BridgeOutcome> {
  const allAliases: Record<string, string> = { ...(idAliases ?? {}) }
  if (!pending?.provenPrefixEndCanonicalId || !pending.provenPrefixEndShownId) {
    return {
      kind: 'connected',
      messages: canonicalMessages,
      aliases: allAliases,
      keepPrefix: false,
      reachedStart: false,
    }
  }
  if (!currentMessages.some((message) => message.id === pending.provenPrefixEndShownId)) {
    return {
      kind: 'connected',
      messages: canonicalMessages,
      aliases: allAliases,
      keepPrefix: false,
      reachedStart: false,
    }
  }
  const firstCanonicalId = canonicalMessages[0]?.id ?? null
  const resolveAlias = (id: string) => allAliases[id] ?? shownToCanonical.get(sessionId)?.get(id) ?? id
  const alreadyTouches =
    firstCanonicalId !== null &&
    (pending.provenCanonicalIds.has(firstCanonicalId) ||
      (pending.provenRightNeighborShownId !== null &&
        resolveAlias(pending.provenRightNeighborShownId) === firstCanonicalId))
  if (alreadyTouches) {
    return {
      kind: 'connected',
      messages: canonicalMessages,
      aliases: allAliases,
      keepPrefix: true,
      reachedStart: false,
    }
  }
  if (!nextBeforeId) {
    return {
      kind: 'connected',
      messages: canonicalMessages,
      aliases: allAliases,
      keepPrefix: false,
      reachedStart: true,
    }
  }

  const bridgeChunks: ChatMessage[][] = []
  let bridgeCursor: string | null = nextBeforeId
  for (let page = 0; page < MAX_BRIDGE_PAGES && bridgeCursor; page++) {
    const olderResp = (await window.api.app.loadSessionById(sessionId, {
      ...NEWEST_HISTORY_WINDOW,
      beforeId: bridgeCursor,
    })) as HistoryResponse | null
    if (
      !olderResp ||
      olderResp.cursorReset ||
      olderResp.loadStatus === 'error' ||
      olderResp.loadStatus === 'missing' ||
      !Array.isArray(olderResp.messages)
    ) {
      return { kind: 'unconnected', messages: canonicalMessages, aliases: allAliases }
    }
    if (olderResp.idAliases) Object.assign(allAliases, olderResp.idAliases)
    const rows = olderResp.messages
    const hitIndex = rows.findIndex((message) => message.id === pending.provenPrefixEndCanonicalId)
    if (hitIndex >= 0) {
      const afterHit = rows.slice(hitIndex + 1)
      if (afterHit.length > 0) bridgeChunks.push(afterHit)
      return {
        kind: 'connected',
        messages: [...bridgeChunks.reverse().flat(), ...canonicalMessages],
        aliases: allAliases,
        keepPrefix: true,
        reachedStart: false,
      }
    }
    if (rows.length > 0) bridgeChunks.push(rows)
    const prevCursor = olderResp.nextBeforeId ?? null
    if (!prevCursor) {
      return {
        kind: 'connected',
        messages: [...bridgeChunks.reverse().flat(), ...canonicalMessages],
        aliases: allAliases,
        keepPrefix: false,
        reachedStart: true,
      }
    }
    if (prevCursor === bridgeCursor) {
      return { kind: 'unconnected', messages: canonicalMessages, aliases: allAliases }
    }
    bridgeCursor = prevCursor
  }
  return { kind: 'unconnected', messages: canonicalMessages, aliases: allAliases }
}

/** Reuse `trimHistoryToBudget` view/hold rules before dropping any currently shown row. */
function canDropMessages(
  sessionId: string,
  currentMessages: readonly ChatMessage[],
  keptIds: ReadonlySet<string>,
): boolean {
  const droppedAny = currentMessages.some((message) => !keptIds.has(message.id))
  if (!droppedAny) return true
  if (holds.has(sessionId)) return false
  if (useAgentStore.getState().pendingScrollToMessage?.sessionId === sessionId) return false
  for (const view of views.get(sessionId)?.values() ?? []) {
    if (!view.following) return false
    if (view.firstMessageId && !keptIds.has(view.firstMessageId)) return false
  }
  return true
}

function runHistoryReconcile(sessionId: string): Promise<void> {
  return once(`reconcile:${sessionId}`, async () => {
    const span = perfSpan('chat.reconcile', { thread: sessionId })
    const entry = pendingReconciles.get(sessionId)
    if (entry?.retryTimer) {
      clearTimeout(entry.retryTimer)
      entry.retryTimer = null
    }
    if (entry) entry.waitingForView = false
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
      let store = useAgentStore.getState()
      let session = store.sessions.find((s) => s.id === sessionId)
      if (!session || session.messages.length === 0) {
        clearReconcileState(sessionId)
        span.end({ outcome: 'evicted' })
        return
      }
      if (session.status === 'running' || session.status === 'thinking') {
        span.end({ ...resp.timing, outcome: 'skipped-live-turn' })
        return
      }

      const nextCursor = resp.nextBeforeId ?? null
      const pendingBeforeBridge = pendingReconciles.get(sessionId)
      const bridge = await bridgeProvenPrefix(
        sessionId,
        session.messages,
        resp.messages,
        nextCursor,
        resp.idAliases,
        pendingBeforeBridge,
      )

      // Re-read state after any bridge IPC calls.
      store = useAgentStore.getState()
      session = store.sessions.find((s) => s.id === sessionId)
      if (!session || session.messages.length === 0) {
        clearReconcileState(sessionId)
        span.end({ outcome: 'evicted' })
        return
      }
      const pending = pendingReconciles.get(sessionId)
      // A full load settled the chat while this run was reading: its rows are
      // newer and complete, so this answer must not replace them.
      if (entry && pending !== entry) {
        span.end({ ...resp.timing, outcome: 'superseded' })
        return
      }
      const allowedPrefixIds = bridge.kind === 'connected' && bridge.keepPrefix ? pending?.provenShownIds : undefined
      // Bridged rows start above the newest window, so paging continues from the first of them.
      const bridgedCursor = bridge.messages.length > resp.messages.length ? bridge.messages[0].id : nextCursor
      const effectiveNextCursor = bridge.kind === 'connected' && bridge.reachedStart ? null : bridgedCursor

      const plan = planHistoryReconciliation(session.messages, bridge.messages, {
        isLive: session.status === 'running' || session.status === 'thinking',
        currentCursor: session.olderHistoryCursor ?? null,
        nextCursor: effectiveNextCursor,
        idAliases: bridge.aliases,
        existingShownToCanonical: shownToCanonical.get(sessionId),
        liveIds: liveAppendedIds(sessionId),
        allowedPrefixIds,
      })
      if (plan.kind === 'replace') {
        const keptIds = new Set(plan.messages.map((message) => message.id))
        if (!canDropMessages(sessionId, session.messages, keptIds)) {
          if (pending) pending.waitingForView = true
          span.end({ ...resp.timing, outcome: 'deferred-view' })
          return
        }
        recordKeyMap(sessionId, plan.keyMap)
        store.setMessages(sessionId, plan.messages, plan.nextCursor)
        if (pending?.retryTimer) clearTimeout(pending.retryTimer)
        pendingReconciles.delete(sessionId)
        trimHistoryToBudget(sessionId)
        span.end({ ...resp.timing, outcome: 'replaced', messages: plan.messages.length })
      } else if (plan.kind === 'cursor-only') {
        recordKeyMap(sessionId, plan.keyMap)
        // Keeps the exact `session.messages` array reference so MessageList does not re-render.
        store.setMessages(sessionId, session.messages, plan.nextCursor)
        if (pending?.retryTimer) clearTimeout(pending.retryTimer)
        pendingReconciles.delete(sessionId)
        span.end({ ...resp.timing, outcome: 'unchanged', messages: session.messages.length })
      } else if (plan.kind === 'unchanged') {
        recordKeyMap(sessionId, plan.keyMap)
        if (pending?.retryTimer) clearTimeout(pending.retryTimer)
        pendingReconciles.delete(sessionId)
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
  if (!pendingReconciles.has(sessionId)) {
    pendingReconciles.set(sessionId, createPendingReconcile())
    // A run from before the chat was evicted ends without settling this entry.
    const earlier = inFlight.get(`reconcile:${sessionId}`)
    if (earlier) return earlier.then(() => retryPendingReconcile(sessionId) ?? undefined)
  }
  return runHistoryReconcile(sessionId)
}

/**
 * Put a loaded newest window into a chat that is already in the store. Rows
 * that arrived live while its history was not loaded stay, after the rows
 * they follow, and a running reply keeps its own copy.
 */
export function applyReloadedHistory(sessionId: string, resp: HistoryResponse): void {
  const store = useAgentStore.getState()
  const session = store.sessions.find((s) => s.id === sessionId)
  if (!session || !resp.messages?.length) return
  const isLive = session.status === 'running' || session.status === 'thinking'
  const cursor = resp.nextBeforeId ?? null
  const reconcile = Boolean(resp.reconcile) || (isLive && session.messages.length > 0)
  clearReconcileState(sessionId)
  const plan = planHistoryReconciliation(session.messages, resp.messages, {
    isLive: false,
    currentCursor: session.olderHistoryCursor ?? null,
    nextCursor: cursor,
    idAliases: resp.idAliases,
    liveIds: liveAppendedIds(sessionId),
    preserveLiveContent: isLive,
  })
  if (plan.kind === 'skip') store.setMessages(sessionId, resp.messages, cursor)
  else {
    recordKeyMap(sessionId, plan.keyMap)
    store.setMessages(sessionId, plan.kind === 'replace' ? plan.messages : session.messages, cursor)
  }
  if (reconcile) void scheduleHistoryReconcile(sessionId)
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
    const scrollCleared =
      prev.pendingScrollToMessage?.sessionId === sessionId && state.pendingScrollToMessage?.sessionId !== sessionId
    if ((wasLive && !isLive) || (scrollCleared && !isLive && pendingReconciles.get(sessionId)?.waitingForView)) {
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
      const pending = pendingReconciles.get(sessionId)
      if (applied && older.length > 0 && pending) {
        for (const row of older) {
          pending.provenCanonicalIds.add(row.id)
          pending.provenShownIds.add(row.id)
        }
        if (pending.provenPrefixEndCanonicalId === null) {
          const last = older[older.length - 1]
          pending.provenPrefixEndCanonicalId = last.id
          pending.provenPrefixEndShownId = last.id
          pending.provenRightNeighborShownId = cursor
        }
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
      })) as HistoryResponse | null
      if (!resp || resp.loadStatus === 'error' || resp.loadStatus === 'missing' || !Array.isArray(resp.messages)) {
        span.end({ outcome: 'error' })
        return false
      }
      const full = resp.messages
      const pending = pendingReconciles.get(sessionId)
      if (pending) {
        const session = useAgentStore.getState().sessions.find((s) => s.id === sessionId)
        if (!session || session.messages.length === 0) {
          if (session) clearReconcileState(sessionId)
          span.end({ outcome: 'stale' })
          return false
        }
        const isLive = session.status === 'running' || session.status === 'thinking'
        const plan = planHistoryReconciliation(session.messages, full, {
          isLive: false,
          currentCursor: session.olderHistoryCursor ?? null,
          nextCursor: null,
          idAliases: resp.idAliases,
          existingShownToCanonical: shownToCanonical.get(sessionId),
          liveIds: liveAppendedIds(sessionId),
          preserveLiveContent: isLive,
        })
        if (plan.kind === 'replace') {
          recordKeyMap(sessionId, plan.keyMap)
          useAgentStore.getState().setMessages(sessionId, plan.messages, null)
        } else if (plan.kind === 'cursor-only') {
          recordKeyMap(sessionId, plan.keyMap)
          useAgentStore.getState().setMessages(sessionId, session.messages, null)
        } else if (plan.kind === 'unchanged') {
          recordKeyMap(sessionId, plan.keyMap)
        }
        if (isLive) {
          // Every row in `full` is now proven canonical; keep pending so the
          // finished turn still reconciles once the turn ends.
          for (const row of full) {
            pending.provenCanonicalIds.add(row.id)
            pending.provenShownIds.add(shownMessageId(sessionId, row.id))
          }
          const lastFull = full[full.length - 1]
          if (lastFull) {
            pending.provenPrefixEndCanonicalId = lastFull.id
            pending.provenPrefixEndShownId = shownMessageId(sessionId, lastFull.id)
            pending.provenRightNeighborShownId = null
          }
        } else {
          if (pending.retryTimer) clearTimeout(pending.retryTimer)
          pendingReconciles.delete(sessionId)
        }
        span.end({ outcome: 'loaded', messages: full.length })
        return holdsAllRows(sessionId)
      }
      // An older window may have landed meanwhile; cut at the row shown now.
      const current = cursorOf(sessionId)
      if (!current) {
        span.end({ outcome: 'stale' })
        return holdsAllRows(sessionId)
      }
      const resolvedCursor = resp.idAliases?.[current] ?? canonicalMessageId(sessionId, current)
      const older = olderThan(full, resolvedCursor)
      if (!older) {
        log.warn('full history does not hold the oldest shown row', { sessionId })
        span.end({ outcome: 'cursor-missing' })
        return false
      }
      const applied = useAgentStore.getState().prependOlderMessages(sessionId, current, older, null)
      span.end({ outcome: applied ? 'loaded' : 'stale', messages: older.length })
      return holdsAllRows(sessionId)
    } catch (err) {
      span.end({ outcome: 'error' })
      log.warn('full history load failed', { sessionId, err })
      return false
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
  if (view.following && pendingReconciles.get(sessionId)?.waitingForView) {
    void retryPendingReconcile(sessionId)
  }
}

/** The list no longer shows the chat. A chat no list shows is trimmed now. */
export function forgetHistoryView(sessionId: string, token: symbol): void {
  const byList = views.get(sessionId)
  if (!byList?.delete(token)) return
  if (byList.size === 0) views.delete(sessionId)
  if (pendingReconciles.get(sessionId)?.waitingForView) {
    void retryPendingReconcile(sessionId)
  }
  if (!views.has(sessionId)) trimHistoryToBudget(sessionId)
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
    else {
      holds.delete(sessionId)
      if (pendingReconciles.get(sessionId)?.waitingForView) {
        void retryPendingReconcile(sessionId)
      }
    }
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
