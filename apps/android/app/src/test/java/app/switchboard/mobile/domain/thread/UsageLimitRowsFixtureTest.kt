package app.switchboard.mobile.domain.thread

import app.switchboard.mobile.protocol.JsonArray
import app.switchboard.mobile.protocol.JsonCodec
import app.switchboard.mobile.protocol.JsonNumber
import app.switchboard.mobile.protocol.JsonObject
import app.switchboard.mobile.protocol.JsonString
import java.nio.file.Files
import java.nio.file.Path
import java.util.Locale
import java.util.TimeZone
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/** Runs tests/fixtures/usage-limit-row-cases.json, the vectors tests/unit/usage-limit-row.test.ts checks. */
class UsageLimitRowsFixtureTest {
    @Test
    fun everyFixtureCaseMatchesTheSharedText() {
        val fixture = loadFixture() as JsonObject
        assertEquals("en-GB", fixture.str("locale"))
        assertEquals("UTC", fixture.str("timeZone"))
        val cases = (fixture.values.getValue("cases") as JsonArray).values.map { it as JsonObject }
        val withReset = cases.filter { it.values["resetAt"] is JsonNumber }
        assertTrue(withReset.isNotEmpty())
        withReset.forEach { case ->
            val row = UsageLimitRow(case.str("agent"), case.long("resetAt"), case.str("message"))
            assertEquals(
                case.str("id"),
                case.str("text"),
                UsageLimitRows.text(row, case.long("renderAtMs"), Locale.UK, TimeZone.getTimeZone("UTC")),
            )
        }
    }

    @Test
    fun aMarkerReadsBackAndABadOneIsNull() {
        val row = UsageLimitRow("Antigravity", 1797516860000, "Resets in \"103h\".\nBye")
        assertEquals(row, UsageLimitRows.parse(UsageLimitRows.marker(row)))
        assertNull(UsageLimitRows.parse("[[sb:usage-limit]] {\"agent\":\"Antigravity\",\"message\":\"x\"}"))
        assertNull(UsageLimitRows.parse("[[sb:usage-limit]] {\"agent\":\"Antigravity\",\"resetAt\":\"1\",\"message\":\"x\"}"))
        assertNull(UsageLimitRows.parse("[[sb:usage-limit]] {"))
    }

    @Test
    fun theHintNeedsAnotherAccount() {
        assertFalse(UsageLimitRows.offersSwitch(emptyList(), null))
        assertFalse(UsageLimitRows.offersSwitch(listOf("a"), null))
        assertFalse(UsageLimitRows.offersSwitch(listOf("a"), "a"))
        assertTrue(UsageLimitRows.offersSwitch(listOf("a", "b"), "a"))
        assertTrue(UsageLimitRows.offersSwitch(listOf("a", "b"), null))
    }

    private fun JsonObject.str(key: String) = (values.getValue(key) as JsonString).value
    private fun JsonObject.long(key: String) = (values.getValue(key) as JsonNumber).source.toLong()

    private fun loadFixture() = JsonCodec.parse(
        String(
            Files.readAllBytes(
                generateSequence(Path.of("").toAbsolutePath()) { it.parent }
                    .map { it.resolve("tests/fixtures/usage-limit-row-cases.json") }
                    .firstOrNull(Files::exists)
                    ?: error("Missing tests/fixtures/usage-limit-row-cases.json"),
            ),
            Charsets.UTF_8,
        ),
    )
}
