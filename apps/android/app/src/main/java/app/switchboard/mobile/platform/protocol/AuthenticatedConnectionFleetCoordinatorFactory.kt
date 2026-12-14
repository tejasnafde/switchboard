package app.switchboard.mobile.platform.protocol

import app.switchboard.mobile.data.connection.ConnectionFleetCoordinator
import app.switchboard.mobile.data.connection.ConnectionFleetCoordinatorFactory
import app.switchboard.mobile.data.connection.ConnectionFleetEndpoint
import app.switchboard.mobile.data.remote.RemoteRpc
import app.switchboard.mobile.domain.connection.ConnectionRuntimeEvent
import app.switchboard.mobile.domain.remote.ProjectAnchor
import app.switchboard.mobile.platform.analytics.PairingAttemptTracker
import app.switchboard.mobile.platform.analytics.PairingOutcome
import app.switchboard.mobile.protocol.ConnectionPhase
import app.switchboard.mobile.protocol.Credential
import app.switchboard.mobile.protocol.DisconnectCause
import app.switchboard.mobile.protocol.JsonArray
import app.switchboard.mobile.protocol.RuntimeEventPayload
import app.switchboard.mobile.protocol.WsFrame
import app.switchboard.mobile.protocol.WsProtocol
import java.util.concurrent.atomic.AtomicInteger

class AuthenticatedConnectionFleetCoordinatorFactory(
    private val dialer: LineDialer,
    private val scheduler: TransportScheduler,
    private val cursorStore: ResumeCursorStore,
    private val credentialStore: SessionCredentialStore,
    private val observer: ScopedProtocolObserver,
    private val maxPendingRequests: Int = 128,
    private val requestTimeoutMs: Long = 30_000,
    /** One outcome per pairing code this run (`pairing` usage count); later attempts with the same code are not counted. */
    private val onPairingOutcome: (PairingOutcome) -> Unit = {},
) : ConnectionFleetCoordinatorFactory {
    private val countedPairings = mutableSetOf<String>()

    private fun reportPairing(key: String, outcome: PairingOutcome) {
        val first = synchronized(countedPairings) { countedPairings.add(key) }
        if (first) onPairingOutcome(outcome)
    }

    override fun create(
        connectionId: String,
        generation: Long,
        onEvent: (ConnectionRuntimeEvent) -> Unit,
    ): ConnectionFleetCoordinator = AuthenticatedFleetCoordinator(
        fleetConnectionId = connectionId,
        fleetGeneration = generation,
        dialer = dialer,
        scheduler = scheduler,
        cursorStore = cursorStore,
        credentialStore = credentialStore,
        observer = observer,
        maxPendingRequests = maxPendingRequests,
        requestTimeoutMs = requestTimeoutMs,
        reportEvent = onEvent,
        onPairingOutcome = ::reportPairing,
    )
}

private class AuthenticatedFleetCoordinator(
    private val fleetConnectionId: String,
    private val fleetGeneration: Long,
    dialer: LineDialer,
    scheduler: TransportScheduler,
    cursorStore: ResumeCursorStore,
    credentialStore: SessionCredentialStore,
    observer: ScopedProtocolObserver,
    maxPendingRequests: Int,
    requestTimeoutMs: Long,
    private val reportEvent: (ConnectionRuntimeEvent) -> Unit,
    onPairingOutcome: (key: String, PairingOutcome) -> Unit,
) : ConnectionFleetCoordinator {
    @Volatile
    private var pairingKey: String? = null
    private val pairing = PairingAttemptTracker { outcome -> pairingKey?.let { onPairingOutcome(it, outcome) } }

    private fun onEvent(event: ConnectionRuntimeEvent) {
        pairing.onEvent(event)
        reportEvent(event)
    }

    @Volatile
    private var readyCapabilities: Set<String>? = null
    private val dialAttempts = AtomicInteger(0)
    private val authenticationRejectedAttempt = AtomicInteger(NO_ATTEMPT)
    private val failedAttempt = AtomicInteger(NO_ATTEMPT)
    @Volatile
    private var observerDeviceId: String? = null
    private val coordinator: AuthenticatedWsCoordinator
    private val rpc: RemoteRpc

    init {
        val reportingDialer = LineDialer { target, callbacks ->
            if (callbacks is SpareLineCallbacks) return@LineDialer dialer.open(target, spareCallbacks(callbacks))
            val attempt = dialAttempts.incrementAndGet()
            try {
                dialer.open(target, reportingCallbacks(callbacks, attempt))
            } catch (exception: Throwable) {
                if (isCurrent(attempt) && authenticationRejectedAttempt.get() != attempt) {
                    readyCapabilities = null
                    onEvent(ConnectionRuntimeEvent.Retrying(fleetGeneration, closeCode = null, attempt = attempt))
                }
                throw exception
            }
        }
        coordinator = AuthenticatedWsCoordinator(
            dialer = reportingDialer,
            scheduler = scheduler,
            cursorStore = cursorStore,
            credentialStore = credentialStore,
            observer = object : ProtocolObserver {
                override fun onRuntimeEvent(connectionId: String, event: RuntimeEventPayload) {
                    currentObserverScope(connectionId)?.let { observer.onRuntimeEvent(it, event) }
                }

                override fun onReplayGap(
                    connectionId: String,
                    previous: app.switchboard.mobile.protocol.ResumeCursor?,
                    current: app.switchboard.mobile.protocol.ResumeCursor,
                ) {
                    currentObserverScope(connectionId)?.let { observer.onReplayGap(it, previous, current) }
                }

                override fun onProtocolError(connectionId: String, wire: String) {
                    currentObserverScope(connectionId)?.let { observer.onProtocolError(it, wire) }
                }

                override fun onUnhandledFrame(connectionId: String, frame: WsFrame) {
                    currentObserverScope(connectionId)?.let { observer.onUnhandledFrame(it, frame) }
                }

                override fun onTransportFailure(connectionId: String, error: Throwable) {
                    if (error is HandshakeTimeoutFailure) {
                        failedAttempt.set(dialAttempts.get())
                        readyCapabilities = null
                        onEvent(ConnectionRuntimeEvent.TerminalFailure(fleetGeneration, error.reason))
                    }
                    currentObserverScope(connectionId)?.let { observer.onTransportFailure(it, error) }
                }
            },
            maxPendingRequests = maxPendingRequests,
            requestTimeoutMs = requestTimeoutMs,
        )
        rpc = FleetLeasedRemoteRpc(coordinator, fleetGeneration)
    }

    override val endpoint: ConnectionFleetEndpoint?
        get() {
            val capabilities = readyCapabilities ?: return null
            if (coordinator.phase != ConnectionPhase.Ready) return null
            coordinator.currentScope ?: return null
            val leaseScope = rpc.scope ?: return null
            return ConnectionFleetEndpoint(leaseScope, capabilities, rpc)
        }

    override fun connect(target: LineTarget) {
        require(target.connectionId == fleetConnectionId) { "Target connection does not match fleet entry" }
        observerDeviceId = target.deviceId
        val credential = target.credential
        // Keyed by connection and code in memory only; the code never leaves the phone.
        pairingKey = (credential as? Credential.Pairing)?.let { "$fleetConnectionId\n${it.code}" }
        pairing.begin(isPairing = pairingKey != null)
        readyCapabilities = null
        dialAttempts.set(0)
        authenticationRejectedAttempt.set(NO_ATTEMPT)
        failedAttempt.set(NO_ATTEMPT)
        coordinator.connect(target)
    }

    override fun setNetworkAvailable(available: Boolean) {
        coordinator.setNetworkAvailable(available)
    }

    override fun resume() {
        coordinator.resume()
    }

    override fun disconnect() {
        readyCapabilities = null
        pairing.end()
        coordinator.disconnect()
    }

    override fun destroy() {
        readyCapabilities = null
        pairing.end()
        coordinator.destroy()
    }

    /**
     * The old socket stays the current attempt while a spare races it: its
     * frames and close still count. Once the coordinator adopts the spare (in
     * its onOpen), the spare becomes the current attempt.
     */
    private fun spareCallbacks(spare: SpareLineCallbacks): LineCallbacks = object : LineCallbacks {
        @Volatile
        private var reporting: LineCallbacks? = null

        override fun onOpen(connection: LineConnection) {
            spare.onOpen(connection)
            if (spare.adopted) reporting = reportingCallbacks(spare, dialAttempts.incrementAndGet())
        }

        override fun onText(text: String) {
            (reporting ?: spare).onText(text)
        }

        override fun onClosed(cause: DisconnectCause) {
            (reporting ?: spare).onClosed(cause)
        }

        override fun onFailure(error: Throwable) {
            (reporting ?: spare).onFailure(error)
        }
    }

    private fun reportingCallbacks(
        callbacks: LineCallbacks,
        attempt: Int,
    ): LineCallbacks = object : LineCallbacks {
        override fun onOpen(connection: LineConnection) {
            if (!isCurrent(attempt)) {
                connection.close()
                return
            }
            callbacks.onOpen(connection)
        }

        override fun onText(text: String) {
            if (!isCurrent(attempt)) return
            val frame = WsProtocol.decode(text)
            if (frame is WsFrame.Authed.Failure) {
                authenticationRejectedAttempt.set(attempt)
            }
            callbacks.onText(text)
            when {
                frame is WsFrame.Ready && coordinator.phase == ConnectionPhase.Ready -> {
                    readyCapabilities = frame.capabilities
                    val anchorSupported = ProjectAnchor.CAPABILITY in frame.capabilities
                    onEvent(
                        ConnectionRuntimeEvent.Ready(
                            fleetGeneration,
                            reportedAlwaysOn = if (anchorSupported) frame.machine?.alwaysOn else null,
                            projectAnchorSupported = anchorSupported,
                            installId = frame.machine?.installId,
                        ),
                    )
                }
                frame is WsFrame.Authed.Failure -> {
                    readyCapabilities = null
                    onEvent(ConnectionRuntimeEvent.Stopped(fleetGeneration, authenticationRejected = true))
                }
            }
        }

        override fun onClosed(cause: DisconnectCause) {
            if (
                !isCurrent(attempt) ||
                authenticationRejectedAttempt.get() == attempt ||
                failedAttempt.get() == attempt
            ) {
                return
            }
            callbacks.onClosed(cause)
            readyCapabilities = null
            onEvent(cause.toRuntimeEvent(attempt))
        }

        override fun onFailure(error: Throwable) {
            if (!isCurrent(attempt) || authenticationRejectedAttempt.get() == attempt) return
            failedAttempt.set(attempt)
            callbacks.onFailure(error)
            readyCapabilities = null
            onEvent(
                if (error is NonRetryableTransportFailure) {
                    ConnectionRuntimeEvent.TerminalFailure(fleetGeneration, error.reason)
                } else {
                    ConnectionRuntimeEvent.Retrying(fleetGeneration, closeCode = null, attempt = attempt)
                },
            )
        }
    }

    private fun isCurrent(attempt: Int): Boolean = dialAttempts.get() == attempt

    private fun currentObserverScope(connectionId: String): TransportScope? {
        if (connectionId != fleetConnectionId) return null
        val deviceId = observerDeviceId ?: return null
        return TransportScope(deviceId, connectionId, fleetGeneration)
    }

    private fun DisconnectCause.toRuntimeEvent(attempt: Int): ConnectionRuntimeEvent = when (this) {
        DisconnectCause.AuthenticationRejected ->
            ConnectionRuntimeEvent.Stopped(fleetGeneration, authenticationRejected = true)
        DisconnectCause.Network,
        DisconnectCause.Server,
        -> ConnectionRuntimeEvent.Retrying(fleetGeneration, closeCode = null, attempt = attempt)
        DisconnectCause.UserRequested,
        DisconnectCause.ServiceDestroyed,
        -> ConnectionRuntimeEvent.Disconnected(fleetGeneration)
    }

    private companion object {
        const val NO_ATTEMPT = -1
    }
}

private class FleetLeasedRemoteRpc(
    private val coordinator: AuthenticatedWsCoordinator,
    private val leaseGeneration: Long,
) : RemoteRpc {
    override val scope: TransportScope?
        get() = coordinator.currentScope?.toLease()

    override fun invoke(
        expectedScope: TransportScope,
        channel: String,
        args: JsonArray,
        callback: (RpcOutcome) -> Unit,
    ): RequestSubmission {
        val internal = coordinator.currentScope
        if (internal == null || expectedScope != internal.toLease()) {
            callback(RpcOutcome.Failure(RpcFailure.ConnectionReplaced))
            return RequestSubmission.Rejected(RpcFailure.ConnectionReplaced)
        }
        return coordinator.invoke(internal, channel, args, callback)
    }

    override fun onRuntimeEvent(
        listener: (TransportScope, RuntimeEventPayload) -> Unit,
    ): Cancelable {
        if (coordinator.currentScope == null) return Cancelable {}
        // Matched against the current generation at delivery, not the one at
        // subscribe time: a redial inside this lease bumps the internal
        // generation, and a captured one silently dropped every later event.
        return coordinator.onRuntimeEvent { eventScope, event ->
            if (eventScope == coordinator.currentScope) listener(eventScope.toLease(), event)
        }
    }

    override fun onChannelEvent(
        channel: String,
        listener: (TransportScope, JsonArray) -> Unit,
    ): Cancelable {
        if (coordinator.currentScope == null) return Cancelable {}
        return coordinator.onChannelEvent(channel) { eventScope, args ->
            if (eventScope == coordinator.currentScope) listener(eventScope.toLease(), args)
        }
    }

    private fun TransportScope.toLease() = TransportScope(
        deviceId = deviceId,
        connectionId = connectionId,
        generation = leaseGeneration,
    )
}
