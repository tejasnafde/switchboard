package app.switchboard.mobile.ui.thread

import app.switchboard.mobile.domain.thread.MathMatch
import app.switchboard.mobile.domain.thread.MathText

enum class RichTextAlignment {
    LEFT,
    CENTER,
    RIGHT,
    NONE,
}

sealed interface RichInline {
    val plainText: String

    data class Text(val text: String) : RichInline {
        override val plainText = text
    }

    data class Code(val text: String) : RichInline {
        override val plainText = text
    }

    data class Strong(val children: List<RichInline>) : RichInline {
        override val plainText = children.plainText()
    }

    data class Emphasis(val children: List<RichInline>) : RichInline {
        override val plainText = children.plainText()
    }

    data class Strike(val children: List<RichInline>) : RichInline {
        override val plainText = children.plainText()
    }

    /** [image] marks `![name](href)`: a picture where a block can hold one, else a link. */
    data class Link(val href: String, val children: List<RichInline>, val image: Boolean = false) : RichInline {
        override val plainText = children.plainText()
    }
}

fun List<RichInline>.plainText(): String = joinToString(separator = "") { it.plainText }

sealed interface RichTextBlock {
    data class Paragraph(val inlines: List<RichInline>) : RichTextBlock

    data class Heading(val level: Int, val inlines: List<RichInline>) : RichTextBlock {
        val plainText = inlines.plainText()
    }

    data class Code(val language: String?, val text: String) : RichTextBlock
    data class ListItem(
        val ordered: Boolean,
        val marker: String,
        val depth: Int,
        val inlines: List<RichInline>,
    ) : RichTextBlock
    data class Quote(val inlines: List<RichInline>) : RichTextBlock
    data object Rule : RichTextBlock

    /** A picture file on the computer. */
    data class Image(val name: String, val path: String) : RichTextBlock
    data class Table(
        val header: List<List<RichInline>>,
        val rows: List<List<List<RichInline>>>,
        val alignments: List<RichTextAlignment>,
        /** The table as the agent wrote it. */
        val source: String,
    ) : RichTextBlock
}

object ThreadRichTextParser {
    private val fence = Regex("^\\s{0,3}(`{3,}|~{3,})\\s*([A-Za-z0-9_+\\-]*)\\s*$")
    private val heading = Regex("^\\s{0,3}(#{1,6})\\s+(.*)$")
    private val rule = Regex("^\\s{0,3}([-*_])(?:\\s*\\1){2,}\\s*$")
    private val bullet = Regex("^(\\s*)[-*+]\\s+(.*)$")
    private val ordered = Regex("^(\\s*)(\\d{1,9})[.)]\\s+(.*)$")
    private val quote = Regex("^\\s{0,3}>\\s?(.*)$")
    private val mathOpener = Regex("^\\s*(?:\\$\\$|\\\\\\[)")
    private val inlineCode = Regex("`+([^`]+?)`+")
    private val inlineImage = Regex("!\\[([^]]*)]\\((?:<([^>\\n]+)>|((?:[^()\\s]|\\([^()\\s]*\\))+))[^)]*\\)")
    private val inlineLink = Regex("\\[([^]]*)]\\(([^)\\s]+)[^)]*\\)")
    private val inlineStrong = Regex("\\*\\*(\\S|\\S[\\s\\S]*?\\S)\\*\\*")
    private val inlineStrike = Regex("~~(\\S|\\S[\\s\\S]*?\\S)~~")
    private val inlineStarEmphasis = Regex("\\*(\\S|\\S[^*\\n]*?\\S)\\*")
    private val inlineUnderscoreEmphasis = Regex("_(\\S|\\S[^_\\n]*?\\S)_(?![A-Za-z0-9])")
    private val inlineUrl = Regex("https?://[^\\s<>()]+")

    fun parse(source: String): List<RichTextBlock> {
        val lines = source.replace("\r\n", "\n").replace('\r', '\n').split('\n')
        val blocks = mutableListOf<RichTextBlock>()
        var index = 0
        while (index < lines.size) {
            val line = lines[index]
            if (line.isBlank()) {
                index += 1
                continue
            }
            val openingFence = fence.matchEntire(line)
            if (openingFence != null) {
                val marker = openingFence.groupValues[1].first()
                val body = mutableListOf<String>()
                index += 1
                while (index < lines.size) {
                    val closing = fence.matchEntire(lines[index])
                    if (closing != null && closing.groupValues[1].first() == marker) {
                        index += 1
                        break
                    }
                    body += lines[index]
                    index += 1
                }
                blocks += RichTextBlock.Code(
                    openingFence.groupValues[2].ifBlank { null },
                    body.joinToString("\n"),
                )
                continue
            }
            val formula = blockMath(lines, index)
            if (formula != null) {
                blocks += RichTextBlock.Paragraph(listOf(RichInline.Text(MathText.toText(formula))))
                index += formula.raw.removeSuffix("\n").count { it == '\n' } + 1
                continue
            }
            val headingMatch = heading.matchEntire(line)
            if (headingMatch != null) {
                blocks += RichTextBlock.Heading(
                    headingMatch.groupValues[1].length,
                    parseInline(headingMatch.groupValues[2].trim()),
                )
                index += 1
                continue
            }
            if (isTableStart(lines, index)) {
                val headerCells = splitTableRow(line).map { parseInline(it) }
                val alignments = splitTableRow(lines[index + 1]).map(::alignment)
                val rows = mutableListOf<List<List<RichInline>>>()
                val first = index
                index += 2
                while (index < lines.size && lines[index].contains('|') && !startsBlock(lines[index])) {
                    rows += splitTableRow(lines[index]).map { parseInline(it) }
                    index += 1
                }
                blocks += RichTextBlock.Table(headerCells, rows, alignments, lines.subList(first, index).joinToString("\n"))
                continue
            }
            if (rule.matches(line)) {
                blocks += RichTextBlock.Rule
                index += 1
                continue
            }
            val quoteMatch = quote.matchEntire(line)
            if (quoteMatch != null) {
                val parts = mutableListOf(quoteMatch.groupValues[1])
                index += 1
                while (index < lines.size) {
                    val next = quote.matchEntire(lines[index]) ?: break
                    parts += next.groupValues[1]
                    index += 1
                }
                blocks += RichTextBlock.Quote(parseInline(parts.joinToString("\n").trim()))
                continue
            }
            val bulletMatch = bullet.matchEntire(line)
            if (bulletMatch != null) {
                blocks += withImages(parseInline(bulletMatch.groupValues[2])) {
                    RichTextBlock.ListItem(
                        ordered = false,
                        marker = "•",
                        depth = bulletMatch.groupValues[1].length / 2,
                        inlines = it,
                    )
                }
                index += 1
                continue
            }
            val orderedMatch = ordered.matchEntire(line)
            if (orderedMatch != null) {
                blocks += withImages(parseInline(orderedMatch.groupValues[3])) {
                    RichTextBlock.ListItem(
                        ordered = true,
                        marker = "${orderedMatch.groupValues[2]}.",
                        depth = orderedMatch.groupValues[1].length / 2,
                        inlines = it,
                    )
                }
                index += 1
                continue
            }
            val paragraph = mutableListOf(line)
            index += 1
            while (index < lines.size && lines[index].isNotBlank() && !startsBlock(lines[index])) {
                if (isTableStart(lines, index) || blockMath(lines, index) != null) break
                paragraph += lines[index]
                index += 1
            }
            blocks += withImages(parseInline(paragraph.joinToString("\n").trim()), RichTextBlock::Paragraph)
        }
        return blocks
    }

    /** [inlines] as [block], and each picture among them as its own block, in the order written. */
    private fun withImages(inlines: List<RichInline>, block: (List<RichInline>) -> RichTextBlock): List<RichTextBlock> {
        if (inlines.none { it is RichInline.Link && it.image }) return listOf(block(inlines))
        val output = mutableListOf<RichTextBlock>()
        val run = mutableListOf<RichInline>()
        // Only the first run keeps a list item's marker.
        var shell = block
        fun flush() {
            // The line break between a picture and its text is not a line of its own.
            (run.firstOrNull() as? RichInline.Text)?.takeIf { output.isNotEmpty() }?.let { run[0] = it.copy(text = it.text.trimStart()) }
            (run.lastOrNull() as? RichInline.Text)?.let { run[run.lastIndex] = it.copy(text = it.text.trimEnd()) }
            val item = shell(run.toList())
            if (item is RichTextBlock.ListItem || run.any { it !is RichInline.Text || it.text.isNotBlank() }) {
                output += item
                shell = RichTextBlock::Paragraph
            }
            run.clear()
        }
        inlines.forEach { inline ->
            val path = (inline as? RichInline.Link)?.takeIf { it.image }?.let { LocalFileLinks.path(it.href) }
            if (path == null) {
                run += inline
            } else {
                flush()
                output += RichTextBlock.Image(inline.plainText, path)
            }
        }
        flush()
        return output
    }

    fun parseInline(source: String, depth: Int = 0, math: Boolean = true): List<RichInline> {
        if (source.isEmpty()) return emptyList()
        if (depth > 4) return listOf(RichInline.Text(source))
        val output = mutableListOf<RichInline>()
        val plain = StringBuilder()
        fun flushPlain() {
            if (plain.isNotEmpty()) {
                output += RichInline.Text(plain.toString())
                plain.clear()
            }
        }
        var index = 0
        while (index < source.length) {
            val token = inlineToken(source, index, depth, math)
            val formula = if (token == null && math) MathText.matchInline(source, index) else null
            if (formula != null) {
                plain.append(MathText.toText(formula))
                index += formula.raw.length
            } else if (token == null) {
                plain.append(source[index])
                index += 1
            } else {
                flushPlain()
                output += token.first
                index += token.second
            }
        }
        flushPlain()
        return output
    }

    private fun inlineToken(source: String, index: Int, depth: Int, math: Boolean): Pair<RichInline, Int>? {
        inlineCode.matchAt(source, index)?.let {
            return RichInline.Code(it.groupValues[1]) to it.value.length
        }
        inlineImage.matchAt(source, index)?.let {
            val href = it.groupValues[2].ifEmpty { it.groupValues[3] }
            val name = it.groupValues[1].trim().ifEmpty { href.substringAfterLast('/').substringAfterLast('\\') }.ifEmpty { "Picture" }
            return RichInline.Link(href, listOf(RichInline.Text(name)), image = true) to it.value.length
        }
        inlineLink.matchAt(source, index)?.let {
            return RichInline.Link(it.groupValues[2], parseInline(it.groupValues[1], depth + 1, math = false)) to
                it.value.length
        }
        inlineStrong.matchAt(source, index)?.let {
            return RichInline.Strong(parseInline(it.groupValues[1], depth + 1, math)) to it.value.length
        }
        inlineStrike.matchAt(source, index)?.let {
            return RichInline.Strike(parseInline(it.groupValues[1], depth + 1, math)) to it.value.length
        }
        inlineStarEmphasis.matchAt(source, index)?.let {
            return RichInline.Emphasis(parseInline(it.groupValues[1], depth + 1, math)) to it.value.length
        }
        inlineUnderscoreEmphasis.matchAt(source, index)?.let {
            return RichInline.Emphasis(parseInline(it.groupValues[1], depth + 1, math)) to it.value.length
        }
        inlineUrl.matchAt(source, index)?.let {
            return RichInline.Link(it.value, listOf(RichInline.Text(it.value))) to it.value.length
        }
        return null
    }

    private fun startsBlock(line: String): Boolean =
        fence.matches(line) || heading.matches(line) || rule.matches(line) ||
            bullet.matches(line) || ordered.matches(line) || quote.matches(line)

    private fun blockMath(lines: List<String>, index: Int): MathMatch? {
        if (!mathOpener.containsMatchIn(lines[index])) return null
        return MathText.matchBlock(lines.drop(index).takeWhile(String::isNotBlank).joinToString("\n").trimStart())
    }

    private fun isTableStart(lines: List<String>, index: Int): Boolean {
        if (index + 1 >= lines.size || !lines[index].contains('|') || !lines[index + 1].contains('|')) {
            return false
        }
        val header = splitTableRow(lines[index])
        val delimiter = splitTableRow(lines[index + 1])
        return header.size == delimiter.size && delimiter.all { Regex("^:?-+:?$").matches(it) }
    }

    private fun splitTableRow(line: String): List<String> {
        val source = line.trim().removePrefix("|").removeSuffix("|")
        val cells = mutableListOf<String>()
        val cell = StringBuilder()
        var index = 0
        while (index < source.length) {
            if (source[index] == '\\' && source.getOrNull(index + 1) == '|') {
                cell.append('|')
                index += 2
            } else if (source[index] == '|') {
                cells += cell.toString().trim()
                cell.clear()
                index += 1
            } else {
                cell.append(source[index])
                index += 1
            }
        }
        cells += cell.toString().trim()
        return cells
    }

    private fun alignment(delimiter: String): RichTextAlignment = when {
        delimiter.startsWith(':') && delimiter.endsWith(':') -> RichTextAlignment.CENTER
        delimiter.endsWith(':') -> RichTextAlignment.RIGHT
        delimiter.startsWith(':') -> RichTextAlignment.LEFT
        else -> RichTextAlignment.NONE
    }
}

/**
 * The path of a chat link to a file the agent produced (an absolute path, a
 * file:// URL, `sandbox:/path`, or a path relative to the chat folder), or
 * null for a web link. A phone cannot open a file on the computer, so a tap
 * says where it is. Same rules as the desktop's shared/local-file-link.ts.
 */
internal object LocalFileLinks {
    private val neverFile = setOf(
        "http", "https", "mailto", "tel", "javascript", "vbscript", "data", "blob", "about", "chrome", "devtools",
    )
    private val scheme = Regex("^([A-Za-z][\\w+.-]*):")
    private val driveLetter = Regex("^[A-Za-z]:[\\\\/]")
    private val lineSuffix = Regex("(?::\\d+(?:-\\d+|:\\d+)?|#L\\d+(?:-L?\\d+)?)$")

    private val networkPath = Regex("^([\\\\/]{2}|/net(/|$))", RegexOption.IGNORE_CASE)
    private val absolute = Regex("^(/|[A-Za-z]:[\\\\/])")

    fun path(href: String): String? {
        val raw = href.trim()
        if (raw.isEmpty() || raw.startsWith("#")) return null
        var rest = raw
        val name = scheme.find(raw)?.groupValues?.get(1)?.lowercase()
        val isScheme = name != null && !driveLetter.containsMatchIn(raw)
        if (isScheme) {
            if (name in neverFile) return null
            rest = raw.substring(name!!.length + 1).let { if (it.startsWith("///")) it.substring(2) else it }
        }
        // Decode first, then validate: %2F and %5C hide a second slash or a backslash.
        val stripped = rest.replace(lineSuffix, "")
        var path = runCatching { java.net.URLDecoder.decode(stripped.replace("+", "%2B"), "UTF-8") }
            .getOrDefault(stripped)
        if (isScheme && Regex("^/[A-Za-z]:[\\\\/]").containsMatchIn(path)) path = path.substring(1)
        if (path.isEmpty() || networkPath.containsMatchIn(path)) return null
        val isAbsolute = absolute.containsMatchIn(path)
        if (isScheme && !isAbsolute) return null
        if (isAbsolute && path.split('/', '\\').contains("..")) return null
        return path
    }
}
