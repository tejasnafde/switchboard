package app.switchboard.mobile.platform.analytics

import app.switchboard.mobile.domain.connection.ConnectionRuntimeEvent
import app.switchboard.mobile.domain.connection.ConnectionTerminalReason

/**
 * One outcome per attempt to redeem a pairing code with a desktop:
 * - paired: the desktop accepted the code and the connection came up;
 * - rejected: the desktop refused the code (expired, used, not recognised);
 * - unreachable: no answer from the desktop, after [UNREACHABLE_AFTER_FAILURES]
 *   failed dials, a handshake timeout, or the attempt ending after a failed dial;
 * - failed: anything else that stops the attempt.
 * The first outcome wins; later events of the same attempt are ignored.
 */
class PairingAttemptTracker(private val report: (PairingOutcome) -> Unit) {
    private var armed = false
    private var failedDials = 0

    /** A new connect. [isPairing] is true when its credential is a pairing code. */
    @Synchronized
    fun begin(isPairing: Boolean) {
        end()
        armed = isPairing
        failedDials = 0
    }

    @Synchronized
    fun onEvent(event: ConnectionRuntimeEvent) {
        if (!armed) return
        if (event is ConnectionRuntimeEvent.Retrying) {
            failedDials++
            if (failedDials >= UNREACHABLE_AFTER_FAILURES) finish(PairingOutcome.Unreachable)
            return
        }
        outcomeOf(event)?.let(::finish)
    }

    /** The attempt stops without an answer (disconnect, destroy, a new connect). */
    @Synchronized
    fun end() {
        if (armed && failedDials > 0) finish(PairingOutcome.Unreachable)
        armed = false
    }

    private fun finish(outcome: PairingOutcome) {
        armed = false
        report(outcome)
    }

    companion object {
        const val UNREACHABLE_AFTER_FAILURES = 3

        /** The outcome an event settles on its own, or null when it settles nothing. */
        fun outcomeOf(event: ConnectionRuntimeEvent): PairingOutcome? = when (event) {
            is ConnectionRuntimeEvent.Ready -> PairingOutcome.Paired
            is ConnectionRuntimeEvent.Stopped ->
                if (event.authenticationRejected) PairingOutcome.Rejected else PairingOutcome.Failed
            is ConnectionRuntimeEvent.TerminalFailure ->
                if (event.reason == ConnectionTerminalReason.BackendHandshakeTimedOut) {
                    PairingOutcome.Unreachable
                } else {
                    PairingOutcome.Failed
                }
            else -> null
        }
    }
}
