/**
 * Early chat-window prefetch on pointer rest (mouse only), pointer down, and
 * keyboard chat switching (Ctrl+Tab).
 *
 * All state lives outside React and Zustand so arriving results never re-render
 * the sidebar. Runs at most one database-first fetch at a time, cancels when
 * the pointer leaves before the rest delay, keeps a finished result for 1 s
 * after leaving so a click can still consume it, and lets a click reuse a
 * running fetch instead of starting a second one.
 */
import type { PointerEvent } from 'react'
import type { ChatMessage, SessionSummary } from '@shared/types'
import type { ChatLoadDiagnostics } from '@shared/perf-chat'
import { createRendererLogger } from '../logger'
import { useAgentStore } from '../stores/agent-store'

const log = createRendererLogger('chat:prefetch')
import { useLayoutStore } from '../stores/layout-store'
import { needsMessageReload } from '../utils/session-eviction'
import { FAST_NEWEST_HISTORY_WINDOW } from './history-loader'

export const HOVER_PREFETCH_DELAY_MS = 150
export const PREFETCH_LEAVE_TTL_MS = 1000
export const PREFETCH_MAX_AGE_MS = 10_000

export interface PrefetchedSessionResult extends ChatLoadDiagnostics {
  messages: ChatMessage[]
  nextBeforeId?: string | null
  reconcile?: boolean
  meta: Record<string, unknown> | null
}

export interface ChatPrefetchDeps {
  load: (sessionId: string, machineId: string) => Promise<PrefetchedSessionResult | null>
  shouldSkip?: (sessionId: string) => boolean
  now?: () => number
  delayMs?: number
  leaveTtlMs?: number
  maxAgeMs?: number
}

interface InFlightFetch {
  sessionId: string
  machineId: string
  promise: Promise<PrefetchedSessionResult | null>
  /** True when the pointer left before this hover fetch settled (still reusable if clicked before settle). */
  cancelled: boolean
  /** True when started by pointerDown or keyboard switcher rather than hover rest. */
  immediate: boolean
}

interface CachedFetch {
  sessionId: string
  machineId: string
  result: PrefetchedSessionResult
  fetchedAt: number
  expiresAt: number
  expiryTimer: ReturnType<typeof setTimeout> | null
}

export interface ChatPrefetcher {
  onPointerEnter: (sessionId: string, machineId?: string) => void
  onPointerLeave: (sessionId: string) => void
  onPointerDown: (sessionId: string, machineId?: string) => void
  prefetchNow: (sessionId: string, machineId?: string) => void
  cancel: () => void
  consume: (sessionId: string, machineId?: string) => Promise<PrefetchedSessionResult | null> | null
  /** Test/benchmark diagnostics. */
  stats: () => { started: number; hits: number; inFlightHits: number; cancelled: number }
  reset: () => void
}

export function createChatPrefetcher(deps: ChatPrefetchDeps): ChatPrefetcher {
  const now = deps.now ?? (() => Date.now())
  const delayMs = deps.delayMs ?? HOVER_PREFETCH_DELAY_MS
  const leaveTtlMs = deps.leaveTtlMs ?? PREFETCH_LEAVE_TTL_MS
  const maxAgeMs = deps.maxAgeMs ?? PREFETCH_MAX_AGE_MS

  let hovered: { sessionId: string; machineId: string } | null = null
  let hoverTimer: ReturnType<typeof setTimeout> | null = null
  let queued: { sessionId: string; machineId: string; immediate: boolean } | null = null
  let inFlight: InFlightFetch | null = null
  let cached: CachedFetch | null = null

  let started = 0
  let hits = 0
  let inFlightHits = 0
  let cancelled = 0

  const clearHoverTimer = () => {
    if (hoverTimer !== null) {
      clearTimeout(hoverTimer)
      hoverTimer = null
    }
  }

  const clearCache = () => {
    if (cached?.expiryTimer) clearTimeout(cached.expiryTimer)
    cached = null
  }

  const scheduleCacheExpiry = (entry: CachedFetch, ms: number) => {
    if (entry.expiryTimer) clearTimeout(entry.expiryTimer)
    entry.expiresAt = now() + ms
    entry.expiryTimer = setTimeout(() => {
      if (cached === entry) clearCache()
    }, ms)
  }

  const isFreshCache = (sessionId: string, machineId: string): CachedFetch | null => {
    if (!cached) return null
    const t = now()
    if (t > cached.expiresAt || t - cached.fetchedAt > maxAgeMs) {
      clearCache()
      return null
    }
    if (cached.sessionId !== sessionId || cached.machineId !== machineId) return null
    return cached
  }

  const startFetch = (sessionId: string, machineId: string, immediate: boolean) => {
    if (deps.shouldSkip?.(sessionId)) return
    if (isFreshCache(sessionId, machineId)) return
    if (inFlight) {
      if (inFlight.sessionId === sessionId && inFlight.machineId === machineId) {
        if (immediate) {
          inFlight.immediate = true
          inFlight.cancelled = false
        }
        return
      }
      // Strictly one fetch at a time: remember the latest target to run next if still wanted.
      queued = { sessionId, machineId, immediate }
      return
    }

    started += 1
    const entry: InFlightFetch = {
      sessionId,
      machineId,
      cancelled: false,
      immediate,
      promise: Promise.resolve(null),
    }

    let rawPromise: Promise<PrefetchedSessionResult | null>
    try {
      rawPromise = Promise.resolve(deps.load(sessionId, machineId))
    } catch (err) {
      log.warn('chat prefetch start failed', { sessionId, machineId, err })
      rawPromise = Promise.resolve(null)
    }

    entry.promise = rawPromise
      .then((result) => {
        if (inFlight === entry) inFlight = null
        const stillHovered = hovered?.sessionId === sessionId && hovered.machineId === machineId
        if (!entry.cancelled && result && result.loadStatus !== 'error' && result.loadStatus !== 'missing') {
          clearCache()
          const fetchedAt = now()
          const nextCached: CachedFetch = {
            sessionId,
            machineId,
            result,
            fetchedAt,
            expiresAt: fetchedAt + maxAgeMs,
            expiryTimer: null,
          }
          cached = nextCached
          scheduleCacheExpiry(nextCached, stillHovered ? maxAgeMs : leaveTtlMs)
        }
        drainQueued()
        return result
      })
      .catch((err) => {
        log.warn('chat prefetch load failed', { sessionId, machineId, err })
        if (inFlight === entry) inFlight = null
        drainQueued()
        return null
      })

    inFlight = entry
  }

  const drainQueued = () => {
    const next = queued
    queued = null
    if (!next) return
    const stillHovered = hovered?.sessionId === next.sessionId && hovered.machineId === next.machineId
    if (!next.immediate && !stillHovered) return
    startFetch(next.sessionId, next.machineId, next.immediate)
  }

  return {
    onPointerEnter(sessionId, machineId = 'local') {
      clearHoverTimer()
      hovered = { sessionId, machineId }
      if (deps.shouldSkip?.(sessionId)) return
      if (isFreshCache(sessionId, machineId)) {
        scheduleCacheExpiry(cached!, maxAgeMs)
        return
      }
      if (inFlight && inFlight.sessionId === sessionId && inFlight.machineId === machineId) {
        inFlight.cancelled = false
        return
      }
      hoverTimer = setTimeout(() => {
        hoverTimer = null
        if (hovered?.sessionId !== sessionId || hovered.machineId !== machineId) return
        startFetch(sessionId, machineId, false)
      }, delayMs)
    },

    onPointerLeave(sessionId) {
      if (hovered?.sessionId === sessionId) {
        hovered = null
        clearHoverTimer()
      }
      if (queued?.sessionId === sessionId && !queued.immediate) {
        queued = null
      }
      if (inFlight && inFlight.sessionId === sessionId && !inFlight.immediate) {
        inFlight.cancelled = true
        cancelled += 1
      }
      if (cached && cached.sessionId === sessionId) {
        const remaining = Math.min(leaveTtlMs, Math.max(0, maxAgeMs - (now() - cached.fetchedAt)))
        if (remaining <= 0) clearCache()
        else scheduleCacheExpiry(cached, remaining)
      }
    },

    onPointerDown(sessionId, machineId = 'local') {
      clearHoverTimer()
      startFetch(sessionId, machineId, true)
    },

    prefetchNow(sessionId, machineId = 'local') {
      clearHoverTimer()
      startFetch(sessionId, machineId, true)
    },

    cancel() {
      hovered = null
      queued = null
      clearHoverTimer()
      if (inFlight) {
        inFlight.cancelled = true
        cancelled += 1
      }
      clearCache()
    },

    consume(sessionId, machineId = 'local') {
      clearHoverTimer()
      if (queued?.sessionId === sessionId) queued = null
      const fresh = isFreshCache(sessionId, machineId)
      if (fresh) {
        const result = fresh.result
        clearCache()
        hits += 1
        return Promise.resolve(result)
      }
      if (inFlight && inFlight.sessionId === sessionId && inFlight.machineId === machineId) {
        // Reuse the running fetch and prevent it from populating cache after consumption.
        const running = inFlight.promise
        inFlight.cancelled = true
        inFlightHits += 1
        return running
      }
      return null
    },

    stats() {
      return { started, hits, inFlightHits, cancelled }
    },

    reset() {
      hovered = null
      queued = null
      clearHoverTimer()
      clearCache()
      inFlight = null
      started = 0
      hits = 0
      inFlightHits = 0
      cancelled = 0
    },
  }
}

function shouldSkipSessionPrefetch(sessionId: string): boolean {
  if (useLayoutStore.getState().primarySessionId === sessionId) return true
  const existing = useAgentStore.getState().sessions.find((s) => s.id === sessionId)
  if (!existing) return false
  if (existing.status === 'running' || existing.status === 'thinking') return true
  return !needsMessageReload(existing)
}

function effectivePrefetchMachine(sessionId: string, machineId: string): string {
  const existing = useAgentStore.getState().sessions.find((s) => s.id === sessionId)
  return existing?.machineId ?? machineId
}

export const chatPrefetcher = createChatPrefetcher({
  shouldSkip: shouldSkipSessionPrefetch,
  load: async (sessionId, machineId) => {
    window.api.routing?.bind?.(sessionId, machineId)
    return (await window.api.app.loadSessionById(
      sessionId,
      FAST_NEWEST_HISTORY_WINDOW,
    )) as PrefetchedSessionResult | null
  },
})

function isPrefetchableSummary(session: Pick<SessionSummary, 'agentType' | 'worktreeRecovery'>): boolean {
  if (session.agentType === 'terminal') return false
  if (session.worktreeRecovery?.cleanupDisposition === 'retained') return false
  return true
}

export function consumePrefetchedLoad(
  sessionId: string,
  machineId = 'local',
): Promise<PrefetchedSessionResult | null> | null {
  return chatPrefetcher.consume(sessionId, effectivePrefetchMachine(sessionId, machineId))
}

export function prefetchChatNow(
  session: Pick<SessionSummary, 'id' | 'agentType' | 'worktreeRecovery'>,
  machineId = 'local',
): void {
  if (!isPrefetchableSummary(session)) return
  chatPrefetcher.prefetchNow(session.id, effectivePrefetchMachine(session.id, machineId))
}

export function cancelChatPrefetch(): void {
  chatPrefetcher.cancel()
}

/** Pointer handlers for any sidebar row button: zero React state, zero sidebar re-renders. */
export function sidebarPrefetchProps(
  session: Pick<SessionSummary, 'id' | 'agentType' | 'worktreeRecovery'>,
  machineId = 'local',
  enabled = true,
): {
  onPointerEnter?: (event: PointerEvent<HTMLElement>) => void
  onPointerLeave?: () => void
  onPointerDown?: (event: PointerEvent<HTMLElement>) => void
} {
  if (!enabled || !isPrefetchableSummary(session)) return {}
  return {
    onPointerEnter(event) {
      if (event.pointerType !== 'mouse') return
      chatPrefetcher.onPointerEnter(session.id, effectivePrefetchMachine(session.id, machineId))
    },
    onPointerLeave() {
      chatPrefetcher.onPointerLeave(session.id)
    },
    onPointerDown(event) {
      if (event.button !== 0) return
      chatPrefetcher.onPointerDown(session.id, effectivePrefetchMachine(session.id, machineId))
    },
  }
}
