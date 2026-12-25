package app.switchboard.mobile.data.thread

import app.switchboard.mobile.domain.thread.FeedItem
import app.switchboard.mobile.domain.thread.PeerUndelivered
import app.switchboard.mobile.domain.thread.SystemMarkers
import app.switchboard.mobile.domain.thread.SystemRowView
import app.switchboard.mobile.domain.thread.SyntheticUserMessage
import app.switchboard.mobile.domain.thread.ThreadEventDecoder
import app.switchboard.mobile.domain.thread.ThreadEventScope
import app.switchboard.mobile.domain.thread.ThreadRuntimeEvent
import app.switchboard.mobile.domain.thread.ThreadSnapshot
import app.switchboard.mobile.domain.thread.UsageLimitRow
import app.switchboard.mobile.domain.remote.ChatMessage
import app.switchboard.mobile.domain.remote.LoadedSession
import app.switchboard.mobile.domain.remote.MessageImage
import app.switchboard.mobile.protocol.JsonArray
import app.switchboard.mobile.protocol.JsonBoolean
import app.switchboard.mobile.protocol.JsonNull
import app.switchboard.mobile.protocol.JsonNumber
import app.switchboard.mobile.protocol.JsonObject
import app.switchboard.mobile.protocol.JsonString
import app.switchboard.mobile.protocol.JsonValue
import app.switchboard.mobile.ui.thread.ThreadPresenter
import app.switchboard.mobile.ui.thread.ThreadRowPresentation
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class ThreadStoreReducerTest {
    @Test
    fun `snapshot and buffered live content share one row without repeating text`() {
        var state = reduce(ThreadStoreState(), ThreadAction.Activate("mac-a", 1))
        state = reduce(state, ThreadAction.ReplayGap(ThreadEventScope("mac-a", 1)))
        val raw = event("content", "messageId" to s("live"), "text" to s("now"), "streamKind" to s("assistant"), "append" to JsonBoolean(true))
        state = ingest(state, "mac-a", 1, 1, raw)
        state = ingest(state, "mac-a", 1, 1, raw)
        assertEquals("now", (state.thread("mac-a", "thread-1")!!.feed.single() as FeedItem.Text).text)
        state = reduce(state, ThreadAction.InstallSnapshot(ThreadEventScope("mac-a", 1),
            ThreadSnapshot("thread-1", listOf(FeedItem.Text("h-live", "live", "before now", "assistant", done = true)))))
        assertEquals("before now", (state.thread("mac-a", "thread-1")!!.feed.single() as FeedItem.Text).text)
    }

    @Test
    fun `turn completed keeps the last turn's token counts and a turn without them clears them`() {
        var state = reduce(ThreadStoreState(), ThreadAction.Activate("mac-a", 1))
        state = ingest(state, "mac-a", 1, 1, event("turn.completed", "costUsd" to n("1.25"), "inputTokens" to n(12_300), "outputTokens" to n(1_200)))
        val counted = state.thread("mac-a", "thread-1")!!
        assertEquals(12_300L, counted.inputTokens)
        assertEquals(1_200L, counted.outputTokens)

        state = ingest(state, "mac-a", 1, 2, event("turn.completed", "costUsd" to n("1.5")))
        val old = state.thread("mac-a", "thread-1")!!
        assertNull(old.inputTokens)
        assertNull(old.outputTokens)
        assertEquals(1.5, old.costUsd!!, 0.0)
    }

    @Test
    fun `a prompt suggestion stays until the next turn starts`() {
        fun suggested(state: ThreadStoreState) = state.thread("mac-a", "thread-1")!!.promptSuggestion
        var state = reduce(ThreadStoreState(), ThreadAction.Activate("mac-a", 1))
        state = ingest(state, "mac-a", 1, 1, event("turn.completed"))
        state = ingest(state, "mac-a", 1, 2, event("prompt.suggestion", "text" to s(" Run the tests ")))
        assertEquals("Run the tests", suggested(state))

        // Each of these starts the next turn.
        assertNull(suggested(ingest(state, "mac-a", 1, 3, event("status", "status" to s("running")))))
        assertNull(suggested(ingest(state, "mac-a", 1, 3, event("user.message", "text" to s("go"), "origin" to s("o"), "at" to n(5)))))
        assertNull(suggested(ingest(state, "mac-a", 1, 3, event("turn.queued", "messageId" to s("remote_q")))))
        assertEquals("Run the tests", suggested(ingest(state, "mac-a", 1, 3, event("status", "status" to s("idle")))))

        // Taken or typed over on this phone.
        assertNull(suggested(reduce(state, ThreadAction.ClearPromptSuggestion("mac-a", "thread-1"))))

        // An empty one clears, and one that lands while a turn runs is dropped.
        assertNull(suggested(ingest(state, "mac-a", 1, 3, event("prompt.suggestion", "text" to s(" ")))))
        state = ingest(state, "mac-a", 1, 3, event("status", "status" to s("running")))
        assertNull(suggested(ingest(state, "mac-a", 1, 4, event("prompt.suggestion", "text" to s("late")))))
    }

    @Test
    fun `a replayed echo over a live row and its history copy leaves one row with one id`() {
        var state = reduce(ThreadStoreState(), ThreadAction.Activate("mac-a", 1))
        // What an older window merged before: the history copy and the live row of one message.
        state = state.copy(
            threads = state.threads + (ThreadKey("mac-a", "thread-1") to ThreadState(
                feed = listOf(FeedItem.User("h-remote_x", "hi", 1), FeedItem.User("h-2", "next", 2), FeedItem.User("remote_x", "hi", 1)),
            )),
        )
        state = ingestUnsequenced(state, "mac-a", 1, event("user.message", "text" to s("hi"), "origin" to s("x"), "at" to n(1)))

        assertEquals(listOf("remote_x", "h-2"), state.thread("mac-a", "thread-1")!!.feed.map { it.id })
    }

    @Test
    fun `a history window that repeats a message installs it once`() {
        var state = reduce(ThreadStoreState(), ThreadAction.Activate("mac-a", 1))
        state = reduce(state, ThreadAction.ReplayGap(ThreadEventScope("mac-a", 1)))
        state = ingest(state, "mac-a", 1, 1, event("user.message", "text" to s("hi"), "origin" to s("x"), "at" to n(1)))
        state = reduce(
            state,
            ThreadAction.InstallSnapshot(
                ThreadEventScope("mac-a", 1),
                ThreadSnapshot("thread-1", listOf(FeedItem.User("h-remote_x", "hi", 1), FeedItem.User("remote_x", "hi", 1))),
            ),
        )

        assertEquals(listOf("remote_x"), state.thread("mac-a", "thread-1")!!.feed.map { it.id })
    }

    @Test
    fun `an expired approval or question becomes a notice and an answered card stays`() {
        var state = reduce(ThreadStoreState(), ThreadAction.Activate("mac-a", 1))
        state = ingest(state, "mac-a", 1, 1, event("request.opened", "requestId" to s("r1"), "requestType" to s("tool"), "toolName" to s("Bash"), "detail" to s("ls")))
        state = ingest(state, "mac-a", 1, 2, event("question.asked", "requestId" to s("q1"), "questions" to arr(question())))
        state = ingest(state, "mac-a", 1, 3, event("request.opened", "requestId" to s("r2"), "requestType" to s("tool"), "toolName" to s("Read"), "detail" to s("x")))
        state = ingest(state, "mac-a", 1, 4, event("request.closed", "requestId" to s("r2"), "decision" to s("approve")))
        for ((sequence, id) in listOf(5L to "r1", 6L to "q1", 7L to "r2")) {
            state = ingest(state, "mac-a", 1, sequence, event("request.expired", "requestId" to s(id), "reason" to s("The agent session ended before it was answered.")))
        }
        val feed = state.thread("mac-a", "thread-1")!!.feed
        assertEquals(
            "Approval expired, nothing was approved. The agent session ended before it was answered.",
            (feed.single { it.id == "a-r1" } as FeedItem.RawNotice).text,
        )
        assertEquals("request.expired", (feed.single { it.id == "q-q1" } as FeedItem.RawNotice).eventType)
        assertEquals("approve", (feed.single { it.id == "a-r2" } as FeedItem.Approval).state)
    }

    @Test
    fun `a failed turn keeps the queue held and a message that could not start stays marked`() {
        var state = reduce(ThreadStoreState(), ThreadAction.Activate("mac-a", 1))
        state = ingest(state, "mac-a", 1, 1, event("turn.queued", "messageId" to s("remote_a")))
        state = ingest(state, "mac-a", 1, 2, event("turn.queued", "messageId" to s("remote_b")))
        state = ingest(state, "mac-a", 1, 3, event("turn.queue-held", "held" to b(true), "reason" to s("limit")))
        state = ingest(state, "mac-a", 1, 4, event("status", "status" to s("error")))
        var thread = state.thread("mac-a", "thread-1")!!
        assertEquals(setOf("remote_a", "remote_b"), thread.heldTurns)
        assertTrue(thread.queueHeld)

        state = ingest(state, "mac-a", 1, 5, event("turn.queue-held", "held" to b(false)))
        state = ingest(state, "mac-a", 1, 6, event("turn.dequeued", "messageId" to s("remote_a"), "reason" to s("started")))
        state = ingest(state, "mac-a", 1, 7, event("turn.dequeued", "messageId" to s("remote_a"), "reason" to s("failed"), "error" to s("limit")))
        thread = state.thread("mac-a", "thread-1")!!
        assertEquals(false, thread.queueHeld)
        assertEquals(mapOf("remote_a" to "limit"), thread.failedHeld)
        assertTrue("remote_a" in thread.heldTurns)

        state = ingest(state, "mac-a", 1, 8, event("turn.dequeued", "messageId" to s("remote_a"), "reason" to s("cancelled")))
        state = ingest(state, "mac-a", 1, 9, event("status", "status" to s("stopped")))
        thread = state.thread("mac-a", "thread-1")!!
        assertTrue(thread.failedHeld.isEmpty())
        assertTrue(thread.heldTurns.isEmpty())
    }

    @Test
    fun `live content renders while a snapshot is pending`() {
        var state = reduce(ThreadStoreState(), ThreadAction.Activate("mac-a", 1))
        state = reduce(state, ThreadAction.ReplayGap(ThreadEventScope("mac-a", 1)))
        state = ingest(state, "mac-a", 1, 1, event("content", "messageId" to s("live"), "text" to s("now"), "streamKind" to s("assistant")))
        assertEquals("now", (state.thread("mac-a", "thread-1")!!.feed.single() as FeedItem.Text).text)
    }

    @Test
    fun userMessageUsesDisplayBodyAndImagesAndKeepsOriginDedupe() {
        var state = reduce(ThreadStoreState(), ThreadAction.Activate("mac-a", 1))
        val raw = event(
            "user.message",
            "text" to s("context wrapper\n\nvisible"),
            "displayBody" to s("visible"),
            "pillsMeta" to obj(
                "selection-1" to obj(
                    "label" to s("Admin panel"),
                    "kind" to s("chat-message"),
                ),
            ),
            "images" to arr(obj("url" to s("data:image/png;base64,AAA"), "mimeType" to s("image/png"))),
            "origin" to s("phone-image"),
            "at" to n(1),
        )
        state = ingest(state, "mac-a", 1, 1, raw)
        state = ingest(state, "mac-a", 1, 2, raw)

        val users = state.thread("mac-a", "thread-1")!!.feed.filterIsInstance<FeedItem.User>()
        assertEquals(1, users.size)
        assertEquals("visible", users.single().text)
        assertEquals("data:image/png;base64,AAA", users.single().images.single().url)
        assertEquals("Admin panel", users.single().pillsMeta["selection-1"]?.label)
    }

    @Test
    fun userMessageHandoffMarkerBecomesOneNoticeRowBeforeTheTurn() {
        var state = reduce(ThreadStoreState(), ThreadAction.Activate("mac-a", 1))
        val raw = event(
            "user.message",
            "text" to s("Conversation so far:\nuser: q\n\nnext"),
            "displayBody" to s("next"),
            "origin" to s("o1"),
            "at" to n(2),
            "handoffMarker" to obj(
                "id" to s("handoff_o1"),
                "text" to s("[[sb:context-handoff]] Claude Code → Codex"),
            ),
        )
        state = ingest(state, "mac-a", 1, 1, raw)
        state = ingest(state, "mac-a", 1, 2, raw)

        val feed = state.thread("mac-a", "thread-1")!!.feed
        assertEquals(listOf("h-handoff_o1", "remote_o1"), feed.map { it.id })
        val notice = feed.first() as FeedItem.RawNotice
        assertEquals(SystemMarkers.ROW_EVENT_TYPE, notice.eventType)
        assertEquals("[[sb:context-handoff]] Claude Code → Codex", notice.text)
    }

    @Test
    fun queuedMessageEventsStayOutOfTheFeedAndACancelRemovesTheBubble() {
        var state = reduce(ThreadStoreState(), ThreadAction.Activate("mac-a", 1))
        state = ingest(state, "mac-a", 1, 1, event("user.message", "text" to s("later"), "origin" to s("q"), "at" to n(1)))
        state = ingest(state, "mac-a", 1, 2, event("turn.queued", "messageId" to s("remote_q"), "text" to s("later"), "queuedAt" to n(1)))
        var feed = state.thread("mac-a", "thread-1")!!.feed
        assertEquals(listOf("remote_q"), feed.filterIsInstance<FeedItem.User>().map { it.id })
        assertTrue(feed.none { it is FeedItem.RawNotice })

        state = ingest(state, "mac-a", 1, 3, event("turn.dequeued", "messageId" to s("remote_q"), "reason" to s("cancelled")))
        feed = state.thread("mac-a", "thread-1")!!.feed
        assertTrue(feed.none { it is FeedItem.User })
        assertTrue(feed.none { it is FeedItem.RawNotice })
    }

    @Test
    fun heldMessagesFollowQueuedDequeuedStopAndASeed() {
        var state = reduce(ThreadStoreState(), ThreadAction.Activate("mac-a", 1))
        state = ingest(state, "mac-a", 1, 1, event("turn.queued", "messageId" to s("remote_a")))
        state = ingest(state, "mac-a", 1, 2, event("turn.queued", "messageId" to s("remote_b")))
        assertEquals(setOf("remote_a", "remote_b"), state.thread("mac-a", "thread-1")!!.heldTurns)

        // Started or promoted: the row stays, the Queued mark goes.
        state = ingest(state, "mac-a", 1, 3, event("turn.dequeued", "messageId" to s("remote_a"), "reason" to s("started")))
        assertEquals(setOf("remote_b"), state.thread("mac-a", "thread-1")!!.heldTurns)

        state = ingest(state, "mac-a", 1, 4, event("status", "status" to s("stopped")))
        assertEquals(emptySet<String>(), state.thread("mac-a", "thread-1")!!.heldTurns)

        state = reduce(state, ThreadAction.SeedHeldTurns("mac-a", "thread-1", setOf("remote_c")))
        assertEquals(setOf("remote_c"), state.thread("mac-a", "thread-1")!!.heldTurns)
    }

    @Test
    fun aCancelFromAnotherClientRemovesTheHistoryRowToo() {
        var state = reduce(ThreadStoreState(), ThreadAction.Activate("mac-a", 1))
        state = reduce(
            state,
            ThreadAction.InstallSnapshot(
                ThreadEventScope("mac-a", 1),
                ThreadSnapshot("thread-1", listOf(FeedItem.User("h-remote_q", "later", 1))),
            ),
        )
        state = ingest(state, "mac-a", 1, 1, event("turn.dequeued", "messageId" to s("remote_q"), "reason" to s("cancelled")))
        assertTrue(state.thread("mac-a", "thread-1")!!.feed.none { it is FeedItem.User })
    }

    @Test
    fun aQueuedMessageThatNeverRanLosesItsRow() {
        var state = reduce(ThreadStoreState(), ThreadAction.Activate("mac-a", 1))
        state = reduce(
            state,
            ThreadAction.InstallSnapshot(
                ThreadEventScope("mac-a", 1),
                ThreadSnapshot("thread-1", listOf(FeedItem.User("h-remote_q", "later", 1))),
            ),
        )
        state = ingest(state, "mac-a", 1, 1, event("turn.dequeued", "messageId" to s("remote_q"), "reason" to s("dropped")))
        assertTrue(state.thread("mac-a", "thread-1")!!.feed.none { it is FeedItem.User })
    }

    @Test
    fun syntheticContextUserMessageIsNotRendered() {
        var state = reduce(ThreadStoreState(), ThreadAction.Activate("mac-a", 1))
        state = ingest(
            state,
            "mac-a",
            1,
            1,
            event(
                "user.message",
                "text" to s("<environment_context>\n<cwd>/repo</cwd>\n</environment_context>"),
                "at" to n(1),
            ),
        )
        assertTrue(state.thread("mac-a", "thread-1")!!.feed.isEmpty())
    }
    @Test
    fun contextOnlyUserMessageKeepsItsImagesWithEmptyText() {
        var state = reduce(ThreadStoreState(), ThreadAction.Activate("mac-a", 1))
        state = ingest(
            state,
            "mac-a",
            1,
            1,
            event(
                "user.message",
                "text" to s("<environment_context>\n<cwd>/repo</cwd>\n</environment_context>"),
                "images" to arr(obj("url" to s("data:image/png;base64,AAA"))),
                "at" to n(1),
            ),
        )
        val user = state.thread("mac-a", "thread-1")!!.feed.filterIsInstance<FeedItem.User>().single()
        assertEquals("", user.text)
        assertEquals("data:image/png;base64,AAA", user.images.single().url)
    }

    @Test
    fun identicalThreadIdsAreIsolatedByConnectionAndStaleGenerationsAreIgnored() {
        var state = ThreadStoreState()
        state = reduce(state, ThreadAction.Activate("mac-a", 4))
        state = reduce(state, ThreadAction.Activate("mac-b", 9))
        state = ingest(state, "mac-a", 4, 1, event("status", "status" to s("running")))
        state = ingest(state, "mac-b", 9, 1, event("status", "status" to s("error")))
        state = ingest(state, "mac-a", 3, 2, event("status", "status" to s("stopped")))

        assertEquals("running", state.thread("mac-a", "thread-1")!!.status)
        assertEquals("error", state.thread("mac-b", "thread-1")!!.status)
        assertEquals(1, state.thread("mac-a", "thread-1")!!.eventJournal.size)
    }

    @Test
    fun contentCoalescingIsLosslessButNeverCrossesAFifoBarrier() {
        val scope = ThreadEventScope("mac-a", 4)
        val batch = listOf(
            scoped(scope, 1, event("content", "messageId" to s("m1"), "text" to s("Hel"), "streamKind" to s("assistant"))),
            scoped(scope, 2, event("content", "messageId" to s("m1"), "text" to s("lo"), "append" to b(true), "streamKind" to s("assistant"))),
            scoped(scope, 3, event("tool.started", "toolId" to s("t1"), "toolName" to s("Read"), "input" to obj())),
            scoped(scope, 4, event("content", "messageId" to s("m1"), "text" to s("!"), "append" to b(true), "streamKind" to s("assistant"))),
            scoped(scope, 5, event("content", "messageId" to s("m2"), "text" to s("why"), "streamKind" to s("reasoning"))),
            scoped(scope, 6, event("content", "messageId" to s("m2"), "text" to s("?"), "append" to b(true), "streamKind" to s("reasoning"))),
        )

        val coalesced = ThreadEventCoalescer.coalesce(batch)
        assertEquals(listOf(2L, 3L, 4L, 6L), coalesced.map { it.sequence })
        assertEquals(2, coalesced.first().rawPayloads.size)

        var state = reduce(ThreadStoreState(), ThreadAction.Activate("mac-a", 4))
        coalesced.forEach { state = reduce(state, ThreadAction.Runtime(it)) }
        val thread = state.thread("mac-a", "thread-1")!!
        assertEquals(listOf("m-m1-assistant", "t-t1", "m-m2-reasoning"), thread.feed.map { it.id })
        assertEquals("Hello!", (thread.feed[0] as FeedItem.Text).text)
        assertEquals("why?", (thread.feed[2] as FeedItem.Text).text)
        assertEquals(6, thread.eventJournal.sumOf { it.rawPayloads.size })
    }

    @Test
    fun userEchoAndStableCardsDeduplicateWhileUpdatesReplaceInPlace() {
        var state = reduce(ThreadStoreState(), ThreadAction.Activate("mac-a", 1))
        val events = listOf(
            event("user.message", "text" to s("hello"), "origin" to s("origin-1"), "at" to n(1)),
            event("user.message", "text" to s("hello"), "origin" to s("origin-1"), "at" to n(1)),
            event("tool.started", "toolId" to s("tool-1"), "toolName" to s("Read"), "input" to obj()),
            event("tool.started", "toolId" to s("tool-1"), "toolName" to s("Read"), "input" to obj("path" to s("b"))),
            event("tool.completed", "toolId" to s("tool-1"), "output" to s("done")),
            event("file.edited", "turnId" to s("turn"), "fileEditId" to s("edit"), "repoRoot" to s("/repo"), "relPath" to s("a"), "changeKind" to s("modify"), "oldContent" to s("old"), "newContent" to s("one")),
            event("file.edited", "turnId" to s("turn"), "fileEditId" to s("edit"), "repoRoot" to s("/repo"), "relPath" to s("a"), "changeKind" to s("modify"), "oldContent" to s("old"), "newContent" to s("two")),
            event("todo.updated", "todoId" to s("todo"), "items" to arr(obj("text" to s("A"), "status" to s("pending")))),
            event("todo.updated", "todoId" to s("todo"), "items" to arr(obj("text" to s("A"), "status" to s("completed")))),
        )
        events.forEachIndexed { index, raw -> state = ingest(state, "mac-a", 1, index.toLong(), raw) }

        val feed = state.thread("mac-a", "thread-1")!!.feed
        assertEquals(4, feed.size)
        assertEquals("remote_origin-1", feed[0].id)
        assertEquals("done", (feed[1] as FeedItem.Tool).output)
        assertEquals("two", (feed[2] as FeedItem.FileEdit).newContent)
        assertEquals("completed", (feed[3] as FeedItem.Todo).items.single().status)
    }

    @Test
    fun aCutToolOutputIsMarkedAsAPreview() {
        var state = reduce(ThreadStoreState(), ThreadAction.Activate("mac-a", 1))
        listOf(
            event("tool.started", "toolId" to s("tool-1"), "toolName" to s("Bash"), "input" to obj()),
            event("tool.completed", "toolId" to s("tool-1"), "output" to s("start"), "preview" to b(true)),
        ).forEachIndexed { index, raw -> state = ingest(state, "mac-a", 1, index.toLong(), raw) }

        assertTrue((state.thread("mac-a", "thread-1")!!.feed.single() as FeedItem.Tool).preview)
    }

    @Test
    fun toolCompletionWithoutItsStartDoesNotCreateAnUnknownToolCard() {
        var state = reduce(ThreadStoreState(), ThreadAction.Activate("mac-a", 1))

        state = ingest(
            state,
            "mac-a",
            1,
            1,
            event("tool.completed", "toolId" to s("missing-start"), "output" to s("large diagnostic")),
        )

        val thread = state.thread("mac-a", "thread-1")!!
        assertTrue(thread.feed.filterIsInstance<FeedItem.Tool>().isEmpty())
        assertEquals(1, thread.eventJournal.size)
    }

    @Test
    fun everyKnownEventProjectsToFeedOrThreadMetadataWithoutDataLoss() {
        var state = reduce(ThreadStoreState(), ThreadAction.Activate("mac-a", 1))
        val events = allKnownEvents()
        events.forEachIndexed { index, raw -> state = ingest(state, "mac-a", 1, index.toLong() + 1, raw) }
        val thread = state.thread("mac-a", "thread-1")!!

        assertEquals(events.size, thread.eventJournal.sumOf { it.rawPayloads.size })
        assertEquals("idle", thread.status)
        assertEquals("session-1", thread.sessionId)
        assertEquals("codex", thread.provider)
        assertNull(thread.instanceId)
        assertEquals(50L, thread.usedTokens)
        assertEquals(100L, thread.maxTokens)
        assertEquals(40L, thread.inputTokens)
        assertEquals(10L, thread.outputTokens)
        assertEquals("Ship it", thread.promptSuggestion)
        assertEquals("gpt-5.6-luna", thread.resolvedModel)
        assertEquals(listOf("low", "high"), thread.availableVariants)
        assertEquals("high", thread.currentVariant)
        assertEquals(0, thread.unread)
        assertEquals("/worktree", thread.drift?.worktreePath)
        assertEquals("fable", thread.spendBlock?.model)
        assertTrue(thread.feed.any { it is FeedItem.Retry })
        assertTrue(thread.feed.any { it is FeedItem.Peer })
        assertTrue(thread.feed.any { it is FeedItem.Plan })
        assertTrue(thread.feed.any { it is FeedItem.Question && it.answers == listOf(listOf("A")) })
        assertTrue(thread.feed.any { it is FeedItem.Approval && it.state == "approve" })
        assertTrue(thread.feed.filterIsInstance<FeedItem.Text>().all { it.done })
        assertTrue(thread.feed.filterIsInstance<FeedItem.Tool>().all { it.state == "done" })
    }

    @Test
    fun liveTaskNotificationSplitsLikeTheTranscriptLineAndReplaysOntoOneRow() {
        var state = reduce(ThreadStoreState(), ThreadAction.Activate("mac-a", 1))
        val raw = event(
            "task.notification",
            "messageId" to s("task_u1"),
            "taskId" to s("bd5t7u1q8"),
            "status" to s("failed"),
            "summary" to s("Background command \"Build\" failed with exit code 144"),
            "outputFile" to s("/tmp/tasks/bd5t7u1q8.output"),
            "at" to n(5),
            "toolUseId" to s("toolu_1"),
        )
        state = ingest(state, "mac-a", 1, 1, raw)
        state = ingest(state, "mac-a", 1, 2, raw)

        val user = state.thread("mac-a", "thread-1")!!.feed.filterIsInstance<FeedItem.User>().single()
        assertTrue(user.fromTranscript)
        val transcript = "<task-notification>\n<task-id>bd5t7u1q8</task-id>\n<tool-use-id>toolu_1</tool-use-id>\n" +
            "<output-file>/tmp/tasks/bd5t7u1q8.output</output-file>\n<status>failed</status>\n" +
            "<summary>Background command \"Build\" failed with exit code 144</summary>\n</task-notification>"
        assertEquals(SyntheticUserMessage.split(transcript), SyntheticUserMessage.split(user.text))
    }

    @Test
    fun subagentToolCallsAndTextKeepTheirParentAndAnErrorResult() {
        var state = reduce(ThreadStoreState(), ThreadAction.Activate("mac-a", 1))
        state = reduce(
            state,
            ThreadAction.Runtime(
                ScopedThreadEvent(
                    ThreadEventScope("mac-a", 1), 1,
                    ThreadEventDecoder.decode(
                        event("tool.started", "toolId" to s("B"), "toolName" to s("Bash"), "input" to obj(), "parentToolCallId" to s("A")),
                    ),
                    nowMs = 1_000,
                ),
            ),
        )
        state = ingest(state, "mac-a", 1, 2, event("tool.completed", "toolId" to s("B"), "output" to s("Exit code 1"), "isError" to b(true)))
        state = ingest(state, "mac-a", 1, 3, event("tool.started", "toolId" to s("C"), "toolName" to s("Read"), "input" to obj()))
        state = ingest(state, "mac-a", 1, 4, event("tool.completed", "toolId" to s("C"), "output" to s("ok")))
        state = ingest(
            state, "mac-a", 1, 5,
            event("content", "messageId" to s("m"), "text" to s("sub"), "streamKind" to s("assistant"), "parentToolCallId" to s("A")),
        )

        val feed = state.thread("mac-a", "thread-1")!!.feed
        val sub = feed[0] as FeedItem.Tool
        assertEquals("A", sub.parentToolCallId)
        assertTrue(sub.isError)
        assertEquals(1_000L, sub.startedAt)
        val own = feed[1] as FeedItem.Tool
        assertNull(own.parentToolCallId)
        assertFalse(own.isError)
        assertEquals("A", (feed[2] as FeedItem.Text).parentToolCallId)
    }

    @Test
    fun modelUnavailableAppendsAFriendlyNoticeWithTheDroppedModelName() {
        var state = reduce(ThreadStoreState(), ThreadAction.Activate("mac-a", 1))
        state = ingest(state, "mac-a", 1, 1, event("model.unavailable", "model" to s("claude-opus-4-7")))

        val notices = state.thread("mac-a", "thread-1")!!.feed.filterIsInstance<FeedItem.RawNotice>()
        assertEquals(1, notices.size)
        assertEquals("model.unavailable", notices.single().eventType)
        assertEquals(
            "claude-opus-4-7 is not available on this account any more. This chat now uses the default model.",
            notices.single().text,
        )
    }

    @Test
    fun aMalformedEventAppendsAVisibleRawNoticeAndAnUnknownOneDoesNot() {
        var state = reduce(ThreadStoreState(), ThreadAction.Activate("mac-a", 1))
        state = ingest(state, "mac-a", 1, 1, event("provider.future", "payload" to n(3)))
        state = ingest(state, "mac-a", 1, 2, event("content", "text" to s("bad")))

        val notices = state.thread("mac-a", "thread-1")!!.feed.filterIsInstance<FeedItem.RawNotice>()
        assertEquals(1, notices.size)
        assertTrue(notices.single().text.contains("Malformed content"))
    }

    @Test
    fun replayGapBuffersLiveEventsThenReplacesAndReplaysInFifoOrder() {
        var state = reduce(ThreadStoreState(), ThreadAction.Activate("mac-a", 7))
        state = reduce(
            state,
            ThreadAction.InstallSnapshot(
                ThreadEventScope("mac-a", 7),
                ThreadSnapshot("thread-1", listOf(FeedItem.User("history-old", "old", 1))),
            ),
        )
        state = reduce(state, ThreadAction.ReplayGap(ThreadEventScope("mac-a", 7)))
        state = ingest(state, "mac-a", 7, 11, event("content", "messageId" to s("live"), "text" to s("A"), "streamKind" to s("assistant")))
        state = ingest(state, "mac-a", 7, 12, event("tool.started", "toolId" to s("live-tool"), "toolName" to s("Read"), "input" to obj()))
        state = ingest(state, "mac-a", 7, 13, event("content", "messageId" to s("live"), "text" to s("B"), "append" to b(true), "streamKind" to s("assistant")))

        val waiting = state.thread("mac-a", "thread-1")!!
        assertTrue(waiting.awaitingReseed)
        assertEquals(listOf("history-old", "m-live-assistant", "t-live-tool"), waiting.feed.map { it.id })
        assertEquals(3, waiting.bufferedEvents.sumOf { it.rawPayloads.size })

        state = reduce(
            state,
            ThreadAction.InstallSnapshot(
                ThreadEventScope("mac-a", 7),
                ThreadSnapshot("thread-1", listOf(FeedItem.User("history-new", "new", 2))),
            ),
        )
        val reseeded = state.thread("mac-a", "thread-1")!!
        assertFalse(reseeded.awaitingReseed)
        assertEquals(listOf("history-new", "m-live-assistant", "t-live-tool"), reseeded.feed.map { it.id })
        assertEquals("AB", (reseeded.feed[1] as FeedItem.Text).text)
        assertTrue(reseeded.bufferedEvents.isEmpty())
    }

    @Test
    fun replayGapDoesNotAddABufferedTaskNotificationBesideItsTranscriptRow() {
        val transcript = "<task-notification>\n<task-id>t1</task-id>\n<tool-use-id>toolu_1</tool-use-id>\n" +
            "<status>failed</status>\n<summary>Build failed</summary>\n</task-notification>"
        fun notice(at: Long, uuid: String) = event(
            "task.notification", "messageId" to s("task_$uuid"), "taskId" to s("t1"),
            "status" to s("failed"), "summary" to s("Build failed"), "at" to n(at),
        )
        var state = reduce(ThreadStoreState(), ThreadAction.Activate("mac-a", 7))
        state = reduce(state, ThreadAction.InstallSnapshot(ThreadEventScope("mac-a", 7), ThreadSnapshot("thread-1", emptyList())))
        state = ingest(state, "mac-a", 7, 10, notice(50_000, "u1"))
        state = reduce(state, ThreadAction.ReplayGap(ThreadEventScope("mac-a", 7)))
        state = ingest(state, "mac-a", 7, 10, notice(50_000, "u1"))
        // The transcript line was stamped when a turn consumed the notice, just after it.
        state = reduce(
            state,
            ThreadAction.InstallSnapshot(
                ThreadEventScope("mac-a", 7),
                ThreadSnapshot("thread-1", listOf(FeedItem.User("h-line-uuid", transcript, 50_070, fromTranscript = true))),
            ),
        )
        assertEquals(listOf("h-line-uuid"), state.thread("mac-a", "thread-1")!!.feed.map { it.id })

        // The same subagent finishing again later is a new notice, not the old row.
        state = ingest(state, "mac-a", 7, 11, notice(900_000, "u2"))
        assertEquals(listOf("h-line-uuid", "task_u2"), state.thread("mac-a", "thread-1")!!.feed.map { it.id })
    }

    @Test
    fun storedTaskNoticeInHistoryAbsorbsTheBufferedAndReplayedLiveNotice() {
        // No transcript line: the backend's history carries the notice it stored for the live event.
        val stored = ChatMessage(
            id = "tasknotice_thread-1:task_u1",
            role = "user",
            content = SyntheticUserMessage.taskNotificationText("t1", "failed", "Build failed", null),
            timestamp = 50_000,
            raw = JsonObject(linkedMapOf()),
        )
        val snapshot = LoadedSessionSnapshotMapper.map(
            "thread-1",
            LoadedSession(messages = listOf(stored), meta = null, total = null, truncated = null, raw = JsonObject(linkedMapOf())),
        )
        val notice = event(
            "task.notification", "messageId" to s("task_u1"), "taskId" to s("t1"),
            "status" to s("failed"), "summary" to s("Build failed"), "at" to n(50_000),
        )
        var state = reduce(ThreadStoreState(), ThreadAction.Activate("mac-a", 7))
        state = reduce(state, ThreadAction.InstallSnapshot(ThreadEventScope("mac-a", 7), ThreadSnapshot("thread-1", emptyList())))
        state = ingest(state, "mac-a", 7, 10, notice)
        state = reduce(state, ThreadAction.ReplayGap(ThreadEventScope("mac-a", 7)))
        state = ingest(state, "mac-a", 7, 10, notice)
        state = reduce(state, ThreadAction.InstallSnapshot(ThreadEventScope("mac-a", 7), snapshot))
        assertEquals(listOf("h-tasknotice_thread-1:task_u1"), state.thread("mac-a", "thread-1")!!.feed.map { it.id })

        // A resume replay after the re-seed lands on the stored row too.
        state = ingest(state, "mac-a", 7, 11, notice)
        val feed = state.thread("mac-a", "thread-1")!!.feed
        assertEquals(listOf("h-tasknotice_thread-1:task_u1"), feed.map { it.id })
        assertTrue((feed.single() as FeedItem.User).fromTranscript)
    }

    @Test
    fun aTaskThatReportsTwiceKeepsBothStoredNoticesAcrossAReseed() {
        // A Monitor notices once per event, then once when its stream ends; both are stored.
        fun stored(uuid: String, summary: String, at: Long) = ChatMessage(
            id = "tasknotice_thread-1:task_$uuid",
            role = "user",
            content = SyntheticUserMessage.taskNotificationText("m1", "completed", summary, null),
            timestamp = at,
            raw = JsonObject(linkedMapOf()),
        )
        fun live(uuid: String, summary: String, at: Long) = event(
            "task.notification", "messageId" to s("task_$uuid"), "taskId" to s("m1"),
            "status" to s("completed"), "summary" to s(summary), "at" to n(at),
        )
        val snapshot = LoadedSessionSnapshotMapper.map(
            "thread-1",
            LoadedSession(
                messages = listOf(stored("u1", "Monitor event: deploy", 1_000), stored("u2", "Monitor deploy stream ended", 1_500)),
                meta = null, total = null, truncated = null, raw = JsonObject(linkedMapOf()),
            ),
        )
        var state = reduce(ThreadStoreState(), ThreadAction.Activate("mac-a", 7))
        state = reduce(state, ThreadAction.InstallSnapshot(ThreadEventScope("mac-a", 7), ThreadSnapshot("thread-1", emptyList())))
        state = reduce(state, ThreadAction.ReplayGap(ThreadEventScope("mac-a", 7)))
        state = ingest(state, "mac-a", 7, 10, live("u1", "Monitor event: deploy", 1_000))
        state = ingest(state, "mac-a", 7, 11, live("u2", "Monitor deploy stream ended", 1_500))
        state = reduce(state, ThreadAction.InstallSnapshot(ThreadEventScope("mac-a", 7), snapshot))
        assertEquals(
            listOf("h-tasknotice_thread-1:task_u1", "h-tasknotice_thread-1:task_u2"),
            state.thread("mac-a", "thread-1")!!.feed.map { it.id },
        )
    }

    @Test
    fun bufferedTaskNotificationMatchesAPaddedSummaryButNotARowOutsideTheWindow() {
        val transcript = "<task-notification>\n<task-id>t1</task-id>\n<status>failed</status>\n" +
            "<summary>Build failed</summary>\n</task-notification>"
        // The transcript parser trims tag values, so a padded live summary is the same notice.
        val notice = event(
            "task.notification", "messageId" to s("task_u1"), "taskId" to s("t1"),
            "status" to s("failed"), "summary" to s("Build failed  \n"), "at" to n(50_000),
        )
        fun reseededIds(rowAt: Long): List<String> {
            var state = reduce(ThreadStoreState(), ThreadAction.Activate("mac-a", 7))
            state = reduce(state, ThreadAction.InstallSnapshot(ThreadEventScope("mac-a", 7), ThreadSnapshot("thread-1", emptyList())))
            state = reduce(state, ThreadAction.ReplayGap(ThreadEventScope("mac-a", 7)))
            state = ingest(state, "mac-a", 7, 10, notice)
            state = reduce(
                state,
                ThreadAction.InstallSnapshot(
                    ThreadEventScope("mac-a", 7),
                    ThreadSnapshot("thread-1", listOf(FeedItem.User("h-line", transcript, rowAt, fromTranscript = true))),
                ),
            )
            return state.thread("mac-a", "thread-1")!!.feed.map { it.id }
        }
        assertEquals(listOf("h-line"), reseededIds(50_070))
        // A later row with equal fields is a different notice, so the buffered one stays.
        assertEquals(listOf("h-line", "task_u1"), reseededIds(56_000))
    }

    @Test
    fun replayGapCollapsesSnapshotAndBufferedEchoForTheSamePhoneOrigin() {
        val image = MessageImage(
            "data:image/png;base64,AAA",
            "image/png",
            null,
        )
        var state = reduce(ThreadStoreState(), ThreadAction.Activate("mac-a", 7))
        state = reduce(state, ThreadAction.ReplayGap(ThreadEventScope("mac-a", 7)))
        state = ingest(
            state,
            "mac-a",
            7,
            11,
            event(
                "user.message",
                "text" to s("photo"),
                "origin" to s("origin-1"),
                "images" to arr(obj("url" to s(image.url), "mimeType" to s("image/png"))),
                "at" to n(2),
            ),
        )

        state = reduce(
            state,
            ThreadAction.InstallSnapshot(
                ThreadEventScope("mac-a", 7),
                ThreadSnapshot(
                    "thread-1",
                    listOf(FeedItem.User("h-remote_origin-1", "photo", 2, listOf(image))),
                ),
            ),
        )

        val users = state.thread("mac-a", "thread-1")!!.feed.filterIsInstance<FeedItem.User>()
        assertEquals(1, users.size)
        assertEquals("remote_origin-1", users.single().id)
        assertEquals(image.url, users.single().images.single().url)
    }

    @Test
    fun ordinarySnapshotNeverReplacesLiveStateAndWrongGenerationCannotSatisfyGap() {
        var state = reduce(ThreadStoreState(), ThreadAction.Activate("mac-a", 2))
        state = ingest(state, "mac-a", 2, 1, event("user.message", "text" to s("live"), "at" to n(1)))
        state = reduce(state, ThreadAction.InstallSnapshot(ThreadEventScope("mac-a", 2), ThreadSnapshot("thread-1", listOf(FeedItem.User("history", "history", 0)))))
        assertEquals(listOf("remote_1"), state.thread("mac-a", "thread-1")!!.feed.map { it.id })

        state = reduce(state, ThreadAction.ReplayGap(ThreadEventScope("mac-a", 2)))
        state = reduce(state, ThreadAction.InstallSnapshot(ThreadEventScope("mac-a", 1), ThreadSnapshot("thread-1", listOf(FeedItem.User("wrong", "wrong", 0)))))
        assertTrue(state.thread("mac-a", "thread-1")!!.awaitingReseed)
    }

    @Test
    fun postGapEventForPreviouslyUnknownThreadWaitsForSnapshotAndCompletionBarrier() {
        var state = reduce(ThreadStoreState(), ThreadAction.Activate("mac-a", 8))
        state = reduce(state, ThreadAction.ReplayGap(ThreadEventScope("mac-a", 8)))
        val otherThread = eventFor(
            "thread-new",
            "content",
            "messageId" to s("live"),
            "text" to s("after-gap"),
            "streamKind" to s("assistant"),
        )
        state = ingest(state, "mac-a", 8, 1, otherThread)

        val waiting = state.thread("mac-a", "thread-new")!!
        assertTrue(waiting.awaitingReseed)
        assertEquals("after-gap", (waiting.feed.single() as FeedItem.Text).text)
        assertEquals(1, waiting.bufferedEvents.size)
        assertTrue(ThreadEventScope("mac-a", 8) in state.reseedingConnections)

        state = reduce(
            state,
            ThreadAction.InstallSnapshot(
                ThreadEventScope("mac-a", 8),
                ThreadSnapshot("thread-new", listOf(FeedItem.User("history", "before-gap", 0))),
            ),
        )
        state = reduce(state, ThreadAction.CompleteReseed(ThreadEventScope("mac-a", 8)))

        assertEquals(listOf("history", "m-live-assistant"), state.thread("mac-a", "thread-new")!!.feed.map { it.id })
        assertFalse(ThreadEventScope("mac-a", 8) in state.reseedingConnections)
    }

    @Test
    fun completionBarrierCannotOpenWhileANewlyDiscoveredThreadStillAwaitsSnapshot() {
        var state = reduce(ThreadStoreState(), ThreadAction.Activate("mac-a", 8))
        state = reduce(state, ThreadAction.ReplayGap(ThreadEventScope("mac-a", 8)))
        state = ingest(
            state,
            "mac-a",
            8,
            1,
            eventFor("thread-new", "status", "status" to s("running")),
        )

        state = reduce(state, ThreadAction.CompleteReseed(ThreadEventScope("mac-a", 8)))

        assertTrue(ThreadEventScope("mac-a", 8) in state.reseedingConnections)
        assertTrue(state.thread("mac-a", "thread-new")!!.awaitingReseed)
    }

    @Test
    fun viewingThreadDoesNotIncrementUnreadButBackgroundThreadDoesOncePerMessage() {
        var state = reduce(ThreadStoreState(), ThreadAction.Activate("mac-a", 1))
        state = reduce(state, ThreadAction.SetViewing("mac-a", "thread-1", true))
        state = ingest(state, "mac-a", 1, 1, event("content", "messageId" to s("visible"), "text" to s("A"), "streamKind" to s("assistant")))
        state = ingest(state, "mac-a", 1, 2, event("content", "messageId" to s("visible"), "text" to s("B"), "append" to b(true), "streamKind" to s("assistant")))
        assertEquals(0, state.thread("mac-a", "thread-1")!!.unread)

        state = reduce(state, ThreadAction.SetViewing("mac-a", "thread-1", false))
        state = ingest(state, "mac-a", 1, 3, event("content", "messageId" to s("background"), "text" to s("C"), "streamKind" to s("assistant")))
        state = ingest(state, "mac-a", 1, 4, event("content", "messageId" to s("background"), "text" to s("D"), "append" to b(true), "streamKind" to s("assistant")))
        assertEquals(1, state.thread("mac-a", "thread-1")!!.unread)

        state = reduce(state, ThreadAction.SetViewing("mac-a", "thread-1", true))
        assertEquals(0, state.thread("mac-a", "thread-1")!!.unread)
    }

    private fun allKnownEvents(): List<JsonObject> = listOf(
        event("content", "messageId" to s("m1"), "text" to s("answer"), "streamKind" to s("assistant")),
        event("content", "messageId" to s("m2"), "text" to s("thought"), "streamKind" to s("reasoning")),
        event("content", "messageId" to s("m3"), "text" to s("draft"), "streamKind" to s("plan")),
        event("user.message", "text" to s("hi"), "at" to n(1)),
        event("tool.started", "toolId" to s("tool"), "toolName" to s("Read"), "input" to obj()),
        event("tool.completed", "toolId" to s("tool"), "output" to s("ok")),
        event("tool.denied", "toolName" to s("Write"), "reason" to s("denied"), "mode" to s("plan")),
        event("request.opened", "requestId" to s("request"), "requestType" to s("tool"), "toolName" to s("Bash"), "detail" to s("run")),
        event("request.closed", "requestId" to s("request"), "decision" to s("approve")),
        event("turn.retrying", "turnId" to s("turn"), "message" to s("retry")),
        event("error", "message" to s("failed"), "turnId" to s("turn")),
        event("status", "status" to s("running")),
        event("session", "sessionId" to s("session-1")),
        event("session.provider", "provider" to s("codex"), "instanceId" to JsonNull, "instanceName" to JsonNull),
        event("context_window", "usedTokens" to n(44), "maxTokens" to n(100), "model" to s("gpt-5.6-luna"), "costUsd" to n("0.5")),
        event("model.variants", "modelId" to s("gpt-5.6-luna"), "availableVariants" to arr(s("low"), s("high")), "currentVariant" to s("high")),
        event("model.unavailable", "model" to s("claude-opus-4-7")),
        event("plan.proposed", "planId" to s("plan"), "planMarkdown" to s("# Plan")),
        event("question.asked", "requestId" to s("question"), "questions" to arr(question())),
        event("question.answered", "requestId" to s("question"), "answers" to arr(arr(s("A")))),
        event("file.edited", "turnId" to s("turn"), "fileEditId" to s("edit"), "repoRoot" to s("/repo"), "relPath" to s("a"), "changeKind" to s("modify"), "oldContent" to s("old"), "newContent" to s("new")),
        event("worktree.drift", "worktreePath" to s("/worktree"), "branch" to s("sb/test")),
        event("spend.blocked", "instanceId" to JsonNull, "model" to s("fable"), "reason" to s("disabled"), "scope" to s("not-provisioned"), "resetsAtMs" to JsonNull),
        event("thread.read", "at" to n(3)),
        event("peer.message", "direction" to s("received"), "initiator" to s("agent"), "messageId" to s("peer"), "peerThreadId" to s("other"), "peerLabel" to s("Other"), "text" to s("hello"), "at" to n(4)),
        event("todo.updated", "todoId" to s("todo"), "items" to arr(obj("text" to s("Ship"), "status" to s("completed")))),
        event("task.notification", "messageId" to s("task_u1"), "taskId" to s("t1"), "status" to s("failed"), "summary" to s("Build failed"), "at" to n(5)),
        event("turn.completed", "turnId" to s("turn"), "costUsd" to n("0.6"), "usedTokens" to n(50), "maxTokens" to n(100), "numTurns" to n(1), "durationMs" to n(1200), "inputTokens" to n(40), "outputTokens" to n(10)),
        event("prompt.suggestion", "text" to s("Ship it")),
    )

    private fun question() = obj(
        "id" to s("choice"), "header" to s("Choose"), "question" to s("Which?"),
        "options" to arr(obj("label" to s("A"))), "multiSelect" to b(false),
    )

    private fun reduce(state: ThreadStoreState, action: ThreadAction) = ThreadStoreReducer.reduce(state, action)

    @Test
    fun replayedErrorAndNoticeEventsDoNotDuplicateFeedIds() {
        var state = reduce(ThreadStoreState(), ThreadAction.Activate("mac-a", 1))
        val failure = event("error", "message" to s("boom"), "turnId" to s("turn-1"))
        // Malformed, not unknown: an event this build does not know draws no row.
        val malformed = event("content", "text" to s("bad"))

        state = ingest(state, "mac-a", 1, 1, failure)
        state = ingest(state, "mac-a", 1, 1, failure)
        state = ingest(state, "mac-a", 1, 2, malformed)
        state = ingest(state, "mac-a", 1, 2, malformed)

        val feed = state.thread("mac-a", "thread-1")!!.feed
        assertEquals(feed.size, feed.map { it.id }.toSet().size)
        assertEquals(1, feed.filterIsInstance<FeedItem.Error>().size)
        assertEquals(1, feed.filterIsInstance<FeedItem.RawNotice>().size)
    }

    @Test
    fun identicalErrorsAtDifferentSequencesStayDistinct() {
        var state = reduce(ThreadStoreState(), ThreadAction.Activate("mac-a", 1))
        val failure = event("error", "message" to s("boom"), "turnId" to s("turn-1"))

        state = ingest(state, "mac-a", 1, 1, failure)
        state = ingest(state, "mac-a", 1, 2, failure)

        val feed = state.thread("mac-a", "thread-1")!!.feed
        assertEquals(2, feed.filterIsInstance<FeedItem.Error>().size)
        assertEquals(feed.size, feed.map { it.id }.toSet().size)
    }

    @Test
    fun unsequencedIdenticalDenialsStayDistinctRows() {
        var state = reduce(ThreadStoreState(), ThreadAction.Activate("mac-a", 1))
        val denial = event(
            "tool.denied",
            "toolName" to s("Bash"),
            "reason" to s("Plan mode blocks Bash"),
            "mode" to s("plan"),
        )

        state = ingestUnsequenced(state, "mac-a", 1, denial)
        state = ingestUnsequenced(state, "mac-a", 1, denial)

        val feed = state.thread("mac-a", "thread-1")!!.feed
        assertEquals(2, feed.filterIsInstance<FeedItem.Denial>().size)
        assertEquals(feed.size, feed.map { it.id }.toSet().size)
    }

    @Test
    fun unsequencedIdenticalErrorsStayDistinctRows() {
        var state = reduce(ThreadStoreState(), ThreadAction.Activate("mac-a", 1))
        val failure = event("error", "message" to s("boom"), "turnId" to s("turn-1"))

        state = ingestUnsequenced(state, "mac-a", 1, failure)
        state = ingestUnsequenced(state, "mac-a", 1, failure)

        val feed = state.thread("mac-a", "thread-1")!!.feed
        assertEquals(2, feed.filterIsInstance<FeedItem.Error>().size)
        assertEquals(feed.size, feed.map { it.id }.toSet().size)
    }

    @Test
    fun liveSystemRowEventsLandOnTheHistoryRowAndASentUpdateReplacesIt() {
        var state = reduce(ThreadStoreState(), ThreadAction.Activate("mac-a", 1))
        val refused = arrayOf(
            "messageId" to s("pu_1"), "peerThreadId" to s("agent_2"), "peerLabel" to s("Roadmap"),
            "fromLabel" to s("Docs"), "reason" to s("link-expired"), "text" to s("Found it"),
            "notify" to b(true), "at" to n(1),
        )
        state = ingest(state, "mac-a", 1, 1, event("peer.undelivered", *refused, "sent" to b(false)))
        state = ingest(state, "mac-a", 1, 2, event("peer.undelivered", *refused, "sent" to b(true)))
        state = ingest(
            state, "mac-a", 1, 3,
            event("approval.result", "messageId" to s("apr_1"), "requestId" to s("sbmcp_1"), "content" to s("[[sb:approval-result]] {}"), "at" to n(2)),
        )

        val rows = state.thread("mac-a", "thread-1")!!.feed.filterIsInstance<FeedItem.RawNotice>()
        assertEquals(listOf("h-pu_1", "h-apr_1"), rows.map { it.id })
        assertTrue(rows.all { it.eventType == SystemMarkers.ROW_EVENT_TYPE })
        assertEquals(PeerUndelivered("agent_2", "Roadmap", "link-expired", "Found it", true), SystemMarkers.undelivered(rows[0].text))
    }

    @Test
    fun aSecretCardKeepsItsPayloadAndGoesWhenItsResultRowArrives() {
        var state = reduce(ThreadStoreState(), ThreadAction.Activate("mac-a", 1))
        val card = JsonObject(linkedMapOf("name" to s("TAILSCALE_AUTHKEY"), "title" to s("Tailscale key"), "instructions" to s("Open the admin page"), "ttl" to s("24h")))
        state = ingest(
            state, "mac-a", 1, 1,
            event("request.opened", "requestId" to s("sbsec_1"), "requestType" to s("tool"), "toolName" to s("request_secret"), "detail" to s("An agent asks for a secret."), "secretRequest" to card),
        )
        val opened = state.thread("mac-a", "thread-1")!!.feed.single() as FeedItem.Approval
        assertEquals("TAILSCALE_AUTHKEY", opened.secretRequest?.name)

        val content = "[[sb:approval-result]] {\"requestId\":\"sbsec_1\",\"title\":\"Secret TAILSCALE_AUTHKEY\",\"outcome\":\"declined\",\"text\":\"x\",\"delivery\":\"turn\"}"
        state = ingest(state, "mac-a", 1, 2, event("approval.result", "messageId" to s("apr_sbsec_1"), "requestId" to s("sbsec_1"), "content" to s(content), "at" to n(2)))

        val feed = state.thread("mac-a", "thread-1")!!.feed
        assertEquals(listOf("h-apr_sbsec_1"), feed.map { it.id })
        assertEquals(SystemRowView.Notice("Declined TAILSCALE_AUTHKEY", ""), SystemMarkers.view((feed.single() as FeedItem.RawNotice).text))
    }

    @Test
    fun anAgentCardGoesWhenItsResultRowArrives() {
        var state = reduce(ThreadStoreState(), ThreadAction.Activate("mac-a", 1))
        state = ingest(
            state, "mac-a", 1, 1,
            event("request.opened", "requestId" to s("sbmcp_4"), "requestType" to s("tool"), "toolName" to s("mcp__switchboard__rerun_check"), "detail" to s("integration")),
        )
        assertEquals(listOf("a-sbmcp_4"), state.thread("mac-a", "thread-1")!!.feed.map { it.id })

        val content = "[[sb:approval-result]] {\"requestId\":\"sbmcp_4\",\"title\":\"Re-run a failed check\",\"outcome\":\"done\",\"text\":\"Re-running integration.\",\"delivery\":\"turn\"}"
        state = ingest(state, "mac-a", 1, 2, event("approval.result", "messageId" to s("apr_sbmcp_4"), "requestId" to s("sbmcp_4"), "content" to s(content), "at" to n(2)))

        val feed = state.thread("mac-a", "thread-1")!!.feed
        assertEquals(listOf("h-apr_sbmcp_4"), feed.map { it.id })
        assertEquals(
            SystemRowView.Notice("Re-run a failed check · Done", "Re-running integration."),
            SystemMarkers.view((feed.single() as FeedItem.RawNotice).text),
        )
    }

    @Test
    fun aLiveUsageLimitErrorBecomesTheStoredUsageLimitRow() {
        var state = reduce(ThreadStoreState(), ThreadAction.Activate("mac-a", 1))
        val raw = "Individual quota reached. Resets in 47m0s."
        state = ingest(
            state, "mac-a", 1, 1,
            event(
                "error", "message" to s(raw), "turnId" to s("turn"),
                "usageLimitRow" to obj("agent" to s("Antigravity"), "resetAt" to n(1797146220000)),
            ),
        )
        val thread = state.thread("mac-a", "thread-1")!!
        assertEquals("error", thread.status)
        val row = thread.feed.single() as FeedItem.RawNotice
        assertEquals(SystemMarkers.ROW_EVENT_TYPE, row.eventType)
        val expected = UsageLimitRow("Antigravity", 1797146220000, raw)
        assertEquals(SystemRowView.UsageLimit(expected), SystemMarkers.view(row.text))
        assertEquals(ThreadRowPresentation.UsageLimit(row.id, expected), ThreadPresenter.row(row))
    }

    @Test
    fun aPlainErrorStaysAnErrorRow() {
        var state = reduce(ThreadStoreState(), ThreadAction.Activate("mac-a", 1))
        state = ingest(state, "mac-a", 1, 1, event("error", "message" to s("failed"), "usageLimitRow" to obj("agent" to s("Antigravity"))))
        assertEquals("failed", (state.thread("mac-a", "thread-1")!!.feed.single() as FeedItem.Error).message)
    }

    @Test
    fun aForkSummaryCardUpdatesInPlaceAndGoesAwayWhenDiscarded() {
        var state = reduce(ThreadStoreState(), ThreadAction.Activate("mac-a", 1))
        val pending = "[[sb:merge-back]] {\"id\":\"mb1\",\"fork\":\"f\",\"forkTitle\":\"paging\",\"state\":\"pending\",\"turns\":1,\"omittedTurns\":0,\"files\":[],\"moreFiles\":0,\"text\":\"x\"}"
        val delivered = pending.replace("\"pending\"", "\"delivered\"")
        state = ingest(state, "mac-a", 1, 1, event("merge-back.row", "messageId" to s("mergeback_mb1"), "content" to s(pending), "at" to n(1)))
        state = ingest(state, "mac-a", 1, 2, event("merge-back.row", "messageId" to s("mergeback_mb1"), "content" to s(delivered), "at" to n(2)))

        val rows = state.thread("mac-a", "thread-1")!!.feed.filterIsInstance<FeedItem.RawNotice>()
        assertEquals(listOf("h-mergeback_mb1"), rows.map { it.id })
        assertEquals(SystemRowView.Notice("From fork \"paging\" · Sent with your message", "1 turn since the fork point or the last send"), SystemMarkers.view(rows[0].text))

        state = ingest(state, "mac-a", 1, 3, event("merge-back.row", "messageId" to s("mergeback_mb1"), "content" to JsonNull, "at" to n(3)))
        assertTrue(state.thread("mac-a", "thread-1")!!.feed.none { it.id == "h-mergeback_mb1" })
    }

    @Test
    fun aParentTurnCarryingChildUpdatesKeepsOnlyWhatTheUserTyped() {
        var state = reduce(ThreadStoreState(), ThreadAction.Activate("mac-a", 1))
        val turn = listOf(
            "<switchboard-hub-update>",
            "Parser fix (reported): Split the blocks out.",
            "read_child { childId: \"agent_1\", at: \"call_7\" }",
            "transcript: /Users/me/.claude/projects/a.jsonl",
            "</switchboard-hub-update>",
            "",
            "thanks, now ship it",
        ).joinToString("\n")
        state = ingest(state, "mac-a", 1, 1, event("user.message", "text" to s(turn), "at" to n(1), "origin" to s("desktop-1")))

        val user = state.thread("mac-a", "thread-1")!!.feed.single() as FeedItem.User
        assertTrue(user.fromTranscript)
        val row = ThreadPresenter.rows(user).single() as ThreadRowPresentation.User
        assertEquals("thanks, now ship it", row.source.text)
    }

    @Test
    fun anEventThisBuildDoesNotKnowDrawsNoRow() {
        var state = reduce(ThreadStoreState(), ThreadAction.Activate("mac-a", 1))
        state = ingest(state, "mac-a", 1, 1, event("hub.children-changed"))

        assertEquals(emptyList<FeedItem>(), state.thread("mac-a", "thread-1")!!.feed)
    }

    private fun ingestUnsequenced(state: ThreadStoreState, connectionId: String, generation: Long, raw: JsonObject) =
        reduce(
            state,
            ThreadAction.Runtime(
                ScopedThreadEvent(ThreadEventScope(connectionId, generation), null, ThreadEventDecoder.decode(raw)),
            ),
        )

    private fun ingest(state: ThreadStoreState, connectionId: String, generation: Long, sequence: Long, raw: JsonObject) =
        reduce(state, ThreadAction.Runtime(scoped(ThreadEventScope(connectionId, generation), sequence, raw)))

    private fun scoped(scope: ThreadEventScope, sequence: Long, raw: JsonObject) =
        ScopedThreadEvent(scope, sequence, ThreadEventDecoder.decode(raw))

    private fun event(type: String, vararg fields: Pair<String, JsonValue>) =
        obj("type" to s(type), "threadId" to s("thread-1"), *fields, "future" to s("kept"))

    private fun eventFor(threadId: String, type: String, vararg fields: Pair<String, JsonValue>) =
        obj("type" to s(type), "threadId" to s(threadId), *fields, "future" to s("kept"))

    private fun obj(vararg fields: Pair<String, JsonValue>) = JsonObject(linkedMapOf(*fields))
    private fun arr(vararg values: JsonValue) = JsonArray(values.toList())
    private fun s(value: String) = JsonString(value)
    private fun b(value: Boolean) = JsonBoolean(value)
    private fun n(value: Long) = JsonNumber(value.toString())
    private fun n(value: String) = JsonNumber(value)
}
