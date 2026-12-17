package app.switchboard.mobile.domain.thread

/** A suggested next message a Codex reply offers (`:codex-followup[label]{prompt="..."}`). */
data class FollowUpSuggestion(val label: String, val prompt: String)

/** A reply's text without its follow-up directives, and the suggestions in order. */
data class FollowUps(val text: String, val followUps: List<FollowUpSuggestion>)

/**
 * Codex's text directives, `:name[label]{key="value"}` inline (the label is
 * optional, values take double or single quotes with backslash escapes) and
 * `::name{...}` alone on a line, turned into readable markdown: an inline one
 * becomes its label as inline code, a block line an italic line. Follow-ups are
 * lifted out by [extractFollowUps]. Mirrors src/shared/codex-directives.ts
 * (fixture tests/fixtures/codex-directive-cases.json).
 */
object CodexDirectives {
    private const val FOLLOW_UP = "codex-followup"
    private const val VALUE = """"(?:[^"\\\n]|\\.)*"|'(?:[^'\\\n]|\\.)*'"""
    private const val ATTRS = """(?:\s*[A-Za-z][\w-]*=(?:$VALUE))*\s*"""
    private const val NAME = """[a-z][a-z0-9-]*"""
    private const val LABEL = """(?:\[((?:[^\]\\\n]|\\.)*)\])?"""
    private val block = Regex("""^[ \t]*::($NAME)$LABEL\{($ATTRS)\}[ \t]*$""")
    private val inline = Regex("""(^|[^:\w]):($NAME)$LABEL\{($ATTRS)\}""")
    private val attr = Regex("""([A-Za-z][\w-]*)=($VALUE)""")
    private val escape = Regex("""\\(.)""")
    private val fence = Regex("""^[ \t]{0,3}(`{3,}|~{3,})""")
    private val codeSpan = Regex("""`+[^`]*`+""")
    private val listMarkerOnly = Regex("""[ \t]*(?:[-*+]|\d+[.)])?[ \t]*""")
    private const val PARTIAL_FOLLOW_UP = ":$FOLLOW_UP["

    private class Directive(val name: String, val label: String?, val attrs: Map<String, String>)

    fun toMarkdown(text: String): String {
        if (!text.contains('{')) return text
        return mapProseLines(text) { line, _ ->
            block.matchEntire(line)?.let { m ->
                val found = directive(m.groups[1]!!.value, m.groups[2]?.value, m.groups[3]!!.value)
                return@mapProseLines "_${plain(label(found.name, found.attrs, found.label))}_"
            }
            replaceInline(line) { found -> "`" + plain(label(found.name, found.attrs, found.label)) + "`" }
        }
    }

    /**
     * Lift `:codex-followup[label]{prompt="..."}` suggestions out of a reply: the
     * text without them (a list item left empty goes too, and so does a
     * half-written one at the end of a streaming reply) and the suggestions in
     * order. A follow-up with no prompt sends its label. Directives inside code stay.
     */
    fun extractFollowUps(text: String): FollowUps {
        if (!text.contains(":$FOLLOW_UP")) return FollowUps(text, emptyList())
        val followUps = mutableListOf<FollowUpSuggestion>()
        var changed = false
        val out = mapProseLines(text) { line, last ->
            var next = replaceInline(line) { found ->
                if (found.name != FOLLOW_UP) return@replaceInline null
                val label = found.label.orEmpty().trim().ifEmpty { found.attrs["prompt"].orEmpty() }
                val prompt = found.attrs["prompt"].orEmpty().ifEmpty { label }
                if (label.isNotEmpty()) followUps += FollowUpSuggestion(label, prompt)
                ""
            }
            val partial = if (last) next.indexOf(PARTIAL_FOLLOW_UP) else -1
            if (partial >= 0) next = next.substring(0, partial)
            if (next == line) return@mapProseLines line
            changed = true
            if (listMarkerOnly.matches(next)) null else next.trimEnd()
        }
        return FollowUps(if (changed) out.trimEnd() else out, followUps)
    }

    /** Lines outside fenced code go through [map] (null drops the line); fenced lines stay. */
    private fun mapProseLines(text: String, map: (line: String, last: Boolean) -> String?): String {
        var open: String? = null
        val lines = text.split('\n')
        return lines.mapIndexedNotNull { index, line ->
            val marker = fence.find(line)?.groupValues?.get(1)
            when {
                marker != null -> {
                    val current = open
                    if (current == null) {
                        open = marker
                    } else if (marker[0] == current[0] && marker.length >= current.length) {
                        open = null
                    }
                    line
                }
                open != null -> line
                else -> map(line, index == lines.size - 1)
            }
        }.joinToString("\n")
    }

    /** Inline directives outside inline code spans; a null replacement keeps the directive. */
    private fun replaceInline(line: String, replace: (Directive) -> String?): String {
        val out = StringBuilder()
        var cursor = 0
        codeSpan.findAll(line).forEach { span ->
            out.append(replaceInlinePart(line.substring(cursor, span.range.first), replace))
            out.append(span.value)
            cursor = span.range.last + 1
        }
        out.append(replaceInlinePart(line.substring(cursor), replace))
        return out.toString()
    }

    private fun replaceInlinePart(part: String, replace: (Directive) -> String?): String = inline.replace(part) { m ->
        val found = directive(m.groups[2]!!.value, m.groups[3]?.value, m.groups[4]!!.value)
        val replaced = replace(found)
        if (replaced == null) m.value else m.groupValues[1] + replaced
    }

    private fun directive(name: String, label: String?, body: String) =
        Directive(name, label?.let(::unescape), attrs(body))

    private fun attrs(body: String): Map<String, String> =
        attr.findAll(body).associate { m ->
            val quoted = m.groupValues[2]
            m.groupValues[1] to unescape(quoted.substring(1, quoted.length - 1))
        }

    private fun unescape(value: String): String = escape.replace(value) { it.groupValues[1] }

    /** What a directive reads as: its own label, a cited file's name, a completion's title, or its name. */
    fun label(name: String, attrs: Map<String, String>, label: String? = null): String {
        if (!label.isNullOrEmpty()) return label
        val path = attrs["path"].orEmpty()
        if (name == "codex-file-citation" && path.isNotEmpty()) return baseName(path)
        val title = attrs["title"].orEmpty()
        if (name == "browser-complete" && title.isNotEmpty()) return title
        val detail = title.ifEmpty { if (path.isNotEmpty()) baseName(path) else "" }
            .ifEmpty { attrs["label"].orEmpty() }
            .ifEmpty { attrs["name"].orEmpty() }
        val readable = name.removePrefix("codex-").replace('-', ' ').replaceFirstChar { it.uppercase() }
        return if (detail.isEmpty()) readable else "$readable: $detail"
    }

    private fun baseName(path: String): String =
        path.trimEnd('/', '\\').split('/', '\\').last().ifEmpty { path }

    private fun plain(label: String): String = label.replace(Regex("[`_*]"), "")
}
