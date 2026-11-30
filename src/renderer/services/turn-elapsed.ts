/**
 * When the running turn of each chat started, as this renderer first saw it.
 * The store keeps no turn start time, so the composer's "Working" timer
 * counts from the first render that sees the chat running. The start is kept
 * while the chat runs, so switching to another chat and back does not reset
 * the timer, and it is dropped when the chat stops (watched in the agent
 * store, so a chat that stops while it is not on screen is dropped too).
 * Times come from `Date.now()`, which the screenshot tests pin.
 */
import { useAgentStore } from '../stores/agent-store'

const starts = new Map<string, number>()
let unsubscribe: (() => void) | null = null

function isRunningStatus(status: string | undefined): boolean {
  return status === 'running' || status === 'thinking'
}

/**
 * Records that `sessionId` is (or is not) running and returns the start of
 * its turn, or null when it is not running.
 */
export function noteTurnRunning(sessionId: string, running: boolean, now: number = Date.now()): number | null {
  if (!running) {
    starts.delete(sessionId)
    return null
  }
  const known = starts.get(sessionId)
  if (known !== undefined) return known
  starts.set(sessionId, now)
  return now
}

/** Drops the start of every tracked chat that no longer runs. */
export function forgetStoppedTurns(isRunning: (sessionId: string) => boolean): void {
  for (const sessionId of [...starts.keys()]) {
    if (!isRunning(sessionId)) starts.delete(sessionId)
  }
}

/** Starts the agent store watch that drops stopped chats; idempotent. */
export function watchStoppedTurns(): void {
  if (unsubscribe) return
  unsubscribe = useAgentStore.subscribe((state, prev) => {
    // Runs on every streamed token: skip unchanged sessions, look up only the few tracked chats.
    if (starts.size === 0 || state.sessions === prev.sessions) return
    forgetStoppedTurns((id) => isRunningStatus(state.sessions.find((s) => s.id === id)?.status))
  })
}

export function resetTurnElapsedForTests(): void {
  starts.clear()
  unsubscribe?.()
  unsubscribe = null
}

/** `m:ss`, or `h:mm:ss` from one hour. Negative input reads as 0:00. */
export function formatElapsed(ms: number): string {
  const total = Math.max(0, Math.floor(ms / 1000))
  const hours = Math.floor(total / 3600)
  const minutes = Math.floor((total % 3600) / 60)
  const seconds = String(total % 60).padStart(2, '0')
  if (hours > 0) return `${hours}:${String(minutes).padStart(2, '0')}:${seconds}`
  return `${minutes}:${seconds}`
}
