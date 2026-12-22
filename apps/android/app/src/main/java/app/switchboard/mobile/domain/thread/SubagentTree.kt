package app.switchboard.mobile.domain.thread

import app.switchboard.mobile.protocol.JsonArray
import app.switchboard.mobile.protocol.JsonBoolean
import app.switchboard.mobile.protocol.JsonNumber
import app.switchboard.mobile.protocol.JsonObject
import app.switchboard.mobile.protocol.JsonString
import app.switchboard.mobile.protocol.JsonValue
import app.switchboard.mobile.protocol.stringOrNull

/**
 * The tree of work a chat handed off: its hub children, the chats it started
 * with `start_chat`, and the Claude subagents and background tasks of its
 * session. Read-only port of the client half of src/shared/subagent-tree.ts,
 * checked against tests/fixtures/subagent-tree-cases.json.
 */
const val SUBAGENT_TREE_CAPABILITY = "subagent_tree_v1"

/** At most this many nodes are kept, depth first, like the backend's cap. */
const val SUBAGENT_TREE_MAX_NODES = 200

private const val MAX_DEPTH = 16

enum class SubagentNodeKind(val wire: String, val word: String) {
    HubChild("hub_child", "Child chat"),
    StartedChat("started_chat", "Started chat"),
    ClaudeTask("claude_task", "Subagent"),
    ;

    companion object {
        fun fromWire(wire: String?): SubagentNodeKind? = entries.firstOrNull { it.wire == wire }
    }
}

enum class SubagentNodeStatus(val wire: String, val word: String) {
    Running("running", "Running"),
    Waiting("waiting", "Waiting"),
    Idle("idle", "Idle"),
    Done("done", "Done"),
    Failed("failed", "Failed"),
    Stopped("stopped", "Stopped"),
    ;

    companion object {
        fun fromWire(wire: String?): SubagentNodeStatus? = entries.firstOrNull { it.wire == wire }
    }
}

/** Enough of a chat to open it: the shape of [HubChatRef] without a worktree. */
data class SubagentChatRef(
    val id: String,
    val familyIds: List<String>,
    val title: String,
    val agentType: String,
    val projectPath: String,
    val updatedAt: Long,
) {
    fun toHubChatRef(): HubChatRef = HubChatRef(id, familyIds, title, agentType, projectPath, updatedAt)
}

data class SubagentTreeNode(
    val id: String,
    val kind: SubagentNodeKind,
    val title: String,
    val label: String,
    val status: SubagentNodeStatus,
    /** Epoch ms, or null when unknown. */
    val startedAt: Long?,
    val endedAt: Long?,
    val chat: SubagentChatRef?,
    val taskId: String? = null,
    val background: Boolean = false,
    val children: List<SubagentTreeNode> = emptyList(),
)

data class SubagentTree(val chatId: String, val nodes: List<SubagentTreeNode>)

/** A node with its depth, for a flat indented list. */
data class SubagentTreeRow(val node: SubagentTreeNode, val depth: Int)

object SubagentTrees {
    /** A tree off the wire; null when it is not one. Nodes it cannot read are dropped. */
    fun parse(value: JsonValue?): SubagentTree? {
        val raw = value as? JsonObject ?: return null
        val chatId = raw.stringOrNull("chatId") ?: return null
        val nodes = raw.values["nodes"] as? JsonArray ?: return null
        return SubagentTree(chatId, cap(nodes.values.mapNotNull { node(it, 0) }))
    }

    private fun node(value: JsonValue, depth: Int): SubagentTreeNode? {
        val raw = value as? JsonObject ?: return null
        if (depth > MAX_DEPTH) return null
        val id = raw.stringOrNull("id") ?: return null
        val kind = SubagentNodeKind.fromWire(raw.stringOrNull("kind")) ?: return null
        val status = SubagentNodeStatus.fromWire(raw.stringOrNull("status")) ?: return null
        return SubagentTreeNode(
            id = id,
            kind = kind,
            title = raw.stringOrNull("title").orEmpty(),
            label = raw.stringOrNull("label").orEmpty(),
            status = status,
            startedAt = optLong(raw.values["startedAt"]),
            endedAt = optLong(raw.values["endedAt"]),
            chat = chatRef(raw.values["chat"]),
            taskId = raw.stringOrNull("taskId"),
            background = (raw.values["background"] as? JsonBoolean)?.value == true,
            children = (raw.values["children"] as? JsonArray)?.values.orEmpty().mapNotNull { node(it, depth + 1) },
        )
    }

    private fun chatRef(value: JsonValue?): SubagentChatRef? {
        val raw = value as? JsonObject ?: return null
        val id = raw.stringOrNull("id") ?: return null
        val family = (raw.values["familyIds"] as? JsonArray)?.values.orEmpty().mapNotNull { (it as? JsonString)?.value }
        return SubagentChatRef(
            id = id,
            familyIds = family.ifEmpty { listOf(id) },
            title = raw.stringOrNull("title").orEmpty(),
            agentType = raw.stringOrNull("agentType") ?: "claude-code",
            projectPath = raw.stringOrNull("projectPath").orEmpty(),
            updatedAt = optLong(raw.values["updatedAt"]) ?: 0,
        )
    }

    private fun optLong(value: JsonValue?): Long? =
        (value as? JsonNumber)?.source?.toDoubleOrNull()?.takeIf { it.isFinite() }?.toLong()

    /** Keeps the first [max] nodes depth first; a cut node loses its children too. */
    fun cap(nodes: List<SubagentTreeNode>, max: Int = SUBAGENT_TREE_MAX_NODES): List<SubagentTreeNode> {
        var left = max
        fun cut(list: List<SubagentTreeNode>): List<SubagentTreeNode> {
            val kept = mutableListOf<SubagentTreeNode>()
            for (n in list) {
                if (left <= 0) break
                left--
                kept += n.copy(children = cut(n.children))
            }
            return kept
        }
        return cut(nodes)
    }

    /** Every node with its depth, depth first. */
    fun rows(nodes: List<SubagentTreeNode>): List<SubagentTreeRow> {
        val out = mutableListOf<SubagentTreeRow>()
        fun walk(list: List<SubagentTreeNode>, depth: Int) {
            for (n in list) {
                out += SubagentTreeRow(n, depth)
                walk(n.children, depth + 1)
            }
        }
        walk(nodes, 0)
        return out
    }

    /** Whether a row offers Open: it names a chat, and a task of the chat being viewed opens nothing new. */
    fun opens(node: SubagentTreeNode, viewedIds: Collection<String>): Boolean {
        val chat = node.chat ?: return false
        if (node.kind != SubagentNodeKind.ClaudeTask) return true
        return chat.id !in viewedIds && chat.familyIds.none { it in viewedIds }
    }
}

fun subagentStatusWord(status: SubagentNodeStatus): String = status.word

fun subagentKindWord(kind: SubagentNodeKind): String = kind.word

/** How many nodes run now, children included. */
fun runningSubagentCount(nodes: List<SubagentTreeNode>): Int =
    nodes.sumOf { (if (it.status == SubagentNodeStatus.Running) 1 else 0) + runningSubagentCount(it.children) }

/** Milliseconds the node has run (to its end, or to [now] while it runs), or null when its start is unknown. */
fun subagentRunningMs(node: SubagentTreeNode, now: Long): Long? {
    val start = node.startedAt ?: return null
    return maxOf(0L, (node.endedAt ?: now) - start)
}

/** "12s", "3m 05s", "1h 04m", "2d 3h". */
fun formatSubagentRunningTime(ms: Long): String {
    val s = maxOf(0L, ms) / 1000
    if (s < 60) return "${s}s"
    val m = s / 60
    if (m < 60) return "${m}m ${(s % 60).toString().padStart(2, '0')}s"
    val h = m / 60
    if (h < 24) return "${h}h ${(m % 60).toString().padStart(2, '0')}m"
    return "${h / 24}d ${h % 24}h"
}
