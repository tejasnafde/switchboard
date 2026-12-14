package app.switchboard.mobile.platform.analytics

import app.switchboard.mobile.domain.connection.ConnectionRuntimeEvent
import app.switchboard.mobile.domain.connection.ConnectionTerminalReason
import org.junit.Assert.assertEquals
import org.junit.Test

class PairingAttemptTrackerTest {
    private val reported = mutableListOf<PairingOutcome>()
    private val tracker = PairingAttemptTracker { reported += it }

    @Test
    fun readyIsPairedOnce() {
        tracker.begin(isPairing = true)
        tracker.onEvent(ConnectionRuntimeEvent.Ready(1))
        tracker.onEvent(ConnectionRuntimeEvent.Ready(1))
        assertEquals(listOf(PairingOutcome.Paired), reported)
    }

    @Test
    fun aRefusedCodeIsRejected() {
        tracker.begin(isPairing = true)
        tracker.onEvent(ConnectionRuntimeEvent.Stopped(1, authenticationRejected = true))
        assertEquals(listOf(PairingOutcome.Rejected), reported)
    }

    @Test
    fun repeatedFailedDialsAreUnreachable() {
        tracker.begin(isPairing = true)
        repeat(PairingAttemptTracker.UNREACHABLE_AFTER_FAILURES) {
            tracker.onEvent(ConnectionRuntimeEvent.Retrying(1, closeCode = null, attempt = it + 1))
        }
        tracker.onEvent(ConnectionRuntimeEvent.Ready(1))
        assertEquals(listOf(PairingOutcome.Unreachable), reported)
    }

    @Test
    fun aHandshakeTimeoutIsUnreachableAndOtherEndsFailed() {
        tracker.begin(isPairing = true)
        tracker.onEvent(ConnectionRuntimeEvent.TerminalFailure(1, ConnectionTerminalReason.BackendHandshakeTimedOut))
        tracker.begin(isPairing = true)
        tracker.onEvent(ConnectionRuntimeEvent.TerminalFailure(1, ConnectionTerminalReason.CertificateChanged))
        assertEquals(listOf(PairingOutcome.Unreachable, PairingOutcome.Failed), reported)
    }

    @Test
    fun aConnectWithoutACodeCountsNothing() {
        tracker.begin(isPairing = false)
        tracker.onEvent(ConnectionRuntimeEvent.Ready(1))
        tracker.onEvent(ConnectionRuntimeEvent.Stopped(1, authenticationRejected = true))
        tracker.end()
        assertEquals(emptyList<PairingOutcome>(), reported)
    }

    @Test
    fun givingUpAfterAFailedDialIsUnreachable() {
        tracker.begin(isPairing = true)
        tracker.onEvent(ConnectionRuntimeEvent.Retrying(1, closeCode = null, attempt = 1))
        tracker.end()
        assertEquals(listOf(PairingOutcome.Unreachable), reported)
    }
}
