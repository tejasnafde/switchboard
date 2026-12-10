package app.switchboard.mobile.domain.connection

import kotlin.math.roundToLong

/**
 * The one calm connection indicator, the rule `src/shared/connection-health.ts`
 * holds for the desktop and Expo. Vectors in tests/fixtures/connection-health-cases.json.
 * Healthy shows no badge; the detail is the long-press and accessibility text.
 */
enum class ConnectionPhase { CONNECTED, CONNECTING, OFFLINE, ERROR }

enum class HealthLevel { HEALTHY, SLOW, RECONNECTING, ASLEEP, OFFLINE }

data class ConnectionHealthInput(
    val phase: ConnectionPhase?,
    val reconnecting: Boolean,
    val rttMs: Double?,
    val downForMs: Long?,
    val machineName: String,
    val alwaysOn: Boolean = true,
)

data class ConnectionHealthView(
    val level: HealthLevel,
    val badge: String?,
    val detail: String,
    val band: Boolean,
    val canRetry: Boolean,
)

object ConnectionHealth {
    const val SLOW_RTT_MS = 800L
    const val RECONNECT_GRACE_MS = 10_000L

    fun of(input: ConnectionHealthInput): ConnectionHealthView {
        val name = input.machineName
        val phase = input.phase ?: ConnectionPhase.OFFLINE
        if (phase == ConnectionPhase.CONNECTED && !input.reconnecting) {
            val rtt = input.rttMs?.roundToLong()
            if (rtt != null && rtt >= SLOW_RTT_MS) {
                return ConnectionHealthView(
                    HealthLevel.SLOW,
                    "Slow",
                    "Connected to $name. Replies take about $rtt ms.",
                    band = false,
                    canRetry = false,
                )
            }
            return ConnectionHealthView(
                HealthLevel.HEALTHY,
                null,
                if (rtt == null) "Connected to $name." else "Connected to $name, $rtt ms round trip.",
                band = false,
                canRetry = false,
            )
        }
        if (phase == ConnectionPhase.CONNECTING || input.reconnecting) {
            return ConnectionHealthView(
                HealthLevel.RECONNECTING,
                "Reconnecting",
                "Trying $name again. Your draft is kept.",
                band = input.downForMs != null && input.downForMs >= RECONNECT_GRACE_MS,
                canRetry = false,
            )
        }
        if (!input.alwaysOn) {
            return ConnectionHealthView(
                HealthLevel.ASLEEP,
                "Asleep",
                "$name is asleep. Wake it to reply or start a chat.",
                band = true,
                canRetry = true,
            )
        }
        return ConnectionHealthView(
            HealthLevel.OFFLINE,
            "Offline",
            "Lost the connection to $name. Your draft is kept.",
            band = true,
            canRetry = true,
        )
    }
}
