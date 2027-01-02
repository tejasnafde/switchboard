package app.switchboard.mobile.ui.components

import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class CanWrapTest {
    @Test
    fun `only text with a break inside takes a second line`() {
        assertFalse(canWrap("improvements"))
        assertFalse(canWrap(""))
        assertTrue(canWrap("Fix the title"))
        assertTrue(canWrap("\u4fee\u590d\u79fb\u52a8\u5e94\u7528"))
    }
}
