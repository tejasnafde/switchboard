package app.switchboard.mobile.ui.home

import app.switchboard.mobile.domain.remote.Conversation
import app.switchboard.mobile.protocol.JsonObject
import app.switchboard.mobile.ui.browse.BrowseConversationGroupKey
import app.switchboard.mobile.ui.browse.BrowseConversationGroups
import app.switchboard.mobile.ui.browse.BrowseConversationRow
import app.switchboard.mobile.ui.browse.BrowseParityDecisions
import app.switchboard.mobile.ui.browse.BrowseThreadActivity
import app.switchboard.mobile.ui.browse.BrowseThreadAttention
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

class ChatStatusRankTest {
    @Test
    fun `an open card outranks a failure, and a failure outranks running work`() {
        val order = listOf(
            HomeRecentStatus.Approval,
            HomeRecentStatus.Input,
            HomeRecentStatus.Failed,
            HomeRecentStatus.Working,
            null,
        )

        assertEquals(order, order.sortedByDescending(ChatStatusRank::of))
        assertEquals(ChatStatusRank.of(HomeRecentStatus.Input), ChatStatusRank.of(HomeRecentStatus.Plan))
    }

    @Test
    fun `a live status string and an open card read as one status`() {
        assertEquals(
            HomeRecentStatus.Approval,
            ChatStatusRank.from("running", BrowseThreadAttention.Approval),
        )
        assertEquals(HomeRecentStatus.Failed, ChatStatusRank.from("error", BrowseThreadAttention.None))
        assertEquals(HomeRecentStatus.Working, ChatStatusRank.from("thinking", BrowseThreadAttention.Unknown))
        assertEquals(HomeRecentStatus.Working, ChatStatusRank.from("connecting", BrowseThreadAttention.None))
        assertNull(ChatStatusRank.from("idle", BrowseThreadAttention.None))
        assertNull(ChatStatusRank.from(null, BrowseThreadAttention.Unknown))
    }

    @Test
    fun `a project takes the state of its most urgent chat`() {
        fun status(vararg rows: BrowseThreadActivity) = BrowseParityDecisions.projectActivity(
            threadIds = rows.indices.map(Int::toString),
            activity = rows.withIndex().associate { (index, row) -> index.toString() to row },
        )

        assertEquals(
            "idle",
            status(
                BrowseThreadActivity(status = "running", unread = 0),
                BrowseThreadActivity(status = "idle", unread = 0, attention = BrowseThreadAttention.Approval),
            ).status,
        )
        assertEquals(
            "error",
            status(
                BrowseThreadActivity(status = "running", unread = 0),
                BrowseThreadActivity(status = "error", unread = 0),
            ).status,
        )
        assertEquals(
            6,
            status(
                BrowseThreadActivity(status = "idle", unread = 2),
                BrowseThreadActivity(status = "idle", unread = 4),
            ).unread,
        )
    }

    @Test
    fun `the project chat list groups by the same rank`() {
        fun key(status: String?, attention: BrowseThreadAttention) = BrowseConversationGroups.key(row(status, attention))

        assertEquals(BrowseConversationGroupKey.NeedsYou, key("idle", BrowseThreadAttention.Plan))
        assertEquals(BrowseConversationGroupKey.NeedsYou, key("error", BrowseThreadAttention.None))
        assertEquals(BrowseConversationGroupKey.Working, key("running", BrowseThreadAttention.None))
        assertEquals(BrowseConversationGroupKey.Done, key("idle", BrowseThreadAttention.None))
    }

    private fun row(status: String?, attention: BrowseThreadAttention): BrowseConversationRow {
        val conversation = Conversation(
            id = "chat",
            projectPath = "/repo",
            agentType = "codex",
            sessionId = null,
            title = "Chat",
            createdAt = 1,
            updatedAt = 1,
            worktreePath = null,
            worktreeBranch = null,
            raw = JsonObject(linkedMapOf()),
        )
        return BrowseConversationRow(
            conversation = conversation,
            id = conversation.id,
            title = conversation.title,
            agentType = conversation.agentType,
            updatedAt = conversation.updatedAt,
            availableOffline = false,
            unread = 0,
            status = status,
            attention = attention,
        )
    }
}
