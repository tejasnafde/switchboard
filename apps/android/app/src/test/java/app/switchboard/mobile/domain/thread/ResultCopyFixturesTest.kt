package app.switchboard.mobile.domain.thread

import app.switchboard.mobile.protocol.JsonArray
import app.switchboard.mobile.protocol.JsonBoolean
import app.switchboard.mobile.protocol.JsonCodec
import app.switchboard.mobile.protocol.JsonNull
import app.switchboard.mobile.protocol.JsonObject
import app.switchboard.mobile.protocol.JsonString
import app.switchboard.mobile.protocol.JsonValue
import java.nio.file.Files
import java.nio.file.Path
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

/** Runs tests/fixtures/result-copy-cases.json, the vectors tests/unit/result-copy.test.ts checks. */
class ResultCopyFixturesTest {
    private val fixture = loadFixture() as JsonObject

    @Test
    fun userCopyMatchesTheSharedRule() {
        val cases = cases("userCopy")
        assertTrue(cases.isNotEmpty())
        cases.forEach { case ->
            val once = ResultCopy.userCopy(case.str("input"))
            assertEquals(case.str("id"), case.str("expected"), once)
            assertEquals("${case.str("id")} twice", once, ResultCopy.userCopy(once))
        }
    }

    @Test
    fun hubToolResultLineMatchesTheSharedRule() {
        val cases = cases("hubToolResultLine")
        assertTrue(cases.isNotEmpty())
        cases.forEach { case ->
            val actual = ResultCopy.hubToolResultLine(
                case.str("toolName"),
                case.str("output"),
                (case.values.getValue("isError") as JsonBoolean).value,
            )
            assertEquals(case.str("id"), expectedLine(case.values.getValue("expected")), actual)
        }
    }

    @Test
    fun onlyACardlessBatchRowIsHidden() {
        assertTrue(ResultCopy.isAutoHubStartRow(ResultCopy.HUB_START_RESULT_TITLE, "hb_1"))
        assertFalse(ResultCopy.isAutoHubStartRow(ResultCopy.HUB_START_RESULT_TITLE, "sbmcp_1"))
        assertFalse(ResultCopy.isAutoHubStartRow("Settle child chats", "hb_1"))
    }

    private fun expectedLine(value: JsonValue): ResultLine? {
        if (value == JsonNull) return null
        val o = value as JsonObject
        val links = (o.values.getValue("links") as JsonArray).values.map {
            val link = it as JsonObject
            ResultLink(label = link.str("label"), targetId = link.str("targetId"), kind = link.str("kind"))
        }
        return ResultLine(o.str("text"), links, (o.values.getValue("failed") as JsonBoolean).value)
    }

    private fun cases(key: String) = (fixture.values.getValue(key) as JsonArray).values.map { it as JsonObject }

    private fun JsonObject.str(key: String) = (values.getValue(key) as JsonString).value

    private fun loadFixture() = JsonCodec.parse(
        String(
            Files.readAllBytes(
                generateSequence(Path.of("").toAbsolutePath()) { it.parent }
                    .map { it.resolve("tests/fixtures/result-copy-cases.json") }
                    .firstOrNull(Files::exists)
                    ?: error("Missing tests/fixtures/result-copy-cases.json"),
            ),
            Charsets.UTF_8,
        ),
    )
}
