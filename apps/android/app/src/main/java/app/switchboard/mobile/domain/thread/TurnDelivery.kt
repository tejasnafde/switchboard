package app.switchboard.mobile.domain.thread

import app.switchboard.mobile.domain.remote.AcpAgents

/**
 * Steer or queue a message sent while the agent works. Ported from
 * `src/shared/turn-delivery.ts` and `apps/mobile/src/lib/held-turns.ts`;
 * keep them in sync.
 */
enum class TurnDelivery(val wire: String) {
    Steer("steer"),
    Queue("queue"),
}

/** A message the backend holds until the running turn ends; `messageId` is its user row id. */
data class QueuedTurnSummary(
    val messageId: String,
    val text: String,
    /** The queue waits for Resume after a failed or usage-limited turn. */
    val held: Boolean = false,
    /** Why it could not start; it never reached the agent. */
    val failed: String? = null,
)

sealed interface QueuedTurnActionResult {
    /** `text` is what the user typed, for putting back in the composer on cancel. */
    data class Done(val text: String) : QueuedTurnActionResult
    data class Refused(val message: String) : QueuedTurnActionResult
}

data class QueueToggle(
    /** The next send waits for the running turn. */
    val queues: Boolean,
    /** The selected segment: "Steer" or "Queue". */
    val label: String,
    val accessibilityLabel: String,
    /** What the next send does, read as the state of the segment. */
    val hint: String,
)

data class HeldTurnActions(
    val canPromote: Boolean,
    /** Shown instead of the default hint when Send now is unavailable. */
    val hint: String,
)

object TurnDeliveryPolicy {
    /** Per-device preference key, the same name as the desktop settings key. */
    const val FOLLOW_UP_DEFAULT_KEY = "chat.followUpDefault"

    /** The backend holds a `delivery: queue` message itself. */
    const val QUEUE_CAPABILITY = "turn_queue_v1"

    /** turn.queued / turn.dequeued plus list, promote and cancel. */
    const val QUEUE_CONTROLS_CAPABILITY = "turn_queue_controls_v1"

    fun canSteer(provider: String?, sessionCanSteer: Boolean? = null): Boolean =
        if (provider == "antigravity") sessionCanSteer == true
        else sessionCanSteer ?: !AcpAgents.speaksAcp(provider)

    /** Anything but an explicit `queue` means steer, which is what a send always did. */
    fun parseFollowUpDefault(value: String?): TurnDelivery =
        if (value == TurnDelivery.Queue.wire) TurnDelivery.Queue else TurnDelivery.Steer

    fun followUpDelivery(preferred: TurnDelivery, alternate: Boolean): TurnDelivery = when {
        !alternate -> preferred
        preferred == TurnDelivery.Steer -> TurnDelivery.Queue
        else -> TurnDelivery.Steer
    }

    /**
     * The `delivery` a send asks the backend for, or null for a plain send.
     * Only a mid-turn send that should wait says `queue`: the user picked it,
     * or the provider cannot steer. Absent means steer, as on every client.
     */
    fun requestedDelivery(
        provider: String?,
        running: Boolean,
        preferred: TurnDelivery,
        flipped: Boolean,
        sessionCanSteer: Boolean? = null,
    ): TurnDelivery? {
        if (!running) return null
        val queues = followUpDelivery(preferred, flipped) == TurnDelivery.Queue || !canSteer(provider, sessionCanSteer)
        return if (queues) TurnDelivery.Queue else null
    }

    /** The Steer | Queue segment in the composer footer while a turn runs; `flipped` is the one-send override. */
    fun queueToggle(preferred: TurnDelivery, flipped: Boolean): QueueToggle {
        val queues = followUpDelivery(preferred, flipped) == TurnDelivery.Queue
        return if (preferred == TurnDelivery.Steer) {
            QueueToggle(
                queues = queues,
                label = if (queues) "Queue" else "Steer",
                accessibilityLabel = "Send after this turn instead of steering it",
                hint = if (queues) "Sends after this turn" else "Steering the running turn · tap to queue",
            )
        } else {
            QueueToggle(
                queues = queues,
                label = if (queues) "Queue" else "Steer",
                accessibilityLabel = "Steer the running turn instead of queueing",
                hint = if (queues) "Sends after this turn · tap to steer" else "Steering the running turn",
            )
        }
    }

    fun runningPlaceholder(provider: String?, queues: Boolean, sessionCanSteer: Boolean? = null): String = when {
        !canSteer(provider, sessionCanSteer) || queues -> "Queue a follow-up…"
        else -> "Steer the agent…"
    }

    fun promoteUnavailableReason(provider: String?, sessionCanSteer: Boolean? = null): String? =
        if (canSteer(provider, sessionCanSteer)) null else "${cannotSteerName(provider)} cannot take a message mid-turn, so this waits for the turn to end."

    private fun cannotSteerName(provider: String?): String = when {
        provider == "opencode" -> "OpenCode"
        AcpAgents.isGeneric(provider) -> AcpAgents.label(provider) ?: "This agent"
        else -> "This agent"
    }

    fun heldTurnActions(provider: String?, sessionCanSteer: Boolean? = null): HeldTurnActions {
        val blocked = promoteUnavailableReason(provider, sessionCanSteer)
        return HeldTurnActions(canPromote = blocked == null, hint = blocked ?: "Runs after this turn")
    }

    /** The held message id a feed row shows, whether the row came live or from history (`h-`). */
    fun heldMessageId(held: Set<String>, rowId: String): String? = when {
        rowId in held -> rowId
        rowId.startsWith("h-") && rowId.removePrefix("h-") in held -> rowId.removePrefix("h-")
        else -> null
    }
}
