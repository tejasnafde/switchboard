package app.switchboard.mobile.domain.thread

import app.switchboard.mobile.protocol.JsonArray
import app.switchboard.mobile.protocol.JsonBoolean
import app.switchboard.mobile.protocol.JsonCodec
import app.switchboard.mobile.protocol.JsonNumber
import app.switchboard.mobile.protocol.JsonObject
import app.switchboard.mobile.protocol.JsonString

/** A message a session link refused, kept in the sender's chat (`[[sb:peer-undelivered]]`). */
data class PeerUndelivered(
    val to: String,
    val toLabel: String,
    val reason: String,
    val text: String,
    val sent: Boolean,
    /** The link's time ran out and the backend delivers it on its own later. */
    val held: Boolean = false,
)

sealed interface SystemRowView {
    data class Undelivered(val row: PeerUndelivered) : SystemRowView
    data class UsageLimit(val row: UsageLimitRow) : SystemRowView
    data class Error(val message: String) : SystemRowView
    data class Notice(val title: String, val body: String) : SystemRowView
}

/**
 * A fork's merge-back card in its parent chat (`[[sb:merge-back]]`), shared by
 * the read-only history view and the editable pending card. Port of
 * `MergeBackRow` in src/shared/merge-back.ts.
 */
data class MergeBackRow(
    val id: String,
    /** Root id of the fork. */
    val fork: String,
    val forkTitle: String,
    /** `pending` | `delivered`. */
    val state: String,
    val turns: Long,
    val omittedTurns: Long,
    val files: List<String>,
    val moreFiles: Long,
    val location: String? = null,
    val result: String? = null,
    /** What the parent's agent gets (or got), as the user left it. */
    val text: String,
)

/**
 * Port of src/shared/system-markers.ts: how a stored system row shows. Both
 * suites run tests/fixtures/system-marker-cases.json.
 */
object SystemMarkers {
    const val PREFIX = "[[sb:"
    /** A stored system row in the feed: a `FeedItem.RawNotice` of this type, from history or a live event. */
    const val ROW_EVENT_TYPE = "history.system"
    const val UNKNOWN_TITLE = "Switchboard notice"
    private const val UNDELIVERED_PREFIX = "[[sb:peer-undelivered]]"
    private const val APPROVAL_RESULT_PREFIX = "[[sb:approval-result]]"
    internal const val HANDOFF_PREFIX = "[[sb:context-handoff]]"
    private const val MERGE_BACK_PREFIX = "[[sb:merge-back]]"
    private const val HUB_UPDATE_PREFIX = "[[sb:hub-update]]"

    /** Port of `WAKE_KIND_LABELS` in src/shared/hub.ts. */
    private val WAKE_KIND_LABELS = mapOf(
        "report" to "Reported",
        "question" to "Asked a question",
        "blocked" to "Blocked",
        "failed" to "Failed",
        "stopped" to "Stopped",
        "limited" to "Limited",
        "resumed" to "Resumed",
        "restart" to "Restarted",
    )

    private val REASONS = setOf("link-budget", "link-expired", "link-removed")
    private val OUTCOME_LABELS = mapOf(
        "done" to "Done",
        "failed" to "Failed",
        "declined" to "Declined",
        "dismissed" to "Dismissed",
        "withdrawn" to "Withdrawn by the agent",
        "stopped" to "Closed with the session",
        "expired" to "Closed after 7 days without an answer",
    )
    /** Only a held result is worth a word: the agent is told at once otherwise. */
    private val DELIVERY_LABELS = mapOf(
        "none" to "",
        "turn" to "",
        "queue" to "",
        "hold" to "The agent hears about it when the chat runs again",
    )

    // No prefix may be a prefix of another; the two peer ones differ before "]]".
    private val ROTATION_PREFIXES = listOf(
        "[[sb:instance-rotated]]" to "instance",
        "[[sb:agent-switched]]" to "agent",
        HANDOFF_PREFIX to "handoff",
        "[[sb:peer-sent]]" to "peer",
        "[[sb:peer-sent-agent]]" to "peer-agent",
    )

    fun view(content: String): SystemRowView {
        undelivered(content)?.let { return SystemRowView.Undelivered(it) }
        UsageLimitRows.parse(content)?.let { return SystemRowView.UsageLimit(it) }
        approvalResult(content)?.let { return it }
        mergeBack(content)?.let { return it }
        hubUpdate(content)?.let { return it }
        // A folded switch row (display only, see SwitchRows): its text as it is.
        if (content.startsWith(SwitchRows.PREFIX)) {
            return SystemRowView.Notice(content.removePrefix(SwitchRows.PREFIX).trim(), "")
        }
        rotation(content)?.let { return SystemRowView.Notice(it, "") }
        if (content.startsWith(HANDOFF_PREFIX)) {
            return SystemRowView.Notice("Context handoff", content.removePrefix(HANDOFF_PREFIX).trim())
        }
        // A newer marker, or a known one whose payload did not parse: never its JSON.
        if (content.startsWith(PREFIX)) return SystemRowView.Notice(UNKNOWN_TITLE, "")
        if (content.startsWith("error:", ignoreCase = true)) return SystemRowView.Error(content)
        return SystemRowView.Notice(UNKNOWN_TITLE, content)
    }

    fun reasonText(row: PeerUndelivered): String =
        if (row.held) {
            "The link's time ran out. Switchboard delivers it when the link is renewed or ${row.toLabel} next starts."
        } else {
            reasonText(row.reason)
        }

    fun reasonText(reason: String): String = when (reason) {
        "link-expired" -> "The link's time ran out."
        "link-removed" -> "The link was removed before it was sent."
        else -> "The link's message budget was spent."
    }

    fun undeliveredHeading(row: PeerUndelivered): String = when {
        row.held && row.sent -> "Delivered to ${row.toLabel} after the link ran out"
        row.held -> "Held for ${row.toLabel} until the link is renewed"
        row.sent -> "Sent by you to ${row.toLabel} after the link ran out"
        else -> "Not delivered to ${row.toLabel}"
    }

    /** The stored row for a live `peer.undelivered` event, so it renders like the history row. */
    fun undeliveredMarker(row: PeerUndelivered): String = "$UNDELIVERED_PREFIX " + JsonCodec.encode(
        JsonObject(
            linkedMapOf(
                "to" to JsonString(row.to),
                "toLabel" to JsonString(row.toLabel),
                "reason" to JsonString(row.reason),
                "text" to JsonString(row.text),
                "sent" to JsonBoolean(row.sent),
            ).apply { if (row.held) put("held", JsonBoolean(true)) },
        ),
    )

    fun undelivered(content: String): PeerUndelivered? {
        val raw = payload(content, UNDELIVERED_PREFIX) ?: return null
        val to = raw.str("to") ?: return null
        val toLabel = raw.str("toLabel") ?: return null
        val text = raw.str("text") ?: return null
        val reason = raw.str("reason")?.takeIf { it in REASONS } ?: return null
        return PeerUndelivered(
            to,
            toLabel,
            reason,
            text,
            sent = (raw.values["sent"] as? JsonBoolean)?.value == true,
            held = (raw.values["held"] as? JsonBoolean)?.value == true,
        )
    }

    private fun approvalResult(content: String): SystemRowView.Notice? {
        val raw = payload(content, APPROVAL_RESULT_PREFIX) ?: return null
        val requestId = raw.str("requestId") ?: return null
        val title = raw.str("title") ?: return null
        val text = raw.str("text") ?: return null
        val outcomeKey = raw.str("outcome") ?: return null
        val outcome = OUTCOME_LABELS[outcomeKey] ?: return null
        val delivery = DELIVERY_LABELS[raw.str("delivery")] ?: return null
        // A secret card's row is its one line, as on the desktop.
        if (SecretRequestCards.isSecretCard(requestId)) {
            return SystemRowView.Notice(SecretRequestCards.resultLine(title, outcomeKey), "")
        }
        // The user's summary, never the text the agent was told (ids, instructions).
        val line = ResultCopy.approvalResultLine(title, outcomeKey, text, links(raw))
        return SystemRowView.Notice(listOf(title, outcome, delivery).filter(String::isNotEmpty).joinToString(" · "), line.text)
    }

    /** The chats a result row names (the children a batch started); null when it names none. */
    private fun links(raw: JsonObject): List<ResultLink>? {
        val list = raw.values["links"] as? JsonArray ?: return null
        val links = list.values.mapNotNull { value ->
            val o = value as? JsonObject ?: return@mapNotNull null
            val label = o.str("label") ?: return@mapNotNull null
            val targetId = o.str("targetId") ?: return@mapNotNull null
            if (o.str("kind") != "chat") return@mapNotNull null
            ResultLink(label = label, targetId = targetId)
        }
        return links.takeIf { it.isNotEmpty() }
    }

    /**
     * A stored row the feed leaves out: the row an older build wrote after
     * child chats started without a card, which the `start_children` tool row
     * already says. Port of `isAutoHubStartRow`.
     */
    fun hidesRow(content: String): Boolean {
        val raw = payload(content, APPROVAL_RESULT_PREFIX) ?: return false
        val requestId = raw.str("requestId") ?: return false
        val title = raw.str("title") ?: return false
        return ResultCopy.isAutoHubStartRow(title, requestId)
    }

    /**
     * A row the backend stored for `[[sb:merge-back]]`, with the same
     * validation as `parseMergeBackMarker` in src/shared/merge-back.ts.
     */
    fun mergeBackRow(content: String): MergeBackRow? {
        val raw = payload(content, MERGE_BACK_PREFIX) ?: return null
        val id = raw.str("id") ?: return null
        val fork = raw.str("fork") ?: return null
        val text = raw.str("text") ?: return null
        val forkTitle = raw.str("forkTitle") ?: return null
        val state = raw.str("state")?.takeIf { it == "pending" || it == "delivered" } ?: return null
        val turns = raw.count("turns") ?: return null
        val omitted = raw.count("omittedTurns") ?: return null
        val moreFiles = raw.count("moreFiles") ?: return null
        val filesRaw = raw.values["files"] as? JsonArray ?: return null
        val files = filesRaw.values.map { (it as? JsonString)?.value ?: return null }
        return MergeBackRow(
            id = id,
            fork = fork,
            forkTitle = forkTitle,
            state = state,
            turns = turns,
            omittedTurns = omitted,
            files = files,
            moreFiles = moreFiles,
            location = raw.str("location"),
            result = raw.str("result"),
            text = text,
        )
    }

    /** The card's heading, on every surface. Port of `mergeBackRowTitle`. */
    fun title(row: MergeBackRow): String = if (row.state == "pending") {
        "From fork \"${row.forkTitle}\" (not sent yet)"
    } else {
        "From fork \"${row.forkTitle}\" · Sent with your message"
    }

    /** The card's bullet lines, on every surface. Port of `mergeBackRowDetails`. */
    fun details(row: MergeBackRow): List<String> {
        val lines = mutableListOf(
            "${row.turns} turn${if (row.turns == 1L) "" else "s"} since the fork point or the last send" +
                if (row.omittedTurns > 0) " (${row.omittedTurns} left out to fit)" else "",
        )
        if (row.files.isNotEmpty()) {
            lines += "Changed: ${row.files.joinToString(", ")}" +
                (if (row.moreFiles > 0) ", and ${row.moreFiles} more" else "") +
                (if (row.location != null) " (in ${row.location})" else "")
        } else if (row.location != null) {
            lines += "In ${row.location}"
        }
        if (row.result != null) lines += "Result: ${row.result}"
        return lines
    }

    /** A fork's merge-back card in its parent, read-only: heading and bullets (shared/merge-back.ts). */
    private fun mergeBack(content: String): SystemRowView.Notice? {
        val row = mergeBackRow(content) ?: return null
        return SystemRowView.Notice(title(row), details(row).joinToString("\n"))
    }

    /**
     * Child updates delivered to a parent (`[[sb:hub-update]]`): the desktop's
     * heading and one line per child, never the transcript paths the agent's
     * own turn carries. Port of `hubUpdateRowTitle` and `hubUpdateRowLines`.
     */
    private fun hubUpdate(content: String): SystemRowView.Notice? {
        val raw = payload(content, HUB_UPDATE_PREFIX) ?: return null
        val entries = raw.values["entries"] as? JsonArray ?: return null
        val lines = entries.values.map { entry ->
            val e = entry as? JsonObject ?: return null
            val title = e.str("title") ?: return null
            val summary = e.str("summary") ?: return null
            val label = WAKE_KIND_LABELS[e.str("kind")] ?: return null
            if (e.str("childId") == null) return null
            "$title · $label: $summary"
        }
        val heading = if (lines.size == 1) {
            "Update from a child chat"
        } else {
            "Updates from child chats (${lines.size})"
        }
        return SystemRowView.Notice(heading, lines.joinToString("\n"))
    }

    /** A rotation-style marker as (kind, from, to), as `parseRotationMarker` reads it. */
    internal fun rotationParts(content: String): Triple<String, String, String>? {
        val (prefix, kind) = ROTATION_PREFIXES.firstOrNull { content.startsWith(it.first) } ?: return null
        val rest = content.removePrefix(prefix).trim()
        // Tolerate '->' for hand-edited rows, like the desktop.
        val arrow = if ("→" in rest) "→" else if ("->" in rest) "->" else return null
        val parts = rest.split(arrow).map(String::trim)
        val from = parts[0]
        val to = parts[1]
        if (from.isEmpty() || to.isEmpty()) return null
        return Triple(kind, from, to)
    }

    private fun rotation(content: String): String? {
        val (kind, from, to) = rotationParts(content) ?: return null
        return when (kind) {
            "agent" -> "Switched agent: $from → $to"
            "handoff" -> "Context handoff: $from → $to"
            "peer" -> "Sent to $to"
            "peer-agent" -> "The agent messaged $to"
            else -> "Switched profile: $from → $to"
        }
    }

    private fun payload(content: String, prefix: String): JsonObject? {
        if (!content.startsWith(prefix)) return null
        // A hand-edited or truncated row falls through to the neutral notice.
        return runCatching { JsonCodec.parse(content.removePrefix(prefix).trim()) as? JsonObject }.getOrNull()
    }

    private fun JsonObject.str(key: String): String? = (values[key] as? JsonString)?.value

    /** A non-negative whole number, as the TypeScript parser accepts it. */
    private fun JsonObject.count(key: String): Long? =
        (values[key] as? JsonNumber)?.source?.toLongOrNull()?.takeIf { it >= 0 }
}
