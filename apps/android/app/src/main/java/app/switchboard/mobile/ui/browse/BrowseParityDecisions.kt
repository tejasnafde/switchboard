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
    /** The title the backend reported on an accepted turn, newer than the listed one. */
    val title: String? = null,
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

    /** The title a chat carries until its first turn is accepted (`generateTitle`). */
    const val PLACEHOLDER_TITLE = "New conversation"

    /**
     * The title to show for a chat. The backend titles a chat as it accepts its
     * first turn and reports that title on the turn, which reaches this phone
     * before its next list read. It replaces the placeholder only: a title the
     * list carries for a named chat is the newer one, since the backend reports
     * a title once and every rename comes after it.
     *
     * Port of `shownConversationTitle` in src/shared/auto-title.ts.
     */
    fun conversationTitle(listed: String, live: String?): String =
        if (live != null && (listed.isBlank() || listed == PLACEHOLDER_TITLE)) live else listed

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
