package app.switchboard.mobile.ui.thread

import androidx.compose.runtime.Composable
import app.switchboard.mobile.ui.components.InlineStatus
import app.switchboard.mobile.ui.components.StatusTone

/**
 * A chat that moved or is moving to another machine, with "Open chat" when the
 * phone can reach the copy. Only a chat in flight ([readOnly]) says it cannot take messages.
 */
@Composable
fun ThreadMoveBanner(text: String, readOnly: Boolean, onOpen: (() -> Unit)?) {
    InlineStatus(
        message = text,
        detail = if (readOnly) "This chat is read-only here." else null,
        tone = StatusTone.INFO,
        actionLabel = onOpen?.let { "Open chat" },
        onAction = onOpen,
    )
}
