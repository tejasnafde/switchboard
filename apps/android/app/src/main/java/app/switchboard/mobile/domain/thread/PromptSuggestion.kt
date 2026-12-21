package app.switchboard.mobile.domain.thread

import java.util.Locale

/**
 * The agent's guess at the next message, sent as `prompt.suggestion` after a
 * turn. Port of src/shared/prompt-suggestion.ts. The phone shows it as a chip
 * above the composer only when the backend advertises this capability.
 */
const val PROMPT_SUGGESTION_CAPABILITY = "prompt_suggestion_v1"

object PromptSuggestions {
    /** Longest suggestion shown; anything longer is not a prompt guess. */
    const val MAX_CHARS = 500

    /** The text to show, trimmed, or null when there is nothing usable. */
    fun clean(text: String?): String? {
        val trimmed = text?.trim() ?: return null
        if (trimmed.isEmpty() || trimmed.length > MAX_CHARS) return null
        return trimmed
    }

    fun contentDescription(text: String): String = "Suggested prompt: $text"
}

/**
 * A turn's token counts next to its cost, as `turnTokensLabel` in
 * src/shared/format.ts: "12.3k in · 1.2k out".
 */
object TurnTokens {
    fun label(inputTokens: Long?, outputTokens: Long?): String? {
        if (inputTokens == null || outputTokens == null) return null
        return "${format(inputTokens)} in · ${format(outputTokens)} out"
    }

    /** What a screen reader says for [label]. */
    fun spokenLabel(inputTokens: Long?, outputTokens: Long?): String? {
        if (inputTokens == null || outputTokens == null) return null
        return "${format(inputTokens)} input tokens, ${format(outputTokens)} output tokens"
    }

    /** Under 1,000 as is, then k or M with one decimal (`formatTokens`). */
    fun format(tokens: Long): String = when {
        tokens >= 1_000_000 -> String.format(Locale.US, "%.1fM", tokens / 1_000_000.0)
        tokens >= 1_000 -> String.format(Locale.US, "%.1fk", tokens / 1_000.0)
        else -> tokens.toString()
    }
}
