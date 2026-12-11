package app.switchboard.mobile.domain.thread

/** Something the user can open from a one-line result: a chat by its id. Port of `ResultLink`. */
data class ResultLink(
    val label: String,
    val targetId: String,
    val kind: String = "chat",
)

/** The one line a tool row or a result row shows, its links, and whether it failed. Port of `ResultLine`. */
data class ResultLine(
    val text: String,
    val links: List<ResultLink>,
    val failed: Boolean,
)

/** One child in a `start_children` result. Port of `HubStartedChild`. */
data class HubStartedChild(
    val childId: String,
    val title: String,
    val machine: String? = null,
    val problem: String? = null,
)

/**
 * Port of src/shared/result-copy.ts: what the user reads about a tool result
 * or a Switchboard notice, without the ids, worktree paths and instructions
 * the agent was told. Both suites run tests/fixtures/result-copy-cases.json.
 */
object ResultCopy {
    /** The title a batch's result row has. Port of `HUB_START_RESULT_TITLE`. */
    const val HUB_START_RESULT_TITLE = "Start child chats"

    private val INTERNAL_ID = Regex("""\b(?:agent|sbmcp|sbsec|hb|bcall|hubsettle|apr|pm)_[A-Za-z0-9][A-Za-z0-9_-]*""")
    private val ID_ASIDE = Regex("""\s*\((?:card|id|batch)\s+[A-Za-z]+_[A-Za-z0-9_-]+\)""")
    private val WORKTREE_PATH = Regex("""(?:\s+(?:in|at|under))?\s+\S*/\.switchboard/\S*""")
    private val DIRECTIVE = Regex(
        """^(?:Ask|Use|Call|Do not|Don't|Carry on|Give|Wait|Tell|If you|You will|You get|You can|You withdrew|Check back|Read|Try|Send|Report|Put|Keep)\b""",
    )
    private val TOOL_NAME = Regex(
        """\b(?:start|settle|read|interrupt|move|nudge|stop|withdraw|list|send|get|rerun|reply|resolve|draft|comment|create|link|unlink|own|report|preview)_[a-z_]+\b""",
    )
    private val SENTENCE_BREAK = Regex("""(?<=[.!?])\s+(?=[A-Z"(])""")
    private val SPACE_RUN = Regex("""[ \t]{2,}""")
    private val SPACE_BEFORE_PUNCT = Regex("""\s+([.,;:])""")
    private val TRAILING_PUNCT = Regex("""[:;,]\s*$""")

    private val START_HEAD = Regex("""^Starting (\d+) child chats?\.""")
    private val START_LINE = Regex("""^- (.+): ([A-Za-z]+_[A-Za-z0-9_-]+)(?: on (.+?)(?:: (.*))?)?$""")
    private const val NAMED_MAX = 3

    /** Claude `mcp__switchboard__x`, OpenCode `switchboard_x`, Codex `switchboard:x`. */
    private val SWITCHBOARD_TOOL = Regex("""^(?:mcp__switchboard__|switchboard[_:])(\w+)$""")
    private val QUEUED = Regex("""^Queued for the user's approval\b""")

    /**
     * Text written for the agent, as the user should read it: no internal ids,
     * no worktree paths, no sentence addressed to the agent. Clean text passes
     * through unchanged.
     */
    fun userCopy(text: String): String {
        val lines = mutableListOf<String>()
        for (raw in text.split("\n")) {
            val kept = raw.trim().split(SENTENCE_BREAK)
                .filter { it.isNotEmpty() && !DIRECTIVE.containsMatchIn(it) && !TOOL_NAME.containsMatchIn(it) }
                .joinToString(" ")
            val line = kept
                .replace(ID_ASIDE, "")
                .replace(WORKTREE_PATH, "")
                .replace(INTERNAL_ID, "")
                .replace(SPACE_RUN, " ")
                .replace(SPACE_BEFORE_PUNCT, "\$1")
                .replace(TRAILING_PUNCT, "")
                .trim()
            if (line.isNotEmpty() && line != "-") lines += line
        }
        return lines.joinToString("\n")
    }

    /** The children of a `start_children` result, or null when the text is not one. */
    fun parseHubStartText(text: String): List<HubStartedChild>? {
        val lines = text.split("\n")
        if (!START_HEAD.containsMatchIn(lines.firstOrNull().orEmpty())) return null
        val children = lines.drop(1).mapNotNull { line ->
            val m = START_LINE.find(line) ?: return@mapNotNull null
            val g = m.groupValues
            HubStartedChild(
                childId = g[2],
                title = g[1],
                machine = g[3].takeIf(String::isNotEmpty),
                problem = g[4].takeIf(String::isNotEmpty),
            )
        }
        return children.takeIf { it.isNotEmpty() }
    }

    /** "Started 1 child chat: Audit webhook retries", "Started 4 child chats: A, B, C and 1 more". */
    fun hubStartSummary(children: List<HubStartedChild>): String {
        val n = children.size
        val named = children.take(NAMED_MAX).joinToString(", ") { it.title }
        val more = if (n > NAMED_MAX) " and ${n - NAMED_MAX} more" else ""
        return "Started $n child chat${if (n == 1) "" else "s"}: $named$more"
    }

    fun hubStartLinks(children: List<HubStartedChild>): List<ResultLink> =
        children.map { ResultLink(label = it.title, targetId = it.childId) }

    /**
     * The one line a `start_children` or `settle_children` row shows in place
     * of the raw result, or null for any other tool (and for a call still running).
     */
    fun hubToolResultLine(toolName: String, output: String?, isError: Boolean = false): ResultLine? {
        val tool = SWITCHBOARD_TOOL.find(toolName)?.groupValues?.get(1)
        if (tool != "start_children" && tool != "settle_children") return null
        if (output == null || output.isBlank()) return null
        if (QUEUED.containsMatchIn(output)) return ResultLine("Waiting for your approval", emptyList(), failed = false)
        if (tool == "start_children" && !isError) {
            parseHubStartText(output)?.let { return ResultLine(hubStartSummary(it), hubStartLinks(it), failed = false) }
        }
        val first = userCopy(output).split("\n").first()
        return ResultLine(first.ifEmpty { if (isError) "Refused" else "Done" }, emptyList(), failed = isError)
    }

    /**
     * What the user reads for an approval result row. Port of `approvalResultLine`:
     * an older batch row holds the start text the agent read, any other older
     * row the agent's text, so both go through the user's copy.
     */
    fun approvalResultLine(title: String, outcome: String, text: String, links: List<ResultLink>?): ResultLine {
        val failed = outcome == "failed"
        if (links != null) return ResultLine(userCopy(text), links, failed)
        val children = if (title == HUB_START_RESULT_TITLE && !failed) parseHubStartText(text) else null
        if (children != null) return ResultLine(hubStartSummary(children), hubStartLinks(children), failed)
        return ResultLine(userCopy(text), emptyList(), failed)
    }

    /** A row an older build wrote after children started without a card. Port of `isAutoHubStartRow`. */
    fun isAutoHubStartRow(title: String, requestId: String): Boolean =
        title == HUB_START_RESULT_TITLE && !HostWriteCards.isServerCard(requestId)

    /**
     * The chat a link opens, as the hub's open path takes it. A started child
     * lives in this chat's project; its agent is unknown here (empty) and its
     * history says where it runs.
     */
    fun chatRef(link: ResultLink, projectPath: String): HubChatRef = HubChatRef(
        id = link.targetId,
        familyIds = listOf(link.targetId),
        title = link.label,
        agentType = "",
        projectPath = projectPath,
        updatedAt = 0L,
    )
}
