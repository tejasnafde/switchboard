package app.switchboard.mobile.domain.remote

import app.switchboard.mobile.protocol.JsonArray
import app.switchboard.mobile.protocol.JsonCodec
import app.switchboard.mobile.protocol.JsonNumber
import app.switchboard.mobile.protocol.JsonObject
import app.switchboard.mobile.protocol.JsonString
import java.nio.file.Files
import java.nio.file.Path
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/** Runs the `visibility` cases of tests/fixtures/chat-move-cases.json, the vectors desktop vitest checks too. */
class ChatMoveFixturesTest {
    @Test
    fun everyVisibilityCaseMatchesTheSharedRule() {
        val fixture = loadFixture() as JsonObject
        val cases = (fixture.values.getValue("visibility") as JsonArray).values.map { it as JsonObject }
        assertTrue(cases.isNotEmpty())
        for (case in cases) {
            val name = (case.values.getValue("name") as JsonString).value
            val connected = (case.values.getValue("connected") as JsonArray).values
                .mapTo(HashSet()) { (it as JsonString).value }
            val rows = (case.values.getValue("rows") as JsonArray).values.map { raw ->
                val obj = raw as JsonObject
                ChatMove.ListRow(
                    installId = (obj.values.getValue("installId") as JsonString).value,
                    id = (obj.values.getValue("id") as JsonString).value,
                    updatedAt = (obj.values.getValue("updatedAt") as JsonNumber).source.toLong(),
                    move = ChatMove.decode(obj.values["move"]),
                )
            }
            val actual = ChatMove.visibility(rows, connected)
            assertEquals("$name: hidden", keys(case, "hidden"), actual.hidden)
            assertEquals("$name: diverged", keys(case, "diverged"), actual.diverged)
        }
    }

    @Test
    fun malformedMoveFieldsReadAsNull() {
        assertNull(ChatMove.decode(null))
        assertNull(ChatMove.decode(JsonString("departed")))
        assertNull(ChatMove.decode(parse("""{}""")))
        assertNull(ChatMove.decode(parse("""{"state":"flying","movedTo":{"conversationId":"a"},"movedFrom":{"installId":"x"}}""")))
        assertNull(ChatMove.decode(parse("""{"state":7,"movedTo":"laptop-b","movedFrom":[]}""")))
        // A bad part is dropped while the rest still reads.
        val partial = ChatMove.decode(parse("""{"state":"departed","movedTo":{"installId":"laptop-b","conversationId":5}}"""))
        assertEquals(ChatMove.Field(ChatMove.State.DEPARTED, ChatMove.MovedTo("laptop-b", null, null), null), partial)
        val noTime = ChatMove.decode(parse("""{"movedFrom":{"installId":"a","conversationId":"c","movedAt":"soon"}}"""))
        assertNull(noTime)
    }

    @Test
    fun wellFormedMoveFieldsRead() {
        val move = ChatMove.decode(
            parse(
                """{"state":"departed","movedTo":{"installId":"laptop-b","conversationId":"agent_9","label":"Studio"},""" +
                    """"movedFrom":{"installId":"laptop-a","conversationId":"agent_1","movedAt":1500}}""",
            ),
        )
        assertEquals(
            ChatMove.Field(
                ChatMove.State.DEPARTED,
                ChatMove.MovedTo("laptop-b", "agent_9", "Studio"),
                ChatMove.MovedFrom("laptop-a", "agent_1", 1500L),
            ),
            move,
        )
        assertTrue(ChatMove.isReadOnly(move))
        assertEquals("Moved to Studio", ChatMove.bannerText(move))
        assertEquals("agent_9", ChatMove.openTarget(move)?.conversationId)
    }

    @Test
    fun bannerAndReadOnlyRules() {
        assertEquals("Moved to another machine", ChatMove.departedBannerText(null))
        assertEquals("Moved to another machine", ChatMove.departedBannerText("   "))
        assertEquals("Moved to Studio", ChatMove.departedBannerText(" Studio "))
        val departing = ChatMove.Field(ChatMove.State.DEPARTING, null, null)
        assertTrue(ChatMove.isReadOnly(departing))
        assertEquals(ChatMove.DEPARTING_BANNER, ChatMove.bannerText(departing))
        assertNull(ChatMove.openTarget(departing))
        val pending = ChatMove.Field(ChatMove.State.PENDING, null, null)
        assertFalse(ChatMove.isReadOnly(pending))
        assertNull(ChatMove.bannerText(pending))
        assertFalse(ChatMove.isReadOnly(null))
        val unknownTarget = ChatMove.Field(ChatMove.State.DEPARTED, ChatMove.MovedTo("laptop-b", null, null), null)
        assertNull(ChatMove.openTarget(unknownTarget))
    }

    private fun keys(case: JsonObject, field: String): Set<String> =
        (case.values.getValue(field) as JsonArray).values.mapTo(HashSet()) { pair ->
            val parts = (pair as JsonArray).values.map { (it as JsonString).value }
            ChatMove.rowKey(parts[0], parts[1])
        }

    private fun parse(source: String) = JsonCodec.parse(source)

    private fun loadFixture(relativePath: String = "tests/fixtures/chat-move-cases.json") = JsonCodec.parse(
        String(
            Files.readAllBytes(
                generateSequence(Path.of("").toAbsolutePath()) { it.parent }
                    .map { it.resolve(relativePath) }
                    .firstOrNull(Files::exists)
                    ?: error("Missing $relativePath"),
            ),
            Charsets.UTF_8,
        ),
    )
}
