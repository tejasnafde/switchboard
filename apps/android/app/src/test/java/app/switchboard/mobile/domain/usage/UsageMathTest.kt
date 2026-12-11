package app.switchboard.mobile.domain.usage

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test
import java.util.Locale
import java.util.TimeZone

/** Mirrors tests/unit/usage-math.test.ts. */
class UsageMathTest {
    @Test
    fun `turns used into left, rounded and clamped`() {
        assertEquals(62, UsageMath.leftPercent(38.0))
        assertEquals(0, UsageMath.leftPercent(120.0))
        assertEquals(100, UsageMath.leftPercent(-5.0))
        assertNull(UsageMath.leftPercent(null))
        assertNull(UsageMath.leftPercent(Double.NaN))
        // Math.round: halves go up.
        assertEquals(59, UsageMath.leftPercent(41.5))
        assertEquals(58, UsageMath.leftPercent(42.4))
    }

    @Test
    fun `warns at 20 left or less and errors at 10 left or less`() {
        assertEquals(LeftTone.Neutral, UsageMath.leftTone(21))
        assertEquals(LeftTone.Warning, UsageMath.leftTone(20))
        assertEquals(LeftTone.Warning, UsageMath.leftTone(11))
        assertEquals(LeftTone.Error, UsageMath.leftTone(10))
        assertEquals(LeftTone.Neutral, UsageMath.leftTone(null))
    }

    @Test
    fun `reads the same from a used percent`() {
        assertEquals(LeftTone.Neutral, UsageMath.toneForUsed(79.0))
        assertEquals(LeftTone.Warning, UsageMath.toneForUsed(82.0))
        assertEquals(LeftTone.Error, UsageMath.toneForUsed(94.0))
    }

    @Test
    fun `the pace tick is the share of the window time still left`() {
        // A 5-hour window that resets in 2h 15m has 45% of its time left.
        assertEquals(45, UsageMath.paceLeftPercent(NOW + 135 * MIN, 300, NOW))
    }

    @Test
    fun `the pace tick is null when the reset or the window length is unknown`() {
        assertNull(UsageMath.paceLeftPercent(null, 300, NOW))
        assertNull(UsageMath.paceLeftPercent(NOW + MIN, null, NOW))
    }

    @Test
    fun `the pace tick clamps a stale or odd reset into the bar`() {
        assertEquals(0, UsageMath.paceLeftPercent(NOW - MIN, 300, NOW))
        assertEquals(100, UsageMath.paceLeftPercent(NOW + 400 * MIN, 300, NOW))
    }

    @Test
    fun `counts down under a day`() {
        assertEquals("in 47m", UsageMath.formatReset(NOW + 47 * MIN, NOW))
        assertEquals("in 2h 14m", UsageMath.formatReset(NOW + 134 * MIN, NOW))
        assertEquals("in 2h", UsageMath.formatReset(NOW + 120 * MIN, NOW))
        assertEquals("in 1m", UsageMath.formatReset(NOW + 20_000, NOW))
    }

    @Test
    fun `names the day from a day on, in the given locale`() {
        val tue = 1_797_325_200_000L // 2026-12-15T09:00Z
        assertEquals("Tue 15 Dec", UsageMath.formatReset(tue, NOW, Locale.UK, UTC))
    }

    @Test
    fun `says now for a passed reset and null for none`() {
        assertEquals("now", UsageMath.formatReset(NOW - MIN, NOW))
        assertNull(UsageMath.formatReset(null, NOW))
    }

    @Test
    fun `reads as a phrase with resets`() {
        assertEquals("resets in 47m", UsageMath.resetLabel(NOW + 47 * MIN, NOW))
        assertEquals("resets now", UsageMath.resetLabel(NOW - MIN, NOW))
        assertEquals("not started", UsageMath.resetLabel(null, NOW))
    }

    @Test
    fun `reads the snapshot age`() {
        assertEquals("just now", UsageMath.formatUpdatedAgo(NOW - 10_000, NOW))
        assertEquals("2 min ago", UsageMath.formatUpdatedAgo(NOW - 2 * MIN, NOW))
        assertEquals("3 h ago", UsageMath.formatUpdatedAgo(NOW - 3 * 60 * MIN, NOW))
        assertEquals("1 d ago", UsageMath.formatUpdatedAgo(NOW - 25 * 60 * MIN, NOW))
        assertEquals("never", UsageMath.formatUpdatedAgo(null, NOW))
    }

    private companion object {
        const val MIN = 60_000L

        /** 2026-12-11T16:26Z. */
        const val NOW = 1_797_006_360_000L
        val UTC: TimeZone = TimeZone.getTimeZone("UTC")
    }
}
