package app.switchboard.mobile.ui.thread

import android.content.ClipData
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.text.BasicTextField
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.Button
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.ModalBottomSheet
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.material3.rememberModalBottomSheetState
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.ClipEntry
import androidx.compose.ui.platform.LocalClipboard
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.input.TextFieldValue
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import app.switchboard.mobile.ui.theme.Surface
import app.switchboard.mobile.ui.theme.TextDim
import app.switchboard.mobile.ui.theme.TextPrimary
import kotlinx.coroutines.launch

/** The message a long press opened; [messageId] is null while it has no stored id. */
data class MessageTarget(val messageId: String?, val text: String, val own: Boolean)

/**
 * Long press on a chat message: quote it (or part of it), copy it, or fork from
 * it. A message is drawn as Markdown blocks, so Select text shows its plain
 * text in one read-only field, which reports what is selected.
 */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
internal fun MessageActionsSheet(
    target: MessageTarget,
    onQuote: ((String) -> Unit)?,
    onFork: (() -> Unit)?,
    onDismiss: () -> Unit,
) {
    var selecting by remember(target) { mutableStateOf(false) }
    var field by remember(target) { mutableStateOf(TextFieldValue(target.text)) }
    val clipboard = LocalClipboard.current
    val scope = rememberCoroutineScope()
    ModalBottomSheet(
        onDismissRequest = onDismiss,
        sheetState = rememberModalBottomSheetState(skipPartiallyExpanded = true),
        containerColor = Surface,
    ) {
        if (selecting) {
            val selected = target.text.substring(field.selection.min, field.selection.max)
            Row(
                modifier = Modifier.fillMaxWidth().padding(horizontal = 24.dp, vertical = 4.dp),
                horizontalArrangement = Arrangement.SpaceBetween,
                verticalAlignment = Alignment.CenterVertically,
            ) {
                Text("Select text", color = TextPrimary, style = MaterialTheme.typography.titleMedium)
                if (onQuote != null) {
                    Button(
                        onClick = {
                            onDismiss()
                            onQuote(selected)
                        },
                        enabled = selected.isNotBlank(),
                        modifier = Modifier.semantics { contentDescription = "Quote selection" },
                    ) { Text("Quote") }
                }
            }
            BasicTextField(
                value = field,
                onValueChange = { field = it },
                readOnly = true,
                textStyle = MaterialTheme.typography.bodyMedium.copy(color = TextPrimary),
                modifier = Modifier
                    .fillMaxWidth()
                    .heightIn(max = 480.dp)
                    .verticalScroll(rememberScrollState())
                    .padding(horizontal = 24.dp, vertical = 12.dp)
                    .semantics { contentDescription = "Message text" },
            )
        } else {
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
                MessageAction("Select text") { selecting = true }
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
