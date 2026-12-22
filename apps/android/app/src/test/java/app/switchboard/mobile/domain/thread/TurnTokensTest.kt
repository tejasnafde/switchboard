package app.switchboard.mobile.domain.thread

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

class TurnTokensTest {
    @Test
    fun `counts read as plain under a thousand then k and M with one decimal`() {
        assertEquals("0", TurnTokens.format(0))
        assertEquals("999", TurnTokens.format(999))
        assertEquals("1.0k", TurnTokens.format(1_000))
        assertEquals("12.3k", TurnTokens.format(12_345))
        assertEquals("1.0M", TurnTokens.format(1_000_000))
        assertEquals("2.5M", TurnTokens.format(2_500_000))
    }

    @Test
    fun `the label needs both counts`() {
        assertEquals("12.3k in · 1.2k out", TurnTokens.label(12_345, 1_200))
        assertEquals("12.3k input tokens, 1.2k output tokens", TurnTokens.spokenLabel(12_345, 1_200))
        assertNull(TurnTokens.label(12_345, null))
        assertNull(TurnTokens.label(null, 1_200))
        assertNull(TurnTokens.spokenLabel(null, null))
    }

    @Test
    fun `a suggestion is trimmed and must be 1 to 500 characters`() {
        assertEquals("Run the tests", PromptSuggestions.clean("  Run the tests\n"))
        assertNull(PromptSuggestions.clean(null))
        assertNull(PromptSuggestions.clean("  "))
        assertNull(PromptSuggestions.clean("x".repeat(501)))
        assertEquals("Suggested prompt: Run the tests", PromptSuggestions.contentDescription("Run the tests"))
    }
}
