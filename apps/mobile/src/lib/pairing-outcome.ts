/**
 * How a pairing attempt (a scanned or pasted `?pair=` code, redeemed with a
 * desktop) ended, for the anonymous `pairing` count. Pure, so the rule is
 * testable without a socket.
 */
import type { PairingOutcome } from '@shared/analytics-envelope'

/** Failed dials in a row, with no socket ever opening, before the attempt counts as unreachable. */
export const UNREACHABLE_AFTER_DIALS = 3

export type PairingSignal =
  /** The desktop accepted the code and minted a device session. */
  | { kind: 'session-issued' }
  /** The transport closed: `blocked` when the backend refused it, else a deliberate close. */
  | { kind: 'closed'; blocked: boolean; authRejected: boolean }
  /** A dial failed and the transport is retrying. */
  | { kind: 'reconnecting'; redialCount: number }
  /** The phone refused the address before dialling (transport gate). */
  | { kind: 'refused' }

/** The outcome a signal settles, or null while the attempt is still open. */
export function pairingOutcome(signal: PairingSignal): PairingOutcome | null {
  switch (signal.kind) {
    case 'session-issued':
      return 'paired'
    case 'closed':
      // 4001 is the desktop refusing the code: expired, used or not recognised.
      if (signal.authRejected) return 'rejected'
      return signal.blocked ? 'failed' : null
    case 'reconnecting':
      return signal.redialCount >= UNREACHABLE_AFTER_DIALS ? 'unreachable' : null
    case 'refused':
      return 'failed'
  }
}
