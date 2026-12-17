package app.switchboard.mobile.domain.thread

import app.switchboard.mobile.domain.remote.RemoteDecoders
import app.switchboard.mobile.protocol.JsonArray
import app.switchboard.mobile.protocol.JsonBoolean
import app.switchboard.mobile.protocol.JsonCodec
import app.switchboard.mobile.protocol.JsonObject
import app.switchboard.mobile.protocol.JsonValue
import app.switchboard.mobile.protocol.longOrNull
import app.switchboard.mobile.protocol.stringOrNull
import java.nio.file.Files
import java.nio.file.Path
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/** Runs tests/fixtures/compaction-offer-cases.json, the cases tests/unit/compaction-offer.test.ts checks. */
class CompactionOfferPolicyTest {
    private val now = 1_800_000_000_000L

    @Test
    fun everyFixtureCaseMatchesTheSharedRule() {
        val cases = (loadFixture() as JsonArray).values.map { it as JsonObject }
        assertTrue(cases.isNotEmpty())
        cases.forEach { case ->
            val input = case.values.getValue("input") as JsonObject
            val policy = (case.values["policy"] as? JsonObject)?.let {
                CompactionOfferPolicy.Policy(it.stringOrNull("mode")!!, it.longOrNull("cacheTtlMs")!!)
            }
            val actual = CompactionOfferPolicy.shouldOffer(
                CompactionOfferPolicy.Input(
                    provider = input.stringOrNull("provider"),
                    usedTokens = input.longOrNull("usedTokens"),
                    lastMessageAtMs = input.longOrNull("idleMs")?.let { now - it },
                    busy = (input.values.getValue("busy") as JsonBoolean).value,
                    nowMs = now,
                    policy = policy,
                ),
            )
            assertEquals(case.stringOrNull("id"), (case.values.getValue("expected") as JsonBoolean).value, actual)
        }
    }

    @Test
    fun decodesTheBackendPolicy() {
        assertEquals(
            CompactionOfferPolicy.Policy("never", 300_000),
            RemoteDecoders.compactionPolicy(JsonCodec.parse("""{"mode":"never","cacheTtlMs":300000}""")),
        )
        assertNull(RemoteDecoders.compactionPolicy(JsonCodec.parse("null")))
    }

    private fun loadFixture(): JsonValue = JsonCodec.parse(
        String(
            Files.readAllBytes(
                generateSequence(Path.of("").toAbsolutePath()) { it.parent }
                    .map { it.resolve("tests/fixtures/compaction-offer-cases.json") }
                    .firstOrNull(Files::exists)
                    ?: error("Missing tests/fixtures/compaction-offer-cases.json"),
            ),
            Charsets.UTF_8,
        ),
    )
}
