package app.switchboard.mobile.domain.thread

/**
 * Codex's text directives, `:name{key="value"}` inline and `::name{...}` alone
 * on a line, turned into readable markdown: an inline one becomes its label as
 * inline code, a block line an italic line. Mirrors `codexDirectivesToMarkdown`
 * in src/shared/codex-directives.ts (fixture tests/fixtures/codex-directive-cases.json).
 */
object CodexDirectives {
    private const val ATTRS = """(?:\s*[A-Za-z][\w-]*="[^"\n]*")*\s*"""
    private const val NAME = """[a-z][a-z0-9-]*"""
    private val block = Regex("""^[ \t]*::($NAME)\{($ATTRS)\}[ \t]*$""")
    private val inline = Regex("""(^|[^:\w]):($NAME)\{($ATTRS)\}""")
    private val attr = Regex("""([A-Za-z][\w-]*)="([^"\n]*)"""")
    private val fence = Regex("""^[ \t]{0,3}(`{3,}|~{3,})""")
    private val codeSpan = Regex("""`+[^`]*`+""")

    fun toMarkdown(text: String): String {
        if (!text.contains('{')) return text
        var open: String? = null
        return text.split('\n').joinToString("\n") { line ->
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
                else -> proseLine(line)
            }
        }
    }

    private fun proseLine(line: String): String {
        block.matchEntire(line)?.let { m ->
            return "_${plain(label(m.groupValues[1], attrs(m.groupValues[2])))}_"
        }
        val out = StringBuilder()
        var cursor = 0
        codeSpan.findAll(line).forEach { span ->
            out.append(replaceInline(line.substring(cursor, span.range.first)))
            out.append(span.value)
            cursor = span.range.last + 1
        }
        out.append(replaceInline(line.substring(cursor)))
        return out.toString()
    }

    private fun replaceInline(part: String): String = inline.replace(part) { m ->
        m.groupValues[1] + "`" + plain(label(m.groupValues[2], attrs(m.groupValues[3]))) + "`"
    }

    private fun attrs(body: String): Map<String, String> =
        attr.findAll(body).associate { it.groupValues[1] to it.groupValues[2] }

    fun label(name: String, attrs: Map<String, String>): String {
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
