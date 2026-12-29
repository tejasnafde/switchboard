package app.switchboard.mobile.data.thread

import app.switchboard.mobile.domain.composer.ComposerAttachment
import app.switchboard.mobile.domain.composer.ComposerDraft
import app.switchboard.mobile.domain.composer.ComposerDraftKey
import app.switchboard.mobile.domain.outbox.EnqueueResult
import app.switchboard.mobile.domain.outbox.OutboxDeliveryState
import app.switchboard.mobile.domain.outbox.OutgoingTurnDraft
import app.switchboard.mobile.domain.outbox.QueuedTurn
import app.switchboard.mobile.domain.outbox.StagedAttachment
import app.switchboard.mobile.domain.remote.ApprovalDecision
import app.switchboard.mobile.domain.remote.ArchiveConversationResult
import app.switchboard.mobile.domain.remote.ChatMessage
import app.switchboard.mobile.domain.remote.CommandBody
import app.switchboard.mobile.domain.remote.LoadedSession
import app.switchboard.mobile.domain.remote.MarkReadResult
import app.switchboard.mobile.domain.remote.ModelOption
import app.switchboard.mobile.domain.remote.ProviderSkill
import app.switchboard.mobile.domain.remote.ProviderInstance
import app.switchboard.mobile.domain.remote.ProviderInstanceSwitchRequest
import app.switchboard.mobile.domain.remote.ProviderInstanceSwitchResult
import app.switchboard.mobile.domain.remote.RemoteOutcome
import app.switchboard.mobile.domain.remote.RemoteRequestKey
import app.switchboard.mobile.domain.remote.RemoteResponse
import app.switchboard.mobile.domain.remote.RuntimeMode
import app.switchboard.mobile.domain.remote.SessionMeta
import app.switchboard.mobile.domain.thread.FeedItem
import app.switchboard.mobile.domain.thread.FORK_MERGE_BACK_CAPABILITY
import app.switchboard.mobile.domain.thread.HostWriteCards
import app.switchboard.mobile.domain.thread.HostWriteResponse
import app.switchboard.mobile.domain.thread.LIMIT_AUTO_RESUME_CAPABILITY
import app.switchboard.mobile.domain.thread.LimitResumeNowResult
import app.switchboard.mobile.domain.thread.ChildState
import app.switchboard.mobile.domain.thread.HUB_CHILDREN_CAPABILITY
import app.switchboard.mobile.domain.thread.SUBAGENT_TREE_CAPABILITY
import app.switchboard.mobile.domain.thread.SubagentNodeKind
import app.switchboard.mobile.domain.thread.SubagentNodeStatus
import app.switchboard.mobile.domain.thread.SubagentTree
import app.switchboard.mobile.domain.thread.SubagentTreeNode
import app.switchboard.mobile.domain.thread.HUB_REMOTE_CHILDREN_CAPABILITY
import app.switchboard.mobile.domain.thread.HubChatRef
import app.switchboard.mobile.domain.thread.HubChatView
import app.switchboard.mobile.domain.thread.HubChildPhase
import app.switchboard.mobile.domain.thread.HubChildView
import app.switchboard.mobile.domain.thread.HubRemoteChild
import app.switchboard.mobile.domain.thread.ParentState
import app.switchboard.mobile.domain.thread.LimitState
import app.switchboard.mobile.domain.thread.MergeBackActionResult
import app.switchboard.mobile.domain.thread.MergeBackPreview
import app.switchboard.mobile.domain.remote.ForkLineageMetadata
import app.switchboard.mobile.domain.thread.QueuedTurnActionResult
import app.switchboard.mobile.domain.thread.QueuedTurnSummary
import app.switchboard.mobile.domain.thread.TurnDelivery
import app.switchboard.mobile.ui.thread.toComposerPresentation
import app.switchboard.mobile.ui.thread.toHeldPresentation
import app.switchboard.mobile.domain.thread.ThreadEventScope
import app.switchboard.mobile.platform.protocol.Cancelable
import app.switchboard.mobile.domain.thread.ExpiredRequests
import app.switchboard.mobile.protocol.JsonBoolean
import app.switchboard.mobile.protocol.JsonNumber
import app.switchboard.mobile.protocol.JsonObject
import app.switchboard.mobile.protocol.JsonString
import app.switchboard.mobile.protocol.RuntimeEventPayload
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class ThreadSessionCoordinatorTest {
    @Test
    fun `capable backend loads tail pages and a gap reloads without hiding live content`() {
        val remote = FakeThreadSessionRemote(scope)
        val coordinator = coordinator(remote, capabilities = setOf("history_window_v1"))
        coordinator.start()
        assertEquals(listOf<String?>(null), remote.windowRequests)
        val tail = loadedSession(message("new", "user", "newest", 2)).copy(
            raw = JsonObject(linkedMapOf("nextBeforeId" to JsonString("new"))),
        )
        remote.completeLoad(success("load", tail))
        coordinator.loadOlder()
        coordinator.loadOlder()
        assertEquals(listOf(null, "new"), remote.windowRequests)
        remote.emit(scope, content("thread-1", "live", "now"))
        remote.completeLoadAt(1, success("older", loadedSession(message("old", "user", "older", 1))))
        assertEquals(listOf("h-old", "h-new", "m-live-assistant"), coordinator.currentThread()!!.feed.map { it.id })
        coordinator.loadOlder()
        assertEquals(2, remote.windowRequests.size)
        coordinator.onReplayGap(scope)
        assertEquals(listOf(null, "new", null), remote.windowRequests)
        remote.emit(scope, content("thread-1", "after", "immediate"))
        assertEquals("immediate", (coordinator.currentThread()!!.feed.last() as FeedItem.Text).text)
        assertTrue((coordinator.state.value.load as ThreadSessionLoad.Ready).refreshing)
    }

    @Test
    fun `an older window that holds a live message keeps one row and a replayed echo cannot repeat its id`() {
        val remote = FakeThreadSessionRemote(scope)
        val coordinator = coordinator(remote, capabilities = setOf("history_window_v1"))
        coordinator.start()
        remote.completeLoad(
            success("load", loadedSession(message("new", "user", "newest", 2)).copy(
                raw = JsonObject(linkedMapOf("nextBeforeId" to JsonString("new"))),
            )),
        )
        remote.emit(scope, userMessage("thread-1", "x", "hello"))
        coordinator.loadOlder()
        // The page overlaps the live row: same message, history id.
        remote.completeLoadAt(1, success("older", loadedSession(message("remote_x", "user", "hello", 1))))
        assertEquals(listOf("h-new", "remote_x"), coordinator.currentThread()!!.feed.map { it.id })

        remote.emit(scope, userMessage("thread-1", "x", "hello"))
        val ids = coordinator.currentThread()!!.feed.map { it.id }
        assertEquals(ids.toSet().size, ids.size)
        assertEquals(1, ids.count { it.endsWith("remote_x") })
    }

    @Test
    fun `two quick sends and their echoes, one replayed, leave one row each`() {
        val remote = FakeThreadSessionRemote(scope)
        val enqueue = FakeEnqueuePort()
        val coordinator = coordinator(remote, enqueue = enqueue)
        coordinator.start()
        remote.completeLoad(success("load", loadedSession(message("remote_origin-0", "user", "earlier", 1))))
        enqueue.results += durable("origin-1", "one")
        coordinator.submitText("one")
        enqueue.results += durable("origin-2", "two")
        coordinator.submitText("two")
        remote.emit(scope, userMessage("thread-1", "origin-1", "one"))
        remote.emit(scope, userMessage("thread-1", "origin-2", "two"))
        remote.emit(scope, userMessage("thread-1", "origin-0", "earlier"))
        remote.emit(scope, userMessage("thread-1", "origin-1", "one"))

        assertEquals(
            listOf("remote_origin-0", "remote_origin-1", "remote_origin-2"),
            coordinator.currentThread()?.feed?.map(FeedItem::id),
        )
    }

    @Test
    fun `two sends in a row while a turn runs leave one row each and the feed draws`() {
        val remote = FakeThreadSessionRemote(scope)
        val enqueue = FakeEnqueuePort()
        val coordinator = coordinator(remote, enqueue = enqueue, capabilities = setOf("turn_queue_controls_v1"))
        coordinator.start()
        remote.completeLoad(success("load", loadedSession(message("remote_origin-0", "user", "first", 1))))
        remote.emit(scope, event("status", "thread-1", "status" to JsonString("running")))
        remote.emit(scope, content("thread-1", "reply-0", "working"))

        coordinator.updateDraft("second")
        enqueue.results += durable("origin-1", "second")
        assertTrue(coordinator.submit() is ComposerSubmitResult.Durable)
        remote.emit(scope, event("turn.queued", "thread-1", "messageId" to JsonString("remote_origin-1")))
        coordinator.updateDraft("third")
        enqueue.results += durable("origin-2", "third")
        assertTrue(coordinator.submit() is ComposerSubmitResult.Durable)
        remote.emit(scope, event("turn.queued", "thread-1", "messageId" to JsonString("remote_origin-2")))
        remote.emit(scope, event("turn.dequeued", "thread-1", "messageId" to JsonString("remote_origin-1"), "reason" to JsonString("started")))
        remote.emit(scope, userMessage("thread-1", "origin-1", "second"))
        remote.emit(scope, content("thread-1", "reply-1", "more"))

        val feed = coordinator.currentThread()!!.feed
        assertEquals(
            listOf("h-remote_origin-0", "m-reply-0-assistant", "remote_origin-1", "remote_origin-2", "m-reply-1-assistant"),
            feed.map(FeedItem::id),
        )
        assertEquals("", coordinator.state.value.composer.draft)
        val keys = app.switchboard.mobile.ui.thread.ThreadPresenter.feedRows(feed).map { it.key }
        assertEquals(keys.toSet().size, keys.size)
    }

    @Test
    fun `a live cached thread opens without history reload`() {
        val remote = FakeThreadSessionRemote(scope)
        val coordinator = coordinator(remote, cached = ThreadState(historyLoaded = true))
        coordinator.start()
        assertTrue(remote.loadCallbacks.isEmpty())
        assertTrue(coordinator.state.value.load is ThreadSessionLoad.Ready)
    }

    @Test
    fun `archive navigates only after backend confirmation and leaves cached state intact`() {
        val remote = FakeThreadSessionRemote(scope)
        val cached = ThreadState(
            feed = listOf(FeedItem.User("cached", "keep me", 1)),
            status = "idle",
        )
        val coordinator = coordinator(remote, cached = cached)
        var navigations = 0

        coordinator.archive { navigations += 1 }
        coordinator.archive { navigations += 1 }

        assertEquals(listOf("thread-1"), remote.archivedThreadIds)
        assertTrue(coordinator.state.value.archive.archiving)
        assertEquals("keep me", (coordinator.currentThread()!!.feed.single() as FeedItem.User).text)

        remote.completeArchive(success("archive", ArchiveConversationResult.Archived))

        assertEquals(1, navigations)
        assertFalse(coordinator.state.value.archive.archiving)
        assertEquals("keep me", (coordinator.currentThread()!!.feed.single() as FeedItem.User).text)
    }

    @Test
    fun `archive failure stays on the thread with draft cache and retryable error`() {
        val remote = FakeThreadSessionRemote(scope)
        val cached = ThreadState(
            feed = listOf(FeedItem.User("cached", "keep history", 1)),
            status = "idle",
        )
        val coordinator = coordinator(
            remote,
            cached = cached,
            initialComposer = ComposerDraft(
                key = ComposerDraftKey("machine", "thread-1"),
                text = "keep draft",
                attachments = emptyList(),
                runtimeMode = "sandbox",
                editingOrigin = null,
            ),
        )
        var navigations = 0

        coordinator.archive { navigations += 1 }
        remote.completeArchive(failure("archive", "archive unavailable"))

        assertEquals(0, navigations)
        assertEquals("archive unavailable", coordinator.state.value.archive.error)
        assertEquals("keep draft", coordinator.state.value.composer.draft)
        assertEquals("keep history", (coordinator.currentThread()!!.feed.single() as FeedItem.User).text)
    }

    @Test
    fun `archive is blocked while the provider is active`() {
        val remote = FakeThreadSessionRemote(scope)
        val coordinator = coordinator(remote, cached = ThreadState(status = "running"))

        coordinator.archive {}

        assertTrue(remote.archivedThreadIds.isEmpty())
        assertEquals("Stop the current turn before archiving", coordinator.state.value.archive.error)
    }

    @Test
    fun `successful history load persists the installed thread snapshot`() {
        val remote = FakeThreadSessionRemote(scope)
        val snapshots = RecordingThreadSnapshotStore()
        val coordinator = coordinator(remote, snapshotStore = snapshots)
        coordinator.start()

        remote.completeLoad(success("load", loadedSession(message("u-1", "user", "saved", 10))))

        assertEquals("saved", (snapshots.saved.single().third.feed.single() as FeedItem.User).text)
        assertEquals("machine", snapshots.saved.single().first)
        assertEquals("thread-1", snapshots.saved.single().second)
    }

    @Test
    fun `a backend without pending_requests_v1 is never asked for pending requests`() {
        val remote = FakeThreadSessionRemote(scope)
        val coordinator = coordinator(remote, supportsPendingRequests = false)
        coordinator.start()

        remote.completeLoad(success("load", loadedSession()))

        assertTrue(remote.pendingRequestsThreadIds.isEmpty())
    }

    @Test
    fun `a resume-gap-dropped approval card is recovered after history loads`() {
        val remote = FakeThreadSessionRemote(scope)
        val coordinator = coordinator(remote, supportsPendingRequests = true)
        coordinator.start()

        remote.completeLoad(success("load", loadedSession()))
        assertEquals(listOf("thread-1"), remote.pendingRequestsThreadIds)

        remote.completePendingRequestsAt(0, success("pending", listOf(requestOpened("r1"))))

        val approval = coordinator.currentThread()!!.feed.single() as FeedItem.Approval
        assertEquals("r1", approval.requestId)
        assertEquals("pending", approval.state)
    }

    @Test
    fun `recovering a card already shown does not duplicate it`() {
        val remote = FakeThreadSessionRemote(scope)
        val cached = ThreadState(feed = listOf(FeedItem.Approval("a-r1", "r1", "Bash", "ls", "command", "pending")))
        val coordinator = coordinator(remote, cached = cached, supportsPendingRequests = true)
        coordinator.start()

        remote.completeLoad(success("load", loadedSession()))
        remote.completePendingRequestsAt(0, success("pending", listOf(requestOpened("r1"))))

        assertEquals(1, coordinator.currentThread()!!.feed.count { it is FeedItem.Approval })
    }

    @Test
    fun `a recovered card does not resurrect one already resolved locally`() {
        // upsert() replaces a feed item that shares its id, so an unfiltered
        // replay of a stale request.opened would turn an already-approved
        // card back into "pending" if the recovery reply lands after the
        // live request.closed that resolved it.
        val remote = FakeThreadSessionRemote(scope)
        val coordinator = coordinator(remote, supportsPendingRequests = true)
        coordinator.start()
        remote.completeLoad(success("load", loadedSession()))

        remote.emit(scope, requestOpenedEvent("thread-1", "r1"))
        remote.emit(scope, requestClosed("thread-1", "r1"))
        // The pending-requests reply, describing the card as still open,
        // lands late - after the live open+close already resolved it.
        remote.completePendingRequestsAt(0, success("pending", listOf(requestOpened("r1"))))

        val approval = coordinator.currentThread()!!.feed.single { it is FeedItem.Approval } as FeedItem.Approval
        assertEquals("approve", approval.state)
    }

    @Test
    fun `recovers a plan and a question in the same reply`() {
        val remote = FakeThreadSessionRemote(scope)
        val coordinator = coordinator(remote, supportsPendingRequests = true)
        coordinator.start()

        remote.completeLoad(success("load", loadedSession()))
        remote.completePendingRequestsAt(0, success("pending", listOf(planProposed("p1"), questionAsked("q1"))))

        val feed = coordinator.currentThread()!!.feed
        assertTrue(feed.any { it is FeedItem.Plan && it.planId == "p1" })
        assertTrue(feed.any { it is FeedItem.Question && it.requestId == "q1" })
    }

    @Test
    fun `a resume gap re-asks for pending requests`() {
        val remote = FakeThreadSessionRemote(scope)
        val coordinator = coordinator(remote, supportsPendingRequests = true)
        coordinator.start()
        remote.completeLoad(success("load", loadedSession()))
        remote.completePendingRequestsAt(0, success("pending", emptyList()))

        coordinator.onReplayGap(scope)
        remote.completeLoadAt(1, success("load", loadedSession()))

        assertEquals(listOf("thread-1", "thread-1"), remote.pendingRequestsThreadIds)
    }

    @Test
    fun `accepted runtime reduction persists the latest live thread snapshot`() {
        val remote = FakeThreadSessionRemote(scope)
        val snapshots = RecordingThreadSnapshotStore()
        val coordinator = coordinator(remote, snapshotStore = snapshots)
        coordinator.start()
        remote.completeLoad(success("load", loadedSession()))
        snapshots.saved.clear()

        remote.emit(scope, content("thread-1", "live", "streamed"))

        assertEquals("streamed", (snapshots.saved.single().third.feed.single() as FeedItem.Text).text)
    }

    @Test
    fun `turn completed stamps lastTurnAt from the coordinator's own clock`() {
        val remote = FakeThreadSessionRemote(scope)
        val coordinator = coordinator(remote)
        coordinator.start()
        remote.completeLoad(success("load", loadedSession()))

        remote.emit(scope, turnCompleted("thread-1"))

        assertEquals(123L, coordinator.currentThread()?.lastTurnAt)
    }

    @Test
    fun `existing thread profile switch uses one atomic request and keeps local thread state intact`() {
        val remote = FakeThreadSessionRemote(scope)
        val coordinator = coordinator(
            remote,
            cached = ThreadState(status = "idle", provider = "codex", instanceId = "codex-work"),
            projectPath = "/repo",
        )

        coordinator.start()
        remote.completeProfiles(
            success(
                "profiles",
                listOf(
                    providerInstance("codex-work", "Work"),
                    providerInstance("codex-tejas", "Tejas"),
                ),
            ),
        )
        remote.completeStart(success("start", startedSession()))

        coordinator.selectProfile("codex-tejas")

        assertEquals(
            listOf("thread-1" to ProviderInstanceSwitchRequest("codex-tejas", "codex-work")),
            remote.profileSwitches,
        )
        assertTrue(coordinator.state.value.profiles.changing)
        assertEquals("Switching to Tejas...", coordinator.state.value.controlMessage)

        remote.completeProfileSwitch(
            success(
                "switch-profile",
                ProviderInstanceSwitchResult.Success(
                    threadId = "thread-1",
                    provider = "codex",
                    previousInstanceId = "codex-work",
                    instanceId = "codex-tejas",
                    instanceName = "Tejas",
                    continuity = "preserved",
                ),
            ),
        )
        assertEquals("codex-tejas", coordinator.state.value.profiles.selectedInstanceId)
        assertFalse(coordinator.state.value.profiles.changing)
        assertEquals(1, remote.startedSessions.size)
    }

    @Test
    fun `a send during a profile switch is queued and delivered once after it succeeds`() {
        val remote = FakeThreadSessionRemote(scope)
        val enqueue = HoldingEnqueuePort()
        val coordinator = switchingCoordinator(remote, enqueue)

        coordinator.updateDraft("first")
        assertTrue(coordinator.submit() is ComposerSubmitResult.Durable)
        assertTrue(coordinator.submitText("second") is ComposerSubmitResult.Durable)

        assertEquals("", coordinator.state.value.composer.draft)
        assertEquals(listOf("remote_origin-1", "remote_origin-2"), coordinator.currentThread()?.feed?.map(FeedItem::id))
        assertTrue(enqueue.sent.isEmpty())

        remote.completeProfileSwitch(
            success(
                "switch-profile",
                ProviderInstanceSwitchResult.Success(
                    threadId = "thread-1",
                    provider = "codex",
                    previousInstanceId = "codex-work",
                    instanceId = "codex-tejas",
                    instanceName = "Tejas",
                    continuity = "preserved",
                ),
            ),
        )

        assertEquals(listOf("origin-1", "origin-2"), enqueue.sent)
        assertEquals(listOf(true, false), enqueue.holds)
        coordinator.close()
        assertEquals(listOf("origin-1", "origin-2"), enqueue.sent)
    }

    @Test
    fun `a failed profile switch returns the held sends to the draft and never sends them`() {
        val remote = FakeThreadSessionRemote(scope)
        val enqueue = HoldingEnqueuePort()
        val persistence = FakeComposerPersistence()
        val coordinator = switchingCoordinator(remote, enqueue, persistence)
        val image = ComposerAttachment("img", "/private/drafts/img", "image/png", "Image 1")
        enqueue.restoredAttachments = listOf(image)

        coordinator.updateDraft("first")
        coordinator.submit()
        coordinator.submitText("second")
        coordinator.updateDraft("still typing")

        remote.completeProfileSwitch(failure("switch-profile", "profile is offline"))

        val composer = coordinator.state.value.composer
        assertEquals("still typing\n\nfirst\n\nsecond", composer.draft)
        assertEquals(listOf(image, image), composer.attachments)
        assertEquals("still typing\n\nfirst\n\nsecond", persistence.saved.last().text)
        assertEquals(emptyList<String>(), coordinator.currentThread()?.feed?.map(FeedItem::id))
        assertTrue(enqueue.queued.isEmpty())
        assertTrue(enqueue.sent.isEmpty())
        assertEquals(listOf(true, false), enqueue.holds)
        assertEquals("profile is offline", coordinator.state.value.profiles.error)
    }

    @Test
    fun `a switch the backend refuses also returns the held sends`() {
        val remote = FakeThreadSessionRemote(scope)
        val enqueue = HoldingEnqueuePort()
        val coordinator = switchingCoordinator(remote, enqueue)
        coordinator.updateDraft("first")
        coordinator.submit()

        remote.completeProfileSwitch(
            success(
                "switch-profile",
                ProviderInstanceSwitchResult.Failure(
                    code = "switch_failed",
                    message = "refused",
                    currentInstanceId = "codex-work",
                    rolledBack = true,
                ),
            ),
        )

        assertEquals("first", coordinator.state.value.composer.draft)
        assertTrue(enqueue.sent.isEmpty())
    }

    @Test
    fun `leaving the chat mid-switch releases the held sends`() {
        val remote = FakeThreadSessionRemote(scope)
        val enqueue = HoldingEnqueuePort()
        val coordinator = switchingCoordinator(remote, enqueue)
        coordinator.updateDraft("first")
        coordinator.submit()

        coordinator.close()
        assertEquals(listOf("origin-1"), enqueue.sent)

        remote.completeProfileSwitch(failure("switch-profile", "late"))
        assertEquals(listOf("origin-1"), enqueue.sent)
        assertEquals(listOf(true, false), enqueue.holds)
    }

    private fun switchingCoordinator(
        remote: FakeThreadSessionRemote,
        enqueue: ThreadEnqueuePort,
        composerPersistence: ThreadComposerPersistence = FakeComposerPersistence(),
    ): ThreadSessionCoordinator {
        val coordinator = coordinator(
            remote,
            cached = ThreadState(status = "idle", provider = "codex", instanceId = "codex-work"),
            enqueue = enqueue,
            composerPersistence = composerPersistence,
        )
        coordinator.start()
        remote.completeProfiles(
            success("profiles", listOf(providerInstance("codex-work", "Work"), providerInstance("codex-tejas", "Tejas"))),
        )
        coordinator.selectProfile("codex-tejas")
        assertTrue(coordinator.state.value.profiles.changing)
        return coordinator
    }

    @Test
    fun `profile switch is blocked while the current provider is running`() {
        val remote = FakeThreadSessionRemote(scope)
        val coordinator = coordinator(
            remote,
            cached = ThreadState(status = "running", provider = "codex", instanceId = "codex-work"),
            projectPath = "/repo",
        )

        coordinator.selectProfile("codex-tejas")

        assertTrue(remote.profileSwitches.isEmpty())
        assertEquals("Stop the current turn before switching profile", coordinator.state.value.profiles.error)
    }

    @Test
    fun `profile event from another client refreshes account scoped models and skills`() {
        val remote = FakeThreadSessionRemote(scope)
        val coordinator = coordinator(
            remote,
            cached = ThreadState(status = "idle", provider = "codex", instanceId = "codex-work"),
            projectPath = "/repo",
        )
        coordinator.start()
        val skillRequests = remote.skillThreadIds.size
        val modelRequests = remote.modelThreadIds.size

        remote.emit(
            scope,
            event(
                "session.provider",
                "thread-1",
                "provider" to JsonString("codex"),
                "instanceId" to JsonString("codex-tejas"),
                "instanceName" to JsonString("Tejas"),
            ),
        )

        assertEquals("codex-tejas", coordinator.state.value.profiles.selectedInstanceId)
        assertEquals(skillRequests + 1, remote.skillThreadIds.size)
        assertEquals(modelRequests + 1, remote.modelThreadIds.size)
    }

    @Test
    fun `cached state is immediate and successful load installs stable complete history`() {
        val remote = FakeThreadSessionRemote(scope)
        val cached = ThreadState(
            feed = listOf(FeedItem.User("cached", "saved", 1)),
            unread = 2,
        )
        val coordinator = coordinator(remote, cached = cached)

        val initial = coordinator.state.value.load as ThreadSessionLoad.Ready
        assertEquals("cached", initial.thread.feed.single().id)

        coordinator.start()

        assertEquals(listOf("thread-1" to 250L), remote.loadedThreads)
        assertEquals(listOf("thread-1"), remote.markedReadThreadIds)
        assertEquals(0, coordinator.currentThread()?.unread)

        remote.completeLoad(
            success(
                "load",
                loadedSession(
                    message("u-1", "user", "hello", 10),
                    message("a-1", "assistant", "hi", 11),
                    message("s-1", "system", "retained notice", 12),
                ),
            ),
        )

        val ready = coordinator.state.value.load as ThreadSessionLoad.Ready
        assertEquals(
            listOf("h-u-1", "h-a-1", "h-s-1"),
            ready.thread.feed.map(FeedItem::id),
        )
        assertEquals("hello", (ready.thread.feed[0] as FeedItem.User).text)
        assertEquals(true, (ready.thread.feed[1] as FeedItem.Text).done)
        assertTrue(ready.thread.feed[2] is FeedItem.RawNotice)
    }

    @Test
    fun `successful history load reattaches session from loaded metadata without replacing history on failure`() {
        val remote = FakeThreadSessionRemote(scope)
        val coordinator = coordinator(remote, projectPath = "/repo", worktreePath = "/repo/.switchboard/wt")
        coordinator.start()
        remote.completeLoad(success("load", loadedSession(message("u-1", "user", "hello", 10))))

        val start = remote.startedSessions.single()
        assertEquals("thread-1", start.threadId)
        assertEquals(app.switchboard.mobile.domain.remote.ProviderKind.Codex, start.provider)
        assertEquals("/repo/.switchboard/wt", start.cwd)
        assertEquals("thread-1", start.resumeSessionId)

        remote.completeStart(failure("start", "provider unavailable"))
        val ready = coordinator.state.value.load as ThreadSessionLoad.Ready
        assertEquals("hello", (ready.thread.feed.single() as FeedItem.User).text)
        assertEquals("provider unavailable", coordinator.state.value.controlMessage)
    }

    @Test
    fun `the working folder is the loaded history's worktree, else the route's, as reattach uses`() {
        val remote = FakeThreadSessionRemote(scope)
        val coordinator = coordinator(remote, projectPath = "/repo", worktreePath = "/repo/.switchboard/route")
        coordinator.start()
        assertEquals(null, coordinator.state.value.workingFolder)

        val loaded = loadedSession(message("u-1", "user", "hello", 10))
        remote.completeLoad(
            success("load", loaded.copy(meta = loaded.meta?.copy(worktreePath = "/repo/.switchboard/loaded"))),
        )
        assertEquals("/repo/.switchboard/loaded", coordinator.state.value.workingFolder)
        assertEquals("/repo/.switchboard/loaded", remote.startedSessions.single().cwd)
    }

    @Test
    fun `cached provider reattaches even when history refresh fails`() {
        val remote = FakeThreadSessionRemote(scope)
        val coordinator = coordinator(
            remote,
            cached = ThreadState(provider = "codex"),
            projectPath = "/repo",
        )

        coordinator.start()
        assertEquals(app.switchboard.mobile.domain.remote.ProviderKind.Codex, remote.startedSessions.single().provider)
        remote.completeLoad(failure("load", "history unavailable"))

        assertEquals(1, remote.startedSessions.size)
        assertTrue(coordinator.state.value.load is ThreadSessionLoad.Failed)
    }

    @Test
    fun `successful retry clears an earlier reattach warning`() {
        val remote = FakeThreadSessionRemote(scope)
        val coordinator = coordinator(remote, projectPath = "/repo")
        coordinator.start()
        remote.completeLoad(success("load", loadedSession()))
        remote.completeStart(failure("start", "provider unavailable"))
        assertEquals("provider unavailable", coordinator.state.value.controlMessage)

        coordinator.refresh()
        remote.completeLoadAt(1, success("load", loadedSession()))
        remote.completeStart(success(
            "start",
            app.switchboard.mobile.domain.remote.StartedSession(
                threadId = "thread-1",
                provider = "codex",
                status = "ready",
                cwd = "/repo",
                sessionId = "thread-1",
                raw = emptyJson(),
            ),
        ))

        assertNull(coordinator.state.value.controlMessage)
    }

    @Test
    fun `reattach to a live session replaces the cached connecting status`() {
        val remote = FakeThreadSessionRemote(scope)
        val coordinator = coordinator(
            remote,
            cached = ThreadState(feed = listOf(FeedItem.User("cached", "saved", 1)), status = "connecting"),
            projectPath = "/repo",
        )
        coordinator.start()
        remote.completeLoad(success("load", loadedSession()))
        val ready = coordinator.state.value.load as ThreadSessionLoad.Ready
        assertEquals("connecting", ready.thread.status)

        // The backend's idempotent re-attach publishes session.provider only, never a status event.
        remote.completeStart(success("start", startedSession()))

        assertEquals("idle", (coordinator.state.value.load as ThreadSessionLoad.Ready).thread.status)
    }

    @Test
    fun `load failure and mark read failure preserve visible cache`() {
        val remote = FakeThreadSessionRemote(scope)
        val coordinator = coordinator(
            remote,
            cached = ThreadState(feed = listOf(FeedItem.User("cached", "saved", 1))),
        )

        coordinator.start()
        remote.completeMarkRead(failure("mark", "not supported"))
        remote.completeLoad(failure("load", "offline"))

        val failed = coordinator.state.value.load as ThreadSessionLoad.Failed
        assertEquals("offline", failed.message)
        assertEquals("cached", failed.cached?.feed?.single()?.id)
    }

    @Test
    fun `stale scope callbacks and unrelated runtime events cannot mutate this thread`() {
        val remote = FakeThreadSessionRemote(scope)
        val coordinator = coordinator(remote)
        coordinator.start()

        remote.completeLoad(success("load", loadedSession()), scope.copy(generation = 6))
        assertTrue(coordinator.state.value.load is ThreadSessionLoad.Loading)
        remote.completeLoad(success("load", loadedSession()))

        remote.emit(scope.copy(generation = 6), content("thread-1", "old", "wrong generation"))
        remote.emit(scope, content("thread-2", "other", "wrong thread"))
        assertTrue(coordinator.currentThread()?.feed.orEmpty().isEmpty())

        remote.emit(scope, content("thread-1", "live", "accepted"))
        assertEquals("accepted", (coordinator.currentThread()?.feed?.single() as FeedItem.Text).text)
    }

    @Test
    fun `replay gap buffers live events until the replacement snapshot lands`() {
        val remote = FakeThreadSessionRemote(scope)
        val coordinator = coordinator(remote)
        coordinator.start()
        remote.completeLoad(success("load", loadedSession(message("old", "assistant", "old", 1))))

        coordinator.onReplayGap(scope)
        assertTrue(coordinator.currentThread()?.awaitingReseed == true)
        assertEquals(2, remote.loadCallbacks.size)

        remote.emit(scope, content("thread-1", "live", "A", append = false))
        remote.emit(scope, content("thread-1", "live", "B", append = true))
        assertEquals(listOf("h-old", "m-live-assistant"), coordinator.currentThread()?.feed?.map(FeedItem::id))

        remote.completeLoadAt(1, success("load", loadedSession(message("new", "assistant", "new", 2))))

        val thread = coordinator.currentThread()!!
        assertFalse(thread.awaitingReseed)
        assertEquals(listOf("h-new", "m-live-assistant"), thread.feed.map(FeedItem::id))
        assertEquals("AB", (thread.feed.last() as FeedItem.Text).text)
    }

    @Test
    fun `refresh of ready history enters a barrier and preserves buffered events on failure`() {
        val remote = FakeThreadSessionRemote(scope)
        val coordinator = coordinator(remote)
        coordinator.start()
        remote.completeLoad(success("load", loadedSession(message("old", "assistant", "old", 1))))

        coordinator.refresh()
        remote.emit(scope, content("thread-1", "live", "live"))
        remote.completeLoadAt(1, failure("load", "offline"))

        assertTrue(coordinator.currentThread()?.awaitingReseed == true)
        assertEquals(1, coordinator.currentThread()?.bufferedEvents?.size)

        coordinator.refresh()
        assertEquals(1, coordinator.currentThread()?.bufferedEvents?.size)
        remote.completeLoadAt(2, success("load", loadedSession(message("new", "assistant", "new", 2))))

        assertEquals(
            listOf("h-new", "m-live-assistant"),
            coordinator.currentThread()?.feed?.map(FeedItem::id),
        )
    }

    private fun modeEvent(mode: String) = event(
        "session.provider",
        "thread-1",
        "provider" to JsonString("claude"),
        "instanceId" to JsonString("work"),
        "instanceName" to JsonString("Work"),
        "runtimeMode" to JsonString(mode),
    )

    private fun fullAccessSession() = LoadedSession(
        messages = emptyList(),
        meta = SessionMeta("thread-1", "Title", "/repo", "claude", null, emptyJson(), runtimeMode = "full-access"),
        total = 0,
        truncated = false,
        raw = emptyJson(),
    )

    @Test
    fun `a full access chat shows full access and a turn from the phone does not change it`() {
        val remote = FakeThreadSessionRemote(scope)
        val enqueue = FakeEnqueuePort()
        // A saved copy from before the chat was switched, and no pick on the phone.
        val coordinator = coordinator(remote, cached = ThreadState(runtimeMode = "sandbox"), enqueue = enqueue)
        coordinator.start()
        remote.completeLoad(success("load", fullAccessSession()))
        assertEquals(RuntimeMode.FullAccess, coordinator.state.value.composer.runtimeMode)

        coordinator.updateDraft("hello")
        enqueue.results += durable("origin-1", "hello")
        assertTrue(coordinator.submit() is ComposerSubmitResult.Durable)
        assertNull(enqueue.drafts.single().runtimeMode)
        assertTrue(remote.runtimeModes.isEmpty())
    }

    @Test
    fun `a quote is a chip that can be sent without text`() {
        val enqueue = FakeEnqueuePort()
        val coordinator = ThreadSessionCoordinator(
            scope = scope,
            threadId = "thread-1",
            initialCached = null,
            remote = FakeThreadSessionRemote(scope),
            enqueue = enqueue,
            clock = ThreadSessionClock { 123L },
            composerPersistence = FakeComposerPersistence(),
        )
        coordinator.addQuote("Claude", "  ", "m-1")
        assertEquals(ComposerSubmitResult.Empty, coordinator.submit())
        coordinator.addQuote("Claude", "Build both?", "m-1")
        val chip = coordinator.state.value.composer.attachments.single()
        assertEquals("Claude: \"Build both?\"", chip.displayName)
        enqueue.results += durable("origin-1", "")
        assertTrue(coordinator.submit() is ComposerSubmitResult.Durable)
        assertEquals(chip.privateUri, enqueue.drafts.single().attachments.single().privateSourcePath)
        assertTrue(coordinator.state.value.composer.attachments.isEmpty())
    }

    @Test
    fun `a pending review pill rides the next send and is then cleared`() {
        val remote = FakeThreadSessionRemote(scope)
        val enqueue = FakeEnqueuePort()
        val pills = PendingReviewPills()
        val key = ComposerDraftKey("machine", "thread-1")
        val pill = app.switchboard.mobile.domain.reviews.PhoneReviewPill("1 failed check · #7 · lint", "CONTEXT")
        pills.set(key, pill)
        val coordinator = ThreadSessionCoordinator(
            scope = scope,
            threadId = "thread-1",
            initialCached = null,
            remote = remote,
            enqueue = enqueue,
            clock = ThreadSessionClock { 123L },
            composerPersistence = FakeComposerPersistence(),
            reviewPills = pills,
            pillIds = { "review-x" },
        )
        assertEquals(pill, coordinator.state.value.composer.reviewPill)
        // The pill alone is enough to send.
        enqueue.results += durable("origin-1", "")
        assertTrue(coordinator.submit() is ComposerSubmitResult.Durable)
        assertEquals(
            app.switchboard.mobile.domain.outbox.QueuedReviewPill("review-x", pill.label, "CONTEXT"),
            enqueue.drafts.single().reviewPill,
        )
        assertNull(coordinator.state.value.composer.reviewPill)
        assertNull(pills.get(key))
        assertEquals(ComposerSubmitResult.Empty, coordinator.submit())
    }

    @Test
    fun `removing the review pill clears it from the pending store`() {
        val pills = PendingReviewPills()
        val key = ComposerDraftKey("machine", "thread-1")
        pills.set(key, app.switchboard.mobile.domain.reviews.PhoneReviewPill("L", "C"))
        val coordinator = ThreadSessionCoordinator(
            scope = scope,
            threadId = "thread-1",
            initialCached = null,
            remote = FakeThreadSessionRemote(scope),
            enqueue = FakeEnqueuePort(),
            clock = ThreadSessionClock { 123L },
            reviewPills = pills,
        )
        coordinator.removeReviewPill()
        assertNull(coordinator.state.value.composer.reviewPill)
        assertNull(pills.get(key))
    }

    @Test
    fun `opening a chat shows the profile and mode stored for it, and a profile change starts from them`() {
        val remote = FakeThreadSessionRemote(scope)
        // A saved copy from before the desktop moved the chat to another profile and mode.
        val coordinator = coordinator(
            remote,
            cached = ThreadState(status = "idle", provider = "codex", instanceId = "codex-tejas", runtimeMode = "sandbox"),
        )
        coordinator.start()
        remote.completeProfiles(
            success("profiles", listOf(providerInstance("codex-work", "Work"), providerInstance("codex-tejas", "Tejas"))),
        )
        remote.completeLoad(
            success(
                "load",
                LoadedSession(
                    messages = emptyList(),
                    meta = SessionMeta(
                        "thread-1", "Title", "/repo", "codex", null, emptyJson(),
                        providerInstanceId = "codex-work", runtimeMode = "plan",
                    ),
                    total = 0,
                    truncated = false,
                    raw = emptyJson(),
                ),
            ),
        )

        assertEquals("codex-work", coordinator.state.value.profiles.selectedInstanceId)
        assertEquals(RuntimeMode.Plan, coordinator.state.value.composer.runtimeMode)
        assertEquals("codex-work", remote.startedSessions.single().instanceId)

        remote.completeStart(success("start", startedSession()))
        coordinator.selectProfile("codex-tejas")
        assertEquals(
            listOf("thread-1" to ProviderInstanceSwitchRequest("codex-tejas", "codex-work")),
            remote.profileSwitches,
        )
    }

    @Test
    fun `a profile announced live before the load answer is not replaced by the older stored one`() {
        val remote = FakeThreadSessionRemote(scope)
        val coordinator = coordinator(remote)
        coordinator.start()
        remote.emit(scope, modeEvent("auto"))
        remote.completeLoad(
            success(
                "load",
                LoadedSession(
                    messages = emptyList(),
                    meta = SessionMeta("thread-1", "Title", "/repo", "claude", null, emptyJson(), providerInstanceId = "home"),
                    total = 0,
                    truncated = false,
                    raw = emptyJson(),
                ),
            ),
        )
        assertEquals("work", coordinator.state.value.profiles.selectedInstanceId)
        assertEquals("work", coordinator.currentThread()?.instanceId)
    }

    @Test
    fun `a later load after a live profile takes the stored profile, and a stored null clears it`() {
        val remote = FakeThreadSessionRemote(scope)
        val coordinator = coordinator(remote)
        coordinator.start()
        remote.emit(scope, modeEvent("auto"))
        remote.completeLoad(success("load", loadedSession()))
        assertEquals("work", coordinator.state.value.profiles.selectedInstanceId)

        coordinator.refresh()
        remote.completeLoadAt(
            1,
            success(
                "load",
                LoadedSession(
                    messages = emptyList(),
                    meta = SessionMeta("thread-1", "Title", "/repo", "claude", null, emptyJson(), providerInstanceId = null),
                    total = 0,
                    truncated = false,
                    raw = emptyJson(),
                ),
            ),
        )
        assertNull(coordinator.state.value.profiles.selectedInstanceId)
        assertNull(coordinator.currentThread()?.instanceId)
    }

    @Test
    fun `a mode picked on the phone applies at once and no turn re-sends it`() {
        val remote = FakeThreadSessionRemote(scope)
        val enqueue = FakeEnqueuePort()
        val coordinator = coordinator(remote, enqueue = enqueue)
        coordinator.start()
        remote.completeLoad(success("load", fullAccessSession()))

        coordinator.selectRuntimeMode(RuntimeMode.Auto)
        assertEquals(listOf(RuntimeMode.Auto), remote.runtimeModes)
        remote.completeMode(success("mode", CommandBody(null)))
        assertEquals(RuntimeMode.Auto, coordinator.state.value.composer.runtimeMode)
        coordinator.updateDraft("one")
        enqueue.results += durable("origin-1", "one")
        coordinator.submit()
        assertNull(enqueue.drafts.last().runtimeMode)
    }

    @Test
    fun `an offline pick saved with the draft rides on one turn only`() {
        val remote = FakeThreadSessionRemote(scope)
        val enqueue = FakeEnqueuePort()
        val coordinator = coordinator(
            remote,
            enqueue = enqueue,
            initialComposer = ComposerDraft(ComposerDraftKey("machine", "thread-1"), "one", runtimeMode = "plan"),
        )
        coordinator.start()
        remote.completeLoad(success("load", fullAccessSession()))
        assertEquals(RuntimeMode.Plan, coordinator.state.value.composer.runtimeMode)

        enqueue.results += durable("origin-1", "one")
        coordinator.submit()
        assertEquals("plan", enqueue.drafts.last().runtimeMode)
        coordinator.updateDraft("two")
        enqueue.results += durable("origin-2", "two")
        coordinator.submit()
        assertNull(enqueue.drafts.last().runtimeMode)
    }

    @Test
    fun `a mode changed on the desktop shows on the phone and wins over a pick not yet sent`() {
        val remote = FakeThreadSessionRemote(scope)
        val enqueue = FakeEnqueuePort()
        val coordinator = coordinator(
            remote,
            enqueue = enqueue,
            // An offline pick saved with the draft.
            initialComposer = ComposerDraft(ComposerDraftKey("machine", "thread-1"), "hi", runtimeMode = "plan"),
        )
        coordinator.start()
        remote.completeLoad(success("load", fullAccessSession()))
        assertEquals(RuntimeMode.Plan, coordinator.state.value.composer.runtimeMode)

        remote.emit(scope, modeEvent("auto"))
        assertEquals(RuntimeMode.Auto, coordinator.state.value.composer.runtimeMode)
        assertEquals("auto", coordinator.currentThread()?.runtimeMode)
        enqueue.results += durable("origin-1", "hi")
        coordinator.submit()
        assertNull(enqueue.drafts.single().runtimeMode)
    }

    @Test
    fun `composer clears only after durable enqueue and keeps text on failure`() {
        val remote = FakeThreadSessionRemote(scope)
        val enqueue = FakeEnqueuePort()
        val coordinator = coordinator(remote, enqueue = enqueue)

        coordinator.updateDraft("  hello  ")
        enqueue.results += EnqueueResult.StorageFailure("disk full")
        assertEquals(ComposerSubmitResult.Failed("disk full"), coordinator.submit())
        assertEquals("  hello  ", coordinator.state.value.composer.draft)
        assertEquals("disk full", coordinator.state.value.composer.error)

        enqueue.results += durable("origin-1", "hello")
        assertTrue(coordinator.submit() is ComposerSubmitResult.Durable)
        assertEquals("", coordinator.state.value.composer.draft)
        assertNull(coordinator.state.value.composer.error)
        assertEquals("hello", enqueue.drafts.last().text)
        // No mode picked on the phone, so the turn keeps whatever the chat has.
        assertNull(enqueue.drafts.last().runtimeMode)
        assertEquals("remote_origin-1", coordinator.currentThread()?.feed?.single()?.id)

        remote.emit(scope, userMessage("thread-1", "origin-1", "hello"))
        assertEquals(listOf("remote_origin-1"), coordinator.currentThread()?.feed?.map(FeedItem::id))
    }

    @Test
    fun `a mid-turn send asks for queue only when the device default or the chip says so`() {
        val remote = FakeThreadSessionRemote(scope)
        val enqueue = FakeEnqueuePort()
        var preferred = TurnDelivery.Steer
        val coordinator = coordinator(
            remote,
            cached = ThreadState(status = "running", provider = "claude-code"),
            enqueue = enqueue,
            capabilities = setOf("turn_queue_v1"),
            followUpDefault = { preferred },
        )

        coordinator.updateDraft("steer me")
        enqueue.results += durable("o-1", "steer me")
        coordinator.submit()
        assertNull(enqueue.drafts.last().delivery)

        coordinator.toggleNextDelivery()
        assertEquals("Sends after this turn", coordinator.state.value.toComposerPresentation().queueToggle?.hint)
        coordinator.updateDraft("later")
        enqueue.results += durable("o-2", "later")
        coordinator.submit()
        assertEquals("queue", enqueue.drafts.last().delivery)
        // The chip flips one send only.
        assertEquals(false, coordinator.state.value.composer.flipNextDelivery)

        preferred = TurnDelivery.Queue
        coordinator.updateDraft("also later")
        enqueue.results += durable("o-3", "also later")
        coordinator.submit()
        assertEquals("queue", enqueue.drafts.last().delivery)
    }

    @Test
    fun `a suggested prompt shows only on a backend that advertises it and typing dismisses it`() {
        fun shown(coordinator: ThreadSessionCoordinator) = coordinator.state.value.toComposerPresentation().promptSuggestion
        val suggestion = event("prompt.suggestion", "thread-1", "text" to JsonString("Run the tests"))

        val old = FakeThreadSessionRemote(scope)
        val oldCoordinator = coordinator(old, capabilities = emptySet())
        oldCoordinator.start()
        old.completeLoad(success("load", loadedSession()))
        old.emit(scope, suggestion)
        assertNull(shown(oldCoordinator))

        val remote = FakeThreadSessionRemote(scope)
        val coordinator = coordinator(remote, capabilities = setOf("prompt_suggestion_v1"))
        coordinator.start()
        remote.completeLoad(success("load", loadedSession()))
        remote.emit(scope, suggestion)
        assertEquals("Run the tests", shown(coordinator))

        // Taking it fills the draft and the chip goes, also once the draft is cleared again.
        coordinator.updateDraft("Run the tests")
        assertEquals("Run the tests", coordinator.state.value.composer.draft)
        assertNull(shown(coordinator))
        coordinator.updateDraft("")
        assertNull(shown(coordinator))

        remote.emit(scope, event("prompt.suggestion", "thread-1", "text" to JsonString("Commit it")))
        assertEquals("Commit it", shown(coordinator))
        remote.emit(scope, event("status", "thread-1", "status" to JsonString("running")))
        assertNull(shown(coordinator))
    }

    @Test
    fun `held messages are listed after load and Cancel puts the text back in the composer`() {
        val remote = FakeThreadSessionRemote(scope)
        val coordinator = coordinator(remote, capabilities = setOf("turn_queue_v1", "turn_queue_controls_v1"))
        coordinator.start()
        remote.completeLoad(success("load", loadedSession()))
        remote.heldListCallbacks.removeAt(0)(success("held", listOf(QueuedTurnSummary("remote_q", "later"))))
        assertEquals(setOf("remote_q"), coordinator.currentThread()!!.heldTurns)
        assertEquals(setOf("remote_q"), coordinator.state.value.toHeldPresentation().messageIds)

        coordinator.updateDraft("draft")
        coordinator.actOnHeld("remote_q", promote = false)
        assertEquals(listOf("remote_q" to false), remote.heldActions)
        remote.heldActionCallbacks.removeAt(0)(success("cancel", QueuedTurnActionResult.Done("later")))
        assertEquals("draft\n\nlater", coordinator.state.value.composer.draft)

        coordinator.actOnHeld("remote_q", promote = true)
        remote.heldActionCallbacks.removeAt(0)(success("promote", QueuedTurnActionResult.Refused("Nothing is running")))
        assertEquals("Nothing is running", coordinator.state.value.followUp.heldErrors["remote_q"])

        remote.emit(scope, event("turn.dequeued", "thread-1", "messageId" to JsonString("remote_q"), "reason" to JsonString("started")))
        assertEquals(emptySet<String>(), coordinator.currentThread()!!.heldTurns)
        assertNull(coordinator.state.value.followUp.heldErrors["remote_q"])
    }

    @Test
    fun `a live queue event during the listing asks again instead of undoing it`() {
        val remote = FakeThreadSessionRemote(scope)
        val coordinator = coordinator(remote, capabilities = setOf("turn_queue_controls_v1"))
        coordinator.start()
        remote.completeLoad(success("load", loadedSession()))
        remote.emit(scope, event("turn.queued", "thread-1", "messageId" to JsonString("remote_new")))
        remote.heldListCallbacks.removeAt(0)(success("held", emptyList()))

        assertEquals(setOf("remote_new"), coordinator.currentThread()!!.heldTurns)
        assertEquals(1, remote.heldListCallbacks.size)
    }

    @Test
    fun `an older backend is never asked for held messages and shows no chip`() {
        val remote = FakeThreadSessionRemote(scope)
        val coordinator = coordinator(remote, cached = ThreadState(status = "running", provider = "claude-code"))
        coordinator.start()
        remote.completeLoad(success("load", loadedSession()))

        assertTrue(remote.heldListCallbacks.isEmpty())
        assertNull(coordinator.state.value.toComposerPresentation().queueToggle)
    }

    @Test
    fun `composer synchronously blocks a reentrant send`() {
        val remote = FakeThreadSessionRemote(scope)
        lateinit var coordinator: ThreadSessionCoordinator
        var nested: ComposerSubmitResult? = null
        var calls = 0
        val enqueue = ThreadEnqueuePort { draft ->
            calls += 1
            nested = coordinator.submit()
            durable("origin", draft.text)
        }
        coordinator = coordinator(remote, enqueue = enqueue)
        coordinator.updateDraft("once")

        coordinator.submit()

        assertEquals(1, calls)
        assertEquals(ComposerSubmitResult.Busy, nested)
    }

    @Test
    fun `submitText publishes state like submit and blocks a reentrant call`() {
        val remote = FakeThreadSessionRemote(scope)
        lateinit var coordinator: ThreadSessionCoordinator
        var nestedResult: ComposerSubmitResult? = null
        var submittingObservedDuringEnqueue = false
        val enqueue = ThreadEnqueuePort { draft ->
            submittingObservedDuringEnqueue = coordinator.state.value.composer.submitting
            nestedResult = coordinator.submitText("second")
            durable("compact-1", draft.text)
        }
        coordinator = coordinator(remote, enqueue = enqueue)

        assertTrue(coordinator.submitText("/compact") is ComposerSubmitResult.Durable)

        assertTrue(submittingObservedDuringEnqueue)
        assertEquals(ComposerSubmitResult.Busy, nestedResult)
        assertFalse(coordinator.state.value.composer.submitting)
        assertEquals(listOf("remote_compact-1"), coordinator.currentThread()?.feed?.map(FeedItem::id))
    }

    @Test
    fun `send waits while a file uploads`() {
        val remote = FakeThreadSessionRemote(scope)
        val enqueue = FakeEnqueuePort().also { it.results += durable("file-origin", "read this") }
        val coordinator = coordinator(remote, enqueue = enqueue)
        coordinator.updateDraft("read this")
        coordinator.installUploads(1)

        assertEquals(ComposerSubmitResult.Busy, coordinator.submit())
        assertTrue(enqueue.drafts.isEmpty())

        coordinator.installUploads(0)
        assertTrue(coordinator.submit() is ComposerSubmitResult.Durable)
    }

    @Test
    fun `saved composer restores mode attachments and supports image only send`() {
        val remote = FakeThreadSessionRemote(scope)
        val persistence = FakeComposerPersistence()
        val enqueue = FakeEnqueuePort().also {
            it.results += durable("image-origin", "")
        }
        val saved = ComposerDraft(
            key = ComposerDraftKey("machine", "thread-1"),
            runtimeMode = "plan",
            attachments = listOf(
                ComposerAttachment("image", "/private/drafts/image", "image/png", "image.png"),
            ),
        )
        val coordinator = coordinator(
            remote,
            enqueue = enqueue,
            initialComposer = saved,
            composerPersistence = persistence,
        )

        assertEquals(RuntimeMode.Plan, coordinator.state.value.composer.runtimeMode)
        assertEquals(listOf("image"), coordinator.state.value.composer.attachments.map { it.id })
        assertTrue(coordinator.submit() is ComposerSubmitResult.Durable)
        assertEquals("/private/drafts/image", enqueue.drafts.single().attachments.single().privateSourcePath)
        assertEquals(listOf(saved.key), persistence.cleared)
        assertTrue(coordinator.state.value.composer.attachments.isEmpty())
    }

    @Test
    fun `delayed persistence echoes never roll newer local text or mode backward`() {
        val remote = FakeThreadSessionRemote(scope)
        val coordinator = coordinator(remote)

        coordinator.updateDraft("A")
        coordinator.updateDraft("AB")
        coordinator.selectRuntimeMode(RuntimeMode.Plan)
        remote.completeMode(success("mode", CommandBody(null)))

        coordinator.installComposerDraft(
            ComposerDraft(
                key = ComposerDraftKey("machine", "thread-1"),
                text = "A",
                runtimeMode = "sandbox",
                attachments = listOf(
                    ComposerAttachment("image", "/private/image", "image/png", "image.png"),
                ),
            ),
        )

        assertEquals("AB", coordinator.state.value.composer.draft)
        assertEquals(RuntimeMode.Plan, coordinator.state.value.composer.runtimeMode)
        assertEquals(listOf("image"), coordinator.state.value.composer.attachments.map { it.id })

        coordinator.installComposerDraft(
            ComposerDraft(
                key = ComposerDraftKey("machine", "thread-1"),
                text = "AB",
                runtimeMode = "plan",
                attachments = listOf(
                    ComposerAttachment("image", "/private/image", "image/png", "image.png"),
                ),
            ),
        )

        assertEquals("AB", coordinator.state.value.composer.draft)
        assertEquals(RuntimeMode.Plan, coordinator.state.value.composer.runtimeMode)
    }

    @Test
    fun `late initial hydration and a new queued edit still install authoritative content`() {
        val remote = FakeThreadSessionRemote(scope)
        val coordinator = coordinator(remote)
        val key = ComposerDraftKey("machine", "thread-1")

        coordinator.installComposerDraft(null)
        coordinator.installComposerDraft(
            ComposerDraft(key, text = "restored", runtimeMode = "plan"),
        )

        assertEquals("restored", coordinator.state.value.composer.draft)
        assertEquals(RuntimeMode.Plan, coordinator.state.value.composer.runtimeMode)

        coordinator.updateDraft("newer local")
        val focusBeforeEdit = coordinator.state.value.composer.focusRequest
        coordinator.installComposerDraft(
            ComposerDraft(
                key = key,
                text = "queued edit",
                runtimeMode = "sandbox",
                editingOrigin = "origin-7",
            ),
        )

        assertEquals("queued edit", coordinator.state.value.composer.draft)
        assertEquals(RuntimeMode.Sandbox, coordinator.state.value.composer.runtimeMode)
        assertEquals("origin-7", coordinator.state.value.composer.editingOrigin)
        assertEquals(focusBeforeEdit + 1, coordinator.state.value.composer.focusRequest)
    }

    @Test
    fun `skills load is thread scoped and rejects a stale generation response`() {
        val remote = FakeThreadSessionRemote(scope)
        val coordinator = coordinator(remote)
        coordinator.start()

        assertEquals(listOf("thread-1"), remote.skillThreadIds)
        remote.completeSkills(
            success("skills", listOf(skill("stale"))),
            scope.copy(generation = 6),
        )
        assertTrue(coordinator.state.value.skills.isEmpty())

        remote.completeSkills(success("skills", listOf(skill("commit"))))

        assertEquals(listOf("commit"), coordinator.state.value.skills.map { it.name })
    }

    @Test
    fun `pending interaction ids survive until matching acknowledgement or definite failure`() {
        val remote = FakeThreadSessionRemote(scope)
        val enqueue = FakeEnqueuePort().also {
            it.results += durable("plan-origin", ThreadSessionCoordinator.IMPLEMENT_PLAN_MESSAGE)
        }
        val coordinator = coordinator(remote, enqueue = enqueue)
        coordinator.start()

        coordinator.perform(
            ThreadSessionControl.Approval("approval-1", ApprovalDecision.Deny),
        )
        assertEquals(
            ApprovalDecision.Deny,
            coordinator.state.value.pendingActions.approvalDecisions["approval-1"],
        )
        remote.completeApproval(failure("approval", "rejected"))
        assertFalse("approval-1" in coordinator.state.value.pendingActions.approvalDecisions)

        coordinator.perform(
            ThreadSessionControl.AnswerQuestion("question-1", listOf(listOf("A"))),
        )
        assertTrue("question-1" in coordinator.state.value.pendingActions.questionRequestIds)
        remote.completeQuestion(failure("question", "expired"))
        assertFalse("question-1" in coordinator.state.value.pendingActions.questionRequestIds)

        coordinator.perform(
            ThreadSessionControl.Plan("plan-1", ThreadSessionPlanAction.Implement),
        )
        assertTrue("plan-1" in coordinator.state.value.pendingActions.planIds)
        remote.emit(
            scope.copy(generation = 6),
            userMessage("thread-1", "plan-origin", ThreadSessionCoordinator.IMPLEMENT_PLAN_MESSAGE),
        )
        assertTrue("plan-1" in coordinator.state.value.pendingActions.planIds)
        remote.emit(
            scope,
            userMessage("thread-1", "plan-origin", ThreadSessionCoordinator.IMPLEMENT_PLAN_MESSAGE),
        )
        assertFalse("plan-1" in coordinator.state.value.pendingActions.planIds)
    }

    @Test
    fun `clear visible feed is phone local and preserves thread metadata`() {
        val remote = FakeThreadSessionRemote(scope)
        val coordinator = coordinator(
            remote,
            cached = ThreadState(
                feed = listOf(FeedItem.User("saved", "hello", 1)),
                runtimeMode = "plan",
                provider = "codex",
            ),
        )

        coordinator.clearVisibleFeed()

        assertTrue(coordinator.currentThread()?.feed.orEmpty().isEmpty())
        assertEquals("plan", coordinator.currentThread()?.runtimeMode)
        assertEquals("codex", coordinator.currentThread()?.provider)
        assertTrue(remote.loadedThreads.isEmpty())
    }

    @Test
    fun `refresh does not duplicate an optimistic turn already present in history`() {
        val remote = FakeThreadSessionRemote(scope)
        val enqueue = FakeEnqueuePort().also {
            it.results += durable("origin-1", "hello")
        }
        val coordinator = coordinator(remote, enqueue = enqueue)
        coordinator.start()
        remote.completeLoad(success("load", loadedSession()))
        coordinator.updateDraft("hello")
        coordinator.submit()

        coordinator.refresh()
        remote.completeLoadAt(
            1,
            success("load", loadedSession(message("remote_origin-1", "user", "hello", 123))),
        )

        assertEquals(listOf("h-remote_origin-1"), coordinator.currentThread()?.feed?.map(FeedItem::id))
    }

    @Test
    fun `optimistic image turn remains visible before history refresh`() {
        val remote = FakeThreadSessionRemote(scope)
        val enqueue = FakeEnqueuePort().also {
            it.results += durable(
                origin = "image-origin",
                text = "",
                attachments = listOf(StagedAttachment("/private/screenshot.png", "image/png")),
            )
        }
        val coordinator = coordinator(
            remote,
            enqueue = enqueue,
            initialComposer = ComposerDraft(
                key = ComposerDraftKey("machine", "thread-1"),
                attachments = listOf(
                    ComposerAttachment(
                        id = "screenshot",
                        privateUri = "/private/draft/screenshot.png",
                        mimeType = "image/png",
                        displayName = "screenshot.png",
                    ),
                ),
            ),
        )
        coordinator.start()
        remote.completeLoad(success("load", loadedSession()))

        coordinator.submit()

        val optimistic = coordinator.currentThread()?.feed?.single() as FeedItem.User
        assertEquals("", optimistic.text)
        assertEquals("file:/private/screenshot.png", optimistic.images.single().url)
        assertEquals("image/png", optimistic.images.single().mimeType)
    }

    @Test
    fun `runtime mode and interrupt use distinct absolute remote actions`() {
        val remote = FakeThreadSessionRemote(scope)
        val coordinator = coordinator(remote)

        coordinator.selectRuntimeMode(RuntimeMode.Plan)
        assertEquals(listOf(RuntimeMode.Plan), remote.runtimeModes)
        remote.completeMode(success("mode", CommandBody(null)))
        assertEquals(RuntimeMode.Plan, coordinator.state.value.composer.runtimeMode)

        coordinator.interrupt()
        coordinator.interrupt()
        assertEquals(1, remote.interruptedThreadIds.size)
        remote.completeInterrupt(failure("interrupt", "too late"))
        assertEquals("too late", coordinator.state.value.composer.error)
    }

    @Test
    fun `stop clears a running status the backend has no turn for`() {
        val remote = FakeThreadSessionRemote(scope)
        val coordinator = coordinator(remote, cached = ThreadState(status = "running"))

        coordinator.interrupt()
        remote.completeInterrupt(success("interrupt", CommandBody(JsonObject(linkedMapOf("live" to JsonBoolean(false))))))
        assertEquals("idle", coordinator.currentThread()?.status)

        // An older backend answers nothing: wait for the closing event as before.
        val older = FakeThreadSessionRemote(scope)
        val olderCoordinator = coordinator(older, cached = ThreadState(status = "running"))
        olderCoordinator.interrupt()
        older.completeInterrupt(success("interrupt", CommandBody(null)))
        assertEquals("running", olderCoordinator.currentThread()?.status)
    }

    @Test
    fun `an answer the backend refuses as expired closes the card with a notice`() {
        val remote = FakeThreadSessionRemote(scope)
        val coordinator = coordinator(remote)
        coordinator.start()
        remote.completeLoad(success("load", loadedSession()))
        remote.emit(
            scope,
            event(
                "request.opened", "thread-1", "requestId" to JsonString("r1"), "requestType" to JsonString("tool"),
                "toolName" to JsonString("Bash"), "detail" to JsonString("ls"),
            ),
        )

        coordinator.perform(ThreadSessionControl.Approval("r1", ApprovalDecision.Approve))
        remote.completeApproval(failure("approve", ExpiredRequests.REFUSED))

        val row = coordinator.currentThread()?.feed?.single { it.id == "a-r1" }
        assertTrue(row is FeedItem.RawNotice)
    }

    @Test
    fun `model discovery ignores superseded and stale generation callbacks`() {
        val remote = FakeThreadSessionRemote(scope)
        val coordinator = coordinator(remote, cached = ThreadState(resolvedModel = "cached-model"))
        coordinator.start()

        assertEquals(listOf("thread-1"), remote.modelThreadIds)
        assertTrue(coordinator.state.value.models.loading)

        coordinator.refreshModels()
        assertEquals(listOf("thread-1", "thread-1"), remote.modelThreadIds)

        remote.completeModelsAt(0, success("models-old", listOf(model("old"))))
        assertTrue(coordinator.state.value.models.loading)
        assertTrue(coordinator.state.value.models.options.isEmpty())

        remote.completeModelsAt(
            1,
            success("models-stale-scope", listOf(model("stale"))),
            ThreadEventScope("machine", 8),
        )
        assertTrue(coordinator.state.value.models.loading)
        assertTrue(coordinator.state.value.models.options.isEmpty())
        assertEquals("cached-model", coordinator.state.value.models.selectedModelId)
    }

    @Test
    fun `empty model discovery completes without discarding the active model`() {
        val remote = FakeThreadSessionRemote(scope)
        val coordinator = coordinator(remote, cached = ThreadState(resolvedModel = "cached-model"))
        coordinator.start()

        remote.completeModelsAt(0, success("models", null))

        assertFalse(coordinator.state.value.models.loading)
        assertTrue(coordinator.state.value.models.options.isEmpty())
        assertEquals("cached-model", coordinator.state.value.models.selectedModelId)
        assertNull(coordinator.state.value.models.error)
    }

    @Test
    fun `model change is not sent when discovery returned no matching option`() {
        val remote = FakeThreadSessionRemote(scope)
        val coordinator = coordinator(remote, cached = ThreadState(resolvedModel = "cached-model"))
        coordinator.start()
        remote.completeModelsAt(0, success("models", emptyList()))

        coordinator.selectModel("missing-model")

        assertTrue(remote.selectedModels.isEmpty())
        assertFalse(coordinator.state.value.models.changing)
        assertEquals("Model is not available for this session", coordinator.state.value.models.error)
    }

    @Test
    fun `successful model change publishes only after the absolute command succeeds`() {
        val remote = FakeThreadSessionRemote(scope)
        val coordinator = coordinator(remote, cached = ThreadState(resolvedModel = "old-model"))
        coordinator.start()
        remote.completeModelsAt(0, success("models", listOf(model("old-model"), model("new-model"))))

        coordinator.selectModel("new-model")

        assertEquals(listOf("thread-1" to "new-model"), remote.selectedModels)
        assertTrue(coordinator.state.value.models.changing)
        assertEquals("old-model", coordinator.state.value.models.selectedModelId)

        remote.completeModelChange(success("set-model", CommandBody(emptyJson())))

        assertFalse(coordinator.state.value.models.changing)
        assertEquals("new-model", coordinator.state.value.models.selectedModelId)
        assertNull(coordinator.state.value.models.error)
    }

    @Test
    fun `runtime model metadata synchronizes the selected model`() {
        val remote = FakeThreadSessionRemote(scope)
        val coordinator = coordinator(remote)
        coordinator.start()
        remote.completeLoad(success("load", loadedSession()))
        remote.completeModelsAt(0, success("models", listOf(model("reported-model"))))

        remote.emit(
            scope,
            event(
                "context_window",
                "thread-1",
                "usedTokens" to JsonNumber("10"),
                "model" to JsonString("reported-model"),
            ),
        )

        assertEquals("reported-model", coordinator.state.value.models.selectedModelId)
    }

    @Test
    fun `rejected model change keeps the previous model and exposes the domain error`() {
        val remote = FakeThreadSessionRemote(scope)
        val coordinator = coordinator(remote, cached = ThreadState(resolvedModel = "old-model"))
        coordinator.start()
        remote.completeModelsAt(0, success("models", listOf(model("old-model"), model("new-model"))))

        coordinator.selectModel("new-model")
        remote.completeModelChange(failure("set-model", "model unavailable"))

        assertFalse(coordinator.state.value.models.changing)
        assertEquals("old-model", coordinator.state.value.models.selectedModelId)
        assertEquals("model unavailable", coordinator.state.value.models.error)
    }

    @Test
    fun `thread controls preserve backend ids and plan behavior matches RN`() {
        val remote = FakeThreadSessionRemote(scope)
        val enqueue = FakeEnqueuePort().also {
            it.results += durable("plan-origin", "Implement the plan you proposed.")
        }
        val coordinator = coordinator(remote, enqueue = enqueue)

        coordinator.perform(
            ThreadSessionControl.Approval("request-1", ApprovalDecision.Deny),
        )
        assertEquals("request-1" to ApprovalDecision.Deny, remote.approvals.single())

        coordinator.perform(
            ThreadSessionControl.AnswerQuestion("question-1", listOf(listOf("A"))),
        )
        assertEquals("question-1", remote.answers.single().first)

        val implement = coordinator.perform(
            ThreadSessionControl.Plan("plan-1", ThreadSessionPlanAction.Implement),
        )
        assertTrue(implement is ThreadControlOutcome.Durable)
        assertEquals("Implement the plan you proposed.", enqueue.drafts.single().text)
        assertEquals("sandbox", enqueue.drafts.single().runtimeMode)
        assertEquals(RuntimeMode.Sandbox, remote.runtimeModes.single())

        coordinator.updateDraft("keep me")
        val beforeFocus = coordinator.state.value.composer.focusRequest
        val iterate = coordinator.perform(
            ThreadSessionControl.Plan("plan-1", ThreadSessionPlanAction.Iterate),
        )
        assertEquals(ThreadControlOutcome.ComposerFocused, iterate)
        assertEquals("keep me", coordinator.state.value.composer.draft)
        assertEquals(beforeFocus + 1, coordinator.state.value.composer.focusRequest)

        val open = coordinator.perform(ThreadSessionControl.OpenFile("edit-1", "/repo", "a.kt"))
        assertEquals(
            ThreadControlOutcome.Unsupported("Opening changed files is not available on mobile yet."),
            open,
        )
    }

    @Test
    fun `request and plan guards reject duplicate taps until failure or matching runtime acknowledgement`() {
        val remote = FakeThreadSessionRemote(scope)
        val enqueue = FakeEnqueuePort().also {
            it.results += durable("plan-origin", "Implement the plan you proposed.")
            it.results += durable("plan-origin-2", "Implement the plan you proposed.")
        }
        val coordinator = coordinator(remote, enqueue = enqueue)
        coordinator.start()
        remote.completeLoad(success("load", loadedSession()))

        val approval = ThreadSessionControl.Approval("request-1", ApprovalDecision.Approve)
        assertEquals(ThreadControlOutcome.Requested, coordinator.perform(approval))
        assertEquals(ThreadControlOutcome.Busy, coordinator.perform(approval))
        remote.completeApproval(failure("approval", "rejected"))
        assertEquals(ThreadControlOutcome.Requested, coordinator.perform(approval))
        remote.emit(scope, requestClosed("thread-1", "request-1"))

        val question = ThreadSessionControl.AnswerQuestion("question-1", listOf(listOf("A")))
        assertEquals(ThreadControlOutcome.Requested, coordinator.perform(question))
        assertEquals(ThreadControlOutcome.Busy, coordinator.perform(question))
        remote.emit(scope, questionAnswered("thread-1", "question-1"))
        assertEquals(ThreadControlOutcome.Requested, coordinator.perform(question))

        val plan = ThreadSessionControl.Plan("plan-1", ThreadSessionPlanAction.Implement)
        assertTrue(coordinator.perform(plan) is ThreadControlOutcome.Durable)
        assertEquals(ThreadControlOutcome.Busy, coordinator.perform(plan))
        remote.emit(scope, userMessage("thread-1", "plan-origin", "Implement the plan you proposed."))
        assertTrue(coordinator.perform(plan) is ThreadControlOutcome.Durable)
    }

    @Test
    fun approvalCarriesAHostWriteResponseAndThePhoneApprovalCapability() {
        val remote = FakeThreadSessionRemote(scope)
        val coordinator = coordinator(remote, capabilities = setOf(HostWriteCards.PHONE_APPROVAL_CAPABILITY))
        coordinator.start()
        remote.completeLoad(success("load", loadedSession()))
        assertTrue(coordinator.state.value.pendingActions.backendTakesPhoneApproval)

        coordinator.perform(ThreadSessionControl.Approval("sbmcp_1", ApprovalDecision.Approve, HostWriteResponse(verdict = "comment")))
        assertEquals(listOf<HostWriteResponse?>(HostWriteResponse(verdict = "comment")), remote.approvalResponses)

        val older = coordinator(FakeThreadSessionRemote(scope))
        older.start()
        assertFalse(older.state.value.pendingActions.backendTakesPhoneApproval)
    }

    @Test
    fun `merge-back is unavailable without the capability and open does nothing`() {
        val remote = FakeThreadSessionRemote(scope)
        val coordinator = coordinator(remote)
        coordinator.start()
        remote.completeLoad(success("load", loadedSession(fork = forkMetadata())))

        assertFalse(coordinator.state.value.mergeBack.available)
        coordinator.openSendBack()
        assertTrue(remote.mergeBackPreviewThreadIds.isEmpty())
        assertNull(coordinator.state.value.mergeBack.sheet)
    }

    @Test
    fun `open send back fills the sheet once the preview is ready`() {
        val remote = FakeThreadSessionRemote(scope)
        val coordinator = coordinator(remote, capabilities = setOf(FORK_MERGE_BACK_CAPABILITY))
        coordinator.start()
        remote.completeLoad(success("load", loadedSession(fork = forkMetadata("Parent"))))

        coordinator.openSendBack()
        assertEquals(listOf("thread-1"), remote.mergeBackPreviewThreadIds)
        assertTrue(coordinator.state.value.mergeBack.sheet?.phase is MergeBackSheetPhase.Loading)

        val token = JsonObject(linkedMapOf("from" to JsonObject(linkedMapOf())))
        remote.completeMergeBackPreviewAt(0, success("preview", readyPreview(text = "summary text", token = token)))

        val sheet = coordinator.state.value.mergeBack.sheet
        assertEquals("summary text", sheet?.text)
        val phase = sheet?.phase as? MergeBackSheetPhase.Ready
        assertEquals(token, phase?.token)
        assertEquals(false, phase?.replacesPending)
    }

    @Test
    fun `a late preview after the sheet closed is ignored`() {
        val remote = FakeThreadSessionRemote(scope)
        val coordinator = coordinator(remote, capabilities = setOf(FORK_MERGE_BACK_CAPABILITY))
        coordinator.start()
        remote.completeLoad(success("load", loadedSession(fork = forkMetadata())))

        coordinator.openSendBack()
        coordinator.closeMergeBack()
        assertNull(coordinator.state.value.mergeBack.sheet)

        remote.completeMergeBackPreviewAt(0, success("preview", MergeBackPreview.Empty("Parent", "Nothing new.")))
        assertNull(coordinator.state.value.mergeBack.sheet)
    }

    @Test
    fun `a late preview after the sheet reopened leaves the new sheet loading`() {
        val remote = FakeThreadSessionRemote(scope)
        val coordinator = coordinator(remote, capabilities = setOf(FORK_MERGE_BACK_CAPABILITY))
        coordinator.start()
        remote.completeLoad(success("load", loadedSession(fork = forkMetadata())))

        coordinator.openSendBack()
        coordinator.closeMergeBack()
        coordinator.openSendBack()

        remote.completeMergeBackPreviewAt(0, success("preview-1", MergeBackPreview.Empty("Parent", "Nothing new.")))
        assertEquals(MergeBackSheetPhase.Loading, coordinator.state.value.mergeBack.sheet?.phase)
    }

    @Test
    fun `preview refused blocks the sheet`() {
        val remote = FakeThreadSessionRemote(scope)
        val coordinator = coordinator(remote, capabilities = setOf(FORK_MERGE_BACK_CAPABILITY))
        coordinator.start()
        remote.completeLoad(success("load", loadedSession(fork = forkMetadata())))

        coordinator.openSendBack()
        remote.completeMergeBackPreviewAt(0, success("preview", MergeBackPreview.Refused("The fork is still working.")))

        assertEquals(
            MergeBackSheetPhase.Blocked("The fork is still working."),
            coordinator.state.value.mergeBack.sheet?.phase,
        )
    }

    @Test
    fun `send ok closes the sheet`() {
        val remote = FakeThreadSessionRemote(scope)
        val coordinator = coordinator(remote, capabilities = setOf(FORK_MERGE_BACK_CAPABILITY))
        coordinator.start()
        remote.completeLoad(success("load", loadedSession(fork = forkMetadata())))

        coordinator.openSendBack()
        val token = JsonObject(linkedMapOf())
        remote.completeMergeBackPreviewAt(0, success("preview", readyPreview(token = token)))
        coordinator.setMergeBackText("edited summary")
        coordinator.submitMergeBack()

        assertEquals(1, remote.mergeBackSends.size)
        val (sentThreadId, sentText, sentToken) = remote.mergeBackSends.single()
        assertEquals("thread-1", sentThreadId)
        assertEquals("edited summary", sentText)
        assertEquals(token, sentToken)

        remote.completeMergeBackSend(success("send", MergeBackActionResult.Ok))
        assertNull(coordinator.state.value.mergeBack.sheet)
    }

    @Test
    fun `send refused keeps the sheet open with the error`() {
        val remote = FakeThreadSessionRemote(scope)
        val coordinator = coordinator(remote, capabilities = setOf(FORK_MERGE_BACK_CAPABILITY))
        coordinator.start()
        remote.completeLoad(success("load", loadedSession(fork = forkMetadata())))

        coordinator.openSendBack()
        remote.completeMergeBackPreviewAt(0, success("preview", readyPreview()))
        coordinator.submitMergeBack()
        remote.completeMergeBackSend(
            success("send", MergeBackActionResult.Refused("The fork sent back since this summary was made.")),
        )

        val sheet = coordinator.state.value.mergeBack.sheet
        assertEquals("The fork sent back since this summary was made.", sheet?.error)
        assertFalse(sheet?.saving ?: true)
    }

    @Test
    fun `edit sends the parents thread id and merge-back id`() {
        val remote = FakeThreadSessionRemote(scope)
        val coordinator = coordinator(remote, capabilities = setOf(FORK_MERGE_BACK_CAPABILITY))
        coordinator.start()
        remote.completeLoad(success("load", loadedSession()))

        coordinator.openEditMergeBack("mb_1", "fork title", "original text")
        coordinator.setMergeBackText("edited text")
        coordinator.submitMergeBack()

        assertEquals(listOf(Triple("thread-1", "mb_1", "edited text")), remote.mergeBackEdits)
        remote.completeMergeBackEdit(success("edit", MergeBackActionResult.Ok))
        assertNull(coordinator.state.value.mergeBack.sheet)
    }

    @Test
    fun `discard is busy while in flight then surfaces a refusal`() {
        val remote = FakeThreadSessionRemote(scope)
        val coordinator = coordinator(remote, capabilities = setOf(FORK_MERGE_BACK_CAPABILITY))
        coordinator.start()
        remote.completeLoad(success("load", loadedSession()))

        coordinator.discardMergeBack("mb_1")
        assertTrue("mb_1" in coordinator.state.value.mergeBack.discardingIds)
        coordinator.discardMergeBack("mb_1")
        assertEquals(1, remote.mergeBackDiscards.size)

        remote.completeMergeBackDiscard(
            success("discard", MergeBackActionResult.Refused("This summary was already sent or discarded.")),
        )
        assertFalse("mb_1" in coordinator.state.value.mergeBack.discardingIds)
        assertEquals(
            "This summary was already sent or discarded.",
            coordinator.state.value.mergeBack.rowErrors["mb_1"],
        )
    }

    private fun readyPreview(
        text: String = "summary",
        token: JsonObject = JsonObject(linkedMapOf()),
        replacesPending: Boolean = false,
    ) = MergeBackPreview.Ready(
        parentId = "parent-1",
        parentTitle = "Parent",
        text = text,
        turns = 2,
        omittedTurns = 0,
        files = emptyList(),
        moreFiles = 0,
        replacesPending = replacesPending,
        token = token,
    )

    @Test
    fun `the Limited row is not read without the capability`() {
        val remote = FakeThreadSessionRemote(scope)
        val coordinator = coordinator(remote)
        coordinator.start()
        remote.emit(scope, event("limit-resume.changed", "thread-1"))

        assertFalse(coordinator.state.value.limitResume.available)
        assertTrue(remote.limitResumeGets.isEmpty())
        coordinator.resumeLimitNow()
        assertTrue(remote.limitResumeNowCallbacks.isEmpty())
    }

    @Test
    fun `the Limited row reads on open, on any limit-resume change and after a gap`() {
        val remote = FakeThreadSessionRemote(scope)
        val coordinator = coordinator(remote, capabilities = setOf(LIMIT_AUTO_RESUME_CAPABILITY))
        coordinator.start()
        assertEquals(listOf("thread-1"), remote.limitResumeGets)
        remote.limitResumeGetCallbacks.removeAt(0)(success("get", LimitState.Armed(100_000)))
        assertEquals(LimitState.Armed(100_000), coordinator.state.value.limitResume.state)

        // The event names the live id, which can differ from the id this screen opened.
        remote.emit(scope, event("limit-resume.changed", "live-session-id"))
        assertEquals(2, remote.limitResumeGets.size)
        remote.limitResumeGetCallbacks.removeAt(0)(success("get", LimitState.GaveUp))
        assertEquals(LimitState.GaveUp, coordinator.state.value.limitResume.state)

        coordinator.onReplayGap(scope)
        assertEquals(3, remote.limitResumeGets.size)
    }

    @Test
    fun `Resume now shows why it did not resume, and Cancel calls the backend`() {
        val remote = FakeThreadSessionRemote(scope)
        val coordinator = coordinator(remote, capabilities = setOf(LIMIT_AUTO_RESUME_CAPABILITY))
        coordinator.start()
        remote.limitResumeGetCallbacks.removeAt(0)(success("get", LimitState.Armed(100_000)))

        coordinator.resumeLimitNow()
        assertTrue(coordinator.state.value.limitResume.busy)
        coordinator.resumeLimitNow()
        assertEquals(1, remote.limitResumeNowCallbacks.size)
        remote.limitResumeNowCallbacks.removeAt(0)(
            success("now", LimitResumeNowResult.Refused("The usage window is still closed.")),
        )
        assertFalse(coordinator.state.value.limitResume.busy)
        assertEquals("The usage window is still closed.", coordinator.state.value.limitResume.note)

        coordinator.cancelLimitResume()
        assertNull(coordinator.state.value.limitResume.note)
        remote.limitResumeCancelCallbacks.removeAt(0)(success("cancel", CommandBody(null)))
        assertFalse(coordinator.state.value.limitResume.busy)
        assertNull(coordinator.state.value.limitResume.note)
    }

    @Test
    fun `nothing about children is read or shown without the capability`() {
        val remote = FakeThreadSessionRemote(scope)
        val coordinator = coordinator(remote)
        coordinator.start()
        remote.emit(scope, event("hub.children-changed", "thread-1"))
        coordinator.onReplayGap(scope)
        coordinator.stopAllHubChildren()

        assertFalse(coordinator.state.value.hub.available)
        assertTrue(remote.hubLists.isEmpty())
        assertTrue(remote.hubStops.isEmpty())
    }

    @Test
    fun `children are read on open, on a change naming this chat and after a gap`() {
        val remote = FakeThreadSessionRemote(scope)
        val coordinator = coordinator(remote, capabilities = setOf(HUB_CHILDREN_CAPABILITY))
        coordinator.start()
        assertEquals(listOf("thread-1"), remote.hubLists)
        remote.hubListCallbacks.removeAt(0)(success("hub", hubView(hubChild("c1", liveId = "c1-live"))))
        assertEquals(listOf("c1"), coordinator.state.value.hub.view?.children?.map { it.chat.id })

        // The event names the parent's root id, one of this thread's ids.
        remote.emit(scope, event("hub.children-changed", "root-1"))
        assertEquals(2, remote.hubLists.size)
        remote.emit(scope, event("hub.children-changed", "another-parent"))
        assertEquals(2, remote.hubLists.size)

        // A stale answer is dropped once a newer read is in flight.
        val stale = remote.hubListCallbacks.removeAt(0)
        coordinator.onReplayGap(scope)
        assertEquals(3, remote.hubLists.size)
        stale(success("hub", hubView()))
        assertEquals(1, coordinator.state.value.hub.view?.children?.size)
        remote.hubListCallbacks.removeAt(0)(success("hub", hubView()))
        assertEquals(0, coordinator.state.value.hub.view?.children?.size)
    }

    @Test
    fun `a remote child keeps its remote note for Stop and Open with or without the remote capability`() {
        val withRemote = FakeThreadSessionRemote(scope)
        coordinator(withRemote, capabilities = setOf(HUB_CHILDREN_CAPABILITY, HUB_REMOTE_CHILDREN_CAPABILITY)).also {
            it.start()
            withRemote.hubListCallbacks.removeAt(0)(success("hub", hubView(hubChild("c2", remote = true))))
            assertEquals("build-vm", it.state.value.hub.view?.children?.single()?.remote?.machine)
        }
        val localOnly = FakeThreadSessionRemote(scope)
        coordinator(localOnly, capabilities = setOf(HUB_CHILDREN_CAPABILITY)).also {
            it.start()
            localOnly.hubListCallbacks.removeAt(0)(success("hub", hubView(hubChild("c2", remote = true))))
            assertEquals(false, it.state.value.hub.remoteAvailable)
            assertEquals("build-vm", it.state.value.hub.view?.children?.single()?.remote?.machine)
            it.stopHubChild("c2")
            assertEquals(listOf("c2"), localOnly.interruptedThreadIds)
        }
    }

    @Test
    fun `a failed read shows its own error with Retry, and the next good read clears it`() {
        val remote = FakeThreadSessionRemote(scope)
        val coordinator = coordinator(remote, capabilities = setOf(HUB_CHILDREN_CAPABILITY))
        coordinator.start()
        remote.hubListCallbacks.removeAt(0)(failure("hub", "backend busy"))
        assertEquals("backend busy", coordinator.state.value.hub.readError)
        assertNull(coordinator.state.value.hub.note)

        coordinator.retryHub()
        assertEquals(2, remote.hubLists.size)
        remote.hubListCallbacks.removeAt(0)(success("hub", hubView(hubChild("c1"))))
        assertNull(coordinator.state.value.hub.readError)
        assertEquals(1, coordinator.state.value.hub.view?.children?.size)
    }

    @Test
    fun `an open child re-reads on a change naming its parent`() {
        val remote = FakeThreadSessionRemote(scope)
        val coordinator = coordinator(remote, capabilities = setOf(HUB_CHILDREN_CAPABILITY))
        coordinator.start()
        remote.hubListCallbacks.removeAt(0)(
            success("hub", hubView().copy(parent = HubChatRef("hub-parent", listOf("hub-parent"), "Hub", "codex", "/repo", 1))),
        )
        remote.emit(scope, event("hub.children-changed", "hub-parent"))
        assertEquals(2, remote.hubLists.size)
    }

    @Test
    fun `Stop on a child interrupts its live session, or a remote child's own id`() {
        val remote = FakeThreadSessionRemote(scope)
        val coordinator = coordinator(remote, capabilities = setOf(HUB_CHILDREN_CAPABILITY, HUB_REMOTE_CHILDREN_CAPABILITY))
        coordinator.start()
        remote.hubListCallbacks.removeAt(0)(
            success("hub", hubView(hubChild("c1", liveId = "c1-live"), hubChild("c2", remote = true))),
        )

        coordinator.stopHubChild("c1")
        assertEquals(setOf("c1"), coordinator.state.value.hub.stopping)
        coordinator.stopHubChild("c2")
        assertEquals(listOf("c1-live", "c2"), remote.interruptedThreadIds)
        remote.interruptCallbacks.removeAt(0)(failure("interrupt", "Not running"))
        assertEquals("Not running", coordinator.state.value.hub.note)
        assertEquals(setOf("c2"), coordinator.state.value.hub.stopping)
    }

    @Test
    fun `Stop all calls hub-stop-children with the parent id`() {
        val remote = FakeThreadSessionRemote(scope)
        val coordinator = coordinator(remote, capabilities = setOf(HUB_CHILDREN_CAPABILITY))
        coordinator.start()
        remote.hubListCallbacks.removeAt(0)(success("hub", hubView(hubChild("c1", liveId = "c1-live"))))

        coordinator.stopAllHubChildren()
        coordinator.stopAllHubChildren()
        assertEquals(listOf("root-1"), remote.hubStops)
        assertTrue(coordinator.state.value.hub.stoppingAll)
        remote.hubStopCallbacks.removeAt(0)(success("stop-all", CommandBody(null)))
        assertFalse(coordinator.state.value.hub.stoppingAll)
        assertNull(coordinator.state.value.hub.note)
    }

    @Test
    fun `the subagent tree is read only on its capability, on open, on a status change and on refresh`() {
        val without = FakeThreadSessionRemote(scope)
        coordinator(without).start()
        assertTrue(without.subagentReads.isEmpty())

        val remote = FakeThreadSessionRemote(scope)
        val coordinator = coordinator(remote, capabilities = setOf(SUBAGENT_TREE_CAPABILITY))
        coordinator.start()
        assertEquals(listOf("thread-1"), remote.subagentReads)
        val node = SubagentTreeNode("task:thread-1:t1", SubagentNodeKind.ClaudeTask, "Look", "Explore", SubagentNodeStatus.Running, 1, null, null)
        remote.subagentCallbacks.removeAt(0)(success("tree", SubagentTree("thread-1", listOf(node))))
        assertEquals(listOf(node), coordinator.state.value.subagents.tree?.nodes)

        remote.emit(scope, event("turn.completed", "thread-1"))
        assertEquals(2, remote.subagentReads.size)
        remote.emit(scope, event("turn.completed", "other-thread"))
        assertEquals(2, remote.subagentReads.size)
        coordinator.refreshSubagents()
        assertEquals(3, remote.subagentReads.size)
        remote.subagentCallbacks.removeAt(0)(failure("tree", "stale"))
        remote.subagentCallbacks.removeAt(0)(failure("tree", "backend busy"))
        assertEquals("backend busy", coordinator.state.value.subagents.readError)
        assertEquals(listOf(node), coordinator.state.value.subagents.tree?.nodes)
    }

    private fun hubView(vararg children: HubChildView) = HubChatView(
        self = HubChatRef("root-1", listOf("root-1", "thread-1"), "Hub", "claude-code", "/repo", 1),
        parent = null,
        children = children.toList(),
        state = ParentState.Waiting,
    )

    private fun hubChild(id: String, liveId: String? = null, remote: Boolean = false) = HubChildView(
        chat = HubChatRef(id, listOf(id), "Child $id", "codex", "/repo", 2),
        liveId = liveId,
        phase = HubChildPhase.Open,
        state = ChildState.Working,
        remote = if (remote) HubRemoteChild("vm-1", "build-vm", connected = true, ageMs = 0, stopping = false) else null,
    )

    private fun coordinator(
        remote: FakeThreadSessionRemote,
        cached: ThreadState? = null,
        enqueue: ThreadEnqueuePort = FakeEnqueuePort(),
        initialComposer: ComposerDraft? = null,
        composerPersistence: ThreadComposerPersistence = FakeComposerPersistence(),
        snapshotStore: ThreadSnapshotStore = NoOpThreadSnapshotStore,
        projectPath: String? = null,
        worktreePath: String? = null,
        supportsPendingRequests: Boolean = false,
        capabilities: Set<String> = emptySet(),
        followUpDefault: () -> TurnDelivery = { TurnDelivery.Steer },
    ) = ThreadSessionCoordinator(
        scope = scope,
        threadId = "thread-1",
        initialCached = cached,
        remote = remote,
        enqueue = enqueue,
        clock = ThreadSessionClock { 123L },
        initialComposer = initialComposer,
        composerPersistence = composerPersistence,
        snapshotStore = snapshotStore,
        projectPath = projectPath,
        worktreePath = worktreePath,
        supportsPendingRequests = supportsPendingRequests,
        capabilities = capabilities,
        followUpDefault = followUpDefault,
    )

    private fun loadedSession(vararg messages: ChatMessage, fork: ForkLineageMetadata? = null) = LoadedSession(
        messages = messages.toList(),
        meta = SessionMeta("thread-1", "Title", "/repo", "codex", null, emptyJson(), forkMetadata = fork),
        total = messages.size.toLong(),
        truncated = false,
        raw = emptyJson(),
    )

    private fun forkMetadata(parentTitle: String = "Parent chat") = ForkLineageMetadata(
        parentConversationId = "parent-1",
        parentTitle = parentTitle,
        anchorMessageId = "m-1",
        anchorPreview = "preview",
        resumeMode = "native",
        branch = null,
        baseSha = null,
    )

    private fun message(id: String, role: String, content: String, at: Long) =
        ChatMessage(id, role, content, at, emptyJson())

    private fun skill(name: String) = ProviderSkill(
        name = name,
        description = null,
        argumentHint = null,
        path = null,
        source = "codex",
        raw = emptyJson(),
    )

    private fun model(id: String) = ModelOption(
        id = id,
        label = id,
        tier = "standard",
        raw = emptyJson(),
    )

    private fun providerInstance(id: String, displayName: String) = ProviderInstance(
        id = id,
        agentType = "codex",
        displayName = displayName,
        accentColor = null,
        authMode = "oauth_dir",
        envKeys = emptyList(),
        oauthDir = null,
        enabled = true,
        createdAt = 1,
        updatedAt = 1,
        raw = emptyJson(),
    )

    private fun startedSession() = app.switchboard.mobile.domain.remote.StartedSession(
        threadId = "thread-1",
        provider = "codex",
        status = "idle",
        cwd = "/repo",
        sessionId = "provider-session",
        raw = emptyJson(),
    )

    private fun content(
        threadId: String,
        messageId: String,
        text: String,
        append: Boolean = false,
    ): RuntimeEventPayload {
        val raw = JsonObject(
            linkedMapOf(
                "type" to JsonString("content"),
                "threadId" to JsonString(threadId),
                "messageId" to JsonString(messageId),
                "text" to JsonString(text),
                "append" to JsonBoolean(append),
                "streamKind" to JsonString("assistant"),
            ),
        )
        return RuntimeEventPayload.parse(raw)!!
    }

    private fun userMessage(threadId: String, origin: String, text: String): RuntimeEventPayload =
        event(
            "user.message",
            threadId,
            "text" to JsonString(text),
            "origin" to JsonString(origin),
            "at" to JsonNumber("123"),
        )

    private fun turnCompleted(threadId: String): RuntimeEventPayload =
        event("turn.completed", threadId, "turnId" to JsonString("turn-1"))

    private fun requestOpenedEvent(threadId: String, requestId: String): RuntimeEventPayload =
        event(
            "request.opened",
            threadId,
            "requestId" to JsonString(requestId),
            "requestType" to JsonString("command"),
            "toolName" to JsonString("Bash"),
            "detail" to JsonString("ls"),
        )

    private fun requestClosed(threadId: String, requestId: String): RuntimeEventPayload =
        event(
            "request.closed",
            threadId,
            "requestId" to JsonString(requestId),
            "decision" to JsonString("approve"),
        )

    private fun questionAnswered(threadId: String, requestId: String): RuntimeEventPayload =
        event(
            "question.answered",
            threadId,
            "requestId" to JsonString(requestId),
            "answers" to app.switchboard.mobile.protocol.JsonArray(
                listOf(app.switchboard.mobile.protocol.JsonArray(listOf(JsonString("A")))),
            ),
        )

    private fun event(
        type: String,
        threadId: String,
        vararg values: Pair<String, app.switchboard.mobile.protocol.JsonValue>,
    ): RuntimeEventPayload = RuntimeEventPayload.parse(
        JsonObject(
            linkedMapOf(
                "type" to JsonString(type),
                "threadId" to JsonString(threadId),
                *values,
            ),
        ),
    )!!

    private fun durable(
        origin: String,
        text: String,
        attachments: List<StagedAttachment> = emptyList(),
    ): EnqueueResult.Durable = EnqueueResult.Durable(
        QueuedTurn(
            connectionId = "machine",
            threadId = "thread-1",
            origin = origin,
            bubbleId = "remote_$origin",
            text = text,
            attachments = attachments,
            runtimeMode = "sandbox",
            createdAtMs = 123,
            attempts = 0,
            nextAttemptAtMs = 0,
            deliveryState = OutboxDeliveryState.Pending,
        ),
    )

    private fun <T> success(operation: String, value: T) = RemoteResponse(
        RemoteRequestKey("machine", 7, operation),
        RemoteOutcome.Success(value),
    )

    private fun <T> failure(operation: String, message: String): RemoteResponse<T> = RemoteResponse(
        RemoteRequestKey("machine", 7, operation),
        RemoteOutcome.Failure(message),
    )

    private fun emptyJson() = JsonObject(linkedMapOf())

    /** Wire-shape `request.opened` / `plan.proposed` / `question.asked` event
     *  objects, matching exactly what `ProviderChannels.GET_PENDING_REQUESTS`
     *  returns - `ThreadEventDecoder.decode` reads these unchanged. */
    private fun requestOpened(requestId: String) = JsonObject(
        linkedMapOf(
            "type" to JsonString("request.opened"),
            "threadId" to JsonString("thread-1"),
            "requestId" to JsonString(requestId),
            "requestType" to JsonString("command"),
            "toolName" to JsonString("Bash"),
            "detail" to JsonString("ls"),
        ),
    )

    private fun planProposed(planId: String) = JsonObject(
        linkedMapOf(
            "type" to JsonString("plan.proposed"),
            "threadId" to JsonString("thread-1"),
            "planId" to JsonString(planId),
            "planMarkdown" to JsonString("# Plan"),
        ),
    )

    private fun questionAsked(requestId: String) = JsonObject(
        linkedMapOf(
            "type" to JsonString("question.asked"),
            "threadId" to JsonString("thread-1"),
            "requestId" to JsonString(requestId),
            "questions" to app.switchboard.mobile.protocol.JsonArray(emptyList()),
        ),
    )

    private companion object {
        val scope = ThreadEventScope("machine", 7)
    }
}

private class FakeEnqueuePort : ThreadEnqueuePort {
    val drafts = mutableListOf<OutgoingTurnDraft>()
    val results = ArrayDeque<EnqueueResult>()

    override fun enqueue(draft: OutgoingTurnDraft): EnqueueResult {
        drafts += draft
        return results.removeFirstOrNull() ?: EnqueueResult.StorageFailure("not configured")
    }
}

/** A small outbox: turns wait while held and are sent, in order, when released. */
private class HoldingEnqueuePort : ThreadEnqueuePort {
    val queued = mutableListOf<QueuedTurn>()
    val sent = mutableListOf<String>()
    val holds = mutableListOf<Boolean>()
    var restoredAttachments: List<ComposerAttachment> = emptyList()
    private var held = false
    private var next = 1

    override fun enqueue(draft: OutgoingTurnDraft): EnqueueResult {
        val origin = "origin-${next++}"
        val turn = QueuedTurn(
            connectionId = draft.connectionId,
            threadId = draft.threadId,
            origin = origin,
            bubbleId = "remote_$origin",
            text = draft.text,
            attachments = emptyList(),
            runtimeMode = draft.runtimeMode,
            createdAtMs = draft.createdAtMs,
            attempts = 0,
            nextAttemptAtMs = 0,
            deliveryState = OutboxDeliveryState.Pending,
        )
        queued += turn
        deliver()
        return EnqueueResult.Durable(turn)
    }

    override fun hold(connectionId: String, threadId: String, held: Boolean) {
        holds += held
        this.held = held
        deliver()
    }

    override fun withdraw(origin: String, existing: List<ComposerAttachment>): WithdrawnTurn? {
        val turn = queued.firstOrNull { it.origin == origin } ?: return null
        queued -= turn
        return WithdrawnTurn(turn, restoredAttachments)
    }

    private fun deliver() {
        if (held) return
        sent += queued.map(QueuedTurn::origin)
        queued.clear()
    }
}

private class FakeComposerPersistence : ThreadComposerPersistence {
    val saved = mutableListOf<ComposerDraft>()
    val cleared = mutableListOf<ComposerDraftKey>()

    override fun save(draft: ComposerDraft) {
        saved += draft
    }

    override fun clear(key: ComposerDraftKey): Boolean {
        cleared += key
        return true
    }
}

private class RecordingThreadSnapshotStore : ThreadSnapshotStore {
    val saved = mutableListOf<Triple<String, String, ThreadState>>()

    override fun get(connectionId: String, threadId: String): ThreadState? = null

    override fun save(connectionId: String, threadId: String, state: ThreadState) {
        saved += Triple(connectionId, threadId, state)
    }
}

private class FakeThreadSessionRemote(
    override val scope: ThreadEventScope,
) : ThreadSessionRemote {
    var listener: ((ThreadEventScope, RuntimeEventPayload) -> Unit)? = null
    val loadedThreads = mutableListOf<Pair<String, Long>>()
    val loadCallbacks = mutableListOf<(RemoteResponse<LoadedSession>) -> Unit>()
    val markedReadThreadIds = mutableListOf<String>()
    val markReadCallbacks = mutableListOf<(RemoteResponse<MarkReadResult>) -> Unit>()
    val approvals = mutableListOf<Pair<String, ApprovalDecision>>()
    val approvalResponses = mutableListOf<HostWriteResponse?>()
    val approvalCallbacks = mutableListOf<(RemoteResponse<CommandBody>) -> Unit>()
    val answers = mutableListOf<Pair<String, List<List<String>>>>()
    val runtimeModes = mutableListOf<RuntimeMode>()
    val modeCallbacks = mutableListOf<(RemoteResponse<CommandBody>) -> Unit>()
    val interruptedThreadIds = mutableListOf<String>()
    val interruptCallbacks = mutableListOf<(RemoteResponse<CommandBody>) -> Unit>()
    val skillThreadIds = mutableListOf<String>()
    val skillCallbacks = mutableListOf<(RemoteResponse<List<ProviderSkill>?>) -> Unit>()
    val modelThreadIds = mutableListOf<String>()
    val modelCallbacks = mutableListOf<(RemoteResponse<List<ModelOption>?>) -> Unit>()
    val selectedModels = mutableListOf<Pair<String, String>>()
    val modelChangeCallbacks = mutableListOf<(RemoteResponse<CommandBody>) -> Unit>()
    val questionCallbacks = mutableListOf<(RemoteResponse<CommandBody>) -> Unit>()
    val profileCallbacks = mutableListOf<(RemoteResponse<List<ProviderInstance>>) -> Unit>()
    val profileSwitches = mutableListOf<Pair<String, ProviderInstanceSwitchRequest>>()
    val profileSwitchCallbacks = mutableListOf<(RemoteResponse<ProviderInstanceSwitchResult>) -> Unit>()
    val archivedThreadIds = mutableListOf<String>()
    val archiveCallbacks = mutableListOf<(RemoteResponse<ArchiveConversationResult>) -> Unit>()

    override fun subscribe(listener: (ThreadEventScope, RuntimeEventPayload) -> Unit): Cancelable {
        this.listener = listener
        return Cancelable { if (this.listener === listener) this.listener = null }
    }

    val windowRequests = mutableListOf<String?>()
    override fun loadSessionWindow(threadId: String, beforeId: String?, callback: (RemoteResponse<LoadedSession>) -> Unit) {
        windowRequests += beforeId
        loadCallbacks += callback
    }

    override fun loadSession(threadId: String, limit: Long, callback: (RemoteResponse<LoadedSession>) -> Unit) {
        loadedThreads += threadId to limit
        loadCallbacks += callback
    }

    val startedSessions = mutableListOf<app.switchboard.mobile.domain.remote.StartSession>()
    val startCallbacks = mutableListOf<(RemoteResponse<app.switchboard.mobile.domain.remote.StartedSession>) -> Unit>()

    override fun startSession(
        input: app.switchboard.mobile.domain.remote.StartSession,
        callback: (RemoteResponse<app.switchboard.mobile.domain.remote.StartedSession>) -> Unit,
    ) {
        startedSessions += input
        startCallbacks += callback
    }

    override fun markRead(threadId: String, callback: (RemoteResponse<MarkReadResult>) -> Unit) {
        markedReadThreadIds += threadId
        markReadCallbacks += callback
    }

    override fun listSkills(
        threadId: String,
        callback: (RemoteResponse<List<ProviderSkill>?>) -> Unit,
    ) {
        skillThreadIds += threadId
        skillCallbacks += callback
    }

    override fun listModels(
        threadId: String,
        callback: (RemoteResponse<List<ModelOption>?>) -> Unit,
    ) {
        modelThreadIds += threadId
        modelCallbacks += callback
    }

    override fun listProviderInstances(callback: (RemoteResponse<List<ProviderInstance>>) -> Unit) {
        profileCallbacks += callback
    }

    override fun switchInstance(
        threadId: String,
        request: ProviderInstanceSwitchRequest,
        callback: (RemoteResponse<ProviderInstanceSwitchResult>) -> Unit,
    ) {
        profileSwitches += threadId to request
        profileSwitchCallbacks += callback
    }

    override fun archiveConversation(
        threadId: String,
        callback: (RemoteResponse<ArchiveConversationResult>) -> Unit,
    ) {
        archivedThreadIds += threadId
        archiveCallbacks += callback
    }

    override fun respondToRequest(
        threadId: String,
        requestId: String,
        decision: ApprovalDecision,
        response: HostWriteResponse?,
        callback: (RemoteResponse<CommandBody>) -> Unit,
    ) {
        approvals += requestId to decision
        approvalResponses += response
        approvalCallbacks += callback
    }

    override fun answerQuestion(
        threadId: String,
        requestId: String,
        answers: List<List<String>>,
        callback: (RemoteResponse<CommandBody>) -> Unit,
    ) {
        this.answers += requestId to answers
        questionCallbacks += callback
    }

    override fun setRuntimeMode(
        threadId: String,
        mode: RuntimeMode,
        callback: (RemoteResponse<CommandBody>) -> Unit,
    ) {
        runtimeModes += mode
        modeCallbacks += callback
    }

    override fun setModel(
        threadId: String,
        model: String,
        callback: (RemoteResponse<CommandBody>) -> Unit,
    ) {
        selectedModels += threadId to model
        modelChangeCallbacks += callback
    }

    override fun interrupt(threadId: String, callback: (RemoteResponse<CommandBody>) -> Unit) {
        interruptedThreadIds += threadId
        interruptCallbacks += callback
    }

    val pendingRequestsThreadIds = mutableListOf<String>()
    val pendingRequestsCallbacks = mutableListOf<(RemoteResponse<List<JsonObject>>) -> Unit>()

    override fun getPendingRequests(threadId: String, callback: (RemoteResponse<List<JsonObject>>) -> Unit) {
        pendingRequestsThreadIds += threadId
        pendingRequestsCallbacks += callback
    }

    val heldListCallbacks = mutableListOf<(RemoteResponse<List<QueuedTurnSummary>>) -> Unit>()
    val heldActions = mutableListOf<Pair<String, Boolean>>()
    val heldActionCallbacks = mutableListOf<(RemoteResponse<QueuedTurnActionResult>) -> Unit>()

    override fun listQueuedTurns(threadId: String, callback: (RemoteResponse<List<QueuedTurnSummary>>) -> Unit) {
        heldListCallbacks += callback
    }

    override fun actOnQueuedTurn(
        threadId: String,
        messageId: String,
        promote: Boolean,
        callback: (RemoteResponse<QueuedTurnActionResult>) -> Unit,
    ) {
        heldActions += messageId to promote
        heldActionCallbacks += callback
    }

    fun emit(scope: ThreadEventScope, payload: RuntimeEventPayload) {
        listener?.invoke(scope, payload)
    }

    fun completeLoad(response: RemoteResponse<LoadedSession>, responseScope: ThreadEventScope = scope) {
        val callback = loadCallbacks.first()
        callback(response.withScope(responseScope))
    }

    fun completeStart(response: RemoteResponse<app.switchboard.mobile.domain.remote.StartedSession>) {
        startCallbacks.removeAt(0)(response)
    }

    fun completeLoadAt(index: Int, response: RemoteResponse<LoadedSession>) {
        loadCallbacks[index](response)
    }

    fun completeMarkRead(response: RemoteResponse<MarkReadResult>) {
        markReadCallbacks.first()(response)
    }

    fun completeMode(response: RemoteResponse<CommandBody>) {
        modeCallbacks.removeAt(0)(response)
    }

    fun completeInterrupt(response: RemoteResponse<CommandBody>) {
        interruptCallbacks.removeAt(0)(response)
    }

    fun completeApproval(response: RemoteResponse<CommandBody>) {
        approvalCallbacks.removeAt(0)(response)
    }

    fun completeQuestion(response: RemoteResponse<CommandBody>) {
        questionCallbacks.removeAt(0)(response)
    }

    fun completeSkills(
        response: RemoteResponse<List<ProviderSkill>?>,
        responseScope: ThreadEventScope = scope,
    ) {
        skillCallbacks.first()(response.withScope(responseScope))
    }

    fun completeModelsAt(
        index: Int,
        response: RemoteResponse<List<ModelOption>?>,
        responseScope: ThreadEventScope = scope,
    ) {
        modelCallbacks[index](response.withScope(responseScope))
    }

    fun completeModelChange(response: RemoteResponse<CommandBody>) {
        modelChangeCallbacks.removeAt(0)(response)
    }

    fun completeProfiles(response: RemoteResponse<List<ProviderInstance>>) {
        profileCallbacks.removeAt(0)(response)
    }

    fun completeProfileSwitch(response: RemoteResponse<ProviderInstanceSwitchResult>) {
        profileSwitchCallbacks.removeAt(0)(response)
    }

    fun completeArchive(response: RemoteResponse<ArchiveConversationResult>) {
        archiveCallbacks.removeAt(0)(response)
    }

    fun completePendingRequestsAt(index: Int, response: RemoteResponse<List<JsonObject>>) {
        pendingRequestsCallbacks[index](response)
    }

    val mergeBackPreviewThreadIds = mutableListOf<String>()
    val mergeBackPreviewCallbacks = mutableListOf<(RemoteResponse<MergeBackPreview>) -> Unit>()
    val mergeBackSends = mutableListOf<Triple<String, String, app.switchboard.mobile.protocol.JsonValue>>()
    val mergeBackSendCallbacks = mutableListOf<(RemoteResponse<MergeBackActionResult>) -> Unit>()
    val mergeBackEdits = mutableListOf<Triple<String, String, String>>()
    val mergeBackEditCallbacks = mutableListOf<(RemoteResponse<MergeBackActionResult>) -> Unit>()
    val mergeBackDiscards = mutableListOf<Pair<String, String>>()
    val mergeBackDiscardCallbacks = mutableListOf<(RemoteResponse<MergeBackActionResult>) -> Unit>()

    override fun mergeBackPreview(threadId: String, callback: (RemoteResponse<MergeBackPreview>) -> Unit) {
        mergeBackPreviewThreadIds += threadId
        mergeBackPreviewCallbacks += callback
    }

    override fun mergeBackSend(
        threadId: String,
        text: String,
        token: app.switchboard.mobile.protocol.JsonValue,
        callback: (RemoteResponse<MergeBackActionResult>) -> Unit,
    ) {
        mergeBackSends += Triple(threadId, text, token)
        mergeBackSendCallbacks += callback
    }

    override fun mergeBackEdit(
        threadId: String,
        mergeBackId: String,
        text: String,
        callback: (RemoteResponse<MergeBackActionResult>) -> Unit,
    ) {
        mergeBackEdits += Triple(threadId, mergeBackId, text)
        mergeBackEditCallbacks += callback
    }

    override fun mergeBackDiscard(
        threadId: String,
        mergeBackId: String,
        callback: (RemoteResponse<MergeBackActionResult>) -> Unit,
    ) {
        mergeBackDiscards += threadId to mergeBackId
        mergeBackDiscardCallbacks += callback
    }

    fun completeMergeBackPreviewAt(index: Int, response: RemoteResponse<MergeBackPreview>) {
        mergeBackPreviewCallbacks[index](response)
    }

    fun completeMergeBackSend(response: RemoteResponse<MergeBackActionResult>) {
        mergeBackSendCallbacks.removeAt(0)(response)
    }

    fun completeMergeBackEdit(response: RemoteResponse<MergeBackActionResult>) {
        mergeBackEditCallbacks.removeAt(0)(response)
    }

    fun completeMergeBackDiscard(response: RemoteResponse<MergeBackActionResult>) {
        mergeBackDiscardCallbacks.removeAt(0)(response)
    }

    val limitResumeGets = mutableListOf<String>()
    val limitResumeGetCallbacks = mutableListOf<(RemoteResponse<LimitState>) -> Unit>()
    val limitResumeNowCallbacks = mutableListOf<(RemoteResponse<LimitResumeNowResult>) -> Unit>()
    val limitResumeCancelCallbacks = mutableListOf<(RemoteResponse<CommandBody>) -> Unit>()

    override fun limitResumeGet(threadId: String, callback: (RemoteResponse<LimitState>) -> Unit) {
        limitResumeGets += threadId
        limitResumeGetCallbacks += callback
    }

    override fun limitResumeNow(threadId: String, callback: (RemoteResponse<LimitResumeNowResult>) -> Unit) {
        limitResumeNowCallbacks += callback
    }

    override fun limitResumeCancel(threadId: String, callback: (RemoteResponse<CommandBody>) -> Unit) {
        limitResumeCancelCallbacks += callback
    }

    val hubLists = mutableListOf<String>()
    val hubListCallbacks = mutableListOf<(RemoteResponse<HubChatView>) -> Unit>()
    val hubStops = mutableListOf<String>()
    val hubStopCallbacks = mutableListOf<(RemoteResponse<CommandBody>) -> Unit>()

    override fun hubListChildren(threadId: String, callback: (RemoteResponse<HubChatView>) -> Unit) {
        hubLists += threadId
        hubListCallbacks += callback
    }

    override fun hubStopChildren(parentId: String, callback: (RemoteResponse<CommandBody>) -> Unit) {
        hubStops += parentId
        hubStopCallbacks += callback
    }

    val subagentReads = mutableListOf<String>()
    val subagentCallbacks = mutableListOf<(RemoteResponse<SubagentTree>) -> Unit>()

    override fun subagentTree(threadId: String, callback: (RemoteResponse<SubagentTree>) -> Unit) {
        subagentReads += threadId
        subagentCallbacks += callback
    }

    fun <T> RemoteResponse<T>.withScope(scope: ThreadEventScope) = copy(
        key = key.copy(connectionId = scope.connectionId, generation = scope.generation),
    )
}
