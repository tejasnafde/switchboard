package app.switchboard.mobile.ui.browse

import app.switchboard.mobile.data.local.OfflineSnapshot
import app.switchboard.mobile.domain.remote.AcpAgents
import app.switchboard.mobile.domain.remote.BrowseDecisions
import app.switchboard.mobile.domain.remote.Conversation
import app.switchboard.mobile.domain.remote.Project
import app.switchboard.mobile.domain.remote.SessionSummary
import app.switchboard.mobile.domain.remote.Workspace
import app.switchboard.mobile.domain.thread.HubChildren
import app.switchboard.mobile.ui.components.AgentMarks
import app.switchboard.mobile.ui.home.ChatStatusRank
import app.switchboard.mobile.domain.thread.LimitListing
import app.switchboard.mobile.domain.thread.LimitListings
import app.switchboard.mobile.domain.thread.LimitMark
import app.switchboard.mobile.ui.home.HomeRecentStatus
import java.io.Serializable
import java.util.Locale

sealed interface BrowseRoute : Serializable {
    data object Projects : BrowseRoute

    data class Conversations(
        val projectPath: String,
        val projectName: String,
    ) : BrowseRoute
}

@ConsistentCopyVisibility
data class BrowseNavigationState private constructor(
    private val backStack: List<BrowseRoute>,
) : Serializable {
    init {
        require(backStack.isNotEmpty()) { "Browse navigation stack cannot be empty" }
        require(backStack.first() == BrowseRoute.Projects) {
            "Browse navigation must start at Projects"
        }
    }

    val current: BrowseRoute
        get() = backStack.last()

    val canGoBack: Boolean
        get() = backStack.size > 1

    fun openProject(projectPath: String, projectName: String): BrowseNavigationState = copy(
        backStack = backStack + BrowseRoute.Conversations(projectPath, projectName),
    )

    fun back(): BrowseNavigationState =
        if (canGoBack) copy(backStack = backStack.dropLast(1)) else this

    companion object {
        fun root(): BrowseNavigationState = BrowseNavigationState(listOf(BrowseRoute.Projects))
    }
}

sealed interface BrowseLoadState<out T> {
    data class Loading<T>(val cached: List<T> = emptyList()) : BrowseLoadState<T>

    data class Ready<T>(
        val items: List<T>,
        val cached: Boolean = false,
        val refreshing: Boolean = false,
        val recoveryMessage: String? = null,
    ) : BrowseLoadState<T>

    data class Failed<T>(
        val message: String,
        val cached: List<T> = emptyList(),
    ) : BrowseLoadState<T>
}

data class BrowseProjectRecord(
    val project: Project,
    val archivedSessionIds: Set<String> = emptySet(),
)

data class BrowseConversationRecord(
    val conversation: Conversation,
    val archived: Boolean = false,
)

data class BrowseState(
    val connectionId: String,
    val connectionLabel: String,
    val offlineSnapshot: OfflineSnapshot,
    val projects: BrowseLoadState<BrowseProjectRecord>,
    val workspaces: BrowseLoadState<Workspace> = BrowseLoadState.Loading(),
    val conversationsByProject: Map<String, BrowseLoadState<BrowseConversationRecord>> = emptyMap(),
    val collapsedWorkspaceIds: Set<String> = emptySet(),
    val renamingConversationIds: Set<String> = emptySet(),
    val renameErrors: Map<String, String> = emptyMap(),
    val threadActivity: Map<String, BrowseThreadActivity> = emptyMap(),
)

sealed interface BrowseRequest {
    data object Projects : BrowseRequest

    data class Conversations(val projectPath: String) : BrowseRequest
}

enum class BrowseStatusKind {
    NORMAL,
    CACHED,
    ERROR,
}

data class BrowseStatus(
    val label: String,
    val kind: BrowseStatusKind,
    val detail: String? = null,
    val showProgress: Boolean = false,
    val canRetry: Boolean = false,
)

data class BrowseProjectRow(
    val project: Project,
    val path: String,
    val name: String,
    val sessionCount: Int,
    val unread: Int,
    val status: String?,
)

data class BrowseConversationRow(
    val conversation: Conversation,
    val id: String,
    val title: String,
    val agentType: String,
    val updatedAt: Long,
    val availableOffline: Boolean,
    val unread: Int,
    val status: String?,
    val originSource: String? = null,
    val preview: String? = null,
    val attention: BrowseThreadAttention = BrowseThreadAttention.Unknown,
    /** Its usage limit: waiting for an armed resume, or seen (`LimitListings`). */
    val limit: LimitMark? = null,
    /**
     * Its open children, most urgent first. A child is never a row of its own
     * while its parent is in the list, so [status], [attention] and [unread]
     * here are the family's, as they are on Home.
     */
    val children: List<BrowseConversationRow> = emptyList(),
) {
    /** "3 children · 1 needs you · 2 working", or null without open children. */
    val childSummary: String?
        get() = BrowsePresenter.childSummary(children)

    /** A child waits for the user: its parent opens its children on its own. */
    val childNeedsYou: Boolean
        get() = children.any { ChatStatusRank.from(it.status, it.attention)?.needsYou == true }
}

sealed interface BrowseProjectsPresentation {
    data object Loading : BrowseProjectsPresentation
    data object Empty : BrowseProjectsPresentation
    data class Failure(val message: String) : BrowseProjectsPresentation
    data class Content(
        val rows: List<BrowseProjectRow>,
        val status: BrowseStatus,
    ) : BrowseProjectsPresentation
}

sealed interface BrowseConversationsPresentation {
    data object Loading : BrowseConversationsPresentation
    data object Empty : BrowseConversationsPresentation
    data class Failure(val message: String) : BrowseConversationsPresentation
    data class Content(
        /** One row per top-level chat, each carrying its open children. */
        val rows: List<BrowseConversationRow>,
        /** Every chat on its own, with its own state: what a search ranks. */
        val searchable: List<BrowseConversationRow>,
        val status: BrowseStatus,
    ) : BrowseConversationsPresentation
}

class OfflineBrowseIndex private constructor(
    private val threadIds: Set<String>,
) {
    fun contains(threadId: String): Boolean = threadId in threadIds

    companion object {
        fun from(snapshot: OfflineSnapshot, connectionId: String): OfflineBrowseIndex {
            val prefix = "$connectionId:"
            return OfflineBrowseIndex(
                snapshot.cachedThreads
                    .asSequence()
                    .map { it.threadKey }
                    .filter { it.startsWith(prefix) }
                    .map { it.removePrefix(prefix) }
                    .toSet(),
            )
        }

        fun empty(): OfflineBrowseIndex = OfflineBrowseIndex(emptySet())
    }
}

object BrowsePresenter {
    fun projects(
        state: BrowseLoadState<BrowseProjectRecord>,
        activity: Map<String, BrowseThreadActivity> = emptyMap(),
    ): BrowseProjectsPresentation {
        val items = state.items()
        if (items.isEmpty()) {
            return when (state) {
                is BrowseLoadState.Loading -> BrowseProjectsPresentation.Loading
                is BrowseLoadState.Ready -> state.recoveryMessage
                    ?.let(BrowseProjectsPresentation::Failure)
                    ?: BrowseProjectsPresentation.Empty
                is BrowseLoadState.Failed -> BrowseProjectsPresentation.Failure(state.message)
            }
        }
        return BrowseProjectsPresentation.Content(
            rows = items.map { record ->
                val visibleThreadIds = record.project.sessions
                    .map(SessionSummary::id)
                    .filterNot(record.archivedSessionIds::contains)
                val projectActivity = BrowseParityDecisions.projectActivity(visibleThreadIds, activity)
                BrowseProjectRow(
                    project = record.project,
                    path = record.project.path,
                    name = record.project.name,
                    sessionCount = record.project.sessions.count {
                        it.id !in record.archivedSessionIds
                    },
                    unread = projectActivity.unread,
                    status = projectActivity.status,
                )
            },
            status = status(state, "projects", items.size),
        )
    }

    fun conversations(
        state: BrowseLoadState<BrowseConversationRecord>,
        offlineIndex: OfflineBrowseIndex,
        activity: Map<String, BrowseThreadActivity> = emptyMap(),
        /** Chats a chat move hides here ([app.switchboard.mobile.ui.home.HomePresenter.movedAwayIds]). */
        hiddenIds: Set<String> = emptySet(),
    ): BrowseConversationsPresentation {
        val visible = state.items().filterNot { it.archived || it.conversation.id in hiddenIds }
        if (visible.isEmpty()) {
            return when (state) {
                is BrowseLoadState.Loading -> BrowseConversationsPresentation.Loading
                is BrowseLoadState.Ready -> state.recoveryMessage
                    ?.let(BrowseConversationsPresentation::Failure)
                    ?: BrowseConversationsPresentation.Empty
                is BrowseLoadState.Failed -> BrowseConversationsPresentation.Failure(state.message)
            }
        }
        fun row(conversation: Conversation) = BrowseConversationRow(
            conversation = conversation,
            id = conversation.id,
            title = conversation.title,
            agentType = conversation.agentType,
            updatedAt = conversation.updatedAt,
            availableOffline = offlineIndex.contains(conversation.id),
            unread = activity[conversation.id]?.unread ?: 0,
            status = activity[conversation.id]?.status,
            originSource = conversation.originSource,
            // A chat waiting for its limit says when it resumes; else live turn
            // text wins, and the stored line covers a chat not seen live.
            preview = LimitListings.hint(activity[conversation.id]?.limit, ::shortTime)?.let { "Usage limit, $it" }
                ?: activity[conversation.id]?.preview
                ?: conversation.statusLine,
            attention = activity[conversation.id]?.attention ?: BrowseThreadAttention.Unknown,
            limit = activity[conversation.id]?.limit,
        )
        val flat = BrowseDecisions.sortConversations(visible.map { it.conversation }).map(::row)
        // An open child is reached through its parent, as Home and the desktop sidebar reach it.
        val nested = HubChildren.nest(flat, BrowseConversationRow::id) { it.conversation.hubParentId }
            .map { (parent, children) -> withChildren(parent, children) }
            // A parent takes the newest activity in its family, so the order is read again.
            .sortedByDescending(BrowseConversationRow::updatedAt)
        return BrowseConversationsPresentation.Content(
            rows = nested,
            searchable = flat,
            status = status(state, "conversations", visible.size),
        )
    }

    /** A parent carries its children: their order, and the most urgent state of the family. */
    private fun withChildren(
        parent: BrowseConversationRow,
        children: List<BrowseConversationRow>,
    ): BrowseConversationRow {
        if (children.isEmpty()) return parent
        val ordered = children.sortedWith(
            compareByDescending<BrowseConversationRow> { ChatStatusRank.of(ChatStatusRank.from(it.status, it.attention)) }
                .thenByDescending(BrowseConversationRow::updatedAt),
        )
        // The parent leads the list, so an equal rank keeps the parent's own words.
        val strongest = listOf(parent).plus(ordered)
            .maxByOrNull { ChatStatusRank.of(ChatStatusRank.from(it.status, it.attention)) }
            ?: parent
        return parent.copy(
            children = ordered,
            status = strongest.status,
            attention = strongest.attention,
            unread = parent.unread + ordered.sumOf { it.unread.coerceAtLeast(0) },
            updatedAt = maxOf(parent.updatedAt, ordered.maxOf(BrowseConversationRow::updatedAt)),
        )
    }

    /** The children line of a parent row, in the words Home uses. */
    fun childSummary(children: List<BrowseConversationRow>): String? {
        val states = children.map { ChatStatusRank.from(it.status, it.attention) }
        return HubChildren.summary(
            total = children.size,
            needsYou = states.count { it?.needsYou == true },
            failed = states.count { it == HomeRecentStatus.Failed },
            working = states.count { it == HomeRecentStatus.Working },
        )
    }

    fun workspaces(state: BrowseLoadState<Workspace>): List<Workspace> = state.items()

    private fun <T> BrowseLoadState<T>.items(): List<T> = when (this) {
        is BrowseLoadState.Loading -> cached
        is BrowseLoadState.Ready -> items
        is BrowseLoadState.Failed -> cached
    }

    private fun <T> status(
        state: BrowseLoadState<T>,
        noun: String,
        count: Int,
    ): BrowseStatus = when (state) {
        is BrowseLoadState.Loading -> BrowseStatus(
            label = "Showing saved $noun",
            kind = BrowseStatusKind.CACHED,
            showProgress = true,
        )

        is BrowseLoadState.Failed -> BrowseStatus(
            label = "Showing saved $noun",
            kind = BrowseStatusKind.ERROR,
            detail = state.message,
            canRetry = true,
        )

        is BrowseLoadState.Ready -> when {
            state.recoveryMessage != null -> BrowseStatus(
                label = if (state.cached) "Showing saved $noun" else "$count $noun",
                kind = BrowseStatusKind.ERROR,
                detail = state.recoveryMessage,
                showProgress = state.refreshing,
                canRetry = true,
            )

            state.cached -> BrowseStatus(
                label = "Saved on this device",
                kind = BrowseStatusKind.CACHED,
                showProgress = state.refreshing,
            )

            else -> BrowseStatus(
                label = if (state.refreshing) "Refreshing $noun" else "$count $noun",
                kind = BrowseStatusKind.NORMAL,
                showProgress = state.refreshing,
            )
        }
    }
}

object BrowseRowPolicy {
    fun projectTrailingLabel(row: BrowseProjectRow): String = when {
        row.status.isFailureStatus() -> requireNotNull(row.status)
        row.unread > 0 -> "${row.unread} unread"
        !row.status.isNullOrBlank() -> row.status
        row.sessionCount == 1 -> "1 chat"
        else -> "${row.sessionCount} chats"
    }

    /** What an open card or a failure asks of the user, or null while nothing does. */
    fun attentionLabel(row: BrowseConversationRow): String? = when {
        row.status.isFailureStatus() -> row.status
        row.attention == BrowseThreadAttention.Approval -> "Waiting on your approval"
        row.attention == BrowseThreadAttention.Input -> "Waiting on your answer"
        row.attention == BrowseThreadAttention.Plan -> "Plan ready for your review"
        else -> null
    }

    /**
     * The agent whose mark a row draws. A chat imported from Cursor is stored
     * as claude-code with a Cursor origin, so its mark would name the wrong
     * product: it keeps its text label instead.
     */
    fun conversationMarkAgent(row: BrowseConversationRow): String? =
        row.agentType.takeIf { row.originSource != "cursor" }

    fun conversationSupportingLabel(row: BrowseConversationRow): String = listOfNotNull(
        // The row draws the agent's mark, so only an agent without one is named here.
        if (AgentMarks.has(conversationMarkAgent(row))) {
            null
        } else if (row.originSource == "cursor") {
            "Cursor"
        } else {
            agentLabel(row.agentType)
        },
        attentionLabel(row) ?: when {
            !row.preview.isNullOrBlank() -> row.preview
            row.unread > 0 -> "${row.unread} unread"
            !row.status.isNullOrBlank() -> row.status
            row.availableOffline -> "saved"
            else -> null
        },
    ).joinToString(" · ")

    private fun agentLabel(agentType: String): String = when (agentType) {
        "claude", "claude-code" -> "Claude"
        "codex" -> "Codex"
        "opencode" -> "OpenCode"
        else -> AcpAgents.shortLabel(agentType) ?: agentType
    }

    private fun String?.isFailureStatus(): Boolean = this == "error" || this == "failed"
}

enum class BrowseConversationGroupKey(val label: String) {
    NeedsYou("Needs you"),
    Working("Working"),
    WaitingForLimit("Waiting for limit"),
    Done("Done recently"),
}

data class BrowseConversationGroup(
    val key: BrowseConversationGroupKey,
    val rows: List<BrowseConversationRow>,
)

/**
 * The conversation list grouped like the desktop sidebar's Recents (option C):
 * Needs you (an open approval, question or plan, or an error), Working, then
 * Done recently. Rows keep their order inside a group.
 */
object BrowseConversationGroups {

    /**
     * A usage limit (`LimitListings`): an armed resume waits for the reset
     * (not Needs you), and a limit with no resume leaves Needs you once the
     * chat was read. An open card or a running turn still wins.
     */
    fun key(row: BrowseConversationRow): BrowseConversationGroupKey {
        val listing = LimitListings.listing(row.limit)
        return when (ChatStatusRank.from(row.status, row.attention)) {
            HomeRecentStatus.Approval, HomeRecentStatus.Input, HomeRecentStatus.Plan ->
                BrowseConversationGroupKey.NeedsYou
            HomeRecentStatus.Failed -> when (listing) {
                LimitListing.Waiting -> BrowseConversationGroupKey.WaitingForLimit
                LimitListing.Quiet -> BrowseConversationGroupKey.Done
                else -> BrowseConversationGroupKey.NeedsYou
            }
            HomeRecentStatus.Working -> BrowseConversationGroupKey.Working
            null -> when (listing) {
                LimitListing.Waiting -> BrowseConversationGroupKey.WaitingForLimit
                LimitListing.NeedsYou -> BrowseConversationGroupKey.NeedsYou
                else -> BrowseConversationGroupKey.Done
            }
        }
    }

    /**
     * Empty groups are dropped. A list where nothing needs you or works stays
     * one plain list: a lone "Done recently" header over month-old chats
     * says nothing.
     */
    fun group(rows: List<BrowseConversationRow>): List<BrowseConversationGroup> {
        val byKey = rows.groupBy(::key)
        if (byKey.keys.none { it != BrowseConversationGroupKey.Done }) return emptyList()
        return BrowseConversationGroupKey.entries.mapNotNull { key ->
            byKey[key]?.let { BrowseConversationGroup(key, it) }
        }
    }
}

internal fun BrowseThreadAttention.isActionable(): Boolean =
    this == BrowseThreadAttention.Approval || this == BrowseThreadAttention.Input || this == BrowseThreadAttention.Plan

enum class BrowseActivityTone {
    ACTIVE,
    ATTENTION,
    ERROR,
    UNREAD,
    MUTED,
}

object BrowseVisualPolicy {
    fun projectMonogram(name: String): String {
        val words = name.trim()
            .split(Regex("[^A-Za-z0-9]+"))
            .filter(String::isNotBlank)
        if (words.isEmpty()) return "•"
        return if (words.size > 1) {
            words.take(2).joinToString("") { it.first().toString().uppercase(Locale.ROOT) }
        } else {
            words.single().take(2).uppercase(Locale.ROOT)
        }
    }

    /** The dot carries the colour; an open card outranks everything but an error. */
    fun activityTone(
        status: String?,
        unread: Int,
        attention: BrowseThreadAttention = BrowseThreadAttention.Unknown,
    ): BrowseActivityTone = when {
        status == "error" || status == "failed" -> BrowseActivityTone.ERROR
        attention.isActionable() -> BrowseActivityTone.ATTENTION
        else -> statusTone(status, unread)
    }

    private fun statusTone(status: String?, unread: Int): BrowseActivityTone = when (status) {
        "running", "streaming", "working", "thinking" -> BrowseActivityTone.ACTIVE
        "starting", "connecting", "waiting", "queued" -> BrowseActivityTone.ATTENTION
        else -> if (unread > 0) BrowseActivityTone.UNREAD else BrowseActivityTone.MUTED
    }
}

private fun shortTime(ms: Long): String =
    java.text.DateFormat.getTimeInstance(java.text.DateFormat.SHORT).format(java.util.Date(ms))
