package app.switchboard.mobile.domain.thread

import kotlin.math.abs

/**
 * Kotlin port of src/shared/synthetic-message.ts. Provider CLIs write
 * background-task notifications, interrupt markers and bootstrap context into
 * the transcript with the USER role; only blocks at the FRONT of a user text
 * count, so a prompt that mentions a marker stays a normal message. Keep the
 * block list in step with the TypeScript one.
 */
sealed interface SyntheticPart {
    data class TaskNotification(
        val status: String,
        val summary: String,
        val taskId: String?,
        val outputFile: String?,
        /** The tool call that started the task; places the notice under a subagent. */
        val toolUseId: String? = null,
        /** A background subagent's final report (transcript lines carry it). */
        val result: String? = null,
    ) : SyntheticPart
    data class Interrupted(val duringToolUse: Boolean) : SyntheticPart
    data class CommandOutput(val text: String, val isError: Boolean) : SyntheticPart
    data class Compacted(val summary: String) : SyntheticPart
}

enum class SyntheticTone { OK, ERROR, WARN, MUTED }

data class SyntheticSplit(val parts: List<SyntheticPart>, val userText: String)

object SyntheticUserMessage {
    private class Block(
        val start: String,
        val end: String,
        val keepEnd: Boolean = false,
        /** "name", "message" or "args" of a slash-command record, which collapses to `/name args`. */
        val command: String? = null,
        val part: ((String) -> SyntheticPart?)? = null,
    )

    private fun tag(inner: String, name: String): String? {
        val from = inner.indexOf("<$name>")
        if (from < 0) return null
        val to = inner.indexOf("</$name>", from)
        if (to < 0) return null
        return inner.substring(from + name.length + 2, to).trim().ifEmpty { null }
    }

    private fun commandOutput(isError: Boolean): (String) -> SyntheticPart? = { inner ->
        inner.trim().takeIf { it.isNotEmpty() }?.let { SyntheticPart.CommandOutput(it, isError) }
    }

    private val commandRecordTags =
        listOf("command-name", "command-message", "command-args", "local-command-stdout", "local-command-stderr")

    /** A slash-command record is ONLY these tags, so tags pasted ahead of the user's prose stay their text. */
    private fun isCommandRecord(text: String): Boolean {
        var rest = text.trim()
        while (rest.isNotEmpty()) {
            val name = commandRecordTags.firstOrNull { rest.startsWith("<$it>") } ?: return false
            val end = rest.indexOf("</$name>")
            if (end < 0) return false
            rest = rest.substring(end + name.length + 3).trimStart()
        }
        return true
    }

    private val blocks = listOf(
        Block("<task-notification>", "</task-notification>") { inner ->
            SyntheticPart.TaskNotification(
                status = tag(inner, "status") ?: "completed",
                summary = tag(inner, "summary").orEmpty(),
                taskId = tag(inner, "task-id"),
                outputFile = tag(inner, "output-file"),
                toolUseId = tag(inner, "tool-use-id"),
                result = tag(inner, "result"),
            )
        },
        Block("[Request interrupted by user", "]") { inner -> SyntheticPart.Interrupted(inner.contains("tool use")) },
        Block("<turn_aborted>", "</turn_aborted>") { SyntheticPart.Interrupted(false) },
        Block("<command-name>", "</command-name>", command = "name"),
        Block("<command-message>", "</command-message>", command = "message"),
        Block("<command-args>", "</command-args>", command = "args"),
        Block("<local-command-stdout>", "</local-command-stdout>", part = commandOutput(false)),
        Block("<local-command-stderr>", "</local-command-stderr>", part = commandOutput(true)),
        Block("[SYSTEM NOTIFICATION - NOT USER INPUT]", "<task-notification>", keepEnd = true),
        Block("[Your previous response had no visible output", "]"),
        Block("<local-command-caveat>", "</local-command-caveat>"),
        Block("<system-reminder>", "</system-reminder>"),
        Block("<user-prompt-submit-hook>", "</user-prompt-submit-hook>"),
        Block("<recommended_plugins>", "</recommended_plugins>"),
        // Project files read "# AGENTS.md instructions for <dir>", the global one has no dir.
        Block("# AGENTS.md instructions", "</INSTRUCTIONS>"),
        Block("<environment_context>", "</environment_context>"),
        Block("<user_instructions>", "</user_instructions>"),
        Block("<external_codex_apps_open_page>", "</external_codex_apps_open_page>"),
        Block("<codex_internal_context", "</codex_internal_context>"),
        Block("<skill>", "</skill>"),
        // A Switchboard approval result; the desktop shows its own row for it.
        Block("<switchboard-approval-result>", "</switchboard-approval-result>"),
        // A resume after a usage limit; the chat shows its own row for it.
        Block("<switchboard-limit-resume>", "</switchboard-limit-resume>"),
        // Child updates for a parent; the chat shows its own row for them.
        Block("<switchboard-hub-update>", "</switchboard-hub-update>"),
        // A fork's merge-back; the parent shows its own row for it.
        Block("<switchboard-fork-merge-back>", "</switchboard-fork-merge-back>"),
        // The backend wraps a transcript's compact summary by its isCompactSummary flag.
        Block("<switchboard-compact-summary>", "</switchboard-compact-summary>") { inner ->
            SyntheticPart.Compacted(inner.trim())
        },
    )

    /** Port of `taskNotificationText`: the transcript form of a live task notification. */
    fun taskNotificationText(
        taskId: String,
        status: String,
        summary: String,
        outputFile: String?,
        toolUseId: String? = null,
    ): String =
        listOfNotNull(
            "<task-id>$taskId</task-id>",
            toolUseId?.takeIf(String::isNotEmpty)?.let { "<tool-use-id>$it</tool-use-id>" },
            outputFile?.let { "<output-file>$it</output-file>" },
            "<status>$status</status>",
            "<summary>$summary</summary>",
        ).joinToString("\n", prefix = "<task-notification>\n", postfix = "\n</task-notification>")

    /** Port of `TRANSCRIPT_NOTICE_SKEW_MS`. */
    const val TRANSCRIPT_NOTICE_SKEW_MS = 5_000L

    /**
     * Port of `transcriptShowsTaskNotification`: the live event and the transcript
     * row share no id (SDK message uuid vs transcript line uuid), so identity is
     * the task's fields plus time.
     */
    fun transcriptShowsTaskNotification(
        rows: List<Pair<SyntheticPart, Long>>,
        taskId: String,
        status: String,
        summary: String,
        at: Long,
    ): Boolean {
        val key = taskNoticeKey(taskId, status, summary)
        return rows.any { (part, rowAt) ->
            part is SyntheticPart.TaskNotification &&
                taskNoticeKey(part.taskId, part.status, part.summary) == key &&
                abs(rowAt - at) <= TRANSCRIPT_NOTICE_SKEW_MS
        }
    }

    /** The transcript parser's rules ([tag] trims, status defaults), applied to either side. */
    private fun taskNoticeKey(taskId: String?, status: String, summary: String) =
        Triple(taskId?.trim().orEmpty(), status.trim().ifEmpty { "completed" }, summary.trim())

    /** Null when [text] does not start with a generated block, i.e. a real user message. */
    fun split(text: String): SyntheticSplit? {
        var remaining = text.trim()
        val parts = mutableListOf<SyntheticPart>()
        val command = mutableMapOf<String, String>()
        var matched = false
        while (true) {
            val block = blocks.firstOrNull { remaining.startsWith(it.start) } ?: break
            if (block.command != null && !isCommandRecord(remaining)) break
            val end = remaining.indexOf(block.end, block.start.length)
            if (end < 0) break
            matched = true
            val inner = remaining.substring(block.start.length, end)
            block.part?.invoke(inner)?.let(parts::add)
            block.command?.let { command[it] = inner.trim() }
            remaining = remaining.substring(if (block.keepEnd) end else end + block.end.length).trimStart()
        }
        if (!matched) return null
        val name = command["name"].orEmpty().removePrefix("/")
        val args = command["args"].orEmpty()
        val slash = if (name.isEmpty()) "" else "/$name" + (if (args.isEmpty()) "" else " $args")
        return SyntheticSplit(parts, listOf(slash, remaining).filter { it.isNotEmpty() }.joinToString("\n"))
    }

    /** Port of `BACKGROUND_TASK_LABEL_MAX`: how long a background task's label may be before it is cut. */
    const val BACKGROUND_TASK_LABEL_MAX = 60

    private val WHITESPACE = Regex("\\s+")
    private val CD_PREFIX = Regex("^cd\\s+(?:\"[^\"]*\"|'[^']*'|\\S+)\\s*&&\\s*")
    // Greedy: a command can hold quotes of its own.
    private val QUOTED_SUBJECT = Regex("\"(.*)\"", RegexOption.DOT_MATCHES_ALL)

    /** Port of `cutLabel`: one line, cut to [max] characters, at a word when one ends late enough. */
    fun cutLabel(text: String, max: Int = BACKGROUND_TASK_LABEL_MAX): String {
        val line = text.replace(WHITESPACE, " ").trim()
        if (line.length <= max) return line
        val cut = line.substring(0, max)
        val space = cut.lastIndexOf(' ')
        return (if (space >= max * 0.75) cut.substring(0, space) else cut).trimEnd() + "\u2026"
    }

    /**
     * Port of `backgroundTaskLabel`: the task's description, else its command's
     * first line without a leading `cd <dir> &&`, cut by [cutLabel].
     */
    fun backgroundTaskLabel(summary: String): String {
        val firstLine = backgroundTaskSubject(summary).split('\n').firstOrNull { it.isNotBlank() }.orEmpty()
        return cutLabel(firstLine.trim().replace(CD_PREFIX, ""))
    }

    /** Port of `backgroundTaskSubject`: the task's description or whole command, as the summary quotes it. */
    fun backgroundTaskSubject(summary: String): String =
        (QUOTED_SUBJECT.find(summary)?.groupValues?.get(1) ?: summary).trim()

    fun label(part: SyntheticPart): String = when (part) {
        is SyntheticPart.TaskNotification -> {
            val exit = Regex("exit code (\\d+)").find(part.summary)?.groupValues?.get(1)
            val what = backgroundTaskLabel(part.summary)
            val exitSuffix = if (exit != null && exit != "0") " (exit $exit)" else ""
            "Background task ${part.status}${if (what.isNotEmpty()) ": $what" else ""}$exitSuffix"
        }
        is SyntheticPart.Interrupted -> if (part.duringToolUse) "Interrupted during tool use" else "Interrupted"
        is SyntheticPart.CommandOutput -> part.text
        is SyntheticPart.Compacted -> "Conversation compacted"
    }

    fun detail(part: SyntheticPart): String? {
        if (part is SyntheticPart.Compacted) return part.summary.ifEmpty { null }
        if (part !is SyntheticPart.TaskNotification) return null
        return listOfNotNull(
            part.summary.ifEmpty { null },
            part.taskId?.let { "Task: $it" },
            part.outputFile?.let { "Output: $it" },
        ).joinToString("\n").ifEmpty { null }
    }

    fun tone(part: SyntheticPart): SyntheticTone = when (part) {
        is SyntheticPart.TaskNotification -> when (part.status) {
            "completed" -> SyntheticTone.OK
            "failed" -> SyntheticTone.ERROR
            "stopped" -> SyntheticTone.WARN
            else -> SyntheticTone.MUTED
        }
        is SyntheticPart.CommandOutput -> if (part.isError) SyntheticTone.ERROR else SyntheticTone.MUTED
        is SyntheticPart.Interrupted, is SyntheticPart.Compacted -> SyntheticTone.MUTED
    }
}
