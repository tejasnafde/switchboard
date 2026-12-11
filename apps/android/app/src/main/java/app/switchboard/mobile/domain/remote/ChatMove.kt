package app.switchboard.mobile.domain.remote

import app.switchboard.mobile.protocol.JsonNumber
import app.switchboard.mobile.protocol.JsonObject
import app.switchboard.mobile.protocol.JsonString
import app.switchboard.mobile.protocol.JsonValue

/**
 * Chat move display rules ported from `src/shared/chat-move.ts` (Labs flag
 * `multi_device_move`). Checked against `tests/fixtures/chat-move-cases.json`
 * in `ChatMoveFixturesTest`. The phone only shows moves; it never starts one.
 */
object ChatMove {
    /** How much later than the move a source edit must be to count as a divergence. */
    const val DIVERGENCE_GRACE_MS = 5_000L

    const val DIVERGED_LABEL = "Diverged from moved chat"
    const val DEPARTING_BANNER = "Moving to another machine"

    enum class State { PENDING, DEPARTING, DEPARTED }

    data class MovedTo(val installId: String, val conversationId: String?, val label: String?)

    data class MovedFrom(val installId: String, val conversationId: String, val movedAt: Long)

    /** A session row's `move` field; absent from an older backend and from a chat that never moved. */
    data class Field(val state: State?, val movedTo: MovedTo?, val movedFrom: MovedFrom?)

    data class ListRow(val installId: String, val id: String, val updatedAt: Long, val move: Field?)

    /** Row keys ([rowKey]) a list hides, and those it marks diverged. */
    data class Visibility(val hidden: Set<String>, val diverged: Set<String>) {
        companion object {
            val NONE = Visibility(emptySet(), emptySet())
        }
    }

    fun rowKey(installId: String, id: String): String = "$installId\u0000$id"

    /** The wire `move` object; anything malformed reads as null, field by field. */
    fun decode(value: JsonValue?): Field? {
        val raw = value as? JsonObject ?: return null
        val state = when ((raw.values["state"] as? JsonString)?.value) {
            "pending" -> State.PENDING
            "departing" -> State.DEPARTING
            "departed" -> State.DEPARTED
            else -> null
        }
        val movedTo = (raw.values["movedTo"] as? JsonObject)?.let { to ->
            val installId = to.text("installId") ?: return@let null
            MovedTo(installId, to.text("conversationId"), to.text("label"))
        }
        val movedFrom = (raw.values["movedFrom"] as? JsonObject)?.let { from ->
            val installId = from.text("installId") ?: return@let null
            val conversationId = from.text("conversationId") ?: return@let null
            val source = (from.values["movedAt"] as? JsonNumber)?.source ?: return@let null
            val movedAt = source.toLongOrNull() ?: source.toDoubleOrNull()?.toLong() ?: return@let null
            MovedFrom(installId, conversationId, movedAt)
        }
        if (state == null && movedTo == null && movedFrom == null) return null
        return Field(state, movedTo, movedFrom)
    }

    /**
     * A source row is hidden when the moved chat is in the list (its
     * `movedFrom` names the source), or when it departed and its target
     * machine is connected. A source written after the move that never learned
     * it departed is diverged: both rows stay.
     */
    fun visibility(rows: List<ListRow>, connectedInstallIds: Set<String>): Visibility {
        val hidden = HashSet<String>()
        val diverged = HashSet<String>()
        val byKey = rows.associateBy { rowKey(it.installId, it.id) }
        for (row in rows) {
            val from = row.move?.movedFrom ?: continue
            val sourceKey = rowKey(from.installId, from.conversationId)
            val source = byKey[sourceKey] ?: continue
            val departed = source.move?.state == State.DEPARTED
            if (!departed && source.updatedAt > from.movedAt + DIVERGENCE_GRACE_MS) {
                diverged.add(sourceKey)
                diverged.add(rowKey(row.installId, row.id))
            } else {
                hidden.add(sourceKey)
            }
        }
        for (row in rows) {
            val key = rowKey(row.installId, row.id)
            val to = row.move?.movedTo ?: continue
            if (row.move?.state == State.DEPARTED && to.installId in connectedInstallIds && key !in diverged) {
                hidden.add(key)
            }
        }
        return Visibility(hidden, diverged)
    }

    /**
     * Only a chat in flight is read-only. A departed chat keeps its composer:
     * a send from the phone goes to the machine that holds it now ([phoneSendRoute]).
     */
    fun isReadOnly(move: Field?): Boolean = move?.state == State.DEPARTING

    fun departedBannerText(targetLabel: String?): String =
        "Moved to ${targetLabel?.trim()?.takeIf(String::isNotEmpty) ?: "another machine"}"

    /** The banner line, or null for a chat that is not leaving. */
    fun bannerText(move: Field?): String? = when (move?.state) {
        State.DEPARTED -> departedBannerText(move?.movedTo?.label) + ". Messages you send go there."
        State.DEPARTING -> DEPARTING_BANNER
        else -> null
    }

    /** The copy on the machine that holds a departed chat now. */
    data class SendTarget(val installId: String, val conversationId: String)

    /** `moveSendTarget`: where a send in a departed chat goes; null sends here. */
    fun sendTarget(move: Field?): SendTarget? {
        val to = move?.movedTo ?: return null
        val conversationId = to.conversationId ?: return null
        return if (move?.state == State.DEPARTED) SendTarget(to.installId, conversationId) else null
    }

    /** A saved connection as the send route sees it. */
    data class Machine(val connectionId: String, val installId: String?, val label: String, val connected: Boolean)

    sealed interface SendRoute {
        /** The chat's own machine, the normal send. */
        data object Here : SendRoute

        /** Open [conversationId] on [connectionId] and send the draft there. */
        data class Holder(val connectionId: String, val conversationId: String) : SendRoute

        /** The holder is not connected: nothing is sent and the draft stays. */
        data class Unreachable(val label: String) : SendRoute
    }

    /** Where a send from the phone goes, given the saved connections. */
    fun phoneSendRoute(move: Field?, machines: List<Machine>): SendRoute {
        val target = sendTarget(move) ?: return SendRoute.Here
        val holder = machines.firstOrNull { it.installId == target.installId && it.connected }
        if (holder != null) return SendRoute.Holder(holder.connectionId, target.conversationId)
        val label = move?.movedTo?.label?.trim()?.takeIf(String::isNotEmpty)
            ?: machines.firstOrNull { it.installId == target.installId }?.label?.trim()?.takeIf(String::isNotEmpty)
            ?: "another machine"
        return SendRoute.Unreachable(label)
    }

    fun unreachableNotice(label: String): String = "$label is not reachable from this phone. Your message is kept."

    /** Where "Open chat" goes: a departed chat whose target named its new id. */
    fun openTarget(move: Field?): MovedTo? =
        move?.movedTo?.takeIf { move?.state == State.DEPARTED && it.conversationId != null }

    private fun JsonObject.text(key: String): String? =
        (values[key] as? JsonString)?.value?.takeIf(String::isNotBlank)
}
