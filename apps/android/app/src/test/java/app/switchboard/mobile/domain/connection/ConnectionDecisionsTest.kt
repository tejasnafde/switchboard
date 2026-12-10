package app.switchboard.mobile.domain.connection

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

class ConnectionDecisionsTest {
    @Test
    fun `pairing code wins over a legacy shared token`() {
        assertEquals(
            PairingTarget(
                endpoint = "ws://192.168.1.8:8765",
                token = null,
                pairingCode = "abc 123",
            ),
            PairingUrl.parse(" ws://192.168.1.8:8765/?token=shared&pair=abc%20123 "),
        )
    }

    @Test
    fun `legacy token and bare websocket endpoints remain compatible`() {
        assertEquals(
            PairingTarget("wss://switchboard.example/ws", "shared+token", null),
            PairingUrl.parse("wss://switchboard.example/ws?token=shared%2Btoken"),
        )
        assertEquals(
            PairingTarget("ws://host:8765", null, null),
            PairingUrl.parse("ws://host:8765"),
        )
    }

    @Test
    fun `a pinned QR upgrades to wss on the same port and keeps the pin`() {
        val pin = "ab".repeat(32)
        assertEquals(
            PairingTarget("wss://192.168.1.8:8765?fp=$pin", null, "c0de"),
            PairingUrl.parse("ws://192.168.1.8:8765/?pair=c0de&fp=${pin.uppercase()}"),
        )
        assertEquals(pin, CertificatePin.of("wss://192.168.1.8:8765?fp=$pin"))
        assertNull(CertificatePin.of("ws://192.168.1.8:8765"))
    }

    @Test
    fun `a remote machine's QR names the machine and keeps the pinned endpoint`() {
        val pin = "ab".repeat(32)
        assertEquals(
            PairingTarget("wss://100.101.102.103:8768?fp=$pin", null, "c0de", "build box & co"),
            PairingUrl.parse("ws://100.101.102.103:8768?pair=c0de&name=build%20box%20%26%20co&fp=$pin"),
        )
        assertEquals(
            "dev box",
            PairingUrl.parse("ws://host:8768?pair=c0de&name=%20dev%0Abox%E2%80%AE%20&fp=$pin")?.name,
        )
        assertNull(PairingUrl.parse("ws://host:8768?pair=c0de&name=%20&fp=$pin")?.name)
    }

    @Test
    fun `a malformed pin is refused rather than dropped`() {
        assertNull(PairingUrl.parse("ws://host:8765?pair=c0de&fp=deadbeef"))
    }

    @Test
    fun `cleartext policy allows only the hosts the network security config allows`() {
        assertEquals(true, CleartextPolicy.refuses("ws://192.168.1.8:8765"))
        assertEquals(true, CleartextPolicy.refuses("ws://127.0.0.1.evil.example:8765"))
        assertEquals(false, CleartextPolicy.refuses("ws://127.0.0.1:8765"))
        assertEquals(false, CleartextPolicy.refuses("ws://localhost:8765"))
        assertEquals(true, CleartextPolicy.refuses("ws://10.0.2.2:8765"))
        assertEquals(false, CleartextPolicy.refuses("ws://[::1]:8765"))
        assertEquals(true, CleartextPolicy.refuses("ws://127.0.0.2:8765"))
        assertEquals(false, CleartextPolicy.refuses("wss://192.168.1.8:8765"))
    }

    @Test
    fun `credentials never remain embedded in the dial endpoint`() {
        val parsed = PairingUrl.parse("ws://host:8765/path?token=secret#device")

        assertEquals("ws://host:8765/path#device", parsed?.endpoint)
        assertEquals("secret", parsed?.token)
    }

    @Test
    fun `non websocket and malformed values are rejected`() {
        assertNull(PairingUrl.parse("https://example.com?token=secret"))
        assertNull(PairingUrl.parse("WS://host:8765"))
        assertNull(PairingUrl.parse("ws://"))
        assertNull(PairingUrl.parse("not a url"))
        assertNull(PairingUrl.parse(""))
    }

    @Test
    fun `foreground decision probes short absences and reconnects at threshold`() {
        assertEquals(ForegroundAction.Probe, ConnectionLifecycle.foregroundAction(null, 50_000))
        assertEquals(ForegroundAction.Probe, ConnectionLifecycle.foregroundAction(1_000, 10_999))
        assertEquals(ForegroundAction.Reconnect, ConnectionLifecycle.foregroundAction(1_000, 11_000))
        assertEquals(ForegroundAction.Reconnect, ConnectionLifecycle.foregroundAction(1_000, 61_000))
    }

    @Test
    fun `network reachability follows local link connectivity not WAN validation`() {
        assertEquals(true, ConnectionLifecycle.canReachLocalBackend(isConnected = true))
        assertEquals(false, ConnectionLifecycle.canReachLocalBackend(isConnected = false))
        assertEquals(true, ConnectionLifecycle.canReachLocalBackend(isConnected = null))
    }

    @Test
    fun `IAP validation requires target fields and a valid port`() {
        assertEquals(
            IapTarget("project", "zone", "instance", 8766),
            IapTargetValidator.validate(" project ", " zone ", " instance ", "8766").getOrNull(),
        )
        assertEquals(IapTargetError.MissingDetails, IapTargetValidator.validate("", "zone", "vm", "8766").exceptionOrNull())
        assertEquals(IapTargetError.InvalidPort, IapTargetValidator.validate("p", "z", "vm", "0").exceptionOrNull())
        assertEquals(IapTargetError.InvalidPort, IapTargetValidator.validate("p", "z", "vm", "70000").exceptionOrNull())
        assertEquals(IapTargetError.InvalidPort, IapTargetValidator.validate("p", "z", "vm", "abc").exceptionOrNull())
    }

    @Test
    fun `connection status exposes reconnect and authentication detail`() {
        val connecting = ConnectionStatusReducer.reduce(null, ConnectionRuntimeEvent.Begin(generation = 4))
        val retrying = ConnectionStatusReducer.reduce(
            connecting,
            ConnectionRuntimeEvent.Retrying(generation = 4, closeCode = 1006, attempt = 2),
        )
        val rejected = ConnectionStatusReducer.reduce(
            retrying,
            ConnectionRuntimeEvent.Stopped(generation = 4, authenticationRejected = true),
        )

        assertEquals(ConnectionStatus.Connecting, retrying?.status)
        assertEquals("dropped (1006), retry 2", retrying?.detail)
        assertEquals(ConnectionStatus.Error, rejected?.status)
        assertEquals(ConnectionSecurityCopy.REMOVED, rejected?.detail)
    }

    @Test
    fun `terminal prerequisites expose fixed actionable copy without dynamic transport detail`() {
        val current = ConnectionRuntimeState(4, ConnectionStatus.Connecting, "")

        assertEquals(
            ConnectionRuntimeState(
                4,
                ConnectionStatus.Error,
                "Sign in to Google to connect through Cloud IAP",
                ConnectionTerminalReason.GoogleSignInRequired,
            ),
            ConnectionStatusReducer.reduce(
                current,
                ConnectionRuntimeEvent.TerminalFailure(
                    generation = 4,
                    reason = ConnectionTerminalReason.GoogleSignInRequired,
                ),
            ),
        )
        assertEquals(
            ConnectionRuntimeState(
                4,
                ConnectionStatus.Error,
                "Google credentials could not be read safely",
                ConnectionTerminalReason.GoogleCredentialsBlocked,
            ),
            ConnectionStatusReducer.reduce(
                current,
                ConnectionRuntimeEvent.TerminalFailure(
                    generation = 4,
                    reason = ConnectionTerminalReason.GoogleCredentialsBlocked,
                ),
            ),
        )
    }

    @Test
    fun `a changed certificate tells the user to pair again`() {
        assertEquals(
            ConnectionRuntimeState(
                4,
                ConnectionStatus.Error,
                "This computer's certificate changed. Scan its QR again to pair",
                ConnectionTerminalReason.CertificateChanged,
            ),
            ConnectionStatusReducer.reduce(
                ConnectionRuntimeState(4, ConnectionStatus.Connecting, ""),
                ConnectionRuntimeEvent.TerminalFailure(4, ConnectionTerminalReason.CertificateChanged),
            ),
        )
    }

    @Test
    fun `handshake timeout tells the user to check the desktop endpoint and retry`() {
        val reason = enumValues<ConnectionTerminalReason>()
            .single { it.name == "BackendHandshakeTimedOut" }

        assertEquals(
            ConnectionRuntimeState(
                generation = 4,
                status = ConnectionStatus.Error,
                detail = "The desktop did not finish connecting. Check Mobile access on the Mac and try again",
                reason = reason,
            ),
            ConnectionStatusReducer.reduce(
                ConnectionRuntimeState(4, ConnectionStatus.Connecting, ""),
                ConnectionRuntimeEvent.TerminalFailure(generation = 4, reason = reason),
            ),
        )
    }

    @Test
    fun `callbacks from an older transport generation cannot change current status`() {
        val current = ConnectionRuntimeState(8, ConnectionStatus.Connecting, "retry 1")

        assertEquals(
            current,
            ConnectionStatusReducer.reduce(current, ConnectionRuntimeEvent.Ready(generation = 7)),
        )
        assertEquals(
            ConnectionRuntimeState(8, ConnectionStatus.Connected, ""),
            ConnectionStatusReducer.reduce(current, ConnectionRuntimeEvent.Ready(generation = 8)),
        )
        assertEquals(
            current,
            ConnectionStatusReducer.reduce(current, ConnectionRuntimeEvent.Ready(generation = 9)),
        )
    }

    @Test
    fun `duplicate connect intent cannot demote an already ready generation`() {
        val ready = ConnectionRuntimeState(3, ConnectionStatus.Connected, "")

        assertEquals(ready, ConnectionStatusReducer.reduce(ready, ConnectionRuntimeEvent.Begin(3)))
        assertEquals(
            ConnectionRuntimeState(4, ConnectionStatus.Connecting, ""),
            ConnectionStatusReducer.reduce(ready, ConnectionRuntimeEvent.Begin(4)),
        )
    }
}
