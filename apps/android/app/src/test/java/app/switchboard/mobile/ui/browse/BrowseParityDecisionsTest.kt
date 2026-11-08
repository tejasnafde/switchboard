package app.switchboard.mobile.ui.browse

import app.switchboard.mobile.domain.remote.Conversation
import app.switchboard.mobile.domain.remote.Project
import app.switchboard.mobile.domain.remote.SessionSummary
import app.switchboard.mobile.domain.remote.Workspace
import app.switchboard.mobile.protocol.JsonObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class BrowseParityDecisionsTest {
    @Test
    fun `project search threshold and name or path matching mirror React Native`() {
        assertFalse(BrowseParityDecisions.showProjectSearch(6, ""))
        assertTrue(BrowseParityDecisions.showProjectSearch(7, ""))
        assertTrue(BrowseParityDecisions.showProjectSearch(1, "x"))
        assertTrue(BrowseParityDecisions.projectMatches(project("Switchboard", "/work/app"), "board"))
        assertTrue(BrowseParityDecisions.projectMatches(project("Other", "/work/switchboard"), "BOARD"))
        assertFalse(BrowseParityDecisions.projectMatches(project("Other", "/work/app"), "board"))
    }

    @Test
    fun `conversation search appears after eight chats, nested children included`() {
        assertFalse(BrowseParityDecisions.showConversationSearch(content(rows(8)), ""))
        assertTrue(BrowseParityDecisions.showConversationSearch(content(rows(9)), ""))
        assertTrue(BrowseParityDecisions.showConversationSearch(content(rows(1)), "x"))
        // Eight chats of which five are listed under a parent is still a long list.
        val family = rows(9).let { listOf(it[0].copy(children = it.drop(1))) }
        assertTrue(BrowseParityDecisions.showConversationSearch(content(family, searchable = rows(9)), ""))
    }

    @Test
    fun `a search ranks every chat on its own, with its own state`() {
        val listed = rows(2)
        val child = listed[1].copy(title = "Update the changelog")
        // The parent row carries the family's state; the searchable copy keeps its own.
        val parent = listed[0].copy(children = listOf(child), unread = 4)
        val content = content(listOf(parent), searchable = listOf(listed[0], child))

        val found = BrowseParityDecisions.searchConversations(content, "repo", "changelog")

        assertEquals(listOf("Update the changelog"), found.map(BrowseConversationRow::title))
        assertEquals(listOf(parent), BrowseParityDecisions.searchConversations(content, "repo", ""))
    }

    private fun content(
        rows: List<BrowseConversationRow>,
        searchable: List<BrowseConversationRow> = rows,
    ) = BrowseConversationsPresentation.Content(
        rows = rows,
        searchable = searchable,
        status = BrowseStatus("${searchable.size} conversations", BrowseStatusKind.NORMAL),
    )

    private fun rows(n: Int) = (1..n).map { i ->
        val conversation = Conversation(
            id = "c$i",
            projectPath = "/p",
            agentType = "claude",
            sessionId = null,
            title = "Chat $i",
            createdAt = 0,
            updatedAt = i.toLong(),
            worktreePath = null,
            worktreeBranch = null,
            raw = JsonObject(linkedMapOf()),
        )
        BrowseConversationRow(conversation, conversation.id, conversation.title, "claude", i.toLong(), false, 0, null)
    }

    @Test
    fun `multiple workspace groups collapse only without a live query`() {
        val groups = BrowseParityDecisions.sections(
            projects = listOf(
                project("A", "/a", "one"),
                project("B", "/b", "two"),
            ),
            workspaces = listOf(workspace("one", "One", 2), workspace("two", "Two", 1)),
            collapsedWorkspaceIds = setOf("two"),
            query = "",
        )

        assertEquals(listOf("two", "one"), groups.map { it.key })
        assertTrue(groups.first().collapsed)
        assertEquals(1, groups.first().projectCount)
        assertEquals(emptyList<Project>(), groups.first().projects)

        val searching = BrowseParityDecisions.sections(
            projects = listOf(project("B", "/b", "two")),
            workspaces = listOf(workspace("one", "One", 2), workspace("two", "Two", 1)),
            collapsedWorkspaceIds = setOf("two"),
            query = "b",
        )
        assertFalse(searching.single().collapsed)
        assertEquals("/b", searching.single().projects.single().path)
    }

    @Test
    fun `activity totals unread and selects the strongest project status`() {
        val activity = mapOf(
            "a" to BrowseThreadActivity("running", 2),
            "b" to BrowseThreadActivity("error", 3),
            "c" to BrowseThreadActivity("idle", 7),
        )

        val summary = BrowseParityDecisions.projectActivity(listOf("a", "b"), activity)

        assertEquals(5, summary.unread)
        assertEquals("error", summary.status)
    }

    private fun project(name: String, path: String, workspaceId: String? = null) = Project(
        path = path,
        name = name,
        sessions = listOf(SessionSummary(name, "codex", name, 1, 1, "$path.jsonl", json())),
        workspaceId = workspaceId,
        raw = json(),
    )

    private fun workspace(id: String, name: String, sortOrder: Long) = Workspace(
        id = id,
        name = name,
        color = null,
        sortOrder = sortOrder,
        createdAt = 1,
        raw = json(),
    )

    private fun json() = JsonObject(linkedMapOf())
}
