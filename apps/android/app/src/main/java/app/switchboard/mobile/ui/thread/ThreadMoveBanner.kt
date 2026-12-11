package app.switchboard.mobile.ui.thread

import androidx.compose.runtime.Composable
import app.switchboard.mobile.ui.components.InlineStatus
import app.switchboard.mobile.ui.components.StatusTone

/** A chat that moved or is moving to another machine: read-only, with "Open chat" when the phone can reach the copy. */
@Composable
fun ThreadMoveBanner(text: String, onOpen: (() -> Unit)?) {
    InlineStatus(
        message = text,
        detail = "This chat is read-only here.",
        tone = StatusTone.INFO,
        actionLabel = onOpen?.let { "Open chat" },
        onAction = onOpen,
    )
}
