package app.switchboard.mobile.domain.usage

import java.text.DateFormat
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale
import java.util.TimeZone
import kotlin.math.floor

/**
 * The usage math every surface shares, ported from `src/shared/usage-left.ts`;
 * keep the rules and text in sync.
 *
 * - One polarity: a limit reads as `% left`, and its bar fills to `% left`.
 * - One severity scale: 20% left or less warns, 10% left or less is an error.
 * - One reset formatter: `in 2h 14m` under a day, then the day (`Tue 15 Dec`).
 */
enum class LeftTone { Neutral, Warning, Error }

/** At or below this much left, a limit warns. */
const val USAGE_WARN_LEFT = 20

/** At or below this much left, a limit is an error. */
const val USAGE_ERROR_LEFT = 10

private const val MINUTE_MS = 60_000L

object UsageMath {
    /** 100 minus the used percent, clamped to 0..100 and rounded; null when the used percent is unknown. */
    fun leftPercent(usedPercent: Double?): Int? {
        if (usedPercent == null || !usedPercent.isFinite()) return null
        return jsRound((100 - usedPercent).coerceIn(0.0, 100.0))
    }

    /** The number beside a limit, the same in chat Details and Usage (`limitValueText` in `usage-view.ts`). */
    fun leftText(left: Int): String = "$left% left"

    /** Error at 10 % left or less, warning at 20 % or less. */
    fun leftTone(left: Int?): LeftTone = when {
        left == null -> LeftTone.Neutral
        left <= USAGE_ERROR_LEFT -> LeftTone.Error
        left <= USAGE_WARN_LEFT -> LeftTone.Warning
        else -> LeftTone.Neutral
    }

    /** The same scale read from a used percent, for meters that show use (the context meter). */
    fun toneForUsed(usedPercent: Double?): LeftTone = leftTone(leftPercent(usedPercent))

    /**
     * The pace tick: the share of the window's time still left, 0..100. Null
     * when the reset or the window length is unknown.
     */
    fun paceLeftPercent(resetsAtMs: Long?, windowMinutes: Long?, nowMs: Long): Int? {
        if (resetsAtMs == null) return null
        if (windowMinutes == null || windowMinutes <= 0) return null
        val share = (resetsAtMs - nowMs).toDouble() / (windowMinutes * MINUTE_MS).toDouble() * 100
        return jsRound(share.coerceIn(0.0, 100.0))
    }

    /**
     * When a limit resets: `in 47m`, `in 2h 14m` under a day, then the day
     * (`Tue 15 Dec`, in the locale's order). `now` once passed; null when unknown.
     * Uses java.text rather than java.time: the app still runs on API 24.
     */
    fun formatReset(
        resetsAtMs: Long?,
        nowMs: Long,
        locale: Locale = Locale.getDefault(),
        zone: TimeZone = TimeZone.getDefault(),
    ): String? {
        if (resetsAtMs == null) return null
        val deltaMs = resetsAtMs - nowMs
        if (deltaMs <= 0) return "now"
        val totalMinutes = maxOf(1L, deltaMs / MINUTE_MS)
        if (totalMinutes < 60) return "in ${totalMinutes}m"
        val hours = totalMinutes / 60
        if (hours < 24) {
            val minutes = totalMinutes % 60
            return if (minutes > 0) "in ${hours}h ${minutes}m" else "in ${hours}h"
        }
        val format = SimpleDateFormat(dayPattern(locale), locale)
        format.timeZone = zone
        return format.format(Date(resetsAtMs)).replace(",", "").replace(Regex("\\s+"), " ").trim()
    }

    /**
     * The reset as a day and a time, `Thu 17 Dec, 14:14` in en-GB: the day as
     * [formatReset] writes it, then the locale's short time. Port of
     * `formatResetExact` in src/shared/usage-left.ts.
     */
    fun formatResetExact(
        resetsAtMs: Long,
        locale: Locale = Locale.getDefault(),
        zone: TimeZone = TimeZone.getDefault(),
    ): String {
        val day = SimpleDateFormat(dayPattern(locale), locale)
        day.timeZone = zone
        val time = DateFormat.getTimeInstance(DateFormat.SHORT, locale)
        time.timeZone = zone
        val date = Date(resetsAtMs)
        val dayText = day.format(date).replace(",", "").replace(Regex("\\s+"), " ").trim()
        return "$dayText, ${time.format(date)}"
    }

    /** `resets in 47m`, `resets Tue 15 Dec`, or `not started` for a window with no reset yet. */
    fun resetLabel(
        resetsAtMs: Long?,
        nowMs: Long,
        locale: Locale = Locale.getDefault(),
        zone: TimeZone = TimeZone.getDefault(),
    ): String = formatReset(resetsAtMs, nowMs, locale, zone)?.let { "resets $it" } ?: "not started"

    /** `just now`, `2 min ago`, `3 h ago`, `1 d ago`: the age of a usage snapshot. */
    fun formatUpdatedAgo(fetchedAtMs: Long?, nowMs: Long): String {
        if (fetchedAtMs == null) return "never"
        val minutes = floor((nowMs - fetchedAtMs).toDouble() / MINUTE_MS).toLong()
        if (minutes < 1) return "just now"
        if (minutes < 60) return "$minutes min ago"
        val hours = minutes / 60
        if (hours < 24) return "$hours h ago"
        return "${hours / 24} d ago"
    }

    /** `Math.round`: halves go up, where Kotlin's `roundToInt` goes to even. */
    fun jsRound(value: Double): Int = floor(value + 0.5).toInt()

    /**
     * The weekday, day and short month in the locale's order: its medium date
     * pattern with the year taken out and the weekday in front.
     */
    private fun dayPattern(locale: Locale): String {
        val medium = (DateFormat.getDateInstance(DateFormat.MEDIUM, locale) as? SimpleDateFormat)?.toPattern()
            ?: return "EEE d MMM"
        val withoutYear = medium
            .replace(Regex("[\\s,./-]*y+[.]?"), "")
            .replace(Regex("^[\\s,./-]+"), "")
            .trim()
        if (!withoutYear.contains('d') || !withoutYear.contains('M')) return "EEE d MMM"
        val monthShort = withoutYear.replace(Regex("M+"), "MMM")
        return "EEE $monthShort"
    }
}
