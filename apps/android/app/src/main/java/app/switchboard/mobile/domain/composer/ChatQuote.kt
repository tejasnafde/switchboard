package app.switchboard.mobile.domain.composer

/** What a quote of a chat message sends, and the message it came from. */
data class SentQuote(
    val content: String,
    val sourceConversationId: String? = null,
    val sourceMessageId: String? = null,
)

/** Port of `src/shared/chat-quote.ts`; both run tests/fixtures/chat-quote-cases.json. */
object ChatQuote {
    /** Markdown quote lines, the first naming who wrote it: `> from Claude: "..."`. */
    fun content(agent: String, selection: String): String {
        val lines = selection.trim().split('\n')
        return (listOf("> from ${agent.ifEmpty { "agent" }}: \"${lines.first()}\"") + lines.drop(1).map { "> $it" })
            .joinToString("\n", postfix = "\n")
    }

    /** The chip's label: who wrote it and the first 40 characters of its first line. */
    fun label(agent: String, selection: String): String {
        val preview = selection.trim().substringBefore('\n').take(LABEL_CHARS)
        return "$agent: \"$preview${if (preview.length == LABEL_CHARS) "…" else ""}\""
    }

    private const val LABEL_CHARS = 40
}
