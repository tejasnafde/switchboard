package app.switchboard.mobile.ui.browse

import app.switchboard.mobile.domain.remote.BrowseDecisions
import app.switchboard.mobile.domain.remote.ChatSearch
import app.switchboard.mobile.domain.remote.Project
import app.switchboard.mobile.domain.remote.Workspace
import app.switchboard.mobile.ui.home.ChatStatusRank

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

    /** Also shown in a short list that leaves a child out: search is the way to it. */
    fun showConversationSearch(rows: List<BrowseConversationRow>, query: String): Boolean =
        rows.size > 8 || query.isNotBlank() || rows.any(BrowseConversationRow::underListedParent)

    /** A blank query keeps the list as it is; otherwise the Go to chat ranking (`ChatSearch`). */
    fun searchConversations(rows: List<BrowseConversationRow>, projectName: String, query: String): List<BrowseConversationRow> =
        if (query.isBlank()) rows.filterNot(BrowseConversationRow::underListedParent)
        else ChatSearch.rank(rows, query) { ChatSearch.Item(it.title, projectName, it.updatedAt) }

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

    /** The project's most urgent chat, by the one order every list uses ([ChatStatusRank]). */
    fun projectActivity(
        threadIds: List<String>,
        activity: Map<String, BrowseThreadActivity>,
    ): BrowseProjectActivity {
        val rows = threadIds.mapNotNull(activity::get)
        return BrowseProjectActivity(
            status = rows.maxWithOrNull(
                compareBy<BrowseThreadActivity> { ChatStatusRank.of(ChatStatusRank.from(it.status, it.attention)) }
                    // Nothing is urgent: a row that still names a state beats one that names none.
                    .thenBy { if (it.status.isNullOrBlank()) 0 else 1 },
            )?.status,
            unread = rows.sumOf { it.unread.coerceAtLeast(0) },
        )
    }
}
