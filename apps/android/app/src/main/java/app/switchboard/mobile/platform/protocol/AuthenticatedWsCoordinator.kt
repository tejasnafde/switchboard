package app.switchboard.mobile.platform.protocol

import app.switchboard.mobile.platform.log.PerfMarks
import app.switchboard.mobile.platform.log.SbLog
import app.switchboard.mobile.protocol.ConnectionEffect
import app.switchboard.mobile.protocol.ConnectionEvent
import app.switchboard.mobile.protocol.ConnectionGeneration
import app.switchboard.mobile.protocol.ConnectionPhase
import app.switchboard.mobile.protocol.ConnectionState
import app.switchboard.mobile.protocol.ConnectionStateMachine
import app.switchboard.mobile.protocol.Credential
import app.switchboard.mobile.protocol.DisconnectCause
import app.switchboard.mobile.protocol.JsonArray
import app.switchboard.mobile.protocol.JsonValue
import app.switchboard.mobile.protocol.ResumeCursor
import app.switchboard.mobile.protocol.RetryDecision
import app.switchboard.mobile.protocol.RetryPolicy
import app.switchboard.mobile.protocol.WsFrame
import app.switchboard.mobile.protocol.WsProtocol

sealed interface RpcFailure {
    data object NotReady : RpcFailure

    data object CapacityExceeded : RpcFailure

    data object Timeout : RpcFailure

    data object SendFailed : RpcFailure

    data object ConnectionReplaced : RpcFailure

    data class Remote(val error: String) : RpcFailure

    data class ConnectionLost(val cause: DisconnectCause) : RpcFailure

    data object ServiceDestroyed : RpcFailure
}

sealed interface RpcOutcome {
    data class Success(val result: JsonValue?) : RpcOutcome

    data class Failure(val reason: RpcFailure) : RpcOutcome
}

sealed interface RequestSubmission {
    data class Accepted(
        val requestId: Long,
        val scope: TransportScope,
    ) : RequestSubmission

    data class Rejected(val reason: RpcFailure) : RequestSubmission
}

class AuthenticatedWsCoordinator(
    private val dialer: LineDialer,
    private val scheduler: TransportScheduler,
    private val cursorStore: ResumeCursorStore,
    private val credentialStore: SessionCredentialStore,
    private val observer: ProtocolObserver,
    private val maxPendingRequests: Int = 128,
    private val requestTimeoutMs: Long = 30_000,
    private val handshakeTimeoutMs: Long = DEFAULT_HANDSHAKE_TIMEOUT_MS,
) {
    private data class PendingRequest(
        val generation: ConnectionGeneration,
        val callback: (RpcOutcome) -> Unit,
        var timeout: Cancelable? = null,
    )

    private var state: ConnectionState? = null
    private var target: LineTarget? = null
    private var socket: LineConnection? = null
    private var retryTask: Cancelable? = null
    private var peerSpeaksHeartbeat = false
    private var probeTask: Cancelable? = null
    private var handshakeTask: Cancelable? = null

    /**
     * A fresh socket dialled beside the probed one on resume. On a phone the
     * old socket may be half-open and never answer, so whichever answers
     * first wins: a frame on the old socket drops this one, and this one
     * opening first replaces the old socket.
     */
    private var spare: SpareDial? = null

    /**
     * Bumped on every arm and cancel. cancel() cannot stop a timeout callback
     * that already started and waits for the monitor, so the callback acts
     * only while the arming it captured is still the current one.
     */
    private var handshakeArming = 0L
    private var retryAttempts = 0
    private var networkAvailable = true
    private var redialPending = false
    /** A handshake timeout stops redials, but a foreground return retries once. */
    private var handshakeTimedOut = false
    private var nextRequestId = 1L
    private var destroyed = false
    private val pending = linkedMapOf<Long, PendingRequest>()
    private val deferred = ThreadLocal<ArrayDeque<() -> Unit>>()
    private val draining = ThreadLocal<Boolean>()
    private val runtimeEventListeners =
        linkedSetOf<(TransportScope, app.switchboard.mobile.protocol.RuntimeEventPayload) -> Unit>()
    private val channelEventListeners =
        linkedMapOf<String, LinkedHashSet<(TransportScope, JsonArray) -> Unit>>()

    val phase: ConnectionPhase
        @Synchronized get() = state?.phase ?: ConnectionPhase.Disconnected

    val isApplicationSendAllowed: Boolean
        @Synchronized get() = !destroyed && state?.outboxEligible == true

    val pendingRequestCount: Int
        @Synchronized get() = pending.size

    val currentScope: TransportScope?
        @Synchronized get() = state?.generation?.let {
            TransportScope(it.deviceId, it.connectionId, it.value)
        }

    init {
        require(maxPendingRequests > 0) { "maxPendingRequests must be positive" }
        require(requestTimeoutMs > 0) { "requestTimeoutMs must be positive" }
        require(handshakeTimeoutMs > 0) { "handshakeTimeoutMs must be positive" }
    }

    fun connect(newTarget: LineTarget) {
        connectLocked(newTarget)
        drainDeferred()
    }

    @Synchronized
    private fun connectLocked(newTarget: LineTarget) {
        if (destroyed) return
        cancelRetry()
        cancelProbe()
        cancelHandshake()
        dropSpare()
        redialPending = false
        handshakeTimedOut = false
        retryAttempts = 0
        drainPending(RpcFailure.ConnectionReplaced)

        val previousSocket = socket
        socket = null
        val cursor = cursorStore.load(newTarget.connectionId)
        state = state?.let {
            ConnectionStateMachine.reduce(
                it,
                ConnectionEvent.SelectConnection(
                    newTarget.deviceId,
                    newTarget.connectionId,
                    cursor,
                ),
            ).state
        } ?: ConnectionState.selected(
            deviceId = newTarget.deviceId,
            connectionId = newTarget.connectionId,
            resumeCursor = cursor,
        )
        target = newTarget
        previousSocket?.close()
        if (networkAvailable) {
            dialCurrentGeneration()
        } else {
            redialPending = true
        }
    }

    fun setNetworkAvailable(available: Boolean) {
        setNetworkAvailableLocked(available)
        drainDeferred()
    }

    @Synchronized
    private fun setNetworkAvailableLocked(available: Boolean) {
        if (destroyed || networkAvailable == available) return
        networkAvailable = available
        SbLog.i(LOG_SCOPE, "${target?.connectionId} network available=$available phase=${state?.phase}")
        if (!available) {
            cancelRetry()
            val currentState = state
            val previousSocket = socket
            if (
                currentState != null &&
                (previousSocket != null || currentState.phase != ConnectionPhase.Disconnected)
            ) {
                cancelProbe()
                cancelHandshake()
                dropSpare()
                socket = null
                drainPending(RpcFailure.ConnectionLost(DisconnectCause.Network))
                applyTransition(
                    ConnectionStateMachine.reduce(
                        currentState,
                        ConnectionEvent.SocketClosed(
                            currentState.generation,
                            DisconnectCause.Network,
                        ),
                    ),
                    DisconnectCause.Network,
                )
                previousSocket?.close()
            }
            return
        }
        if (!redialPending || target == null || state?.phase != ConnectionPhase.Disconnected) return
        redialPending = false
        retryAttempts = 0
        dialCurrentGeneration()
    }

    fun probe(timeoutMs: Long = DEFAULT_PROBE_TIMEOUT_MS) {
        probeLocked(timeoutMs)
        drainDeferred()
    }

    @Synchronized
    private fun probeLocked(timeoutMs: Long) {
        if (destroyed || timeoutMs <= 0) return
        val generation = state?.generation ?: return
        val connection = socket ?: return
        if (state?.phase != ConnectionPhase.Ready) return
        cancelProbe()
        if (!connection.send(WsProtocol.encode(WsFrame.Ping(System.currentTimeMillis())))) {
            reconnectAfterFailedProbe(generation, connection)
            return
        }
        if (!peerSpeaksHeartbeat && state?.supports("heartbeat_v1") != true) return
        probeTask = scheduler.schedule(timeoutMs) {
            synchronized(this) {
                probeTask = null
                if (
                    !destroyed &&
                    state?.generation == generation &&
                    state?.phase == ConnectionPhase.Ready &&
                    socket === connection
                ) {
                    reconnectAfterFailedProbe(generation, connection)
                }
            }
            drainDeferred()
        }
    }

    /**
     * Foreground return or a switch of the underlying network. The process may
     * have been frozen, and Android destroys a frozen app's sockets, so never
     * trust the state as it was left:
     * - a ready socket gets a short ping while a fresh socket dials beside it
     *   ([spare]); the first to answer wins, and the ping's timeout still
     *   replaces a socket that stays silent;
     * - a connection waiting out a backoff, parked for a network callback, or
     *   stopped by a handshake timeout dials now;
     * - a handshake in flight gets a fresh timeout, because one armed before a
     *   freeze fires at once on thaw (the executor clock keeps running while
     *   the process is frozen) and a handshake timeout is otherwise terminal.
     * Authentication rejection, a changed certificate and a user disconnect
     * stay stopped.
     */
    fun resume(probeTimeoutMs: Long = DEFAULT_PROBE_TIMEOUT_MS) {
        resumeLocked(probeTimeoutMs)
        drainDeferred()
    }

    @Synchronized
    private fun resumeLocked(probeTimeoutMs: Long) {
        if (destroyed || target == null) return
        val currentState = state ?: return
        val connection = socket
        SbLog.i(
            LOG_SCOPE,
            "${currentState.generation.connectionId} resume phase=${currentState.phase} " +
                "socket=${connection != null} redialPending=$redialPending handshakeTimedOut=$handshakeTimedOut",
        )
        when (currentState.phase) {
            ConnectionPhase.Ready -> {
                probeLocked(probeTimeoutMs)
                if (connection != null && socket === connection && spare == null) {
                    dialSpare(currentState.generation, connection)
                }
            }
            ConnectionPhase.Disconnected -> {
                if (connection != null || !(redialPending || handshakeTimedOut)) return
                cancelRetry()
                redialPending = false
                handshakeTimedOut = false
                retryAttempts = 0
                dialCurrentGeneration()
            }
            // Restart only a running timer; openedLocked arms the first one.
            else -> if (connection != null && handshakeTask != null) {
                armHandshakeTimeout(currentState.generation, connection)
            }
        }
    }

    fun invoke(
        expectedScope: TransportScope,
        channel: String,
        args: JsonArray,
        callback: (RpcOutcome) -> Unit,
    ): RequestSubmission {
        val result = invokeLocked(expectedScope, channel, args, callback)
        drainDeferred()
        return result
    }

    @Synchronized
    private fun invokeLocked(
        expectedScope: TransportScope,
        channel: String,
        args: JsonArray,
        callback: (RpcOutcome) -> Unit,
    ): RequestSubmission {
        if (currentScope != expectedScope) {
            defer { callback(RpcOutcome.Failure(RpcFailure.ConnectionReplaced)) }
            return RequestSubmission.Rejected(RpcFailure.ConnectionReplaced)
        }
        return invokeLocked(channel, args, callback)
    }

    fun invoke(
        channel: String,
        args: JsonArray,
        callback: (RpcOutcome) -> Unit,
    ): RequestSubmission {
        val result = invokeLocked(channel, args, callback)
        drainDeferred()
        return result
    }

    @Synchronized
    private fun invokeLocked(
        channel: String,
        args: JsonArray,
        callback: (RpcOutcome) -> Unit,
    ): RequestSubmission {
        val currentState = state
        if (destroyed || currentState?.outboxEligible != true) {
            defer { callback(RpcOutcome.Failure(RpcFailure.NotReady)) }
            return RequestSubmission.Rejected(RpcFailure.NotReady)
        }
        if (pending.size >= maxPendingRequests) {
            defer { callback(RpcOutcome.Failure(RpcFailure.CapacityExceeded)) }
            return RequestSubmission.Rejected(RpcFailure.CapacityExceeded)
        }

        val requestId = nextRequestId++
        val pendingRequest = PendingRequest(currentState.generation, callback)
        pending[requestId] = pendingRequest
        pendingRequest.timeout = scheduler.schedule(requestTimeoutMs) {
            timeout(requestId, currentState.generation)
        }
        val transition = ConnectionStateMachine.reduce(
            currentState,
            ConnectionEvent.SendRequest(
                currentState.generation,
                WsFrame.Request(requestId, channel, args),
            ),
        )
        val sent = applyTransition(transition)
        if (!sent) {
            failPending(requestId, RpcFailure.SendFailed)
            return RequestSubmission.Rejected(RpcFailure.SendFailed)
        }
        return RequestSubmission.Accepted(
            requestId,
            TransportScope(
                currentState.generation.deviceId,
                currentState.generation.connectionId,
                currentState.generation.value,
            ),
        )
    }

    @Synchronized
    fun onRuntimeEvent(
        listener: (TransportScope, app.switchboard.mobile.protocol.RuntimeEventPayload) -> Unit,
    ): Cancelable {
        runtimeEventListeners += listener
        return Cancelable {
            synchronized(this) {
                runtimeEventListeners -= listener
            }
        }
    }

    @Synchronized
    fun onChannelEvent(
        channel: String,
        listener: (TransportScope, JsonArray) -> Unit,
    ): Cancelable {
        channelEventListeners.getOrPut(channel, ::linkedSetOf) += listener
        return Cancelable {
            synchronized(this) {
                channelEventListeners[channel]?.let { listeners ->
                    listeners -= listener
                    if (listeners.isEmpty()) channelEventListeners.remove(channel)
                }
            }
        }
    }

    fun disconnect() {
        disconnectLocked()
        drainDeferred()
    }

    @Synchronized
    private fun disconnectLocked() {
        if (destroyed) return
        cancelRetry()
        cancelProbe()
        cancelHandshake()
        dropSpare()
        redialPending = false
        handshakeTimedOut = false
        val currentState = state
        val previousSocket = socket
        socket = null
        drainPending(RpcFailure.ConnectionLost(DisconnectCause.UserRequested))
        if (currentState != null) {
            applyTransition(
                ConnectionStateMachine.reduce(
                    currentState,
                    ConnectionEvent.SocketClosed(
                        currentState.generation,
                        DisconnectCause.UserRequested,
                    ),
                ),
                DisconnectCause.UserRequested,
            )
        }
        previousSocket?.close()
    }

    fun destroy() {
        destroyLocked()
        drainDeferred()
    }

    @Synchronized
    private fun destroyLocked() {
        if (destroyed) return
        destroyed = true
        cancelRetry()
        cancelProbe()
        cancelHandshake()
        dropSpare()
        redialPending = false
        handshakeTimedOut = false
        val previousSocket = socket
        socket = null
        drainPending(RpcFailure.ServiceDestroyed)
        state = state?.let {
            ConnectionStateMachine.reduce(it, ConnectionEvent.ServiceDestroyed).state
        }
        runtimeEventListeners.clear()
        channelEventListeners.clear()
        target = null
        previousSocket?.close()
    }

    private fun dialCurrentGeneration() {
        val currentTarget = target ?: return
        val generation = state?.generation ?: return
        SbLog.i(LOG_SCOPE, "${generation.connectionId} gen=${generation.value} dial")
        val callbacks = callbacksFor(generation)
        val opened = try {
            dialer.open(currentTarget, callbacks)
        } catch (error: Throwable) {
            callbacks.onFailure(error)
            return
        }
        if (state?.generation == generation && !destroyed) {
            socket = opened
        } else {
            opened.close()
        }
    }

    private fun callbacksFor(generation: ConnectionGeneration): LineCallbacks =
        object : LineCallbacks {
            override fun onOpen(connection: LineConnection) {
                opened(generation, connection)
            }

            override fun onText(text: String) {
                received(generation, text)
            }

            override fun onClosed(cause: DisconnectCause) {
                closed(generation, cause)
            }

            override fun onFailure(error: Throwable) {
                failed(generation, error)
            }
        }

    private fun opened(
        generation: ConnectionGeneration,
        connection: LineConnection,
    ) {
        openedLocked(generation, connection)
        drainDeferred()
    }

    @Synchronized
    private fun openedLocked(
        generation: ConnectionGeneration,
        connection: LineConnection,
    ) {
        val currentState = state
        if (destroyed || currentState?.generation != generation) {
            connection.close()
            return
        }
        socket = connection
        peerSpeaksHeartbeat = false
        applyTransition(
            ConnectionStateMachine.reduce(
                currentState,
                ConnectionEvent.SocketOpened(generation, target?.credential ?: return),
            ),
        )
        if (state?.generation == generation && state?.phase != ConnectionPhase.Ready) {
            armHandshakeTimeout(generation, connection)
        }
    }

    private fun received(
        generation: ConnectionGeneration,
        wire: String,
    ) {
        receivedLocked(generation, wire)
        try {
            drainDeferred()
        } catch (error: RuntimeException) {
            // Thrown into the socket's reader, this would fail the socket, and the redial
            // would ask for the same answer again: an endless reconnect loop.
            SbLog.e(LOG_SCOPE, "${generation.connectionId} gen=${generation.value} frame handler threw", error)
        }
    }

    @Synchronized
    private fun receivedLocked(
        generation: ConnectionGeneration,
        wire: String,
    ) {
        val currentState = state ?: return
        if (destroyed || currentState.generation != generation) return
        cancelProbe()
        dropSpare()
        val frame = WsProtocol.decode(wire)
        if (frame == null) {
            val connectionId = currentState.generation.connectionId
            defer { observer.onProtocolError(connectionId, wire) }
            return
        }
        if (frame is WsFrame.Ping || frame is WsFrame.Pong) peerSpeaksHeartbeat = true
        val wasReady = currentState.outboxEligible
        val authenticationRejected = frame is WsFrame.Authed.Failure
        applyTransition(
            ConnectionStateMachine.reduce(
                currentState,
                ConnectionEvent.FrameReceived(generation, frame),
            ),
        )
        if (state?.phase == ConnectionPhase.Ready) PerfMarks.live()
        if (state?.phase == ConnectionPhase.Ready || state?.phase == ConnectionPhase.Disconnected) {
            cancelHandshake()
        }
        if (authenticationRejected) {
            handshakeTimedOut = false
            val rejectedSocket = socket
            socket = null
            rejectedSocket?.close()
        }
        if (!wasReady && state?.outboxEligible == true) {
            retryAttempts = 0
            redialPending = false
            cancelRetry()
        }
    }

    private fun closed(
        generation: ConnectionGeneration,
        cause: DisconnectCause,
    ) {
        closedLocked(generation, cause)
        drainDeferred()
    }

    @Synchronized
    private fun closedLocked(
        generation: ConnectionGeneration,
        cause: DisconnectCause,
    ) {
        val currentState = state ?: return
        if (destroyed || currentState.generation != generation) return
        cancelProbe()
        cancelHandshake()
        socket = null
        drainPending(RpcFailure.ConnectionLost(cause))
        applyTransition(
            ConnectionStateMachine.reduce(
                currentState,
                ConnectionEvent.SocketClosed(generation, cause),
            ),
            cause,
        )
    }

    private fun failed(
        generation: ConnectionGeneration,
        error: Throwable,
    ) {
        failedLocked(generation, error)
        drainDeferred()
    }

    @Synchronized
    private fun failedLocked(
        generation: ConnectionGeneration,
        error: Throwable,
    ) {
        val currentState = state ?: return
        if (destroyed || currentState.generation != generation) return
        val failedSocket = socket
        val connectionId = currentState.generation.connectionId
        SbLog.w(LOG_SCOPE, "$connectionId gen=${generation.value} socket failed: ${SbLog.describe(error)}")
        defer { observer.onTransportFailure(connectionId, error) }
        val cause = if (error is NonRetryableTransportFailure) {
            DisconnectCause.UserRequested
        } else {
            DisconnectCause.Network
        }
        closed(generation, cause)
        failedSocket?.close()
    }

    private fun timeout(
        requestId: Long,
        generation: ConnectionGeneration,
    ) {
        timeoutLocked(requestId, generation)
        drainDeferred()
    }

    @Synchronized
    private fun timeoutLocked(
        requestId: Long,
        generation: ConnectionGeneration,
    ) {
        val request = pending[requestId] ?: return
        if (request.generation != generation || state?.generation != generation) return
        pending.remove(requestId)
        defer { request.callback(RpcOutcome.Failure(RpcFailure.Timeout)) }
    }

    private fun applyTransition(
        transition: app.switchboard.mobile.protocol.ConnectionTransition,
        disconnectCause: DisconnectCause? = null,
    ): Boolean {
        val previousCursor = state?.resumeCursor
        val previousPhase = state?.phase
        state = transition.state
        if (previousPhase != transition.state.phase) {
            SbLog.i(
                LOG_SCOPE,
                "${transition.state.generation.connectionId} gen=${transition.state.generation.value} " +
                    "$previousPhase -> ${transition.state.phase}${disconnectCause?.let { " cause=$it" }.orEmpty()}",
            )
        }
        var allSendsSucceeded = true
        var credentialVerified = true
        transition.effects.forEach { effect ->
            if (!credentialVerified) return@forEach
            when (effect) {
                is ConnectionEffect.Send -> {
                    val sent = socket?.send(WsProtocol.encode(effect.frame)) == true
                    allSendsSucceeded = allSendsSucceeded && sent
                }
                is ConnectionEffect.PersistSession -> {
                    credentialVerified = persistMintedSession(effect.session)
                }
                is ConnectionEffect.DeliverResponse -> completeResponse(effect.response)
                is ConnectionEffect.DeliverRuntimeEvent -> {
                    val scope = TransportScope(
                        transition.state.generation.deviceId,
                        transition.state.generation.connectionId,
                        transition.state.generation.value,
                    )
                    val delivered = effect.event.copy(sequence = effect.sequence)
                    val connectionId = transition.state.generation.connectionId
                    defer {
                        observer.onRuntimeEvent(connectionId, delivered)
                        runtimeListeners().forEach { it(scope, delivered) }
                    }
                }
                is ConnectionEffect.ReplayGap -> {
                    val connectionId = transition.state.generation.connectionId
                    defer { observer.onReplayGap(connectionId, effect.previous, effect.current) }
                }
                is ConnectionEffect.DeliverFrame -> {
                    val connectionId = transition.state.generation.connectionId
                    val frame = effect.frame
                    val event = frame as? WsFrame.Event
                    val scope = TransportScope(
                        transition.state.generation.deviceId,
                        connectionId,
                        transition.state.generation.value,
                    )
                    defer {
                        observer.onUnhandledFrame(connectionId, frame)
                        if (event != null) channelListeners(event.channel).forEach { it(scope, event.args) }
                    }
                }
                is ConnectionEffect.ScheduleRetry -> {
                    scheduleRetry(effect.decision, disconnectCause)
                }
                is ConnectionEffect.IgnoreStale,
                is ConnectionEffect.IgnoreUnexpected,
                -> Unit
            }
        }
        if (!credentialVerified) {
            abortUnverifiedPairing()
            return false
        }
        val currentCursor = transition.state.resumeCursor
        if (
            transition.state.outboxEligible &&
            currentCursor != null &&
            currentCursor != previousCursor
        ) {
            cursorStore.save(transition.state.generation.connectionId, currentCursor)
        }
        return allSendsSucceeded
    }

    private fun persistMintedSession(session: String): Boolean {
        val currentTarget = target ?: return false
        val verified = try {
            credentialStore.saveAndVerifySession(
                currentTarget.connectionId,
                currentTarget.credentialRef,
                session,
            )
        } catch (error: Throwable) {
            SbLog.w(LOG_SCOPE, "${currentTarget.connectionId} session save threw ${SbLog.describe(error)}")
            false
        }
        if (!verified) return false
        // Keep the identity: it rides on every later session auth too.
        val device = when (val credential = currentTarget.credential) {
            is Credential.Pairing -> credential.device
            is Credential.Session -> credential.device
            is Credential.LegacySharedToken -> null
        }
        target = currentTarget.copy(credential = Credential.Session(session, device))
        if (currentTarget.credential is Credential.Pairing) {
            credentialStore.retireLegacyCredentials(currentTarget.connectionId)
        }
        return true
    }

    private fun abortUnverifiedPairing() {
        val currentState = state ?: return
        val previousSocket = socket
        socket = null
        cancelRetry()
        handshakeTimedOut = false
        state = ConnectionStateMachine.reduce(
            currentState,
            ConnectionEvent.SocketClosed(
                currentState.generation,
                DisconnectCause.AuthenticationRejected,
            ),
        ).state
        previousSocket?.close()
    }

    private fun completeResponse(response: WsFrame.Response) {
        val request = pending.remove(response.id) ?: return
        request.timeout?.cancel()
        val outcome = when (response) {
            is WsFrame.Response.Success -> RpcOutcome.Success(response.result)
            is WsFrame.Response.Failure -> RpcOutcome.Failure(RpcFailure.Remote(response.error))
        }
        defer { request.callback(outcome) }
    }

    private fun scheduleRetry(
        reducerDecision: RetryDecision,
        disconnectCause: DisconnectCause?,
    ) {
        cancelRetry()
        if (reducerDecision is RetryDecision.Stop || disconnectCause == null) {
            redialPending = false
            return
        }
        val decision = RetryPolicy.decide(disconnectCause, retryAttempts)
        if (decision !is RetryDecision.After) {
            redialPending = false
            return
        }
        redialPending = true
        if (!networkAvailable) {
            SbLog.i(LOG_SCOPE, "${target?.connectionId} redial waits for a network")
            return
        }
        retryAttempts++
        val generation = state?.generation ?: return
        SbLog.i(
            LOG_SCOPE,
            "${generation.connectionId} retry $retryAttempts in ${decision.delayMs} ms after $disconnectCause",
        )
        retryTask = scheduler.schedule(decision.delayMs) {
            synchronized(this) {
                retryTask = null
                if (
                    !destroyed &&
                    networkAvailable &&
                    redialPending &&
                    state?.generation == generation
                ) {
                    redialPending = false
                    dialCurrentGeneration()
                }
            }
            drainDeferred()
        }
    }

    private fun cancelRetry() {
        retryTask?.cancel()
        retryTask = null
    }

    /**
     * Callbacks for a spare socket. Until it is adopted they only report its
     * open or its loss; adopted, they forward to the generation it serves.
     */
    private inner class SpareDial(
        val probedGeneration: ConnectionGeneration,
        val probed: LineConnection,
    ) : SpareLineCallbacks {
        var connection: LineConnection? = null

        @Volatile
        var delegate: LineCallbacks? = null

        override val adopted: Boolean
            get() = delegate != null

        override fun onOpen(connection: LineConnection) {
            spareOpened(this, connection)
        }

        override fun onText(text: String) {
            delegate?.onText(text)
        }

        override fun onClosed(cause: DisconnectCause) {
            delegate?.onClosed(cause) ?: spareLost(this)
        }

        override fun onFailure(error: Throwable) {
            delegate?.onFailure(error) ?: spareLost(this)
        }
    }

    private fun dialSpare(
        generation: ConnectionGeneration,
        probed: LineConnection,
    ) {
        val currentTarget = target ?: return
        if (!networkAvailable) return
        val dial = SpareDial(generation, probed)
        spare = dial
        SbLog.i(LOG_SCOPE, "${generation.connectionId} gen=${generation.value} dial a spare beside the probe")
        val opened = try {
            dialer.open(currentTarget, dial)
        } catch (error: Throwable) {
            SbLog.w(LOG_SCOPE, "${generation.connectionId} spare dial threw ${SbLog.describe(error)}")
            if (spare === dial) spare = null
            return
        }
        if (spare === dial) dial.connection = opened else if (!dial.adopted) opened.close()
    }

    private fun dropSpare() {
        val dial = spare ?: return
        spare = null
        dial.connection?.close()
    }

    private fun spareOpened(
        dial: SpareDial,
        connection: LineConnection,
    ) {
        spareOpenedLocked(dial, connection)
        drainDeferred()
    }

    @Synchronized
    private fun spareOpenedLocked(
        dial: SpareDial,
        connection: LineConnection,
    ) {
        if (destroyed || spare !== dial) {
            connection.close()
            return
        }
        spare = null
        val probedState = state
        if (
            probedState?.generation == dial.probedGeneration &&
            probedState.phase == ConnectionPhase.Ready &&
            socket === dial.probed
        ) {
            SbLog.i(
                LOG_SCOPE,
                "${dial.probedGeneration.connectionId} gen=${dial.probedGeneration.value} " +
                    "spare opened before the probe was answered, replacing the old socket",
            )
            cancelProbe()
            socket = null
            closedLocked(dial.probedGeneration, DisconnectCause.Network)
            dial.probed.close()
        }
        // Adopt only where a redial is wanted: not after a disconnect, an
        // authentication rejection, a changed certificate or a handshake timeout.
        val currentState = state
        if (
            currentState == null ||
            currentState.phase != ConnectionPhase.Disconnected ||
            socket != null ||
            !redialPending
        ) {
            connection.close()
            return
        }
        cancelRetry()
        redialPending = false
        retryAttempts = 0
        dial.delegate = callbacksFor(currentState.generation)
        openedLocked(currentState.generation, connection)
    }

    @Synchronized
    private fun spareLost(dial: SpareDial) {
        if (spare === dial) spare = null
    }

    private fun cancelProbe() {
        probeTask?.cancel()
        probeTask = null
    }

    private fun armHandshakeTimeout(
        generation: ConnectionGeneration,
        connection: LineConnection,
    ) {
        cancelHandshake()
        val arming = handshakeArming
        handshakeTask = scheduler.schedule(handshakeTimeoutMs) {
            synchronized(this) {
                if (handshakeArming != arming) return@synchronized
                handshakeTask = null
                val currentState = state ?: return@synchronized
                if (
                    destroyed ||
                    currentState.generation != generation ||
                    currentState.phase == ConnectionPhase.Ready ||
                    socket !== connection
                ) {
                    return@synchronized
                }
                socket = null
                handshakeTimedOut = true
                val connectionId = currentState.generation.connectionId
                SbLog.w(LOG_SCOPE, "$connectionId gen=${generation.value} handshake timed out")
                defer { observer.onTransportFailure(connectionId, HandshakeTimeoutFailure()) }
                applyTransition(
                    ConnectionStateMachine.reduce(
                        currentState,
                        ConnectionEvent.SocketClosed(
                            generation,
                            DisconnectCause.UserRequested,
                        ),
                    ),
                    DisconnectCause.UserRequested,
                )
                connection.close()
            }
            drainDeferred()
        }
    }

    private fun cancelHandshake() {
        handshakeArming++
        handshakeTask?.cancel()
        handshakeTask = null
    }

    private fun reconnectAfterFailedProbe(
        generation: ConnectionGeneration,
        connection: LineConnection,
    ) {
        if (destroyed || state?.generation != generation || socket !== connection) return
        SbLog.w(LOG_SCOPE, "${generation.connectionId} gen=${generation.value} probe failed, reconnecting")
        socket = null
        closed(generation, DisconnectCause.Network)
        connection.close()
        // The probe already spent its timeout proving the socket dead; the user
        // is looking at the screen, so dial now rather than after a backoff,
        // unless a spare dial is already on its way.
        if (
            spare == null &&
            redialPending &&
            networkAvailable &&
            socket == null &&
            state?.phase == ConnectionPhase.Disconnected
        ) {
            cancelRetry()
            redialPending = false
            retryAttempts = 0
            dialCurrentGeneration()
        }
    }

    private fun failPending(
        requestId: Long,
        failure: RpcFailure,
    ) {
        val request = pending.remove(requestId) ?: return
        request.timeout?.cancel()
        defer { request.callback(RpcOutcome.Failure(failure)) }
    }

    private fun drainPending(failure: RpcFailure) {
        val requests = pending.values.toList()
        pending.clear()
        requests.forEach { request ->
            request.timeout?.cancel()
            defer { request.callback(RpcOutcome.Failure(failure)) }
        }
    }

    /**
     * Read when the delivery runs, not when it was queued. A listener cancelled
     * between the two, or retired by destroy(), must not still be called: its
     * owner may already have torn down the state the callback writes to.
     */
    private fun runtimeListeners():
        List<(TransportScope, app.switchboard.mobile.protocol.RuntimeEventPayload) -> Unit> =
        synchronized(this) { runtimeEventListeners.toList() }

    private fun channelListeners(channel: String): List<(TransportScope, JsonArray) -> Unit> =
        synchronized(this) { channelEventListeners[channel]?.toList().orEmpty() }

    private fun defer(block: () -> Unit) {
        val queue = deferred.get() ?: ArrayDeque<() -> Unit>().also(deferred::set)
        queue.addLast(block)
    }

    /**
     * Runs this thread's queued callbacks and listener deliveries unlocked.
     * Invoking app code under this monitor deadlocks against threads that take
     * a session coordinator's lock first. Thread-local queues keep each thread's
     * deliveries in order and stop one thread running another's callbacks while
     * it holds unrelated locks.
     */
    private fun drainDeferred() {
        if (Thread.holdsLock(this) || draining.get() == true) return
        val queue = deferred.get() ?: return
        if (queue.isEmpty()) return
        draining.set(true)
        var thrown: Throwable? = null
        try {
            while (true) {
                val next = queue.removeFirstOrNull() ?: break
                try {
                    next()
                } catch (t: Throwable) {
                    if (thrown == null) thrown = t else thrown.addSuppressed(t)
                }
            }
        } finally {
            draining.set(false)
        }
        thrown?.let { throw it }
    }

    private companion object {
        const val DEFAULT_PROBE_TIMEOUT_MS = 3_000L
        const val DEFAULT_HANDSHAKE_TIMEOUT_MS = 15_000L
        const val LOG_SCOPE = "socket"
    }
}

internal class HandshakeTimeoutFailure : RuntimeException("backend handshake timed out"),
    NonRetryableTransportFailure {
    override val reason = app.switchboard.mobile.domain.connection.ConnectionTerminalReason.BackendHandshakeTimedOut
}
