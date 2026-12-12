package app.switchboard.mobile.ui.browse

import app.switchboard.mobile.domain.remote.AnchorMachineStatus
import app.switchboard.mobile.domain.remote.ChatMove
import app.switchboard.mobile.domain.remote.Conversation
import app.switchboard.mobile.domain.remote.Project
import app.switchboard.mobile.domain.remote.SessionSummary
import app.switchboard.mobile.protocol.JsonObject
import app.switchboard.mobile.ui.home.HomeMachineSnapshot
import app.switchboard.mobile.ui.home.HomePresenter
import org.junit.Assert.assertEquals
import org.junit.Test

/** A machine's project page shows a moved chat once, by the rule Home uses. */
class BrowseMovedChatsTest {
    @Test
    fun aDepartedCopyLeavesThePageWhenTheConnectedHolderListsTheLiveCopy() {
        val machines = listOf(
            source(departed("chat-1", startedAt = 500)),
            holder(AnchorMachineStatus.CONNECTED, arrived("chat-2", movedAt = 1_000)),
        )

        val hidden = HomePresenter.movedAwayIds(machines, SOURCE)

        assertEquals(setOf("chat-1"), hidden)
        assertEquals(listOf("chat-3"), pageIds(hidden, "chat-1", "chat-3"))
        // The holder's own page keeps its live copy.
        assertEquals(emptySet<String>(), HomePresenter.movedAwayIds(machines, HOLDER))
    }

    @Test
    fun aDepartedCopyStaysWhenTheHolderIsNotConnected() {
        val machines = listOf(
            source(departed("chat-1", startedAt = 500)),
            holder(AnchorMachineStatus.OFFLINE),
        )

        val hidden = HomePresenter.movedAwayIds(machines, SOURCE)

        assertEquals(emptySet<String>(), hidden)
        assertEquals(listOf("chat-1", "chat-3"), pageIds(hidden, "chat-1", "chat-3"))
    }

    @Test
    fun aDivergedPairKeepsBothCopies() {
        val stillHere = session("chat-1", startedAt = 100_000, move = null)
        val machines = listOf(
            source(stillHere),
            holder(AnchorMachineStatus.CONNECTED, arrived("chat-2", movedAt = 1_000)),
        )

        assertEquals(emptySet<String>(), HomePresenter.movedAwayIds(machines, SOURCE))
        assertEquals(emptySet<String>(), HomePresenter.movedAwayIds(machines, HOLDER))
        assertEquals(listOf("chat-1"), pageIds(HomePresenter.movedAwayIds(machines, SOURCE), "chat-1"))
    }

    @Test
    fun aMachineWithNoKnownInstallIdHidesNothing() {
        val machines = listOf(
            source(departed("chat-1", startedAt = 500)).copy(installId = null),
            holder(AnchorMachineStatus.CONNECTED, arrived("chat-2", movedAt = 1_000)),
        )

        assertEquals(emptySet<String>(), HomePresenter.movedAwayIds(machines, SOURCE))
    }

    private fun pageIds(hidden: Set<String>, vararg ids: String): List<String> {
        val page = BrowsePresenter.conversations(
            state = BrowseLoadState.Ready(
                ids.mapIndexed { index, id -> BrowseConversationRecord(conversation(id, updatedAt = 10L - index)) },
            ),
            offlineIndex = OfflineBrowseIndex.empty(),
            hiddenIds = hidden,
        ) as BrowseConversationsPresentation.Content
        return page.rows.map(BrowseConversationRow::id)
    }

    private fun source(vararg sessions: SessionSummary) = HomeMachineSnapshot(
        connectionId = SOURCE,
        connectionLabel = "Laptop",
        projects = listOf(project(*sessions)),
        anchorStatus = AnchorMachineStatus.CONNECTED,
        installId = "install-a",
    )

    private fun holder(status: AnchorMachineStatus, vararg sessions: SessionSummary) = HomeMachineSnapshot(
        connectionId = HOLDER,
        connectionLabel = "Server",
        projects = listOf(project(*sessions)),
        anchorStatus = status,
        installId = "install-b",
    )

    private fun departed(id: String, startedAt: Long) = session(
        id,
        startedAt,
        ChatMove.Field(ChatMove.State.DEPARTED, ChatMove.MovedTo("install-b", "chat-2", "Server"), null),
    )

    private fun arrived(id: String, movedAt: Long) = session(
        id,
        startedAt = movedAt + 1,
        move = ChatMove.Field(null, null, ChatMove.MovedFrom("install-a", "chat-1", movedAt)),
    )

    private fun session(id: String, startedAt: Long, move: ChatMove.Field?) = SessionSummary(
        id = id,
        source = "claude",
        title = id,
        startedAt = startedAt,
        messageCount = 1,
        filePath = "/work/demo/$id.jsonl",
        raw = emptyJson(),
        move = move,
    )

    private fun project(vararg sessions: SessionSummary) = Project(
        path = "/work/demo",
        name = "Demo",
        sessions = sessions.toList(),
        workspaceId = null,
        raw = emptyJson(),
    )

    private fun conversation(id: String, updatedAt: Long) = Conversation(
        id = id,
        projectPath = "/work/demo",
        agentType = "claude",
        sessionId = id,
        title = id,
        createdAt = 1,
        updatedAt = updatedAt,
        worktreePath = null,
        worktreeBranch = null,
        raw = emptyJson(),
    )

    private fun emptyJson() = JsonObject(linkedMapOf())

    private companion object {
        const val SOURCE = "conn-a"
        const val HOLDER = "conn-b"
    }
}
