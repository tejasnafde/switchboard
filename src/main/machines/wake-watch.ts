/**
 * Sleep and wake signals for machine connections. `suspend` snapshots which
 * tunnels were up; `resume` (and `unlock-screen`, which macOS sometimes sends
 * without a `resume` after a short lid close) runs the wake check. Two wake
 * signals close together run it once. DI-pure: Electron's `powerMonitor` is
 * passed in, so tests drive a fake.
 */

export type PowerEvent = 'suspend' | 'resume' | 'unlock-screen'

export interface PowerEvents {
  on(event: PowerEvent, listener: () => void): unknown
  off(event: PowerEvent, listener: () => void): unknown
}

export interface WakeHandlers {
  suspend: () => void
  wake: () => void
}

/** A second wake signal within this window is the same wake. */
export const WAKE_DEDUPE_MS = 10_000

export function watchPowerForMachines(
  power: PowerEvents,
  handlers: WakeHandlers,
  opts: { now?: () => number; dedupeMs?: number } = {},
): () => void {
  const now = opts.now ?? Date.now
  const dedupeMs = opts.dedupeMs ?? WAKE_DEDUPE_MS
  let lastWake = Number.NEGATIVE_INFINITY
  const onSuspend = () => {
    lastWake = Number.NEGATIVE_INFINITY
    handlers.suspend()
  }
  const onWake = () => {
    const at = now()
    if (at - lastWake < dedupeMs) return
    lastWake = at
    handlers.wake()
  }
  power.on('suspend', onSuspend)
  power.on('resume', onWake)
  power.on('unlock-screen', onWake)
  return () => {
    power.off('suspend', onSuspend)
    power.off('resume', onWake)
    power.off('unlock-screen', onWake)
  }
}
