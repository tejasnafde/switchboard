package app.switchboard.mobile.ui.home

import app.switchboard.mobile.data.thread.ThreadState
import app.switchboard.mobile.domain.remote.AnchorMachineStatus
import app.switchboard.mobile.domain.remote.AnchoredMachineInput
import app.switchboard.mobile.domain.remote.AnchoredProjectGroup
import app.switchboard.mobile.domain.remote.AnchoredProjectMemberInput
import app.switchboard.mobile.domain.remote.BridgeOrigin
import app.switchboard.mobile.domain.remote.ChatMove
import app.switchboard.mobile.domain.remote.ChatSearch
import app.switchboard.mobile.domain.remote.ChatSettle
import app.switchboard.mobile.domain.remote.ChatSnooze
import app.switchboard.mobile.domain.remote.FolderLinkSuggestion
import app.switchboard.mobile.domain.remote.HiddenProjectEntry
import app.switchboard.mobile.domain.remote.LinkSuggestionBanner
import app.switchboard.mobile.domain.remote.Project
import app.switchboard.mobile.domain.remote.ProjectAnchor
import app.switchboard.mobile.domain.remote.ProjectLinkRecord
import app.switchboard.mobile.domain.remote.ProjectVisibilityFilter
import app.switchboard.mobile.domain.remote.QuietMachineSummary
import app.switchboard.mobile.domain.thread.FeedItem
import app.switchboard.mobile.domain.thread.HubChildren
import app.switchboard.mobile.ui.browse.BrowseThreadActivity
import app.switchboard.mobile.ui.browse.BrowseThreadAttention

enum class HomeRecentStatus(val label: String) {
    Approval("Approval"),
    Input("Input"),
    Plan("Plan"),
    Working("Working"),
    Failed("Failed"),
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
    /** Whether this backend advertised `project_anchor_v1`. */
    val projectAnchor: Boolean = false,
    /** Effective alwaysOn for this machine (false for sleeping laptops). */
    val alwaysOn: Boolean = true,
    /** Connection status used for project-anchor awake targeting. */
    val anchorStatus: AnchorMachineStatus = AnchorMachineStatus.OFFLINE,
    /** The backend's install id; null until it reports one, and then no chat move matches its rows. */
    val installId: String? = null,
)

data class HomeAnchoredChatRow(
    val recent: HomeRecentRow,
    val connected: Boolean,
    val alwaysOn: Boolean,
)

data class HomeAnchoredProjectRow(
    val group: AnchoredProjectGroup,
    val chats: List<HomeAnchoredChatRow>,
)

data class HomeHiddenMachine(
    val connectionId: String,
    val label: String,
)

data class HomeAnchoredProjects(
    val enabled: Boolean = false,
    val projects: List<HomeAnchoredProjectRow> = emptyList(),
    val suggestions: List<FolderLinkSuggestion> = emptyList(),
    val suggestionBanner: LinkSuggestionBanner? = null,
    val quietMachines: QuietMachineSummary = QuietMachineSummary(),
    val hiddenGroups: List<HiddenProjectEntry> = emptyList(),
    val hiddenMachines: List<HomeHiddenMachine> = emptyList(),
    val hiddenSummary: String? = null,
) {
    val isEmpty: Boolean
        get() = !enabled || (projects.isEmpty() && suggestions.isEmpty() && hiddenSummary == null)
}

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
    /** What the agent did on its last turn: the live turn's text, else the stored line. */
    val statusLine: String? = null,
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
    /** A chat move left this chat and its moved copy both edited: both rows stay, marked. */
    val movedDiverged: Boolean = false,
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
        get() = snoozable && status?.needsYou != true && status != HomeRecentStatus.Failed

    /** An idle chat can be settled, as the desktop's "Done recently" rows can. */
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
        val moves = moveVisibility(machines)
        val all = machines.flatMap { machine ->
            machine.projects.flatMap { project ->
                project.sessions.mapNotNull { session ->
                    if (!seen.add(machine.connectionId to session.id)) return@mapNotNull null
                    val moveKey = machine.moveKey(session.id)
                    if (moveKey != null && moveKey in moves.hidden) return@mapNotNull null
                    val state = machine.threadStates[session.id]
                    val activity = machine.activity[session.id]
                    val unread = maxOf(state?.unread ?: 0, activity?.unread ?: 0)
                    val status = status(state, activity)
                    val snooze = if (machine.snooze) {
                        ChatSnooze.newer(session.snooze, machine.snoozes[session.id])
                    } else {
                        ChatSnooze.State.None
                    }
                    // A settled chat leaves the desktop's "Done recently" only, so it still shows while it works or waits.
                    val idle = status == null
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
                        title = session.title.ifBlank { "Untitled chat" },
                        projectPath = project.path,
                        projectName = project.name,
                        provider = session.agentType?.takeIf(String::isNotBlank)
                            ?: session.source.ifBlank { "codex" },
                        worktreePath = session.worktreePath,
                        worktreeBranch = session.worktreeBranch,
                        startedAt = session.startedAt,
                        status = status,
                        unread = unread,
                        statusLine = activity?.preview?.takeIf(String::isNotBlank)
                            ?: session.statusLine?.takeIf(String::isNotBlank),
                        snoozable = machine.snooze,
                        snooze = snooze,
                        settleable = machine.settle,
                        bridgeOrigin = session.bridgeOrigin,
                        hubParentId = session.hubParentId,
                        movedDiverged = moveKey != null && moveKey in moves.diverged,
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
            compareByDescending<HomeRecentRow> { ChatStatusRank.of(it.status) }
                .thenByDescending(HomeRecentRow::woke)
                .thenByDescending { it.unread > 0 }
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

    /** Every chat Recents can reach, children and snoozed ones on rows of their own, ranked for [query]. */
    fun searchRecents(machines: List<HomeMachineSnapshot>, query: String): HomeRecentsPage {
        val all = recents(machines, Int.MAX_VALUE)
        val rows = all.items.flatMap { listOf(it.copy(children = emptyList())) + it.children } + all.snoozed
        val found = ChatSearch.rank(rows, query) { ChatSearch.Item(it.title, it.projectName, it.startedAt) }
        return HomeRecentsPage(found, found.size)
    }

    /**
     * The rows a chat move hides or marks diverged, across every machine whose
     * install id is known. A connected machine is one whose socket is live.
     */
    private fun moveVisibility(machines: List<HomeMachineSnapshot>): ChatMove.Visibility {
        val rows = machines.flatMap { machine ->
            val installId = machine.installId ?: return@flatMap emptyList<ChatMove.ListRow>()
            machine.projects.flatMap { project ->
                project.sessions.map { ChatMove.ListRow(installId, it.id, it.startedAt, it.move) }
            }
        }
        if (rows.none { it.move != null }) return ChatMove.Visibility.NONE
        val connected = machines
            .filter { it.anchorStatus == AnchorMachineStatus.CONNECTED }
            .mapNotNullTo(HashSet()) { it.installId }
        return ChatMove.visibility(rows, connected)
    }

    /**
     * The ids of [connectionId]'s chats that Home hides for a chat move, so the
     * machine's own project page shows each moved chat once, as Home does.
     */
    fun movedAwayIds(machines: List<HomeMachineSnapshot>, connectionId: String): Set<String> {
        val machine = machines.firstOrNull { it.connectionId == connectionId } ?: return emptySet()
        val installId = machine.installId ?: return emptySet()
        val hidden = moveVisibility(machines).hidden
        if (hidden.isEmpty()) return emptySet()
        return machine.projects
            .flatMap(Project::sessions)
            .mapNotNullTo(HashSet()) { session ->
                session.id.takeIf { ChatMove.rowKey(installId, it) in hidden }
            }
    }

    private fun HomeMachineSnapshot.moveKey(sessionId: String): String? =
        installId?.let { ChatMove.rowKey(it, sessionId) }

    /** A parent carries its children: their order, the most urgent state of the family and its newest activity. */
    private fun withChildren(parent: HomeRecentRow, children: List<HomeRecentRow>): HomeRecentRow {
        if (children.isEmpty()) return parent
        val ordered = children.sortedWith(
            compareByDescending<HomeRecentRow> { ChatStatusRank.of(it.status) }
                .thenByDescending(HomeRecentRow::startedAt),
        )
        return parent.copy(
            children = ordered,
            status = (ordered.map(HomeRecentRow::status) + parent.status).maxByOrNull(ChatStatusRank::of),
            unread = parent.unread + ordered.sumOf { it.unread.coerceAtLeast(0) },
            startedAt = maxOf(parent.startedAt, ordered.maxOf(HomeRecentRow::startedAt)),
            childWoke = ordered.any(HomeRecentRow::woke),
        )
    }

    /** The children line of a parent row. */
    fun childSummary(children: List<HomeRecentRow>): String? = HubChildren.summary(
        total = children.size,
        needsYou = children.count { it.status?.needsYou == true },
        failed = children.count { it.status == HomeRecentStatus.Failed },
        working = children.count { it.status == HomeRecentStatus.Working },
    )

    private fun status(
        state: ThreadState?,
        activity: BrowseThreadActivity?,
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
        // An unread chat is not a state of its own: the row draws its unread
        // count as a badge. A finished turn you have not read is still idle.
        return ChatStatusRank.fromStatus(activity?.status)
    }

    /**
     * Groups projects across machines using the shared `ProjectAnchor.group`
     * rules when at least one paired machine advertises `project_anchor_v1`.
     * Each chat row keeps its owning `connectionId` and `threadId`.
     */
    fun anchoredProjects(
        machines: List<HomeMachineSnapshot>,
        links: List<ProjectLinkRecord>,
        visibility: ProjectVisibilityFilter = ProjectVisibilityFilter(),
    ): HomeAnchoredProjects {
        if (machines.none(HomeMachineSnapshot::projectAnchor)) return HomeAnchoredProjects()

        val machineInputs = machines.map { m ->
            AnchoredMachineInput(
                machineId = m.connectionId,
                machineLabel = m.connectionLabel,
                isLocal = false,
                alwaysOn = m.alwaysOn,
                status = m.anchorStatus,
            )
        }
        val memberInputs = mutableListOf<AnchoredProjectMemberInput>()
        val chatsByMember = HashMap<Pair<String, String>, List<HomeAnchoredChatRow>>()
        val moves = moveVisibility(machines)

        for (m in machines) {
            for (project in m.projects) {
                val sessions = project.sessions.filterNot { session ->
                    val moveKey = m.moveKey(session.id)
                    moveKey != null && moveKey in moves.hidden
                }
                val latest = sessions.maxOfOrNull { it.startedAt } ?: 0L
                memberInputs.add(
                    AnchoredProjectMemberInput(
                        machineId = m.connectionId,
                        projectPath = project.path,
                        name = project.name,
                        identity = project.identity,
                        latestActivityAt = latest,
                        sessionCount = sessions.size,
                    ),
                )
                chatsByMember[m.connectionId to project.path] = sessions.map { s ->
                    val threadState = m.threadStates[s.id]
                    val act = m.activity[s.id]
                    val recent = HomeRecentRow(
                        connectionId = m.connectionId,
                        connectionLabel = m.connectionLabel,
                        threadId = s.id,
                        title = s.title,
                        projectPath = project.path,
                        projectName = project.name,
                        provider = s.agentType ?: s.source,
                        worktreePath = s.worktreePath,
                        worktreeBranch = s.worktreeBranch,
                        startedAt = s.startedAt,
                        status = status(threadState, act),
                        unread = threadState?.unread ?: 0,
                        statusLine = s.statusLine,
                        snoozable = m.snooze,
                        settleable = m.settle,
                        bridgeOrigin = s.bridgeOrigin,
                        hubParentId = s.hubParentId,
                    )
                    HomeAnchoredChatRow(
                        recent = recent,
                        connected = m.anchorStatus == AnchorMachineStatus.CONNECTED,
                        alwaysOn = m.alwaysOn,
                    )
                }
            }
        }

        val grouped = ProjectAnchor.group(machineInputs, memberInputs, links)
        val knownMachineIds = machines.mapTo(HashSet()) { it.connectionId }
        val activeHiddenMachines = visibility.hiddenMachineIds.filterTo(LinkedHashSet()) { it in knownMachineIds }
        val filtered = ProjectAnchor.applyVisibility(
            grouped,
            ProjectVisibilityFilter(
                hiddenMachineIds = activeHiddenMachines,
                hiddenAnchorKeys = visibility.hiddenAnchorKeys,
            ),
        )
        val projectRows = filtered.visibleGroups.map { group ->
            val chats = group.members.flatMap { member ->
                chatsByMember[member.machineId to member.projectPath].orEmpty()
            }.sortedByDescending { it.recent.startedAt }
            HomeAnchoredProjectRow(group = group, chats = chats)
        }
        val hiddenMachines = machines
            .filter { it.connectionId in activeHiddenMachines }
            .map { HomeHiddenMachine(connectionId = it.connectionId, label = it.connectionLabel) }
        return HomeAnchoredProjects(
            enabled = true,
            projects = projectRows,
            suggestions = filtered.visibleSuggestions,
            suggestionBanner = ProjectAnchor.summarizeLinkSuggestions(filtered.visibleSuggestions),
            quietMachines = ProjectAnchor.summarizeQuietMachines(machineInputs),
            hiddenGroups = filtered.hiddenGroups,
            hiddenMachines = hiddenMachines,
            hiddenSummary = ProjectAnchor.hiddenSummaryLabel(filtered.hiddenProjectCount, filtered.hiddenMachineCount),
        )
    }
}
