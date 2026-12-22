/**
 * Coalesces streaming `content` events so the agent store commits aligned to
 * animation frames (~30fps by default) instead of once per token or on
 * unsynchronized timers mid-frame.
 *
 * Chunks are folded with `mergeContentChunks`, so an increment extends what is
 * pending and a full snapshot replaces it. That operation is associative, which
 * is what makes dropping intermediate commits lossless.
 *
 * Ordering: ChatPanel must call `flushThread(tid)` before committing any
 * NON-content event for the same thread (tool.started, turn.completed, ...),
 * otherwise a buffered first chunk could append its message AFTER a tool
 * message that arrived later, flipping message order. Map insertion order
 * preserves multi-message interleaving (assistant + reasoning streams).
 */
import { mergeContentChunks, type ContentChunk } from '@shared/content-stream'

export interface PendingContent {
  threadId: string
  messageId: string
  text: string
  /** True when `text` extends the committed body rather than replacing it. */
  append?: boolean
}

export interface ContentCoalescer {
  push: (threadId: string, messageId: string, chunk: ContentChunk) => void
  /** Commit everything pending for one thread immediately. */
  flushThread: (threadId: string) => void
  /** Commit everything pending and cancel the timer (unmount). */
  dispose: () => void
}

export function createContentCoalescer(commit: (p: PendingContent) => void, flushMs = 33): ContentCoalescer {
  const pending = new Map<string, PendingContent>()
  let timer: ReturnType<typeof setTimeout> | null = null
  let rafId: number | null = null
  let lastFlushAt = 0

  function cancelScheduled(): void {
    if (timer) {
      clearTimeout(timer)
      timer = null
    }
    if (rafId !== null && typeof cancelAnimationFrame === 'function') {
      cancelAnimationFrame(rafId)
      rafId = null
    }
  }

  function flushAll(): void {
    cancelScheduled()
    if (pending.size === 0) return
    lastFlushAt = typeof performance !== 'undefined' ? performance.now() : Date.now()
    const items = [...pending.values()]
    pending.clear()
    for (const p of items) commit(p)
  }

  function scheduleFlush(): void {
    if (timer || rafId !== null) return
    const canRaf =
      typeof requestAnimationFrame === 'function' &&
      (typeof document === 'undefined' || document.visibilityState !== 'hidden')
    if (!canRaf) {
      timer = setTimeout(flushAll, flushMs)
      return
    }
    const now = typeof performance !== 'undefined' ? performance.now() : Date.now()
    const wait = Math.max(0, flushMs - (now - lastFlushAt))
    if (wait <= 4) {
      rafId = requestAnimationFrame(() => {
        rafId = null
        flushAll()
      })
    } else {
      timer = setTimeout(() => {
        timer = null
        if (pending.size === 0) return
        if (typeof document !== 'undefined' && document.visibilityState === 'hidden') {
          flushAll()
          return
        }
        rafId = requestAnimationFrame(() => {
          rafId = null
          flushAll()
        })
      }, wait)
    }
  }

  return {
    push(threadId, messageId, chunk) {
      const key = `${threadId}\0${messageId}`
      const prior = pending.get(key)
      const merged = prior ? mergeContentChunks(prior, chunk) : chunk
      pending.set(key, { threadId, messageId, text: merged.text, append: merged.append })
      scheduleFlush()
    },
    flushThread(threadId) {
      const items: PendingContent[] = []
      for (const [key, p] of pending) {
        if (p.threadId === threadId) {
          items.push(p)
          pending.delete(key)
        }
      }
      if (pending.size === 0) cancelScheduled()
      for (const p of items) commit(p)
    },
    dispose: flushAll,
  }
}
