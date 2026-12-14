package app.switchboard.mobile.platform.analytics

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
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/** Runs tests/fixtures/analytics-cases.json, the cases tests/unit/analytics-envelope.test.ts checks. */
class AnalyticsEnvelopeFixturesTest {
    @Test
    fun everyAndroidCaseMatchesTheSharedBuilder() {
        val cases = ((load("analytics-cases.json") as JsonObject).values.getValue("envelopes") as JsonArray)
            .values.map { it as JsonObject }
            .filter { (it.obj("context").values["surface"] as? JsonString)?.value == AnalyticsEnvelope.SURFACE }
        assertTrue(cases.size >= 5)
        cases.forEach { case ->
            val id = case.str("id")
            val context = case.obj("context")
            val built = AnalyticsEnvelope.build(
                AnalyticsContext(
                    enabled = (context.values["enabled"] as JsonBoolean).value,
                    environment = context.str("environment"),
                    surface = context.str("surface"),
                    platform = (context.values["platform"] as? JsonString)?.value,
                    installId = context.str("installId"),
                ),
                case.str("event"),
                case.obj("properties").values.mapValues { (_, v) -> (v as? JsonString)?.value },
            )
            when (val expected = case.values.getValue("expected")) {
                JsonNull -> assertNull(id, built)
                else -> assertEquals(id, expected, built)
            }
        }
    }

    @Test
    fun androidListsMatchTheSchemaTheWorkerLoads() {
        val schema = load("analytics-schema.json") as JsonObject
        assertEquals(AnalyticsEnvelope.PLATFORMS, schema.obj("surfaces").strings(AnalyticsEnvelope.SURFACE))
        assertEquals(AnalyticsEnvelope.EVENTS, schema.obj("surfaceEvents").strings(AnalyticsEnvelope.SURFACE))
        val events = schema.obj("events")
        AnalyticsEnvelope.EVENTS.forEach { event ->
            val expected = events.obj(event).values.mapValues { (_, rule) ->
                when (rule) {
                    is JsonString -> AnalyticsEnvelope.PropertyRule.AppVersion
                    else -> AnalyticsEnvelope.PropertyRule.OneOf((rule as JsonArray).values.map { (it as JsonString).value })
                }
            }
            assertEquals(event, expected, AnalyticsEnvelope.PROPERTIES.getValue(event))
        }
    }

    private fun JsonObject.str(key: String) = (values.getValue(key) as JsonString).value

    private fun JsonObject.obj(key: String) = values.getValue(key) as JsonObject

    private fun JsonObject.strings(key: String) = (values.getValue(key) as JsonArray).values.map { (it as JsonString).value }

    private fun load(name: String): JsonValue = JsonCodec.parse(
        String(
            Files.readAllBytes(
                generateSequence(Path.of("").toAbsolutePath()) { it.parent }
                    .map { it.resolve("tests/fixtures/$name") }
                    .firstOrNull(Files::exists)
                    ?: error("Missing tests/fixtures/$name"),
            ),
        ),
    )
}
