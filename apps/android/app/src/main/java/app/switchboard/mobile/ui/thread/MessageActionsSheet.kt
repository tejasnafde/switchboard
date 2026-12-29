package app.switchboard.mobile.ui.thread

import android.content.ClipData
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.ModalBottomSheet
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.material3.rememberModalBottomSheetState
import androidx.compose.runtime.Composable
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.ClipEntry
import androidx.compose.ui.platform.LocalClipboard
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import app.switchboard.mobile.ui.theme.Surface
import app.switchboard.mobile.ui.theme.TextDim
import app.switchboard.mobile.ui.theme.TextPrimary
import kotlinx.coroutines.launch

/** The message a long press opened; [messageId] is null while it has no stored id. */
data class MessageTarget(val messageId: String?, val text: String, val own: Boolean)

/**
 * The actions for a whole chat message: quote it, copy it, or fork from it.
 * A hold on its words or on one block has its own menu ([MessageHold]).
 */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
internal fun MessageActionsSheet(
    target: MessageTarget,
    onQuote: ((String) -> Unit)?,
    onFork: (() -> Unit)?,
    onDismiss: () -> Unit,
) {
    val clipboard = LocalClipboard.current
    val scope = rememberCoroutineScope()
    ModalBottomSheet(
        onDismissRequest = onDismiss,
        sheetState = rememberModalBottomSheetState(skipPartiallyExpanded = true),
        containerColor = Surface,
    ) {
        Text(
            text = target.text,
            color = TextDim,
            style = MaterialTheme.typography.bodySmall,
            maxLines = 2,
            overflow = TextOverflow.Ellipsis,
            modifier = Modifier.padding(horizontal = 24.dp, vertical = 4.dp),
        )
        if (target.text.isNotBlank()) {
            if (onQuote != null) {
                MessageAction("Quote in message") {
                    onDismiss()
                    onQuote(target.text)
                }
            }
            MessageAction("Copy") {
                scope.launch {
                    clipboard.setClipEntry(ClipEntry(ClipData.newPlainText("Message", target.text)))
                    onDismiss()
                }
            }
        }
        if (onFork != null) {
            MessageAction("Fork from here") {
                onDismiss()
                onFork()
            }
        }
    }
}

@Composable
private fun MessageAction(label: String, onClick: () -> Unit) {
    TextButton(
        onClick = onClick,
        modifier = Modifier.fillMaxWidth().heightIn(min = 48.dp).padding(horizontal = 12.dp),
    ) {
        Text(label, color = TextPrimary, modifier = Modifier.fillMaxWidth())
    }
}
