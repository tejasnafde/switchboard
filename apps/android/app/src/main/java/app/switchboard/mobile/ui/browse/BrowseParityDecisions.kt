package app.switchboard.mobile.ui.browse

import app.switchboard.mobile.domain.remote.BrowseDecisions
import app.switchboard.mobile.domain.remote.ChatSearch
import app.switchboard.mobile.domain.remote.Project
import app.switchboard.mobile.domain.remote.Workspace

enum class BrowseThreadAttention {
    Unknown,
    None,
    Approval,
    Input,
    Plan,
}

data class BrowseThreadActivity(
    val status: String?,
    val unread: Int,
    val attention: BrowseThreadAttention = BrowseThreadAttention.Unknown,
    /** The current turn's digest, else its plain-text preview (`TurnPreview`). */
    val preview: String? = null,
    /** Its usage limit, from `limit-resume.changed` (`LimitListings`). */
    val limit: app.switchboard.mobile.domain.thread.LimitMark? = null,
)

data class BrowseProjectActivity(
    val status: String?,
    val unread: Int,
)

data class BrowseProjectSection(
    val key: String,
    val name: String,
    val workspace: Workspace?,
    val projects: List<Project>,
    val projectCount: Int,
    val collapsed: Boolean,
)

object BrowseParityDecisions {
    const val UNGROUPED_WORKSPACE_KEY = "ungrouped"

    fun showProjectSearch(projectCount: Int, query: String): Boolean =
        projectCount > 6 || query.isNotBlank()

    fun projectMatches(project: Project, query: String): Boolean {
        val needle = query.trim()
        return needle.isEmpty() ||
            project.name.contains(needle, ignoreCase = true) ||
            project.path.contains(needle, ignoreCase = true)
    }

    /** Counts every chat, a nested child included: the list is long for the user either way. */
    fun showConversationSearch(content: BrowseConversationsPresentation.Content, query: String): Boolean =
        content.searchable.size > 8 || query.isNotBlank()

    /**
     * A blank query keeps the nested list; a search ranks every chat on its own
     * (`ChatSearch`), children included, so a child is found by its own title
     * and with its own state.
     */
    fun searchConversations(
        content: BrowseConversationsPresentation.Content,
        projectName: String,
        query: String,
    ): List<BrowseConversationRow> =
        if (query.isBlank()) {
            content.rows
        } else {
            ChatSearch.rank(content.searchable, query) { ChatSearch.Item(it.title, projectName, it.updatedAt) }
        }

    fun sections(
        projects: List<Project>,
        workspaces: List<Workspace>,
        collapsedWorkspaceIds: Set<String>,
        query: String,
    ): List<BrowseProjectSection> {
        val searching = query.isNotBlank()
        val filtered = projects.filter { projectMatches(it, query) }
        val groups = BrowseDecisions.groupProjects(filtered, workspaces)
            .filter { it.projects.isNotEmpty() }
        val canCollapse = groups.size > 1 && !searching
        return groups.map { group ->
            val key = group.workspace?.id ?: UNGROUPED_WORKSPACE_KEY
            val collapsed = canCollapse && key in collapsedWorkspaceIds
            BrowseProjectSection(
                key = key,
                name = group.workspace?.name ?: "Other projects",
                workspace = group.workspace,
                projects = if (collapsed) emptyList() else group.projects,
                projectCount = group.projects.size,
                collapsed = collapsed,
            )
        }
    }

    /**
     * A project row's badge: the strongest live status string of its chats. It
     * names a transport state too ("connecting", "offline"), which the chat
     * status vocabulary does not hold, so it keeps its own order.
     */
    fun projectActivity(
        threadIds: List<String>,
        activity: Map<String, BrowseThreadActivity>,
    ): BrowseProjectActivity {
        val rows = threadIds.mapNotNull(activity::get)
        return BrowseProjectActivity(
            status = rows.maxByOrNull { statusPriority(it.status) }?.status,
            unread = rows.sumOf { it.unread.coerceAtLeast(0) },
        )
    }

    private fun statusPriority(status: String?): Int = when (status) {
        "error", "failed" -> 5
        "running", "streaming", "working" -> 4
        "starting", "connecting", "waiting", "queued" -> 3
        "idle", "completed" -> 2
        "offline", "disconnected" -> 1
        else -> 0
    }
}
