package app.switchboard.mobile.ui.home

import app.switchboard.mobile.data.thread.ThreadState
import app.switchboard.mobile.domain.remote.BridgeOrigin
import app.switchboard.mobile.domain.remote.ChatSettle
import app.switchboard.mobile.domain.remote.ChatSnooze
import app.switchboard.mobile.domain.remote.Project
import app.switchboard.mobile.domain.thread.FeedItem
import app.switchboard.mobile.domain.thread.HubChildren
import app.switchboard.mobile.ui.browse.BrowseParityDecisions
import app.switchboard.mobile.ui.browse.BrowseThreadActivity
import app.switchboard.mobile.ui.browse.BrowseThreadAttention

enum class HomeRecentStatus(val label: String) {
    Approval("Approval"),
    Input("Input"),
    Plan("Plan"),
    Working("Working"),
    Failed("Failed"),
    Done("Done"),
    ;

    /** An open card or an unanswered question: the user must act before anything moves. */
    val needsYou: Boolean
        get() = this == Approval || this == Input || this == Plan
}

data class HomeMachineSnapshot(
    val connectionId: String,
    val connectionLabel: String,
    val projects: List<Project>,
    val threadStates: Map<String, ThreadState> = emptyMap(),
    val activity: Map<String, BrowseThreadActivity> = emptyMap(),
    /** The backend has `chat_snooze_v1`; without it every snooze field is ignored. */
    val snooze: Boolean = false,
    /** Newer snooze states than the project list's, from broadcasts and this phone's answers. */
    val snoozes: Map<String, ChatSnooze.State> = emptyMap(),
    /** The backend has `chat_settle_v1`. */
    val settle: Boolean = false,
    /** Newer settled times than the project list's ([app.switchboard.mobile.data.remote.ChatSettleStore]); null unsettled. */
    val settled: Map<String, Long?> = emptyMap(),
)

data class HomeRecentRow(
    val connectionId: String,
    val connectionLabel: String,
    val threadId: String,
    val title: String,
    val projectPath: String,
    val projectName: String,
    val provider: String,
    val worktreePath: String?,
    val worktreeBranch: String?,
    val startedAt: Long,
    val status: HomeRecentStatus?,
    val unread: Int,
    /** Its machine can snooze chats. */
    val snoozable: Boolean = false,
    val snooze: ChatSnooze.State = ChatSnooze.State.None,
    /** Its machine takes Settle. */
    val settleable: Boolean = false,
    /** Started or messaged through the Instinct bridge. */
    val bridgeOrigin: BridgeOrigin.Marker? = null,
    /** The hub parent of an open child chat; null for every other chat. */
    val hubParentId: String? = null,
    /**
     * Its open children, most urgent first. A child is never its own Recents
     * row while its parent is in the list, so [status] and [startedAt] here are
     * the family's: the most urgent state, and the newest activity.
     */
    val children: List<HomeRecentRow> = emptyList(),
    /** One of its open children woke from a snooze: the family row carries the mark. */
    val childWoke: Boolean = false,
) {
    /** "3 children · 1 needs you · 2 working", or null without open children. */
    val childSummary: String?
        get() = HomePresenter.childSummary(children)

    /** A child waits for the user: its parent opens its children on its own. */
    val childNeedsYou: Boolean
        get() = children.any { it.status?.needsYou == true }

    /** Woke from a snooze and not opened since, itself or in one of its children. */
    val woke: Boolean
        get() = (snoozable && snooze.woke) || childWoke

    /** A chat that needs the user cannot be snoozed: the open card or the error would wake it at once. */
    val canSnooze: Boolean
        get() = snoozable && status != HomeRecentStatus.Approval && status != HomeRecentStatus.Input &&
            status != HomeRecentStatus.Plan && status != HomeRecentStatus.Failed

    /** A Done or idle chat can be settled, as the desktop's "Done recently" rows can. */
    val canSettle: Boolean
        get() = settleable && ChatSettle.canSettleStatus(status?.label)
}

data class HomeRecentsPage(
    val items: List<HomeRecentRow>,
    val total: Int,
    /** The Snoozed shelf: the soonest wake first, PR-only last. */
    val snoozed: List<HomeRecentRow> = emptyList(),
) {
    val hasMore: Boolean
        get() = items.size < total
}

/**
 * The Snooze sheet of a Recents row (long press or a leftward swipe): the
 * presets resolved when it opened, each with its wake time, and "Until PR #n
 * changes" once the chat's links name an open PR, then Settle for a Done or
 * idle chat, as the desktop's Snooze menu ends. A refusal shows as [notice].
 */
data class HomeSnoozeSheet(
    val row: HomeRecentRow,
    val shownAt: Long,
    val pr: ChatSnooze.PrChoice? = null,
    val notice: String? = null,
    val busy: Boolean = false,
    /** The machine's presets when the sheet opened. */
    val presets: List<ChatSnooze.PresetSpec> = ChatSnooze.DEFAULT_PRESETS,
) {
    val items: List<HomeSnoozeItem>
        get() = if (row.canSnooze) HomePresenter.snoozeItems(shownAt, pr, presets) else emptyList()
}

sealed interface HomeSnoozeChoice {
    data class Preset(val option: ChatSnooze.PresetOption) : HomeSnoozeChoice

    data class Pr(val pr: ChatSnooze.PrChoice) : HomeSnoozeChoice
}

/** One sheet row; [detail] is the wake time on the right, none for the PR item. */
data class HomeSnoozeItem(val key: String, val label: String, val detail: String, val choice: HomeSnoozeChoice)

/** What a tap sends on `app:snooze-conversation`. */
data class HomeSnoozeRequest(val until: Long?, val pr: String?, val preset: String)

object HomePresenter {
    fun snoozeItems(
        now: Long,
        pr: ChatSnooze.PrChoice?,
        presets: List<ChatSnooze.PresetSpec> = ChatSnooze.DEFAULT_PRESETS,
    ): List<HomeSnoozeItem> =
        ChatSnooze.resolvePresets(now, presets).map { option ->
            HomeSnoozeItem(
                key = "${option.label}:${option.at}",
                label = option.label,
                detail = ChatSnooze.wakeLabel(option.at, null, now),
                choice = HomeSnoozeChoice.Preset(option),
            )
        } + listOfNotNull(
            pr?.let { HomeSnoozeItem("pr", "Until PR #${it.number} changes", "", HomeSnoozeChoice.Pr(it)) },
        )

    /** A duration counts from the tap; a clock time keeps the instant the sheet showed, or is refused once passed. */
    fun snoozeRequest(choice: HomeSnoozeChoice, now: Long): HomeSnoozeRequest? = when (choice) {
        is HomeSnoozeChoice.Pr -> HomeSnoozeRequest(until = null, pr = choice.pr.key, preset = "pr")
        is HomeSnoozeChoice.Preset -> when (val picked = ChatSnooze.pickPreset(choice.option, now)) {
            is ChatSnooze.Pick.At -> HomeSnoozeRequest(picked.at, null, ChatSnooze.presetKindOf(choice.option.spec))
            ChatSnooze.Pick.Past -> null
        }
    }

    fun recents(
        machines: List<HomeMachineSnapshot>,
        limit: Int = 5,
    ): HomeRecentsPage {
        val seen = mutableSetOf<Pair<String, String>>()
        val all = machines.flatMap { machine ->
            machine.projects.flatMap { project ->
                project.sessions.mapNotNull { session ->
                    if (!seen.add(machine.connectionId to session.id)) return@mapNotNull null
                    val state = machine.threadStates[session.id]
                    val activity = machine.activity[session.id]
                    val unread = maxOf(state?.unread ?: 0, activity?.unread ?: 0)
                    val status = status(state, activity, unread)
                    val snooze = if (machine.snooze) {
                        ChatSnooze.newer(session.snooze, machine.snoozes[session.id])
                    } else {
                        ChatSnooze.State.None
                    }
                    // A settled chat leaves the desktop's "Done recently" only, so it still shows while it works or waits.
                    val idle = status == null || status == HomeRecentStatus.Done
                    val settledAt = if (session.id in machine.settled) {
                        machine.settled[session.id]
                    } else {
                        session.settledAt.takeUnless { snooze.snoozed || snooze.unsettled }
                    }
                    if (idle && settledAt != null) return@mapNotNull null
                    HomeRecentRow(
                        connectionId = machine.connectionId,
                        connectionLabel = machine.connectionLabel,
                        threadId = session.id,
                        title = BrowseParityDecisions.conversationTitle(session.title, activity?.title)
                            .ifBlank { "Untitled chat" },
                        projectPath = project.path,
                        projectName = project.name,
                        provider = session.agentType?.takeIf(String::isNotBlank)
                            ?: session.source.ifBlank { "codex" },
                        worktreePath = session.worktreePath,
                        worktreeBranch = session.worktreeBranch,
                        startedAt = session.startedAt,
                        status = status,
                        unread = unread,
                        snoozable = machine.snooze,
                        snooze = snooze,
                        settleable = machine.settle,
                        bridgeOrigin = session.bridgeOrigin,
                        hubParentId = session.hubParentId,
                    )
                }
            }
        }
        // A snoozed chat waits in the shelf whatever its live status, until it wakes.
        val (shelved, listed) = all.partition { it.snooze.snoozed }
        // An open child is reached through its parent, as the desktop sidebar reaches it. A snoozed
        // or settled chat leaves first, so its children stay reachable on rows of their own.
        val nested = machines.flatMap { machine ->
            HubChildren.nest(
                rows = listed.filter { it.connectionId == machine.connectionId },
                id = HomeRecentRow::threadId,
                parentId = HomeRecentRow::hubParentId,
            ).map { (parent, children) -> withChildren(parent, children) }
        }
        val sorted = nested.sortedWith(
            compareByDescending<HomeRecentRow> { statusPriority(it.status) }
                .thenByDescending(HomeRecentRow::woke)
                .thenByDescending(HomeRecentRow::startedAt),
        )
        return HomeRecentsPage(
            items = sorted.take(limit.coerceAtLeast(0)),
            total = sorted.size,
            snoozed = shelved.sortedWith { a, b ->
                ChatSnooze.compareSnoozeWake(a.snooze.snoozedUntil, b.snooze.snoozedUntil)
            },
        )
    }

    /** A parent carries its children: their order, the most urgent state of the family and its newest activity. */
    private fun withChildren(parent: HomeRecentRow, children: List<HomeRecentRow>): HomeRecentRow {
        if (children.isEmpty()) return parent
        val ordered = children.sortedWith(
            compareByDescending<HomeRecentRow> { statusPriority(it.status) }
                .thenByDescending(HomeRecentRow::startedAt),
        )
        return parent.copy(
            children = ordered,
            status = (ordered.map(HomeRecentRow::status) + parent.status).maxByOrNull(::statusPriority),
            startedAt = maxOf(parent.startedAt, ordered.maxOf(HomeRecentRow::startedAt)),
            childWoke = ordered.any(HomeRecentRow::woke),
        )
    }

    /** The children line of a parent row. Port of `hubChildrenSummary` in src/shared/hub.ts. */
    fun childSummary(children: List<HomeRecentRow>): String? {
        if (children.isEmpty()) return null
        val needsYou = children.count { it.status?.needsYou == true }
        val failed = children.count { it.status == HomeRecentStatus.Failed }
        val working = children.count { it.status == HomeRecentStatus.Working }
        return listOfNotNull(
            if (children.size == 1) "1 child" else "${children.size} children",
            needsYou.takeIf { it > 0 }?.let { "$it needs you" },
            failed.takeIf { it > 0 }?.let { "$it failed" },
            working.takeIf { it > 0 }?.let { "$it working" },
        ).joinToString(" · ")
    }

    private fun status(
        state: ThreadState?,
        activity: BrowseThreadActivity?,
        unread: Int,
    ): HomeRecentStatus? {
        when (activity?.attention) {
            BrowseThreadAttention.Approval -> return HomeRecentStatus.Approval
            BrowseThreadAttention.Input -> return HomeRecentStatus.Input
            BrowseThreadAttention.Plan -> return HomeRecentStatus.Plan
            BrowseThreadAttention.None -> Unit
            BrowseThreadAttention.Unknown, null -> {
                if (state?.feed?.any { it is FeedItem.Approval && it.state == "pending" } == true) {
                    return HomeRecentStatus.Approval
                }
                if (state?.feed?.any { it is FeedItem.Question && it.answers == null } == true) {
                    return HomeRecentStatus.Input
                }
            }
        }
        // Only this run's activity (live events, or the backend's list-sessions
        // reply) says whether a turn is running. The thread snapshot's status is
        // whatever it was when the chat was last open, so a chat left mid-turn
        // kept reading Working after the turn ended, and again after a restart.
        return when (activity?.status?.lowercase()) {
            "running", "thinking", "streaming", "working" -> HomeRecentStatus.Working
            "error", "failed" -> HomeRecentStatus.Failed
            else -> if (unread > 0) HomeRecentStatus.Done else null
        }
    }

    private fun statusPriority(status: HomeRecentStatus?): Int = when (status) {
        HomeRecentStatus.Approval -> 5
        HomeRecentStatus.Input, HomeRecentStatus.Plan -> 4
        HomeRecentStatus.Working -> 3
        HomeRecentStatus.Failed -> 2
        HomeRecentStatus.Done -> 1
        null -> 0
    }
}
