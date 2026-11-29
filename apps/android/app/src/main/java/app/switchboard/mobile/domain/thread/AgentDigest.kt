package app.switchboard.mobile.domain.thread

/**
 * Agent digest: a one-line status the agent reports mid-reply, wrapped in
 * `<agent_digest>...</agent_digest>`. Ported from `src/shared/agent-digest.ts`
 * - keep the two in sync. `extractDigest` drives the conversation-list
 * preview (see `BrowseModels.kt` / `BrowseRowPolicy`), `stripDigest` removes
 * the tag(s) from the text shown in the transcript itself (see
 * `ThreadScreen.kt`'s `TextRow`).
 *
 * The raw message text is stored unchanged - both functions only run at
 * render time.
 */
object AgentDigest {
    private const val OPEN_TAG = "<agent_digest>"
    private const val MAX_DIGEST_LENGTH = 120

    private val TAG_PATTERN = Regex("<agent_digest>([\\s\\S]*?)</agent_digest>")

    /**
     * Returns the LAST complete `<agent_digest>...</agent_digest>` in [text],
     * trimmed and capped at ~120 chars. `null` when no complete tag with
     * non-empty content is present (an in-progress, unclosed tag never
     * counts - its content is not final yet).
     */
    fun extractDigest(text: String): String? {
        if (text.isEmpty()) return null
        var last: String? = null
        for (match in TAG_PATTERN.findAll(text)) {
            val inner = match.groupValues[1].trim()
            if (inner.isNotEmpty()) last = inner
        }
        val found = last ?: return null
        return if (found.length > MAX_DIGEST_LENGTH) {
            found.substring(0, MAX_DIGEST_LENGTH - 1) + "…"
        } else {
            found
        }
    }

    /**
     * Longest suffix of [text] that is also a non-empty prefix of
     * [OPEN_TAG], e.g. "hello <agent_di" -> "<agent_di" (length 9). Used to
     * hide a tag while it is still streaming in, character by character.
     */
    private fun trailingPartialOpenTagLength(text: String): Int {
        val maxLen = minOf(text.length, OPEN_TAG.length - 1)
        for (len in maxLen downTo 1) {
            if (text.endsWith(OPEN_TAG.substring(0, len))) return len
        }
        return 0
    }

    /**
     * Removes every complete `<agent_digest>...</agent_digest>` tag from
     * [text]. The caller must say whether [text] is still streaming in:
     *
     * - `streaming = false` (a finished message): only complete tag pairs
     *   are removed. A message that merely QUOTES the literal
     *   `<agent_digest>` string with no close tag - this file's own
     *   [OPEN_TAG] constant, for instance - is left alone. Nothing more can
     *   arrive for a finished message, so there is no "still typing a tag"
     *   case to guard against, and guarding against it anyway was the bug:
     *   it silently ate every character after an unmatched
     *   `<agent_digest>` in ordinary finished text.
     * - `streaming = true`: in addition to complete pairs, a trailing
     *   PARTIAL tag is hidden so it never flashes on screen mid-stream - an
     *   unclosed `<agent_digest>...` (with or without a partial
     *   `</agent_dig` close in progress), or a bare prefix of the open tag
     *   itself such as `<agent_di`. Known tradeoff, streaming only: a
     *   message whose text SO FAR happens to end in a lone `<` (or another
     *   short prefix of the open tag) that is genuinely part of the
     *   message, not a digest tag, is trimmed too until more text arrives.
     *   That is the standard cost of streaming-safe tag hiding, and does
     *   not apply once the message is marked done.
     *
     * Does not special-case tags inside fenced code blocks - a
     * still-streaming code fence that quotes `<agent_digest>` verbatim is
     * trimmed the same as anywhere else in the text.
     */
    fun stripDigest(text: String, streaming: Boolean): String {
        if (text.isEmpty()) return text
        val withoutComplete = TAG_PATTERN.replace(text, "")
        if (!streaming) return withoutComplete
        val openIdx = withoutComplete.indexOf(OPEN_TAG)
        if (openIdx != -1) {
            // An open tag with no matching close anywhere after it - the
            // rest of the text (body plus any partial close tag) is still
            // streaming in.
            return withoutComplete.substring(0, openIdx)
        }
        val partialLen = trailingPartialOpenTagLength(withoutComplete)
        return if (partialLen > 0) {
            withoutComplete.substring(0, withoutComplete.length - partialLen)
        } else {
            withoutComplete
        }
    }

    /**
     * True when a finished message shows nothing once its digest tags are
     * stripped: only `<agent_digest>` tags and whitespace. Codex commentary
     * messages between tool calls often hold only a digest.
     */
    fun isDigestOnly(text: String): Boolean = text.isNotEmpty() && stripDigest(text, streaming = false).isBlank()
}
