/**
 * A zustand `persist` storage that serializes and writes at most once per window.
 *
 * The chat store commits a batch every 50ms while an agent streams and
 * `persist` saves on every commit. Only the newest value is kept, and it is
 * turned into JSON when the window ends, so the JS thread does that work once.
 * Store values are replaced, never mutated, so a held one stays correct.
 *
 * The app flushes as it goes to the background. Losing the last window on a
 * hard kill is the trade. This caches something the backend still owns; user
 * intent lives in the outbox, which writes immediately.
 */
import type { PersistStorage, StateStorage, StorageValue } from 'zustand/middleware'
import { createLogger } from '@shared/logger'

const log = createLogger('lib:debounced-storage')

export const DEFAULT_WRITE_DEBOUNCE_MS = 2_000

export interface DebouncedStorage<S> extends PersistStorage<S> {
  /** Write anything pending right now. */
  flush: () => Promise<void>
}

export function createDebouncedStorage<S>(
  inner: StateStorage,
  debounceMs = DEFAULT_WRITE_DEBOUNCE_MS,
): DebouncedStorage<S> {
  const pending = new Map<string, StorageValue<S>>()
  let timer: ReturnType<typeof setTimeout> | null = null

  async function flush(): Promise<void> {
    if (timer) {
      clearTimeout(timer)
      timer = null
    }
    if (pending.size === 0) return
    const batch = [...pending]
    pending.clear()
    try {
      await Promise.all(batch.map(([key, value]) => inner.setItem(key, JSON.stringify(value))))
    } catch (err) {
      log.warn('cache write failed', err)
    }
  }

  return {
    getItem: async (key) => {
      // A pending write is newer than anything on disk, so serve it. Otherwise
      // a rehydrate racing a write reads a stale value it then persists back.
      const queued = pending.get(key)
      if (queued) return queued
      const text = await inner.getItem(key)
      return text === null ? null : (JSON.parse(text) as StorageValue<S>)
    },
    setItem: (key, value) => {
      pending.set(key, value)
      if (!timer) timer = setTimeout(() => void flush(), debounceMs)
    },
    removeItem: async (key) => {
      pending.delete(key)
      await inner.removeItem(key)
    },
    flush,
  }
}
