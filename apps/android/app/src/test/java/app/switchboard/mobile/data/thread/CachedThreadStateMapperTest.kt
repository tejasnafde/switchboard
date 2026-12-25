package app.switchboard.mobile.data.thread

import app.switchboard.mobile.data.local.CachedFeedRowEntity
import app.switchboard.mobile.data.local.CachedThreadEntity
import app.switchboard.mobile.data.local.OfflineSnapshot
import app.switchboard.mobile.domain.thread.FeedItem
import app.switchboard.mobile.domain.thread.FileDiffOmission
import app.switchboard.mobile.domain.thread.HostWriteCards
import app.switchboard.mobile.domain.thread.SecretRequestCards
import app.switchboard.mobile.protocol.JsonObject
import app.switchboard.mobile.protocol.JsonString
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class CachedThreadStateMapperTest {
    @Test
    fun `restores the exact thread metadata and ordered visible feed`() {
        val snapshot = snapshot(
            thread = CachedThreadEntity(
                "mac:thread-1",
                """{"status":"idle","runtimeMode":"plan","provider":"codex","unread":2}""",
            ),
            rows = listOf(
                CachedFeedRowEntity(
                    "mac:thread-1",
                    "u1",
                    0,
                    """{"kind":"user","id":"u1","text":"[[pill:selection-1]] hello","at":7,"images":["data:image/png;base64,AAAA"],"pillsMeta":{"selection-1":{"label":"Admin panel","kind":"chat-message"},"bad":{"label":"Bad","kind":"other"}}}""",
                ),
                CachedFeedRowEntity(
                    "mac:thread-1",
                    "a1",
                    1,
                    """{"kind":"text","id":"a1","text":"hi","stream":"assistant","done":true,"durationMs":40}""",
                ),
            ),
        )

        val restored = CachedThreadStateMapper.from(snapshot, "mac", "thread-1")!!

        assertEquals("idle", restored.status)
        assertEquals("plan", restored.runtimeMode)
        assertEquals("codex", restored.provider)
        assertEquals(2, restored.unread)
        assertEquals(listOf("u1", "a1"), restored.feed.map(FeedItem::id))
        val user = restored.feed.first() as FeedItem.User
        assertEquals(7, user.at)
        assertEquals("data:image/png;base64,AAAA", user.images.single().url)
        assertEquals("Admin panel", user.pillsMeta["selection-1"]?.label)
        assertEquals(setOf("selection-1"), user.pillsMeta.keys)
        val assistant = restored.feed.last() as FeedItem.Text
        assertTrue(assistant.done)
        assertEquals(40L, assistant.durationMs)
    }

    @Test
    fun `subagent fields survive the cache and older rows restore without them`() {
        val feed = listOf(
            FeedItem.Tool("t-B", "B", "Bash", null, "Exit code 1", "done", parentToolCallId = "A", isError = true, startedAt = 9, preview = true),
            FeedItem.Text("m-1", "m-1", "sub", "assistant", done = true, parentToolCallId = "A"),
        )
        val encoded = ThreadSnapshotCacheCodec.encode("mac", "thread-1", ThreadState(feed = feed))
        val restored = CachedThreadStateMapper.from(snapshot(encoded.thread, encoded.feed), "mac", "thread-1")!!
        assertEquals(feed, restored.feed)

        val legacy = CachedThreadStateMapper.from(
            snapshot(
                CachedThreadEntity("mac:thread-1", "{}"),
                listOf(CachedFeedRowEntity("mac:thread-1", "t-C", 0, """{"kind":"tool","id":"t-C","toolName":"Read","state":"done"}""")),
            ),
            "mac",
            "thread-1",
        )!!.feed.single() as FeedItem.Tool
        assertNull(legacy.parentToolCallId)
        assertEquals(false, legacy.isError)
        assertNull(legacy.startedAt)
        assertEquals(false, legacy.preview)
    }

    @Test
    fun `user rows keep their transcript flag, and legacy rows fall back to history ids`() {
        val rows = listOf(
            """{"kind":"user","id":"h-old","text":"[Request interrupted by user]","at":1}""",
            """{"kind":"user","id":"h-typed","text":"[Request interrupted by user] typed","at":2,"fromTranscript":false}""",
            """{"kind":"user","id":"remote_1","text":"hi","at":3}""",
        ).mapIndexed { index, raw -> CachedFeedRowEntity("mac:thread-1", "row-$index", index, raw) }
        val restored = CachedThreadStateMapper.from(
            snapshot(CachedThreadEntity("mac:thread-1", "{}"), rows),
            "mac",
            "thread-1",
        )!!
        assertEquals(listOf(true, false, false), restored.feed.map { (it as FeedItem.User).fromTranscript })
    }

    @Test
    fun `never returns another machine thread and ignores corrupt feed rows`() {
        val snapshot = snapshot(
            thread = CachedThreadEntity("mac:thread-1", "{}"),
            rows = listOf(
                CachedFeedRowEntity("mac:thread-1", "broken", 0, "not-json"),
            ),
        )

        assertTrue(CachedThreadStateMapper.from(snapshot, "mac", "thread-1")!!.feed.isEmpty())
        assertNull(CachedThreadStateMapper.from(snapshot, "other", "thread-1"))
    }

    @Test
    fun `restores every retained React Native feed kind without dropping rows`() {
        val rows = listOf(
            """{"kind":"tool","id":"tool","toolName":"Bash","input":{"command":"npm test"},"output":"ok","state":"done"}""",
            """{"kind":"denial","id":"denial","toolName":"Write","reason":"Plan mode"}""",
            """{"kind":"approval","id":"approval","requestId":"request-1","toolName":"Bash","detail":"npm test","requestType":"tool","state":"pending"}""",
            """{"kind":"question","id":"question","requestId":"request-2","questions":[{"id":"choice","header":"Choose","question":"Which?","options":[{"label":"A","description":"First"}],"multiSelect":false}],"answers":[["A"]]}""",
            """{"kind":"plan","id":"plan","planId":"plan-1","markdown":"# Plan"}""",
            """{"kind":"fileEdit","id":"file","relPath":"src/Main.kt","changeKind":"modify","oldContent":"old","newContent":"new"}""",
        ).mapIndexed { index, raw ->
            CachedFeedRowEntity("mac:thread-1", "row-$index", index, raw)
        }
        val restored = CachedThreadStateMapper.from(
            snapshot(CachedThreadEntity("mac:thread-1", "{}"), rows),
            "mac",
            "thread-1",
        )!!

        assertEquals(6, restored.feed.size)
        assertEquals("npm test", ((restored.feed[0] as FeedItem.Tool).input as app.switchboard.mobile.protocol.JsonObject)
            .values["command"]?.let { (it as app.switchboard.mobile.protocol.JsonString).value })
        assertEquals("Plan mode", (restored.feed[1] as FeedItem.Denial).reason)
        assertEquals("request-1", (restored.feed[2] as FeedItem.Approval).requestId)
        assertEquals(listOf(listOf("A")), (restored.feed[3] as FeedItem.Question).answers)
        assertEquals("# Plan", (restored.feed[4] as FeedItem.Plan).markdown)
        assertEquals("src/Main.kt", (restored.feed[5] as FeedItem.FileEdit).relPath)
    }

    @Test
    fun `restores an agent pull request write card on its approval row`() {
        val raw = """{"kind":"approval","id":"a-sbmcp_1","requestId":"sbmcp_1","toolName":"mcp__switchboard__reply_to_conversation","detail":"Reply","requestType":"tool","state":"pending","hostWrite":{"action":"reply","host":"bitbucket","prLabel":"app #7","location":null,"suggestResolve":true}}"""
        val restored = CachedThreadStateMapper.from(
            snapshot(CachedThreadEntity("mac:thread-1", "{}"), listOf(CachedFeedRowEntity("mac:thread-1", "row-0", 0, raw))),
            "mac",
            "thread-1",
        )!!

        val card = (restored.feed.single() as FeedItem.Approval).hostWrite!!
        assertEquals("reply", card.action)
        assertEquals("Bitbucket · app #7", HostWriteCards.context(card))
        assertTrue(card.suggestResolve)
    }

    @Test
    fun `round-trips a secret request card on its approval row`() {
        val card = SecretRequestCards.decode(
            JsonObject(
                linkedMapOf(
                    "name" to JsonString("TAILSCALE_AUTHKEY"),
                    "title" to JsonString("Tailscale key"),
                    "instructions" to JsonString("Open https://login.tailscale.com/admin"),
                    "ttl" to JsonString("24h"),
                ),
            ),
        )!!
        val feed = listOf(FeedItem.Approval("a-sbsec_1", "sbsec_1", "request_secret", "detail", "tool", "pending", secretRequest = card))
        val encoded = ThreadSnapshotCacheCodec.encode("mac", "thread-1", ThreadState(feed = feed))
        val restored = CachedThreadStateMapper.from(snapshot(encoded.thread, encoded.feed), "mac", "thread-1")!!
        assertEquals(card, (restored.feed.single() as FeedItem.Approval).secretRequest)
    }

    @Test
    fun `a counted changed-file row survives the cache and an older build's row reads as a full card`() {
        val counted = FeedItem.FileEdit(
            "f-edit-1", "edit-1", "/repo", "src/Main.kt", "modify", "", "",
            FileDiffOmission(addedLines = 12, removedLines = 3, countsExact = false),
        )
        val encoded = ThreadSnapshotCacheCodec.encode("mac", "thread-1", ThreadState(feed = listOf(counted)))
        val restored = CachedThreadStateMapper.from(snapshot(encoded.thread, encoded.feed), "mac", "thread-1")!!
        assertEquals(counted, restored.feed.single())

        val older = CachedThreadStateMapper.from(
            snapshot(
                CachedThreadEntity("mac:thread-1", """{"status":"idle"}"""),
                listOf(
                    CachedFeedRowEntity(
                        "mac:thread-1",
                        "f-edit-1",
                        0,
                        """{"kind":"fileEdit","id":"f-edit-1","fileEditId":"edit-1","repoRoot":"/repo","relPath":"src/Main.kt","changeKind":"modify","oldContent":"old","newContent":"new"}""",
                    ),
                ),
            ),
            "mac",
            "thread-1",
        )!!
        assertNull((older.feed.single() as FeedItem.FileEdit).diffOmitted)
    }

    private fun snapshot(
        thread: CachedThreadEntity,
        rows: List<CachedFeedRowEntity>,
    ) = OfflineSnapshot(
        connections = emptyList(),
        credentialRefs = emptyList(),
        nativeCredentialRefs = emptyList(),
        preferences = emptyList(),
        threadPreferences = emptyList(),
        collapsedWorkspaces = emptyList(),
        cachedThreads = listOf(thread),
        feedRows = rows,
        outbox = emptyList(),
        outboxAttachments = emptyList(),
        replayStates = emptyList(),
        pendingControlActions = emptyList(),
        quarantinedRecords = emptyList(),
    )
}
