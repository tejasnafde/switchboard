package app.switchboard.mobile.ui.components

import java.text.DateFormat
import java.util.Date

/**
 * How long ago, short enough for the end of a chat row: "now", "5m", "3h",
 * "2d", then a short date. Takes seconds or milliseconds, as the backend sends
 * both. Every phone chat list reads the same words.
 */
fun relativeTime(at: Long, now: Long = System.currentTimeMillis()): String {
    if (at <= 0) return ""
    val atMs = if (at < 10_000_000_000L) at * 1_000 else at
    val elapsed = (now - atMs).coerceAtLeast(0)
    return when {
        elapsed < 60_000 -> "now"
        elapsed < 3_600_000 -> "${elapsed / 60_000}m"
        elapsed < 86_400_000 -> "${elapsed / 3_600_000}h"
        elapsed < 604_800_000 -> "${elapsed / 86_400_000}d"
        else -> DateFormat.getDateInstance(DateFormat.SHORT).format(Date(atMs))
    }
}
