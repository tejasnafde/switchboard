package app.switchboard.mobile.domain.connection

import java.net.URI
import java.net.URLDecoder
import java.nio.charset.StandardCharsets

data class PairingTarget(
    val endpoint: String,
    val token: String?,
    val pairingCode: String?,
    /** The machine's name from the QR (a remote machine's carries it), the default label. */
    val name: String? = null,
)

object PairingUrl {
    fun parse(raw: String): PairingTarget? {
        val value = raw.trim()
        if (!value.startsWith("ws://") && !value.startsWith("wss://")) return null
        return runCatching {
            val uri = URI(value)
            if (uri.host.isNullOrBlank()) return null
            val parameters = queryParameters(uri.rawQuery)
            val pairing = parameters.firstOrNull { it.first == "pair" }?.second
            val token = if (pairing == null) {
                parameters.firstOrNull { it.first == "token" }?.second
            } else {
                null
            }
            // A pinned QR still says ws:// so older phones keep working; this
            // phone pins the certificate and dials TLS on the same port.
            val pin = parameters.firstOrNull { it.first == CertificatePin.QUERY_PARAMETER }?.second?.lowercase()
            if (pin != null && !CertificatePin.isFingerprint(pin)) return null
            val endpoint = buildString {
                append(if (pin != null) "wss" else uri.scheme)
                append("://")
                append(uri.rawAuthority)
                append(uri.rawPath.orEmpty().let { if (pin != null) it.removeSuffix("/") else it })
                pin?.let {
                    append('?')
                    append(CertificatePin.QUERY_PARAMETER)
                    append('=')
                    append(it)
                }
                uri.rawFragment?.let {
                    append('#')
                    append(it)
                }
            }.let {
                if (it.endsWith('/')) it.dropLast(1) else it
            }
            val name = parameters.firstOrNull { it.first == NAME_PARAMETER }?.second?.let(::cleanName)
            PairingTarget(endpoint, token, pairing, name?.ifEmpty { null })
        }.getOrNull()
    }

    private const val NAME_PARAMETER = "name"
    private const val NAME_MAX = 64

    /** One printable line, bounded, like `cleanPairName` in src/shared/remote-phone.ts. */
    private fun cleanName(value: String): String =
        buildString {
            value.codePoints().forEach { cp ->
                val type = Character.getType(cp)
                if (type == Character.CONTROL.toInt() || type == Character.FORMAT.toInt()) append(' ') else appendCodePoint(cp)
            }
        }
            .replace(Regex("(?U)\\s+"), " ")
            .trim()
            .take(NAME_MAX)

    private fun queryParameters(query: String?): List<Pair<String, String>> =
        query.orEmpty()
            .split('&')
            .filter(String::isNotEmpty)
            .map { field ->
                val separator = field.indexOf('=')
                val key = if (separator < 0) field else field.substring(0, separator)
                val value = if (separator < 0) "" else field.substring(separator + 1)
                decode(key) to decode(value)
            }

    private fun decode(value: String): String =
        URLDecoder.decode(value, StandardCharsets.UTF_8.name())
}

enum class ForegroundAction {
    Probe,
    Reconnect,
}

object ConnectionLifecycle {
    const val ReconnectAfterMs = 10_000L

    fun foregroundAction(backgroundedAtMs: Long?, activeAtMs: Long): ForegroundAction =
        if (backgroundedAtMs != null && activeAtMs - backgroundedAtMs >= ReconnectAfterMs) {
            ForegroundAction.Reconnect
        } else {
            ForegroundAction.Probe
        }

    /** LAN backends remain reachable without platform-validated internet. */
    fun canReachLocalBackend(isConnected: Boolean?): Boolean = isConnected != false
}

data class IapTarget(
    val project: String,
    val zone: String,
    val instance: String,
    val port: Int,
)

sealed class IapTargetError : IllegalArgumentException() {
    data object MissingDetails : IapTargetError()

    data object InvalidPort : IapTargetError()
}

object IapTargetValidator {
    fun validate(
        project: String,
        zone: String,
        instance: String,
        port: String,
    ): Result<IapTarget> {
        val normalizedProject = project.trim()
        val normalizedZone = zone.trim()
        val normalizedInstance = instance.trim()
        if (normalizedProject.isEmpty() || normalizedZone.isEmpty() || normalizedInstance.isEmpty()) {
            return Result.failure(IapTargetError.MissingDetails)
        }
        val parsedPort = port.toIntOrNull()
        if (parsedPort == null || parsedPort !in 1..65_535) {
            return Result.failure(IapTargetError.InvalidPort)
        }
        return Result.success(IapTarget(normalizedProject, normalizedZone, normalizedInstance, parsedPort))
    }
}

enum class ConnectionStatus {
    Disconnected,
    Connecting,
    Connected,
    Error,
}

data class ConnectionRuntimeState(
    val generation: Long,
    val status: ConnectionStatus,
    val detail: String,
    /** Why a terminal failure stopped the connection, when one did. */
    val reason: ConnectionTerminalReason? = null,
    /** Last `alwaysOn` reported by the backend's `ready.machine` descriptor. */
    val reportedAlwaysOn: Boolean? = null,
    /** Whether the backend advertised `project_anchor_v1` (Labs flag on). */
    val projectAnchorSupported: Boolean = false,
    /** The backend's install id from `ready.machine`; kept across reconnects, null until one reports it. */
    val installId: String? = null,
)

enum class ConnectionTerminalReason {
    GoogleSignInRequired,
    GoogleCredentialsBlocked,
    BackendHandshakeTimedOut,
    CertificateChanged,
}

sealed interface ConnectionRuntimeEvent {
    val generation: Long

    data class Begin(override val generation: Long) : ConnectionRuntimeEvent

    data class Ready(
        override val generation: Long,
        val reportedAlwaysOn: Boolean? = null,
        val projectAnchorSupported: Boolean = false,
        val installId: String? = null,
    ) : ConnectionRuntimeEvent

    data class Retrying(
        override val generation: Long,
        val closeCode: Int?,
        val attempt: Int,
    ) : ConnectionRuntimeEvent

    data class Stopped(
        override val generation: Long,
        val authenticationRejected: Boolean,
    ) : ConnectionRuntimeEvent

    data class Disconnected(override val generation: Long) : ConnectionRuntimeEvent

    data class TerminalFailure(
        override val generation: Long,
        val reason: ConnectionTerminalReason,
    ) : ConnectionRuntimeEvent
}

object ConnectionStatusReducer {
    fun reduce(
        current: ConnectionRuntimeState?,
        event: ConnectionRuntimeEvent,
    ): ConnectionRuntimeState? {
        if (event is ConnectionRuntimeEvent.Begin) {
            if (current != null && event.generation <= current.generation) return current
        } else {
            if (current == null || event.generation != current.generation) return current
        }
        val rememberedAlwaysOn = current?.reportedAlwaysOn
        val rememberedAnchorSupported = current?.projectAnchorSupported == true
        val rememberedInstallId = current?.installId
        return when (event) {
            is ConnectionRuntimeEvent.Begin -> ConnectionRuntimeState(
                generation = event.generation,
                status = ConnectionStatus.Connecting,
                detail = "",
                reportedAlwaysOn = rememberedAlwaysOn,
                projectAnchorSupported = rememberedAnchorSupported,
                installId = rememberedInstallId,
            )
            is ConnectionRuntimeEvent.Ready -> ConnectionRuntimeState(
                generation = event.generation,
                status = ConnectionStatus.Connected,
                detail = "",
                reportedAlwaysOn = if (event.projectAnchorSupported) (event.reportedAlwaysOn ?: rememberedAlwaysOn) else null,
                projectAnchorSupported = event.projectAnchorSupported,
                installId = event.installId ?: rememberedInstallId,
            )
            is ConnectionRuntimeEvent.Retrying -> ConnectionRuntimeState(
                generation = event.generation,
                status = ConnectionStatus.Connecting,
                detail = event.closeCode?.let { "dropped ($it), retry ${event.attempt}" }
                    ?: "retry ${event.attempt}",
                reportedAlwaysOn = rememberedAlwaysOn,
                projectAnchorSupported = rememberedAnchorSupported,
                installId = rememberedInstallId,
            )
            is ConnectionRuntimeEvent.Stopped -> ConnectionRuntimeState(
                generation = event.generation,
                status = if (event.authenticationRejected) ConnectionStatus.Error else ConnectionStatus.Disconnected,
                detail = if (event.authenticationRejected) ConnectionSecurityCopy.REMOVED else "offline",
                reportedAlwaysOn = rememberedAlwaysOn,
                projectAnchorSupported = rememberedAnchorSupported,
                installId = rememberedInstallId,
            )
            is ConnectionRuntimeEvent.Disconnected -> ConnectionRuntimeState(
                generation = event.generation,
                status = ConnectionStatus.Disconnected,
                detail = "",
                reportedAlwaysOn = rememberedAlwaysOn,
                projectAnchorSupported = rememberedAnchorSupported,
                installId = rememberedInstallId,
            )
            is ConnectionRuntimeEvent.TerminalFailure -> ConnectionRuntimeState(
                generation = event.generation,
                status = ConnectionStatus.Error,
                reason = event.reason,
                reportedAlwaysOn = rememberedAlwaysOn,
                projectAnchorSupported = rememberedAnchorSupported,
                installId = rememberedInstallId,
                detail = when (event.reason) {
                    ConnectionTerminalReason.GoogleSignInRequired ->
                        "Sign in to Google to connect through Cloud IAP"
                    ConnectionTerminalReason.GoogleCredentialsBlocked ->
                        "Google credentials could not be read safely"
                    ConnectionTerminalReason.BackendHandshakeTimedOut ->
                        "The desktop did not finish connecting. Check Mobile access on the Mac and try again"
                    ConnectionTerminalReason.CertificateChanged ->
                        "This computer's certificate changed. Scan its QR again to pair"
                },
            )
        }
    }
}
