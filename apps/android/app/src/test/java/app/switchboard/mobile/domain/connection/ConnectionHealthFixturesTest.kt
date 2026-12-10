package app.switchboard.mobile.domain.connection

import app.switchboard.mobile.protocol.JsonArray
import app.switchboard.mobile.protocol.JsonBoolean
import app.switchboard.mobile.protocol.JsonCodec
import app.switchboard.mobile.protocol.JsonNumber
import app.switchboard.mobile.protocol.JsonObject
import app.switchboard.mobile.protocol.JsonString
import java.nio.file.Files
import java.nio.file.Path
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

/** Runs tests/fixtures/connection-health-cases.json, the vectors tests/unit/connection-health.test.ts checks. */
class ConnectionHealthFixturesTest {
    @Test
    fun everyFixtureCaseMatchesTheSharedRule() {
        val cases = (loadFixture() as JsonArray).values.map { it as JsonObject }
        assertTrue(cases.isNotEmpty())
        for (case in cases) {
            val id = case.str("id")
            val input = case.values.getValue("input") as JsonObject
            val expected = case.values.getValue("expected") as JsonObject
            val actual = ConnectionHealth.of(
                ConnectionHealthInput(
                    phase = input.str("phase")?.let { ConnectionPhase.valueOf(it.uppercase()) },
                    reconnecting = input.bool("reconnecting"),
                    rttMs = (input.values["rttMs"] as? JsonNumber)?.source?.toDouble(),
                    downForMs = (input.values["downForMs"] as? JsonNumber)?.source?.toLong(),
                    machineName = input.str("machineName")!!,
                    alwaysOn = (input.values["alwaysOn"] as? JsonBoolean)?.value ?: true,
                ),
            )
            assertEquals(id, expected.str("level"), actual.level.name.lowercase())
            assertEquals(id, expected.str("badge"), actual.badge)
            assertEquals(id, expected.str("detail"), actual.detail)
            assertEquals(id, expected.bool("band"), actual.band)
            assertEquals(id, expected.bool("canRetry"), actual.canRetry)
        }
    }

    private fun JsonObject.str(key: String) = (values[key] as? JsonString)?.value

    private fun JsonObject.bool(key: String) = (values.getValue(key) as JsonBoolean).value

    private fun loadFixture() = JsonCodec.parse(
        String(
            Files.readAllBytes(
                generateSequence(Path.of("").toAbsolutePath()) { it.parent }
                    .map { it.resolve("tests/fixtures/connection-health-cases.json") }
                    .firstOrNull(Files::exists)
                    ?: error("Missing tests/fixtures/connection-health-cases.json"),
            ),
            Charsets.UTF_8,
        ),
    )
}
