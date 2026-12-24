package app.switchboard.mobile.ui.home

import app.switchboard.mobile.data.thread.ThreadState
import app.switchboard.mobile.domain.remote.ChatSnooze
import app.switchboard.mobile.domain.remote.Project
import app.switchboard.mobile.domain.remote.SessionHub
import app.switchboard.mobile.domain.remote.SessionSummary
import app.switchboard.mobile.domain.thread.FeedItem
import app.switchboard.mobile.protocol.JsonObject
import app.switchboard.mobile.ui.browse.BrowseThreadActivity
import app.switchboard.mobile.ui.browse.BrowseThreadAttention
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class HomePresentationTest {
    @Test
    fun `attention states outrank recency and preserve direct thread route metadata`() {
        val rows = HomePresenter.recents(
            machines = listOf(
                machine(
                    id = "mac",
                    projects = listOf(
                        project(
                            "/repo",
                            summary("done", startedAt = 500, agentType = "codex"),
                            summary(
                                "approval",
                                startedAt = 100,
                                agentType = "claude",
                                worktreePath = "/repo/.switchboard/worktrees/review",
                            ),
                            summary("input", startedAt = 200),
                            summary("working", startedAt = 300),
                            summary("failed", startedAt = 400),
                        ),
                    ),
                    states = mapOf(
                        "approval" to ThreadState(
                            status = "idle",
                            feed = listOf(approval("pending")),
                        ),
                        "input" to ThreadState(
                            status = "idle",
                            feed = listOf(question(answers = null)),
                        ),
                        "done" to ThreadState(status = "idle", unread = 1),
                    ),
                    activity = mapOf(
                        "working" to BrowseThreadActivity(status = "running", unread = 0),
                        "failed" to BrowseThreadActivity(status = "error", unread = 0),
                    ),
                ),
            ),
            limit = 5,
        )

        assertEquals(
            listOf(
                HomeRecentStatus.Approval,
                HomeRecentStatus.Input,
                HomeRecentStatus.Failed,
                HomeRecentStatus.Working,
                null,
            ),
            rows.items.map(HomeRecentRow::status),
        )
        assertEquals("claude", rows.items.first().provider)
        assertEquals("/repo/.switchboard/worktrees/review", rows.items.first().worktreePath)
        assertEquals("/repo", rows.items.first().projectPath)
        assertEquals("Studio Mac", rows.items.first().connectionLabel)
    }

    @Test
    fun `neutral recents follow started time and cached activity can supply live status`() {
        val result = HomePresenter.recents(
            machines = listOf(
                machine(
                    id = "mac",
                    projects = listOf(
                        project(
                            "/repo",
                            summary("older", startedAt = 10),
                            summary("newer", startedAt = 30),
                            summary("cached-working", startedAt = 1),
                        ),
                    ),
                    activity = mapOf(
                        "cached-working" to BrowseThreadActivity(status = "thinking", unread = 0),
                    ),
                ),
            ),
            limit = 5,
        )

        assertEquals(listOf("cached-working", "newer", "older"), result.items.map(HomeRecentRow::threadId))
        assertEquals(HomeRecentStatus.Working, result.items.first().status)
        assertNull(result.items[1].status)
    }

    @Test
    fun `projection deduplicates within a machine but keeps matching ids on another machine`() {
        val duplicate = summary("thread", startedAt = 20)
        val result = HomePresenter.recents(
            machines = listOf(
                machine(
                    id = "mac-a",
                    label = "Mac A",
                    projects = listOf(project("/a", duplicate), project("/duplicate", duplicate)),
                ),
                machine(
                    id = "mac-b",
                    label = "Mac B",
                    projects = listOf(project("/b", duplicate)),
                ),
            ),
            limit = 5,
        )

        assertEquals(2, result.total)
        assertEquals(setOf("mac-a", "mac-b"), result.items.map(HomeRecentRow::connectionId).toSet())
        assertEquals("/a", result.items.first { it.connectionId == "mac-a" }.projectPath)
    }

    @Test
    fun `projection exposes a bounded page and whether more rows remain`() {
        val machines = listOf(
            machine(
                    projects = listOf(
                        project("/repo", *(1L..8L).map { summary("thread-$it", it) }.toTypedArray()),
                    ),
                )
        )
        val result = HomePresenter.recents(
            machines = machines,
            limit = 5,
        )

        assertEquals(5, result.items.size)
        assertEquals(8, result.total)
        assertTrue(result.hasMore)
        assertEquals("thread-8", result.items.first().threadId)
        assertEquals("thread-4", result.items.last().threadId)

        val expanded = HomePresenter.recents(machines, limit = 10)
        assertEquals(8, expanded.items.size)
        assertFalse(expanded.hasMore)
    }

    @Test
    fun `resolved prompts do not keep attention priority`() {
        val result = HomePresenter.recents(
            machines = listOf(
                machine(
                    projects = listOf(project("/repo", summary("resolved", 1))),
                    states = mapOf(
                        "resolved" to ThreadState(
                            status = "idle",
                            feed = listOf(approval("approve"), question(listOf(listOf("Yes")))),
                        ),
                    ),
                ),
            ),
            limit = 5,
        )

        assertNull(result.items.single().status)
    }

    @Test
    fun `live activity supplies actionable attention without loading thread state`() {
        val result = HomePresenter.recents(
            machines = listOf(
                machine(
                    projects = listOf(
                        project(
                            "/repo",
                            summary("approval", 1),
                            summary("input", 2),
                        ),
                    ),
                    activity = mapOf(
                        "approval" to BrowseThreadActivity(
                            status = "idle",
                            unread = 0,
                            attention = BrowseThreadAttention.Approval,
                        ),
                        "input" to BrowseThreadActivity(
                            status = "idle",
                            unread = 0,
                            attention = BrowseThreadAttention.Input,
                        ),
                    ),
                ),
            ),
        )

        assertEquals(
            listOf(HomeRecentStatus.Approval, HomeRecentStatus.Input),
            result.items.map(HomeRecentRow::status),
        )
    }

    @Test
    fun `resolved live attention overrides a stale cached pending prompt`() {
        val result = HomePresenter.recents(
            machines = listOf(
                machine(
                    projects = listOf(project("/repo", summary("resolved", 1))),
                    states = mapOf(
                        "resolved" to ThreadState(
                            status = "idle",
                            feed = listOf(approval("pending")),
                        ),
                    ),
                    activity = mapOf(
                        "resolved" to BrowseThreadActivity(
                            status = "idle",
                            unread = 0,
                            attention = BrowseThreadAttention.None,
                        ),
                    ),
                ),
            ),
        )

        assertNull(result.items.single().status)
    }

    @Test
    fun `a cached running status shows nothing until live activity says so`() {
        fun recent(activity: BrowseThreadActivity?) = HomePresenter.recents(
            machines = listOf(
                machine(
                    projects = listOf(project("/repo", summary("chat", 1))),
                    // The snapshot from when the chat was last open, mid-turn.
                    states = mapOf("chat" to ThreadState(status = "running")),
                    activity = listOfNotNull(activity?.let { "chat" to it }).toMap(),
                ),
            ),
        ).items.single().status

        // Cold start: no live status yet.
        assertNull(recent(null))
        // An idle live session (list-sessions), or a turn.completed that arrived with the chat closed.
        assertNull(recent(BrowseThreadActivity(status = "idle", unread = 0)))
        // No live session at all: missing from the list-sessions reply.
        assertNull(recent(BrowseThreadActivity(status = null, unread = 0)))
        assertEquals(HomeRecentStatus.Working, recent(BrowseThreadActivity(status = "running", unread = 0)))
    }

    @Test
    fun `a chat settled on the desktop leaves Recents while idle, even after an edit moved its time`() {
        val page = HomePresenter.recents(
            machines = listOf(
                machine(
                    projects = listOf(
                        project(
                            "/repo",
                            summary("settled", startedAt = 100, settledAt = 200),
                            summary("renamed", startedAt = 300, settledAt = 200),
                            summary("working", startedAt = 50, settledAt = 200),
                            summary("plain", startedAt = 40),
                        ),
                    ),
                    activity = mapOf("working" to BrowseThreadActivity(status = "running", unread = 0)),
                ),
            ),
            limit = 10,
        )

        assertEquals(listOf("working", "plain"), page.items.map(HomeRecentRow::threadId))
        assertEquals(2, page.total)
    }

    @Test
    fun `snoozed chats leave Recents for the shelf, soonest wake first and PR-only last`() {
        val page = HomePresenter.recents(
            machines = listOf(
                machine(
                    projects = listOf(
                        project(
                            "/repo",
                            summary("plain", startedAt = 100),
                            summary("pr-only", startedAt = 500, snooze = snoozed(until = null, pr = "github:acme/app#1")),
                            summary("tomorrow", startedAt = 400, snooze = snoozed(until = 2_000)),
                            summary("tonight", startedAt = 300, snooze = snoozed(until = 1_000)),
                            summary("working", startedAt = 200, snooze = snoozed(until = 3_000), settledAt = 50),
                        ),
                    ),
                    activity = mapOf("working" to BrowseThreadActivity(status = "running", unread = 0)),
                    snooze = true,
                ),
            ),
            limit = 10,
        )

        assertEquals(listOf("plain"), page.items.map(HomeRecentRow::threadId))
        assertEquals(1, page.total)
        assertEquals(listOf("tonight", "tomorrow", "working", "pr-only"), page.snoozed.map(HomeRecentRow::threadId))
        assertEquals(HomeRecentStatus.Working, page.snoozed.single { it.threadId == "working" }.status)
    }

    @Test
    fun `the share picker's search finds a snoozed chat`() {
        val sleeping = summary("tonight", startedAt = 300, snooze = snoozed(until = 1_000))
        val machines = listOf(machine(projects = listOf(project("/repo", sleeping)), snooze = true))
        val title = HomePresenter.recents(machines).snoozed.single().title

        assertEquals(listOf("tonight"), HomePresenter.searchRecents(machines, title).items.map(HomeRecentRow::threadId))
    }

    @Test
    fun `a settled chat snoozed and woken since the list was read shows in Recents`() {
        val woke = ChatSnooze.State(snoozeRev = 3, wokeAt = 900, wokeReason = "time")
        val page = HomePresenter.recents(
            machines = listOf(
                machine(
                    projects = listOf(
                        project(
                            "/repo",
                            summary("unsettled", startedAt = 100, settledAt = 50),
                            summary("settled", startedAt = 200, settledAt = 50),
                        ),
                    ),
                    snooze = true,
                    snoozes = mapOf("unsettled" to woke.copy(unsettled = true), "settled" to woke),
                ),
            ),
            limit = 10,
        )

        assertEquals(listOf("unsettled"), page.items.map(HomeRecentRow::threadId))
    }

    @Test
    fun `a woken chat sorts first in its status group and shows Woke`() {
        val woke = ChatSnooze.State(snoozeRev = 2, wokeAt = 900, wokeReason = "time")
        val page = HomePresenter.recents(
            machines = listOf(
                machine(
                    projects = listOf(
                        project(
                            "/repo",
                            summary("newer", startedAt = 500),
                            summary("woken", startedAt = 100, snooze = woke),
                            summary("working", startedAt = 50),
                            summary("woken-working", startedAt = 40, snooze = woke),
                        ),
                    ),
                    activity = mapOf(
                        "working" to BrowseThreadActivity(status = "running", unread = 0),
                        "woken-working" to BrowseThreadActivity(status = "running", unread = 0),
                    ),
                    snooze = true,
                ),
            ),
            limit = 10,
        )

        assertEquals(listOf("woken-working", "working", "woken", "newer"), page.items.map(HomeRecentRow::threadId))
        assertEquals(listOf(true, false, true, false), page.items.map(HomeRecentRow::woke))
    }

    @Test
    fun `a newer state from a broadcast or an answer wins over the project list`() {
        val page = HomePresenter.recents(
            machines = listOf(
                machine(
                    projects = listOf(
                        project(
                            "/repo",
                            summary("snoozed-here", startedAt = 100),
                            summary("changed-elsewhere", startedAt = 200, snooze = snoozed(until = 1_000, rev = 4)),
                        ),
                    ),
                    snooze = true,
                    snoozes = mapOf(
                        "snoozed-here" to snoozed(until = 1_000, rev = 1),
                        "changed-elsewhere" to snoozed(until = 5_000, rev = 3),
                    ),
                ),
            ),
            limit = 10,
        )

        assertEquals(listOf("snoozed-here", "changed-elsewhere"), page.snoozed.map(HomeRecentRow::threadId))
        assertEquals(1_000L, page.snoozed.last().snooze.snoozedUntil)
    }

    @Test
    fun `a machine without chat_snooze_v1 ignores every snooze field`() {
        val page = HomePresenter.recents(
            machines = listOf(
                machine(
                    projects = listOf(
                        project(
                            "/repo",
                            summary("snoozed", startedAt = 200, snooze = snoozed(until = 1_000)),
                            summary("woken", startedAt = 100, snooze = ChatSnooze.State(snoozeRev = 2, wokeAt = 900)),
                        ),
                    ),
                    snoozes = mapOf("woken" to snoozed(until = 1_000, rev = 9)),
                ),
            ),
            limit = 10,
        )

        assertEquals(listOf("snoozed", "woken"), page.items.map(HomeRecentRow::threadId))
        assertTrue(page.snoozed.isEmpty())
        assertTrue(page.items.none { it.woke || it.canSnooze })
    }

    @Test
    fun `a chat that needs the user cannot be snoozed`() {
        val page = HomePresenter.recents(
            machines = listOf(
                machine(
                    projects = listOf(
                        project(
                            "/repo",
                            summary("approval", startedAt = 500),
                            summary("input", startedAt = 400),
                            summary("plan", startedAt = 350),
                            summary("failed", startedAt = 300),
                            summary("working", startedAt = 200),
                            summary("idle", startedAt = 100),
                        ),
                    ),
                    states = mapOf(
                        "approval" to ThreadState(status = "idle", feed = listOf(approval("pending"))),
                        "input" to ThreadState(status = "idle", feed = listOf(question(answers = null))),
                    ),
                    activity = mapOf(
                        "plan" to BrowseThreadActivity(status = "idle", unread = 0, attention = BrowseThreadAttention.Plan),
                        "failed" to BrowseThreadActivity(status = "error", unread = 0),
                        "working" to BrowseThreadActivity(status = "running", unread = 0),
                    ),
                    snooze = true,
                ),
            ),
            limit = 10,
        )

        assertEquals(
            mapOf(
                "approval" to false,
                "input" to false,
                "plan" to false,
                "working" to true,
                "failed" to false,
                "idle" to true,
            ),
            page.items.associate { it.threadId to it.canSnooze },
        )
    }

    @Test
    fun `a settle made here leaves Recents at once and an Undo brings the row back before the list is read`() {
        fun page(settled: Map<String, Long?>, woke: Map<String, ChatSnooze.State> = emptyMap()) = HomePresenter.recents(
            machines = listOf(
                machine(
                    projects = listOf(
                        project(
                            "/repo",
                            summary("mine", startedAt = 300),
                            summary("undone", startedAt = 200, settledAt = 50),
                            summary("woken", startedAt = 100),
                        ),
                    ),
                    snooze = true,
                    snoozes = woke,
                    settle = true,
                    settled = settled,
                ),
            ),
            limit = 10,
        ).items.map(HomeRecentRow::threadId)

        assertEquals(listOf("woken"), page(mapOf("mine" to 400L)))
        assertEquals(listOf("mine", "undone", "woken"), page(mapOf("undone" to null)))
        // A chat snoozed and woken since the list was read reads unsettled, but a settle made after that wins.
        val unsettled = ChatSnooze.State(snoozeRev = 3, wokeAt = 900, wokeReason = "time", unsettled = true)
        assertEquals(listOf("mine"), page(mapOf("woken" to 950L), mapOf("woken" to unsettled)))
    }

    @Test
    fun `only an idle row of a backend with chat_settle_v1 can settle`() {
        fun canSettle(settle: Boolean) = HomePresenter.recents(
            machines = listOf(
                machine(
                    projects = listOf(
                        project(
                            "/repo",
                            summary("approval", startedAt = 500),
                            summary("plan", startedAt = 350),
                            summary("failed", startedAt = 300),
                            summary("working", startedAt = 200),
                            summary("done", startedAt = 150),
                            summary("idle", startedAt = 100),
                        ),
                    ),
                    states = mapOf("approval" to ThreadState(status = "idle", feed = listOf(approval("pending")))),
                    activity = mapOf(
                        "plan" to BrowseThreadActivity(status = "idle", unread = 0, attention = BrowseThreadAttention.Plan),
                        "failed" to BrowseThreadActivity(status = "error", unread = 0),
                        "working" to BrowseThreadActivity(status = "running", unread = 0),
                        "done" to BrowseThreadActivity(status = "idle", unread = 2),
                    ),
                    settle = settle,
                ),
            ),
            limit = 10,
        ).items.associate { it.threadId to it.canSettle }

        assertEquals(
            mapOf(
                "approval" to false,
                "plan" to false,
                "working" to false,
                "failed" to false,
                "done" to true,
                "idle" to true,
            ),
            canSettle(settle = true),
        )
        assertTrue(canSettle(settle = false).values.none { it })
    }

    private fun snoozed(until: Long?, pr: String? = null, rev: Long = 1) =
        ChatSnooze.State(snoozedUntil = until, snoozedAt = 10, snoozePr = pr, snoozeRev = rev)

    @Test
    fun `open children nest under their parent and never take a home slot`() {
        val page = HomePresenter.recents(
            machines = listOf(
                machine(
                    id = "mac",
                    projects = listOf(
                        project(
                            "/repo",
                            summary("parent", startedAt = 100),
                            summary("child-approval", startedAt = 200, parentId = "parent"),
                            summary("child-working-1", startedAt = 300, parentId = "parent"),
                            summary("child-working-2", startedAt = 400, parentId = "parent"),
                            summary("other-1", startedAt = 50),
                            summary("other-2", startedAt = 40),
                            summary("other-3", startedAt = 30),
                            summary("other-4", startedAt = 20),
                        ),
                    ),
                    states = mapOf("child-approval" to ThreadState(status = "idle", feed = listOf(approval("pending")))),
                    activity = mapOf(
                        "child-working-1" to BrowseThreadActivity(status = "running", unread = 0),
                        "child-working-2" to BrowseThreadActivity(status = "running", unread = 0),
                    ),
                ),
            ),
            limit = 5,
        )

        assertEquals(
            listOf("parent", "other-1", "other-2", "other-3", "other-4"),
            page.items.map(HomeRecentRow::threadId),
        )
        assertEquals(5, page.total)
        val parent = page.items.first()
        assertEquals(HomeRecentStatus.Approval, parent.status)
        assertEquals("3 children · 1 needs you · 2 working", parent.childSummary)
        assertTrue(parent.childNeedsYou)
        // The newest of the family, so a busy parent keeps its place by last activity.
        assertEquals(400L, parent.startedAt)
        assertEquals(
            listOf("child-approval", "child-working-2", "child-working-1"),
            parent.children.map(HomeRecentRow::threadId),
        )
    }

    @Test
    fun `a child whose parent is not listed keeps its own row`() {
        val page = HomePresenter.recents(
            machines = listOf(
                machine(
                    id = "mac",
                    projects = listOf(project("/repo", summary("orphan", startedAt = 100, parentId = "elsewhere"))),
                ),
            ),
            limit = 5,
        )

        assertEquals(listOf("orphan"), page.items.map(HomeRecentRow::threadId))
        assertNull(page.items.single().childSummary)
    }

    @Test
    fun `a chat on another machine with the same id is not taken for a child`() {
        val page = HomePresenter.recents(
            machines = listOf(
                machine(id = "mac", projects = listOf(project("/repo", summary("parent", startedAt = 100)))),
                machine(
                    id = "vm",
                    label = "Build VM",
                    projects = listOf(project("/repo", summary("child", startedAt = 200, parentId = "parent"))),
                ),
            ),
            limit = 5,
        )

        assertEquals(listOf("child", "parent"), page.items.map(HomeRecentRow::threadId))
    }

    @Test
    fun `without a hub field the list is flat, as an older backend leaves it`() {
        val page = HomePresenter.recents(
            machines = listOf(
                machine(
                    id = "mac",
                    projects = listOf(
                        project("/repo", summary("parent", startedAt = 100), summary("child", startedAt = 200)),
                    ),
                ),
            ),
            limit = 5,
        )

        assertEquals(listOf("child", "parent"), page.items.map(HomeRecentRow::threadId))
        assertTrue(page.items.all { it.children.isEmpty() })
    }

    @Test
    fun `a snoozed or settled parent leaves its children their own rows`() {
        val page = HomePresenter.recents(
            machines = listOf(
                machine(
                    id = "mac",
                    projects = listOf(
                        project(
                            "/repo",
                            summary(
                                "snoozed-parent",
                                startedAt = 100,
                                snooze = ChatSnooze.State(snoozedAt = 10, snoozedUntil = 9_000),
                            ),
                            summary("child-of-snoozed", startedAt = 200, parentId = "snoozed-parent"),
                            summary("settled-parent", startedAt = 90, settledAt = 95),
                            summary("child-of-settled", startedAt = 80, parentId = "settled-parent"),
                        ),
                    ),
                    snooze = true,
                ),
            ),
            limit = 5,
        )

        // Neither parent is listed, so nothing hides the children: each one keeps its own row.
        assertEquals(listOf("child-of-snoozed", "child-of-settled"), page.items.map(HomeRecentRow::threadId))
        assertEquals(listOf("snoozed-parent"), page.snoozed.map(HomeRecentRow::threadId))
        assertTrue(page.snoozed.single().children.isEmpty())
    }

    @Test
    fun `a snoozed child waits in the shelf instead of under its parent`() {
        val page = HomePresenter.recents(
            machines = listOf(
                machine(
                    id = "mac",
                    projects = listOf(
                        project(
                            "/repo",
                            summary("parent", startedAt = 100),
                            summary(
                                "child",
                                startedAt = 200,
                                parentId = "parent",
                                snooze = ChatSnooze.State(snoozedAt = 10, snoozedUntil = 9_000),
                            ),
                        ),
                    ),
                    snooze = true,
                ),
            ),
            limit = 5,
        )

        assertEquals(listOf("parent"), page.items.map(HomeRecentRow::threadId))
        assertNull(page.items.single().childSummary)
        assertEquals(listOf("child"), page.snoozed.map(HomeRecentRow::threadId))
    }

    @Test
    fun `a woken child marks the family row`() {
        val page = HomePresenter.recents(
            machines = listOf(
                machine(
                    id = "mac",
                    projects = listOf(
                        project(
                            "/repo",
                            summary("new-chat", startedAt = 500),
                            summary("parent", startedAt = 100),
                            summary(
                                "child",
                                startedAt = 200,
                                parentId = "parent",
                                snooze = ChatSnooze.State(snoozedAt = null, wokeAt = 20),
                            ),
                        ),
                    ),
                    snooze = true,
                ),
            ),
            limit = 5,
        )

        // Woke sorts first in its status band, so the family is not pushed down by a newer idle chat.
        assertEquals(listOf("parent", "new-chat"), page.items.map(HomeRecentRow::threadId))
        assertTrue(page.items.first().woke)
    }

    @Test
    fun `a child of a child is listed under the parent the list holds`() {
        val page = HomePresenter.recents(
            machines = listOf(
                machine(
                    id = "mac",
                    projects = listOf(
                        project(
                            "/repo",
                            summary("parent", startedAt = 100),
                            summary("child", startedAt = 300, parentId = "parent"),
                            summary("grandchild", startedAt = 200, parentId = "child"),
                        ),
                    ),
                ),
            ),
            limit = 5,
        )

        assertEquals(listOf("parent"), page.items.map(HomeRecentRow::threadId))
        assertEquals(listOf("child", "grandchild"), page.items.single().children.map(HomeRecentRow::threadId))
    }

    @Test
    fun `an unread idle chat carries its count, not a finished state`() {
        val page = HomePresenter.recents(
            machines = listOf(
                machine(
                    projects = listOf(
                        project(
                            "/repo",
                            summary("unread", startedAt = 100),
                            summary("read", startedAt = 200),
                        ),
                    ),
                    activity = mapOf(
                        "unread" to BrowseThreadActivity(status = "idle", unread = 3),
                        "read" to BrowseThreadActivity(status = "idle", unread = 0),
                    ),
                ),
            ),
            limit = 10,
        )

        val unread = page.items.first { it.threadId == "unread" }
        assertNull(unread.status)
        assertEquals(3, unread.unread)
        // Unread still reads as newer news than an older read chat.
        assertEquals(listOf("unread", "read"), page.items.map(HomeRecentRow::threadId))
    }

    @Test
    fun `a row carries the last turn line, live text first`() {
        val page = HomePresenter.recents(
            machines = listOf(
                machine(
                    projects = listOf(
                        project(
                            "/repo",
                            summary("live", startedAt = 200, statusLine = "stored line"),
                            summary("stored", startedAt = 100, statusLine = "stored line"),
                            summary("none", startedAt = 50),
                        ),
                    ),
                    activity = mapOf(
                        "live" to BrowseThreadActivity(status = "running", unread = 0, preview = "live line"),
                    ),
                ),
            ),
            limit = 10,
        )

        assertEquals(
            mapOf("live" to "live line", "stored" to "stored line", "none" to null),
            page.items.associate { it.threadId to it.statusLine },
        )
    }

    @Test
    fun `a parent badge counts its children's unread messages`() {
        val page = HomePresenter.recents(
            machines = listOf(
                machine(
                    projects = listOf(
                        project(
                            "/repo",
                            summary("parent", startedAt = 300),
                            summary("child-a", startedAt = 200, parentId = "parent"),
                            summary("child-b", startedAt = 100, parentId = "parent"),
                        ),
                    ),
                    activity = mapOf(
                        "parent" to BrowseThreadActivity(status = "idle", unread = 1),
                        "child-a" to BrowseThreadActivity(status = "idle", unread = 2),
                        "child-b" to BrowseThreadActivity(status = "idle", unread = 4),
                    ),
                ),
            ),
            limit = 10,
        )

        val parent = page.items.single()
        assertEquals(7, parent.unread)
        assertEquals(listOf(2, 4), parent.children.map(HomeRecentRow::unread))
    }

    private fun machine(
        id: String = "mac",
        label: String = "Studio Mac",
        projects: List<Project>,
        states: Map<String, ThreadState> = emptyMap(),
        activity: Map<String, BrowseThreadActivity> = emptyMap(),
        snooze: Boolean = false,
        snoozes: Map<String, ChatSnooze.State> = emptyMap(),
        settle: Boolean = false,
        settled: Map<String, Long?> = emptyMap(),
    ) = HomeMachineSnapshot(id, label, projects, states, activity, snooze, snoozes, settle, settled)

    private fun project(path: String, vararg sessions: SessionSummary) = Project(
        path = path,
        name = path.substringAfterLast('/').ifBlank { "Project" },
        sessions = sessions.toList(),
        workspaceId = null,
        raw = JsonObject(linkedMapOf()),
    )

    private fun summary(
        id: String,
        startedAt: Long,
        agentType: String? = null,
        worktreePath: String? = null,
        settledAt: Long? = null,
        snooze: ChatSnooze.State = ChatSnooze.State.None,
        parentId: String? = null,
        statusLine: String? = null,
    ) = SessionSummary(
        id = id,
        source = "codex",
        title = "Title $id",
        startedAt = startedAt,
        messageCount = 1,
        filePath = "/tmp/$id.jsonl",
        raw = JsonObject(linkedMapOf()),
        agentType = agentType,
        worktreePath = worktreePath,
        worktreeBranch = worktreePath?.let { "sb/review" },
        settledAt = settledAt,
        snooze = snooze,
        hub = parentId?.let { SessionHub.Child(it) },
        statusLine = statusLine,
    )

    private fun approval(state: String) = FeedItem.Approval(
        id = "approval",
        requestId = "request",
        toolName = "Bash",
        detail = "Run tests",
        requestType = "command",
        state = state,
    )

    private fun question(answers: List<List<String>>?) = FeedItem.Question(
        id = "question",
        requestId = "question",
        questions = emptyList(),
        answers = answers,
    )
}
