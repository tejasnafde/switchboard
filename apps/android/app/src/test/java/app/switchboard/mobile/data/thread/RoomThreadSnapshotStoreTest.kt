package app.switchboard.mobile.data.thread

import app.switchboard.mobile.data.local.CacheDao
import app.switchboard.mobile.data.local.CacheRowLimits
import app.switchboard.mobile.data.local.CachedFeedRowEntity
import app.switchboard.mobile.data.local.CachedThreadEntity
import app.switchboard.mobile.data.local.OfflineSnapshot
import app.switchboard.mobile.domain.remote.MessageImage
import app.switchboard.mobile.domain.thread.FeedItem
import app.switchboard.mobile.domain.thread.MessagePill
import app.switchboard.mobile.domain.thread.TodoEntry
import java.util.concurrent.Executor
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class RoomThreadSnapshotStoreTest {
    @Test
    fun `late screen snapshots cannot roll back newer replayed messages`() {
        val store = RoomThreadSnapshotStore(FakeCacheDao(), QueuedExecutor())
        store.save("mac", "thread-1", thread("new").copy(lastSequence = 12))
        store.save("mac", "thread-1", thread("old").copy(lastSequence = 11))
        assertEquals("new", userText(store.get("mac", "thread-1")))
        store.onReplayGap("mac")
        store.save("mac", "thread-1", thread("new epoch").copy(lastSequence = 1))
        assertEquals("new epoch", userText(store.get("mac", "thread-1")))
    }

    @Test
    fun `unsequenced notices remain distinct when the cache trims its event journal`() {
        val store = RoomThreadSnapshotStore(FakeCacheDao(), QueuedExecutor())
        store.save("mac", "thread-1", thread("saved"))
        // A malformed event, since an event this build does not know draws no row at all.
        val raw = app.switchboard.mobile.protocol.JsonCodec.parse("""{"type":"content","threadId":"thread-1"}""") as app.switchboard.mobile.protocol.JsonObject
        val scope = app.switchboard.mobile.platform.protocol.TransportScope("device", "mac", 1)
        val payload = app.switchboard.mobile.protocol.RuntimeEventPayload("content", "thread-1", app.switchboard.mobile.protocol.RuntimeEventKind.Known, raw)
        store.onRuntimeEvent(scope, payload)
        store.onRuntimeEvent(scope, payload)
        assertEquals(2, store.get("mac", "thread-1")!!.feed.filterIsInstance<FeedItem.RawNotice>().size)
    }

    @Test
    fun `replay updates memory before the thread screen subscribes and gap invalidates freshness`() {
        val store = RoomThreadSnapshotStore(FakeCacheDao(), QueuedExecutor())
        store.save("mac", "thread-1", thread("saved").copy(historyLoaded = true))
        val raw = app.switchboard.mobile.protocol.JsonCodec.parse("""{"type":"content","threadId":"thread-1","messageId":"live","streamKind":"assistant","text":"new"}""") as app.switchboard.mobile.protocol.JsonObject
        store.onRuntimeEvent(app.switchboard.mobile.platform.protocol.TransportScope("device", "mac", 1), app.switchboard.mobile.protocol.RuntimeEventPayload("content", "thread-1", app.switchboard.mobile.protocol.RuntimeEventKind.Known, raw, 1))
        assertEquals("new", (store.get("mac", "thread-1")!!.feed.last() as FeedItem.Text).text)
        assertTrue(store.get("mac", "thread-1")!!.historyLoaded)
        store.onReplayGap("mac")
        assertEquals(false, store.get("mac", "thread-1")!!.historyLoaded)
        assertTrue(store.get("mac", "thread-1")!!.awaitingReseed)
    }

    @Test
    fun `save updates memory immediately and coalesces Room work to the latest state`() {
        val dao = FakeCacheDao()
        val writes = QueuedExecutor()
        val store = RoomThreadSnapshotStore(dao, writes)

        store.save("mac", "thread-1", thread("first"))
        store.save("mac", "thread-1", thread("latest").copy(awaitingReseed = true))

        assertEquals("latest", userText(store.get("mac", "thread-1")))
        assertEquals(true, store.get("mac", "thread-1")?.awaitingReseed)
        assertEquals(1, writes.tasks.size)
        assertNull(dao.findThread("mac:thread-1"))

        writes.runNext()

        assertEquals("latest", userText(dao.decode("mac", "thread-1")))
    }

    @Test
    fun `persisted snapshot round trips route metadata images and retained feed kinds`() {
        val dao = FakeCacheDao()
        val store = RoomThreadSnapshotStore(dao, Executor(Runnable::run))
        val expected = ThreadState(
            feed = listOf(
                FeedItem.User(
                    id = "user",
                    text = "photo",
                    at = 7,
                    images = listOf(MessageImage("file:///photo.png", "image/png", "photo.png")),
                    pillsMeta = mapOf(
                        "selection-1" to MessagePill("Admin panel", "chat-message"),
                    ),
                ),
                FeedItem.Retry("retry", "turn-1", "Retrying", active = true),
                FeedItem.Todo("todo", "todo-1", listOf(TodoEntry("Ship", "in_progress"))),
            ),
            status = "idle",
            runtimeMode = "full-access",
            provider = "codex",
            instanceId = "codex-tejas",
            instanceName = "Tejas",
            sessionId = "provider-session",
            usedTokens = 12,
            maxTokens = 100,
            costUsd = 0.25,
            inputTokens = 12_300,
            outputTokens = 1_200,
            resolvedModel = "gpt-5.6",
            availableVariants = listOf("high", "fast"),
            currentVariant = "high",
            lastTurnDurationMs = 90,
            unread = 2,
        )

        store.save("mac", "thread-1", expected)

        assertEquals(expected, dao.decode("mac", "thread-1"))
    }

    @Test
    fun `startup seed fills missing entries without rolling back newer memory`() {
        val dao = FakeCacheDao()
        val store = RoomThreadSnapshotStore(dao, Executor(Runnable::run))
        store.save("mac", "thread-1", thread("current"))

        store.seed(snapshot("mac", "thread-1", thread("stale")))
        store.seed(snapshot("mac", "thread-2", thread("saved")))

        assertEquals("current", userText(store.get("mac", "thread-1")))
        assertEquals("saved", userText(store.get("mac", "thread-2")))
    }

    @Test
    fun `an oversized feed row is left out of the cache and the rest is written`() {
        val dao = FakeCacheDao()
        val warnings = mutableListOf<String>()
        val store = RoomThreadSnapshotStore(dao, Executor(Runnable::run), warnings::add)
        val huge = "x".repeat(CacheRowLimits.MAX_CACHED_ROW_BYTES)

        store.save(
            "mac",
            "thread-1",
            ThreadState(
                feed = listOf(
                    FeedItem.User("before", "hi", 1),
                    FeedItem.FileEdit("edit", "edit-1", "/repo", "package-lock.json", "modify", huge, huge),
                    FeedItem.User("after", "bye", 2),
                ),
                status = "idle",
            ),
        )

        assertEquals(listOf("before", "after"), dao.feedRows("mac:thread-1").map { it.itemId })
        assertTrue(dao.allFeedRows().all { CacheRowLimits.fitsCache(it.rawJson) })
        assertEquals(listOf("before", "after"), dao.decode("mac", "thread-1")?.feed?.map { it.id })
        assertEquals(1, store.get("mac", "thread-1")?.feed?.count { it is FeedItem.FileEdit })
        val warning = warnings.single()
        assertTrue(warning, warning.startsWith("thread cache left out 1 oversized feed row(s)"))
        assertTrue("never logs content", "xxxx" !in warning)
    }

    @Test
    fun `metadata over the cap clears the older persisted snapshot so a restart cannot restore it`() {
        val dao = FakeCacheDao()
        val warnings = mutableListOf<String>()
        val store = RoomThreadSnapshotStore(dao, Executor(Runnable::run), warnings::add)
        store.save("mac", "thread-1", thread("old"))
        store.save("mac", "thread-2", thread("other"))
        val oversized = thread("new").copy(
            status = "running",
            availableVariants = listOf("v".repeat(CacheRowLimits.MAX_CACHED_ROW_BYTES)),
        )

        store.save("mac", "thread-1", oversized)

        assertNull(dao.findThread("mac:thread-1"))
        assertTrue(dao.feedRows("mac:thread-1").isEmpty())
        assertEquals("other", userText(dao.decode("mac", "thread-2")))
        assertEquals("new", userText(store.get("mac", "thread-1")))
        val warning = warnings.single()
        assertTrue(warning, warning.startsWith("thread cache cleared: metadata is "))
        assertTrue("never logs content", "vvvv" !in warning)
    }

    @Test
    fun `a failed cache write is logged instead of swallowed`() {
        val warnings = mutableListOf<String>()
        val store = RoomThreadSnapshotStore(ThrowingCacheDao(), Executor(Runnable::run), warnings::add)

        store.save("mac", "thread-1", thread("hi"))

        assertEquals(listOf("thread cache write failed: IllegalStateException"), warnings)
        assertEquals("hi", userText(store.get("mac", "thread-1")))
    }

    private fun thread(text: String) = ThreadState(
        feed = listOf(FeedItem.User("user", text, 1)),
        status = "idle",
    )

    private fun snapshot(connectionId: String, threadId: String, state: ThreadState): OfflineSnapshot {
        val encoded = ThreadSnapshotCacheCodec.encode(connectionId, threadId, state)
        return offlineSnapshot(listOf(encoded.thread), encoded.feed)
    }

    private fun userText(state: ThreadState?): String? =
        (state?.feed?.singleOrNull() as? FeedItem.User)?.text

    private fun FakeCacheDao.decode(connectionId: String, threadId: String): ThreadState? =
        CachedThreadStateMapper.from(
            offlineSnapshot(allThreads(), allFeedRows()),
            connectionId,
            threadId,
        )

    private fun offlineSnapshot(
        threads: List<CachedThreadEntity>,
        feed: List<CachedFeedRowEntity>,
    ) = OfflineSnapshot(
        connections = emptyList(),
        credentialRefs = emptyList(),
        nativeCredentialRefs = emptyList(),
        preferences = emptyList(),
        threadPreferences = emptyList(),
        collapsedWorkspaces = emptyList(),
        cachedThreads = threads,
        feedRows = feed,
        outbox = emptyList(),
        outboxAttachments = emptyList(),
        replayStates = emptyList(),
        pendingControlActions = emptyList(),
        quarantinedRecords = emptyList(),
    )
}

private class QueuedExecutor : Executor {
    val tasks = ArrayDeque<Runnable>()

    override fun execute(command: Runnable) {
        tasks += command
    }

    fun runNext() {
        tasks.removeFirst().run()
    }
}

private class FakeCacheDao : CacheDao() {
    private val threads = linkedMapOf<String, CachedThreadEntity>()
    private val feed = linkedMapOf<String, MutableList<CachedFeedRowEntity>>()

    override fun upsertThread(thread: CachedThreadEntity) {
        threads[thread.threadKey] = thread
    }

    override fun insertFeedRows(rows: List<CachedFeedRowEntity>) {
        rows.forEach { row -> feed.getOrPut(row.threadKey, ::mutableListOf).add(row) }
    }

    override fun clearFeedRows(threadKey: String) {
        feed.remove(threadKey)
    }

    override fun deleteThreadRow(threadKey: String) {
        threads.remove(threadKey)
    }

    override fun findThread(threadKey: String): CachedThreadEntity? = threads[threadKey]

    override fun feedRows(threadKey: String): List<CachedFeedRowEntity> =
        feed[threadKey].orEmpty()

    override fun allThreads(): List<CachedThreadEntity> = threads.values.toList()

    override fun allFeedRows(): List<CachedFeedRowEntity> = feed.values.flatten()
}

private class ThrowingCacheDao : CacheDao() {
    override fun upsertThread(thread: CachedThreadEntity) = error("disk full")

    override fun insertFeedRows(rows: List<CachedFeedRowEntity>) = error("disk full")

    override fun clearFeedRows(threadKey: String) = Unit

    override fun deleteThreadRow(threadKey: String) = Unit

    override fun findThread(threadKey: String): CachedThreadEntity? = null

    override fun feedRows(threadKey: String): List<CachedFeedRowEntity> = emptyList()

    override fun allThreads(): List<CachedThreadEntity> = emptyList()

    override fun allFeedRows(): List<CachedFeedRowEntity> = emptyList()
}
