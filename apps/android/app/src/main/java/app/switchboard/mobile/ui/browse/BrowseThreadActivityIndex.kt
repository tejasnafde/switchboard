package app.switchboard.mobile.ui.browse

import app.switchboard.mobile.platform.protocol.TransportScope
import app.switchboard.mobile.domain.thread.PreviewMessage
import app.switchboard.mobile.domain.thread.TurnPreview
import app.switchboard.mobile.protocol.JsonBoolean
import app.switchboard.mobile.protocol.JsonObject
import app.switchboard.mobile.protocol.JsonString
import app.switchboard.mobile.protocol.RuntimeEventPayload
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow

class BrowseThreadActivityIndex(
    /** This phone's clock, stamped on a reported title so the chat header can rank it. */
    private val clock: () -> Long = System::currentTimeMillis,
) {
    private val mutableByScope = mutableMapOf<TransportScope, MutableStateFlow<Map<String, BrowseThreadActivity>>>()
    private val unreadMarked = mutableSetOf<Pair<TransportScope, String>>()
    private val pendingAttention = mutableMapOf<Pair<TransportScope, String>, PendingAttention>()
    /** Assistant text of each thread's current turn, by message id, for the preview line. */
    private val turnText = mutableMapOf<Pair<TransportScope, String>, LinkedHashMap<String, String>>()
    /** Counts live status changes, so a list-sessions reply cannot undo a newer one. */
    private var statusClock = 0L
    private val statusChangedAt = mutableMapOf<Pair<TransportScope, String>, Long>()

    @Synchronized
    fun state(scope: TransportScope): StateFlow<Map<String, BrowseThreadActivity>> =
        mutableByScope.getOrPut(scope) { MutableStateFlow(emptyMap()) }

    @Synchronized
    fun onEvent(scope: TransportScope, event: RuntimeEventPayload) {
        val flow = mutableByScope.getOrPut(scope) { MutableStateFlow(emptyMap()) }
        val before = flow.value[event.threadId] ?: BrowseThreadActivity(status = null, unread = 0)
        val key = scope to event.threadId
        val after = when (event.type) {
            "status" -> {
                val status = (event.raw.values["status"] as? JsonString)?.value
                // A provider that errored or stopped leaves nothing open.
                if (status == "error" || status == "stopped") {
                    before.copy(status = status, attention = clearAttention(key, plansOnly = false) ?: BrowseThreadAttention.None)
                } else {
                    before.copy(status = status)
                }
            }
            "error" -> before.copy(status = "error")
            "turn.completed" -> {
                unreadMarked -= key
                before.copy(status = "idle")
            }
            "thread.read" -> {
                unreadMarked -= key
                before.copy(unread = 0)
            }
            "user.message" -> {
                unreadMarked -= key
                // A new turn: the previous turn's text no longer describes it,
                // and a proposed plan is answered by it.
                turnText -= key
                // Every accepted turn reports the chat's title as it stands, so a
                // chat the backend has just named, or renamed on another client,
                // is known here before this phone's next list read.
                val title = (event.raw.values["conversationTitle"] as? JsonString)?.value?.takeIf { it.isNotBlank() }
                before.copy(
                    preview = null,
                    attention = clearAttention(key, plansOnly = true) ?: before.attention,
                    title = title ?: before.title,
                    titleAt = if (title == null) before.titleAt else clock(),
                )
            }
            "content" -> {
                val streamKind = (event.raw.values["streamKind"] as? JsonString)?.value
                if (streamKind != "assistant") {
                    before
                } else {
                    val unread = if (unreadMarked.add(key)) before.unread + 1 else before.unread
                    before.copy(unread = unread, preview = appendTurnText(key, event))
                }
            }
            "request.opened" -> updateAttention(before, key, AttentionKind.Approval, opened = true, event)
            "request.closed" -> updateAttention(before, key, AttentionKind.Approval, opened = false, event)
            "question.asked" -> updateAttention(before, key, AttentionKind.Input, opened = true, event)
            "question.answered" -> updateAttention(before, key, AttentionKind.Input, opened = false, event)
            "plan.proposed" -> updateAttention(before, key, AttentionKind.Plan, opened = true, event)
            else -> before
        }
        if (event.type == "status" || event.type == "error" || event.type == "turn.completed") {
            statusChangedAt[key] = ++statusClock
        }
        if (after != before || event.threadId !in flow.value) {
            flow.value = flow.value + (event.threadId to after)
        }
    }

    /** Taken before asking for `provider:list-sessions`; hand it back to [seedStatuses]. */
    @Synchronized
    fun statusMark(): Long = statusClock

    /**
     * Take each thread's current status from the backend's live sessions
     * (`provider:list-sessions`), as the desktop does on launch. Live events
     * miss a turn that ended while this app was disconnected or not running. A
     * thread missing from the reply has no live session, so no turn. A thread
     * whose status changed live after [mark] keeps the live value.
     */
    @Synchronized
    fun seedStatuses(scope: TransportScope, mark: Long, statuses: Map<String, String>) {
        val flow = mutableByScope.getOrPut(scope) { MutableStateFlow(emptyMap()) }
        fun changedLive(threadId: String) = (statusChangedAt[scope to threadId] ?: 0L) > mark
        val next = flow.value.toMutableMap()
        next.keys.filter { it !in statuses && !changedLive(it) }.forEach { threadId ->
            next[threadId] = next.getValue(threadId).copy(status = null)
        }
        statuses.forEach { (threadId, status) ->
            if (changedLive(threadId)) return@forEach
            val before = next[threadId] ?: BrowseThreadActivity(status = null, unread = 0)
            next[threadId] = before.copy(status = status)
        }
        if (next != flow.value) flow.value = next
    }

    /**
     * Add the backend's own record of a thread's open cards
     * (`provider:get-pending-requests`), so a chat whose card opened before
     * this app was listening still reads Needs you. Each reply replaces the
     * cards the last one reported, but a reply can race live events either
     * way, so it never drops a card opened live and never brings back one
     * closed live.
     */
    @Synchronized
    fun seedPending(scope: TransportScope, threadId: String, pending: List<JsonObject>) {
        val flow = mutableByScope.getOrPut(scope) { MutableStateFlow(emptyMap()) }
        val key = scope to threadId
        val live = pendingAttention[key] ?: PendingAttention()
        val closed = live.closed
        fun ids(type: String, idField: String) = pending
            .filter { (it.values["type"] as? JsonString)?.value == type }
            .mapNotNullTo(mutableSetOf()) { (it.values[idField] as? JsonString)?.value?.takeIf(String::isNotBlank) }
            .minus(closed)
        val seeded = live.copy(
            approvals = live.approvals.filterTo(mutableSetOf(), live.openedLive::contains) + ids("request.opened", "requestId"),
            questions = live.questions.filterTo(mutableSetOf(), live.openedLive::contains) + ids("question.asked", "requestId"),
            plans = live.plans.filterTo(mutableSetOf(), live.openedLive::contains) + ids("plan.proposed", "planId"),
        )
        pendingAttention[key] = seeded
        val before = flow.value[threadId] ?: BrowseThreadActivity(status = null, unread = 0)
        flow.value = flow.value + (threadId to before.copy(attention = seeded.presentation()))
    }

    @Synchronized
    fun markRead(scope: TransportScope, threadId: String) {
        val flow = mutableByScope.getOrPut(scope) { MutableStateFlow(emptyMap()) }
        val before = flow.value[threadId] ?: return
        unreadMarked -= scope to threadId
        flow.value = flow.value + (threadId to before.copy(unread = 0))
    }

    @Synchronized
    fun discardOtherGenerations(connectionId: String, generation: Long) {
        val stale = mutableByScope.keys.filter {
            it.connectionId == connectionId && it.generation != generation
        }
        stale.forEach(mutableByScope::remove)
        unreadMarked.removeAll { (scope, _) ->
            scope.connectionId == connectionId && scope.generation != generation
        }
        pendingAttention.keys.removeAll { (scope, _) ->
            scope.connectionId == connectionId && scope.generation != generation
        }
        turnText.keys.removeAll { (scope, _) ->
            scope.connectionId == connectionId && scope.generation != generation
        }
        statusChangedAt.keys.removeAll { (scope, _) ->
            scope.connectionId == connectionId && scope.generation != generation
        }
    }

    private fun appendTurnText(key: Pair<TransportScope, String>, event: RuntimeEventPayload): String? {
        val messages = turnText.getOrPut(key) { linkedMapOf() }
        val messageId = (event.raw.values["messageId"] as? JsonString)?.value.orEmpty()
        val text = (event.raw.values["text"] as? JsonString)?.value.orEmpty()
        val append = (event.raw.values["append"] as? JsonBoolean)?.value == true
        messages[messageId] = if (append) messages[messageId].orEmpty() + text else text
        return TurnPreview.turnPreviewLine(
            messages.values.map { PreviewMessage(it, isAssistant = true, isUser = false) },
        )
    }

    private fun updateAttention(
        activity: BrowseThreadActivity,
        key: Pair<TransportScope, String>,
        kind: AttentionKind,
        opened: Boolean,
        event: RuntimeEventPayload,
    ): BrowseThreadActivity {
        val idField = if (kind == AttentionKind.Plan) "planId" else "requestId"
        val requestId = (event.raw.values[idField] as? JsonString)
            ?.value
            ?.takeIf(String::isNotBlank)
            ?: return activity
        val before = pendingAttention[key] ?: PendingAttention()
        val after = when (kind) {
            AttentionKind.Approval -> before.copy(
                approvals = if (opened) before.approvals + requestId else before.approvals - requestId,
            )
            AttentionKind.Input -> before.copy(
                questions = if (opened) before.questions + requestId else before.questions - requestId,
            )
            AttentionKind.Plan -> before.copy(plans = before.plans + requestId)
        }.let {
            if (opened) it.copy(openedLive = it.openedLive + requestId) else it.copy(closed = it.closed + requestId)
        }
        pendingAttention[key] = after
        return activity.copy(attention = after.presentation())
    }

    /** Null when nothing was tracked for the thread, so its attention stays Unknown. */
    private fun clearAttention(key: Pair<TransportScope, String>, plansOnly: Boolean): BrowseThreadAttention? {
        val before = pendingAttention[key] ?: return if (plansOnly) null else BrowseThreadAttention.None
        val after = if (plansOnly) {
            before.copy(plans = emptySet(), closed = before.closed + before.plans)
        } else {
            PendingAttention(closed = before.closed + before.approvals + before.questions + before.plans)
        }
        pendingAttention[key] = after
        return after.presentation()
    }

    private data class PendingAttention(
        val approvals: Set<String> = emptySet(),
        val questions: Set<String> = emptySet(),
        val plans: Set<String> = emptySet(),
        /** Closed live; a late seed must not reopen them. */
        val closed: Set<String> = emptySet(),
        /** Opened live; a seed taken before the open must not drop them. */
        val openedLive: Set<String> = emptySet(),
    ) {
        fun presentation(): BrowseThreadAttention = when {
            approvals.isNotEmpty() -> BrowseThreadAttention.Approval
            questions.isNotEmpty() -> BrowseThreadAttention.Input
            plans.isNotEmpty() -> BrowseThreadAttention.Plan
            else -> BrowseThreadAttention.None
        }
    }

    private enum class AttentionKind {
        Approval,
        Input,
        Plan,
    }
}
