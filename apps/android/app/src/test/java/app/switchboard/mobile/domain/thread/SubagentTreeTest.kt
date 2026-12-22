package app.switchboard.mobile.domain.thread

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

/** Runs tests/fixtures/subagent-tree-cases.json, the vectors tests/unit/subagent-tree.test.ts checks, and the parse rules. */
class SubagentTreeTest {
    @Test
    fun runningTimeMatchesTheSharedText() {
        val cases = cases("runningTime")
        assertTrue(cases.isNotEmpty())
        cases.forEach { case ->
            val ms = (case.values.getValue("ms") as JsonNumber).source.toLong()
            assertEquals("ms=$ms", case.str("text"), formatSubagentRunningTime(ms))
        }
    }

    @Test
    fun statusAndKindWordsMatchTheSharedText() {
        val statuses = cases("statusWords")
        assertEquals(SubagentNodeStatus.entries.size, statuses.size)
        statuses.forEach { case ->
            val status = requireNotNull(SubagentNodeStatus.fromWire(case.str("status")))
            assertEquals(case.str("text"), subagentStatusWord(status))
        }
        val kinds = cases("kindWords")
        assertEquals(SubagentNodeKind.entries.size, kinds.size)
        kinds.forEach { case ->
            val kind = requireNotNull(SubagentNodeKind.fromWire(case.str("kind")))
            assertEquals(case.str("text"), subagentKindWord(kind))
        }
    }

    @Test
    fun aValidTreeParsesWithItsChildren() {
        val tree = requireNotNull(
            SubagentTrees.parse(
                JsonCodec.parse(
                    """
                    {"chatId":"c1","nodes":[
                      {"id":"hub:k1","kind":"hub_child","title":"Child","label":"Working","status":"running",
                       "startedAt":1000,"endedAt":null,
                       "chat":{"id":"k1","familyIds":["k1","k1b"],"title":"Child","agentType":"codex","projectPath":"/p","updatedAt":5},
                       "children":[
                         {"id":"task:k1:t1","kind":"claude_task","title":"Look","label":"Explore, background","status":"done",
                          "startedAt":1000,"endedAt":4000,"chat":null,"taskId":"t1","background":true,"children":[]}
                       ]}
                    ]}
                    """.trimIndent(),
                ),
            ),
        )
        assertEquals("c1", tree.chatId)
        val hub = tree.nodes.single()
        assertEquals(SubagentNodeKind.HubChild, hub.kind)
        assertEquals(SubagentNodeStatus.Running, hub.status)
        assertEquals(1000L, hub.startedAt)
        assertNull(hub.endedAt)
        assertEquals(listOf("k1", "k1b"), hub.chat?.familyIds)
        assertEquals("codex", hub.chat?.agentType)
        val task = hub.children.single()
        assertEquals("t1", task.taskId)
        assertTrue(task.background)
        assertEquals(3000L, subagentRunningMs(task, 99_999))
        assertEquals(9000L, subagentRunningMs(hub, 10_000))
        assertEquals(1, runningSubagentCount(tree.nodes))
        assertEquals(listOf(0, 1), SubagentTrees.rows(tree.nodes).map { it.depth })
    }

    @Test
    fun aNodeWithAnUnknownKindOrStatusIsDropped() {
        val tree = requireNotNull(
            SubagentTrees.parse(
                JsonCodec.parse(
                    """
                    {"chatId":"c1","nodes":[
                      {"id":"a","kind":"robot","title":"x","label":"","status":"running","startedAt":null,"endedAt":null,"chat":null,"children":[]},
                      {"id":"b","kind":"started_chat","title":"x","label":"","status":"sleeping","startedAt":null,"endedAt":null,"chat":null,"children":[]},
                      {"id":"c","kind":"started_chat","title":"kept","label":"","status":"idle","startedAt":null,"endedAt":null,"chat":null,"children":[]}
                    ]}
                    """.trimIndent(),
                ),
            ),
        )
        assertEquals(listOf("c"), tree.nodes.map { it.id })
        assertNull(subagentRunningMs(tree.nodes.single(), 5))
    }

    @Test
    fun aChatRefWithoutFamilyIdsGetsItsOwnId() {
        val tree = requireNotNull(
            SubagentTrees.parse(
                JsonCodec.parse(
                    """{"chatId":"c1","nodes":[{"id":"chat:s1","kind":"started_chat","title":"S","label":"Idle","status":"idle","startedAt":1,"endedAt":null,"chat":{"id":"s1"},"children":[]}]}""",
                ),
            ),
        )
        val chat = requireNotNull(tree.nodes.single().chat)
        assertEquals(listOf("s1"), chat.familyIds)
        assertEquals("claude-code", chat.agentType)
    }

    @Test
    fun aNonTreeIsNull() {
        assertNull(SubagentTrees.parse(null))
        assertNull(SubagentTrees.parse(JsonCodec.parse("[]")))
        assertNull(SubagentTrees.parse(JsonCodec.parse("""{"chatId":"c1"}""")))
        assertNull(SubagentTrees.parse(JsonCodec.parse("""{"nodes":[]}""")))
    }

    @Test
    fun theTreeIsCappedDepthFirst() {
        val leaf = SubagentTreeNode("n", SubagentNodeKind.ClaudeTask, "", "", SubagentNodeStatus.Running, null, null, null)
        val nodes = List(150) { leaf.copy(id = "a$it", children = listOf(leaf.copy(id = "b$it"))) }
        val capped = SubagentTrees.cap(nodes)
        assertEquals(SUBAGENT_TREE_MAX_NODES, SubagentTrees.rows(capped).size)
        assertEquals(100, capped.size)
    }

    @Test
    fun aTaskOfTheViewedChatOffersNoOpen() {
        val chat = SubagentChatRef("c1", listOf("c1", "live1"), "T", "claude-code", "/p", 0)
        val task = SubagentTreeNode("task:c1:t", SubagentNodeKind.ClaudeTask, "", "", SubagentNodeStatus.Running, null, null, chat)
        assertFalse(SubagentTrees.opens(task, setOf("live1")))
        assertTrue(SubagentTrees.opens(task, setOf("other")))
        assertTrue(SubagentTrees.opens(task.copy(kind = SubagentNodeKind.HubChild), setOf("c1")))
        assertFalse(SubagentTrees.opens(task.copy(chat = null), setOf("other")))
    }

    private fun cases(key: String) = ((loadFixture() as JsonObject).values.getValue(key) as JsonArray).values.map { it as JsonObject }

    private fun JsonObject.str(key: String) = (values.getValue(key) as JsonString).value

    private fun loadFixture() = JsonCodec.parse(
        String(
            Files.readAllBytes(
                generateSequence(Path.of("").toAbsolutePath()) { it.parent }
                    .map { it.resolve("tests/fixtures/subagent-tree-cases.json") }
                    .firstOrNull(Files::exists)
                    ?: error("Missing tests/fixtures/subagent-tree-cases.json"),
            ),
            Charsets.UTF_8,
        ),
    )
}
