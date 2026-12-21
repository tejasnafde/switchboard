/**
 * Folds a burst of change events into one refetch. A request waits for
 * `delayMs` of quiet (never longer than `maxWaitMs` after the first request),
 * only one refetch runs at a time, and requests that arrive while one runs
 * start exactly one more after it.
 */
export interface CoalescedRefresh {
  request(): void
  cancel(): void
}

export function coalescedRefresh(
  run: () => Promise<unknown>,
  { delayMs = 250, maxWaitMs = 1000 }: { delayMs?: number; maxWaitMs?: number } = {},
): CoalescedRefresh {
  let timer: ReturnType<typeof setTimeout> | null = null
  let firstRequestAt: number | null = null
  let running = false
  let again = false
  let cancelled = false

  const start = () => {
    timer = null
    firstRequestAt = null
    if (cancelled) return
    if (running) {
      again = true
      return
    }
    running = true
    const finish = () => {
      running = false
      if (again && !cancelled) {
        again = false
        start()
      }
    }
    // `run` logs its own failures; a failed refetch still lets the next one start.
    void run().then(finish, finish)
  }

  return {
    request() {
      if (cancelled) return
      const now = Date.now()
      firstRequestAt ??= now
      if (timer) clearTimeout(timer)
      timer = setTimeout(start, Math.max(0, Math.min(delayMs, firstRequestAt + maxWaitMs - now)))
    },
    cancel() {
      cancelled = true
      again = false
      if (timer) clearTimeout(timer)
      timer = null
    },
  }
}
