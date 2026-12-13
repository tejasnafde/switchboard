package app.switchboard.mobile.domain.thread

import app.switchboard.mobile.domain.usage.UsageMath
import app.switchboard.mobile.protocol.JsonCodec
import app.switchboard.mobile.protocol.JsonNumber
import app.switchboard.mobile.protocol.JsonObject
import app.switchboard.mobile.protocol.JsonString
import java.util.Locale
import java.util.TimeZone

/** A turn that ended on a usage limit with a known reset (`[[sb:usage-limit]]`). */
data class UsageLimitRow(
    /** The agent's display name, e.g. "Antigravity". */
    val agent: String,
    /** Epoch ms. */
    val resetAt: Long,
    /** The agent's own error text, shown only in the row's details. */
    val message: String,
)

/**
 * Port of src/shared/usage-limit-row.ts: the short line that replaces the
 * agent's raw limit text. Both suites run tests/fixtures/usage-limit-row-cases.json.
 */
object UsageLimitRows {
    const val PREFIX = "[[sb:usage-limit]]"

    /** The hint under the row when the composer can switch to another agent or account. */
    const val SWITCH_HINT = "Switch agent to keep going."

    private const val DAY_MS = 24L * 60 * 60_000

    fun parse(content: String): UsageLimitRow? {
        if (!content.startsWith(PREFIX)) return null
        // A truncated or hand-edited row falls through to the unknown-marker notice.
        val raw = runCatching { JsonCodec.parse(content.removePrefix(PREFIX).trim()) as? JsonObject }.getOrNull()
            ?: return null
        val agent = (raw.values["agent"] as? JsonString)?.value ?: return null
        val message = (raw.values["message"] as? JsonString)?.value ?: return null
        val resetAt = resetAt(raw) ?: return null
        return UsageLimitRow(agent, resetAt, message)
    }

    /** The `usageLimitRow` field of a live `error` event, with that event's `message`; null when absent or invalid. */
    fun fromErrorEvent(raw: JsonObject, message: String): UsageLimitRow? {
        val field = raw.values["usageLimitRow"] as? JsonObject ?: return null
        val agent = (field.values["agent"] as? JsonString)?.value ?: return null
        val resetAt = resetAt(field) ?: return null
        return UsageLimitRow(agent, resetAt, message)
    }

    /** The stored row for a live event, so it renders like the history row. */
    fun marker(row: UsageLimitRow): String = "$PREFIX " + JsonCodec.encode(
        JsonObject(
            linkedMapOf(
                "agent" to JsonString(row.agent),
                "resetAt" to JsonNumber(row.resetAt.toString()),
                "message" to JsonString(row.message),
            ),
        ),
    )

    /**
     * `Antigravity usage limit reached. Resets in 3h 12m.` under a day,
     * `... Resets Thu 17 Dec, 14:14 (in 4 days).` beyond, and
     * `... Reset Thu 17 Dec, 14:14.` once the time has passed.
     */
    fun text(
        row: UsageLimitRow,
        nowMs: Long,
        locale: Locale = Locale.getDefault(),
        zone: TimeZone = TimeZone.getDefault(),
    ): String {
        val head = "${row.agent} usage limit reached."
        val deltaMs = row.resetAt - nowMs
        if (deltaMs <= 0) return "$head Reset ${UsageMath.formatResetExact(row.resetAt, locale, zone)}."
        if (deltaMs < DAY_MS) return "$head Resets ${UsageMath.formatReset(row.resetAt, nowMs, locale, zone)}."
        val days = UsageMath.jsRound(deltaMs.toDouble() / DAY_MS)
        val exact = UsageMath.formatResetExact(row.resetAt, locale, zone)
        return "$head Resets $exact (in $days ${if (days == 1) "day" else "days"})."
    }

    /**
     * Whether the hint shows: the thread's profile picker offers an account
     * other than the one in use. With none selected, one option is the current one.
     */
    fun offersSwitch(optionIds: List<String>, selectedId: String?): Boolean {
        val distinct = optionIds.distinct()
        return if (selectedId == null) distinct.size > 1 else distinct.any { it != selectedId }
    }

    private fun resetAt(raw: JsonObject): Long? {
        val source = (raw.values["resetAt"] as? JsonNumber)?.source ?: return null
        val value = source.toDoubleOrNull()?.takeIf { it.isFinite() } ?: return null
        return source.toLongOrNull() ?: value.toLong()
    }
}
