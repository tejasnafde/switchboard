package app.switchboard.mobile.domain.thread

/** One timeline entry as the switch-row rule reads it. */
data class SwitchEntry(val role: String, val content: String)

/** The net change of the switches between two user messages. */
data class SwitchFold(
    val fromAgent: String? = null,
    val toAgent: String? = null,
    val fromAccount: String? = null,
    val toAccount: String? = null,
    /** The agent in use when only the account changed, when it is known. */
    val agent: String? = null,
    /** A context handoff marker says the earlier chat was replayed. */
    val contextSent: Boolean = false,
)

/** Per entry: show it as it is, hide it, or show this text in its place. */
sealed interface SwitchRowDecision {
    data object Keep : SwitchRowDecision
    data object Hide : SwitchRowDecision
    data class Text(val text: String) : SwitchRowDecision
}

data class SwitchRowPlan(
    val decisions: List<SwitchRowDecision>,
    /** The switch after the last user message, when it changes something. */
    val pending: SwitchFold?,
)

/**
 * Port of src/shared/switch-rows.ts: one switch (agent, account, context
 * handoff) shows as ONE row placed before the next user message, and nothing
 * while no message was sent after it. Display only. Both suites run
 * tests/fixtures/switch-row-cases.json.
 */
object SwitchRows {
    /** Display-only content of a folded row; `SystemMarkers.view` shows the text after it. Never stored. */
    const val PREFIX = "[[sb:switch-row]]"

    /** What an account name says when the marker did not record a real one. */
    const val UNKNOWN_ACCOUNT = "another account"

    // Fallback names older writers stored when the instance was not known.
    private val UNKNOWN_ACCOUNT_NAMES = setOf("", "previous instance", "its account")
    private const val PROFILE_RESTART_SUFFIX = " profile restarted with visible history"
    private const val CONTEXT_SUFFIX = " · earlier chat sent as context"

    private sealed interface Marker {
        data class Switch(val kind: String, val from: String, val to: String) : Marker
        data class Restart(val agent: String) : Marker
    }

    private fun parse(content: String): Marker? {
        SystemMarkers.rotationParts(content)?.let { (kind, from, to) ->
            if (kind == "agent" || kind == "instance" || kind == "handoff") return Marker.Switch(kind, from, to)
        }
        if (content.startsWith(SystemMarkers.HANDOFF_PREFIX)) {
            val rest = content.removePrefix(SystemMarkers.HANDOFF_PREFIX).trim()
            return Marker.Restart(if (rest.endsWith(PROFILE_RESTART_SUFFIX)) rest.removeSuffix(PROFILE_RESTART_SUFFIX) else "")
        }
        return null
    }

    fun isSwitchMarker(content: String): Boolean = parse(content) != null

    /** A stored account name or instance id as the name the user knows. */
    fun resolveAccountName(nameOrId: String, resolve: ((String) -> String?)? = null): String {
        val name = nameOrId.trim()
        if (name in UNKNOWN_ACCOUNT_NAMES) return UNKNOWN_ACCOUNT
        return resolve?.invoke(name)?.takeIf { it.isNotEmpty() } ?: name
    }

    private fun withAccount(agent: String?, account: String?): String =
        listOfNotNull(agent, account).filter(String::isNotEmpty).joinToString(" · ")

    fun agentChanged(fold: SwitchFold): Boolean =
        fold.fromAgent != null && fold.toAgent != null && fold.fromAgent != fold.toAgent

    fun accountChanged(fold: SwitchFold): Boolean =
        fold.fromAccount != null && fold.toAccount != null && fold.fromAccount != fold.toAccount

    /** The folded row's text, or null when the switches cancel out. */
    fun switchRowText(fold: SwitchFold): String? {
        val context = if (fold.contextSent) CONTEXT_SUFFIX else ""
        if (agentChanged(fold)) {
            return "⇄ Switched to ${withAccount(fold.toAgent, fold.toAccount)} " +
                "(from ${withAccount(fold.fromAgent, fold.fromAccount)})$context"
        }
        if (accountChanged(fold)) {
            val agent = if (!fold.agent.isNullOrEmpty()) "${fold.agent} · " else ""
            return "⇄ Switched account: $agent${fold.fromAccount} → ${fold.toAccount}$context"
        }
        if (fold.contextSent && !fold.agent.isNullOrEmpty()) return "⇄ Earlier chat sent to ${fold.agent} as context"
        return null
    }

    /** The line above the composer while a switch waits for the next message. */
    fun switchHintText(agent: String, account: String?, withContext: Boolean): String =
        "⇄ Next message goes to ${withAccount(agent, account)}" + if (withContext) ", with this chat as context" else ""

    private class Group(val markers: MutableList<Int> = mutableListOf(), var userIndex: Int? = null)

    /**
     * The one rule over a message list (oldest first). Every switch marker
     * between two user messages folds into the last one of them before the
     * later user message; the switches after the last user message are hidden
     * and returned as `pending`. A handoff marker right after a user message
     * belongs to that message.
     */
    fun plan(
        entries: List<SwitchEntry>,
        resolveAccount: ((String) -> String?)? = null,
        currentAgent: String? = null,
    ): SwitchRowPlan {
        val parsed = entries.map { if (it.role == "system") parse(it.content) else null }
        val decisions = parsed.map<Marker?, SwitchRowDecision> { if (it != null) SwitchRowDecision.Hide else SwitchRowDecision.Keep }
            .toMutableList()

        val groups = mutableListOf<Group>()
        var current = Group()
        entries.forEachIndexed { i, entry ->
            val marker = parsed[i]
            if (marker != null) {
                val previous = groups.lastOrNull()
                val isHandoff = marker is Marker.Restart || (marker is Marker.Switch && marker.kind == "handoff")
                if (isHandoff && current.markers.isEmpty() && previous?.userIndex == i - 1) {
                    previous.markers += i
                } else {
                    current.markers += i
                }
            } else if (entry.role == "user") {
                current.userIndex = i
                groups += current
                current = Group()
            }
        }
        groups += current

        // The agent in use at each group, for an account-only switch: the last
        // agent switched to before it, else the first agent switched away from
        // after it, else the chat's current agent.
        val firstFrom = parsed.firstOrNull { it is Marker.Switch && (it.kind == "agent" || it.kind == "handoff") }
            as Marker.Switch?
        var agentNow: String? = firstFrom?.from ?: currentAgent

        var pending: SwitchFold? = null
        for (group in groups) {
            if (group.markers.isEmpty()) continue
            var fold = SwitchFold(agent = agentNow)
            var handoff: Marker.Switch? = null
            val accounts = mutableListOf<Pair<Int, Marker.Switch>>()
            for (i in group.markers) {
                when (val m = parsed[i]!!) {
                    is Marker.Switch -> when (m.kind) {
                        "agent" -> fold = fold.copy(fromAgent = fold.fromAgent ?: m.from, toAgent = m.to)
                        "instance" -> accounts += i to m
                        else -> {
                            fold = fold.copy(contextSent = true)
                            if (handoff == null) handoff = m
                        }
                    }
                    is Marker.Restart -> fold = fold.copy(
                        contextSent = true,
                        agent = m.agent.ifEmpty { fold.agent },
                    )
                }
            }
            // Across an agent switch, the old account is the one in use before the
            // first agent marker and the new one is the one chosen after the last.
            val agentAt = group.markers.filter { (parsed[it] as? Marker.Switch)?.kind == "agent" }
            val split = agentAt.isNotEmpty() && fold.fromAgent != fold.toAgent
            val fromAccount = if (split) accounts.firstOrNull { it.first < agentAt.first() } else accounts.firstOrNull()
            val toAccount = if (split) accounts.lastOrNull { it.first > agentAt.last() } else accounts.lastOrNull()
            if (fromAccount != null) fold = fold.copy(fromAccount = resolveAccountName(fromAccount.second.from, resolveAccount))
            if (toAccount != null) fold = fold.copy(toAccount = resolveAccountName(toAccount.second.to, resolveAccount))
            // A window that starts after the agent switch still has the handoff's names.
            val h = handoff
            if (fold.fromAgent == null && h != null) fold = fold.copy(fromAgent = h.from, toAgent = h.to)
            if (fold.toAgent != null) agentNow = fold.toAgent
            if (agentChanged(fold)) fold = fold.copy(agent = fold.toAgent)

            val userIndex = group.userIndex
            if (userIndex == null) {
                pending = if (agentChanged(fold) || accountChanged(fold)) fold else null
                continue
            }
            val text = switchRowText(fold) ?: continue
            val at = group.markers.lastOrNull { it < userIndex } ?: group.markers.first()
            decisions[at] = SwitchRowDecision.Text(text)
        }
        return SwitchRowPlan(decisions, pending)
    }

    /** [items] as the timeline shows them, with each fold's row in place of its last marker. */
    fun <T> apply(
        items: List<T>,
        entry: (T) -> SwitchEntry,
        replace: (T, String) -> T,
        resolveAccount: ((String) -> String?)? = null,
        currentAgent: String? = null,
    ): List<T> {
        val decisions = plan(items.map(entry), resolveAccount, currentAgent).decisions
        if (decisions.all { it == SwitchRowDecision.Keep }) return items
        return items.mapIndexedNotNull { i, item ->
            when (val d = decisions[i]) {
                SwitchRowDecision.Keep -> item
                SwitchRowDecision.Hide -> null
                is SwitchRowDecision.Text -> replace(item, "$PREFIX ${d.text}")
            }
        }
    }
}
