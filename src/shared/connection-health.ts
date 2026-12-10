/**
 * One calm connection indicator for a remote machine, shared by the desktop,
 * the Expo app and Android (`ConnectionHealth.kt`, vectors in
 * `tests/fixtures/connection-health-cases.json`).
 *
 * Healthy shows nothing but a quiet dot. A slow link or a short drop shows a
 * small badge only. The composer band appears when the machine is offline, or
 * has been reconnecting longer than the grace period, so a brief blip never
 * flashes a warning. The detail line is the hover or long-press text.
 */

export type ConnectionPhase = 'connected' | 'connecting' | 'offline' | 'error'
export type HealthLevel = 'healthy' | 'slow' | 'reconnecting' | 'asleep' | 'offline'

/** A round trip at or above this reads as a slow link. */
export const SLOW_RTT_MS = 800
/** A drop shorter than this shows the badge but not the composer band. */
export const RECONNECT_GRACE_MS = 10_000

export interface ConnectionHealthInput {
  /** Absent means the machine never connected this run: offline. */
  phase: ConnectionPhase | null
  /** An errored connection that will retry on its own. */
  reconnecting: boolean
  /** Last measured ping round trip, null before the first one. */
  rttMs: number | null
  /** How long the machine has been away, null while connected or unknown. */
  downForMs: number | null
  machineName: string
  /** False for laptops (battery hardware) or machines marked may-sleep. Defaults to true. */
  alwaysOn?: boolean
}

export interface ConnectionHealth {
  level: HealthLevel
  /** Short word beside the dot; null when healthy, so the header stays quiet. */
  badge: string | null
  /** The hover text. */
  detail: string
  /** Whether the composer shows its connection band. */
  band: boolean
  /** Whether the user can ask for a reconnect now. */
  canRetry: boolean
}

export function connectionHealth(input: ConnectionHealthInput): ConnectionHealth {
  const name = input.machineName
  const phase = input.phase ?? 'offline'
  if (phase === 'connected' && !input.reconnecting) {
    const rtt = input.rttMs === null ? null : Math.round(input.rttMs)
    if (rtt !== null && rtt >= SLOW_RTT_MS)
      return {
        level: 'slow',
        badge: 'Slow',
        detail: `Connected to ${name}. Replies take about ${rtt} ms.`,
        band: false,
        canRetry: false,
      }
    return {
      level: 'healthy',
      badge: null,
      detail: rtt === null ? `Connected to ${name}.` : `Connected to ${name}, ${rtt} ms round trip.`,
      band: false,
      canRetry: false,
    }
  }
  if (phase === 'connecting' || input.reconnecting)
    return {
      level: 'reconnecting',
      badge: 'Reconnecting',
      detail: `Trying ${name} again. Your draft is kept.`,
      band: input.downForMs !== null && input.downForMs >= RECONNECT_GRACE_MS,
      canRetry: false,
    }
  if (input.alwaysOn === false)
    return {
      level: 'asleep',
      badge: 'Asleep',
      detail: `${name} is asleep. Wake it to reply or start a chat.`,
      band: true,
      canRetry: true,
    }
  return {
    level: 'offline',
    badge: 'Offline',
    detail: `Lost the connection to ${name}. Your draft is kept.`,
    band: true,
    canRetry: true,
  }
}
