package app.switchboard.mobile.domain.thread

import app.switchboard.mobile.protocol.JsonObject
import app.switchboard.mobile.protocol.JsonValue
import app.switchboard.mobile.protocol.longOrNull
import app.switchboard.mobile.protocol.stringOrNull

/**
 * Auto-resume after a usage limit: what a chat's Limited row shows. Port of
 * `LimitState`, `limitStateText` and `limitStateDetail` in
 * src/shared/limit-resume.ts, checked against tests/fixtures/limit-resume-cases.json.
 */
const val LIMIT_AUTO_RESUME_CAPABILITY = "limit_auto_resume_v1"

private const val LIMIT_RESUME_MAX_STREAK = 3

sealed interface LimitState {
    data object None : LimitState
    data class Armed(val resetAt: Long) : LimitState
    data object Disarmed : LimitState
    data object GaveUp : LimitState
    data object NoReset : LimitState
}

/**
 * The line under a chat's last usage limit row (`LimitOutlook` in
 * src/shared/limit-resume.ts): will the chat resume by itself, why not, or
 * when it did. Read on `limit_outlook_v1`.
 */
const val LIMIT_OUTLOOK_CAPABILITY = "limit_outlook_v1"

sealed interface LimitOutlook {
    data class Resumes(val at: Long) : LimitOutlook
    data object Off : LimitOutlook
    data class Refused(val reason: String) : LimitOutlook
    data class Resumed(val at: Long) : LimitOutlook
}

/** `provider:limit-resume-resume-now` answer. */
sealed interface LimitResumeNowResult {
    data object Ok : LimitResumeNowResult
    data class Refused(val message: String) : LimitResumeNowResult
}

object LimitResume {
    /** `provider:limit-resume-get` answer. A kind this build does not know shows no row. */
    fun decode(value: JsonValue?): LimitState {
        val raw = value as? JsonObject ?: return LimitState.None
        return when (raw.stringOrNull("kind")) {
            "armed" -> raw.longOrNull("resetAt")?.let(LimitState::Armed) ?: LimitState.NoReset
            "disarmed" -> LimitState.Disarmed
            "gave_up" -> LimitState.GaveUp
            "no_reset" -> LimitState.NoReset
            else -> LimitState.None
        }
    }

    /** The row's title. [formatTime] turns epoch ms into "15:40". */
    fun text(state: LimitState, formatTime: (Long) -> String): String? = when (state) {
        LimitState.None -> null
        is LimitState.Armed -> "Usage limit. Resumes ${formatTime(state.resetAt)}."
        LimitState.Disarmed -> "Usage limit. Auto-resume off."
        LimitState.GaveUp -> "Usage limit. Gave up after $LIMIT_RESUME_MAX_STREAK tries."
        LimitState.NoReset -> "Usage limit. No reset time, resume by hand."
    }

    /** The line under the title: what happens next. */
    fun detail(state: LimitState): String? = when (state) {
        LimitState.None -> null
        is LimitState.Armed -> "This chat carries on by itself then. A message you send now runs at once."
        LimitState.Disarmed, LimitState.GaveUp -> "Send a message after the reset to continue."
        LimitState.NoReset -> "Send a message to try again. It fails while the limit lasts."
    }

    /** `provider:limit-resume-outlook` answer. Null, or a kind this build does not know, shows no line. */
    fun decodeOutlook(value: JsonValue?): LimitOutlook? {
        val raw = value as? JsonObject ?: return null
        return when (raw.stringOrNull("kind")) {
            "resumes" -> raw.longOrNull("at")?.let(LimitOutlook::Resumes)
            "off" -> LimitOutlook.Off
            "refused" -> LimitOutlook.Refused(raw.stringOrNull("reason") ?: "")
            "resumed" -> raw.longOrNull("at")?.let(LimitOutlook::Resumed)
            else -> null
        }
    }

    private val refusalText = mapOf(
        "stop" to "the chat was stopped",
        "parent_stop" to "its parent chat was stopped",
        "interrupt_child" to "its parent chat stopped it",
        "settle" to "the child chat was settled",
        "archive" to "the chat was archived",
        "cancel" to "you cancelled it",
        "new_brief" to "the chat got a new brief",
        "moved" to "the chat moved to another account",
        "model_changed" to "the chat moved to another provider",
        "ran" to "a newer message ran before the reset",
        "no_reset" to "the account was still limited at the reset",
        "no_reset_time" to "no reset time was found in the limit message",
        "reset_passed" to "the reset time had already passed",
        "gave_up" to "it hit the limit again $LIMIT_RESUME_MAX_STREAK times after resuming",
    )

    /** The line's text. [formatTime] turns epoch ms into "6:52 AM". */
    fun outlookText(outlook: LimitOutlook, formatTime: (Long) -> String): String = when (outlook) {
        is LimitOutlook.Resumes -> "Resumes by itself at ${formatTime(outlook.at)}."
        LimitOutlook.Off -> "Will not resume by itself: Resume after a limit resets is off."
        is LimitOutlook.Refused ->
            refusalText[outlook.reason]?.let { "Will not resume by itself: $it." } ?: "Will not resume by itself."
        is LimitOutlook.Resumed -> "Resumed at ${formatTime(outlook.at)}."
    }
}

/** What a chat list knows of a chat's usage limit: its last state, and whether the chat was opened since. */
data class LimitMark(val state: LimitState, val seen: Boolean)

/** Port of `limitListing` in src/shared/limit-resume.ts. */
enum class LimitListing { Waiting, NeedsYou, Quiet, Normal }

object LimitListings {
    /** The mark after a `limit-resume.changed`; null once the chat is not limited. */
    fun next(prev: LimitMark?, state: LimitState, viewing: Boolean = false): LimitMark? =
        if (state == LimitState.None) null else LimitMark(state, viewing || prev?.seen == true)

    fun listing(mark: LimitMark?): LimitListing = when (mark?.state) {
        null, LimitState.None -> LimitListing.Normal
        is LimitState.Armed -> LimitListing.Waiting
        else -> if (mark.seen) LimitListing.Quiet else LimitListing.NeedsYou
    }

    /** "resumes 6:52" for a waiting chat. */
    fun hint(mark: LimitMark?, formatTime: (Long) -> String): String? =
        (mark?.state as? LimitState.Armed)?.let { "resumes ${formatTime(it.resetAt)}" }
}
