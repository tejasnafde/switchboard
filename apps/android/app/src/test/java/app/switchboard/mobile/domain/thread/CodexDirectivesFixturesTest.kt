package app.switchboard.mobile.domain.thread

import app.switchboard.mobile.protocol.JsonArray
import app.switchboard.mobile.protocol.JsonCodec
import app.switchboard.mobile.protocol.JsonObject
import app.switchboard.mobile.protocol.JsonString
import java.nio.file.Files
import java.nio.file.Path
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

/** Runs the vectors tests/unit/codex-directives.test.ts checks against the TypeScript rewrite. */
class CodexDirectivesFixturesTest {
    @Test
    fun everyCaseMatchesTheKotlinRewrite() {
        val cases = (loadFixture() as JsonArray).values.map { it as JsonObject }
        assertTrue("fixture must not be empty", cases.isNotEmpty())
        cases.forEach { case ->
            val id = (case.values.getValue("id") as JsonString).value
            val text = (case.values.getValue("text") as JsonString).value
            assertTrue("$id checks nothing", "markdown" in case.values || "stripped" in case.values)
            (case.values["markdown"] as JsonString?)?.let { markdown ->
                assertEquals(id, markdown.value, CodexDirectives.toMarkdown(text))
            }
            (case.values["stripped"] as JsonString?)?.let { stripped ->
                val expected = (case.values.getValue("followUps") as JsonArray).values.map {
                    val followUp = (it as JsonObject).values
                    FollowUpSuggestion(
                        label = (followUp.getValue("label") as JsonString).value,
                        prompt = (followUp.getValue("prompt") as JsonString).value,
                    )
                }
                assertEquals(id, FollowUps(stripped.value, expected), CodexDirectives.extractFollowUps(text))
            }
        }
    }

    private fun loadFixture() = JsonCodec.parse(
        String(
            Files.readAllBytes(
                generateSequence(Path.of("").toAbsolutePath()) { it.parent }
                    .map { it.resolve("tests/fixtures/codex-directive-cases.json") }
                    .firstOrNull(Files::exists)
                    ?: error("Missing tests/fixtures/codex-directive-cases.json"),
            ),
            Charsets.UTF_8,
        ),
    )
}
