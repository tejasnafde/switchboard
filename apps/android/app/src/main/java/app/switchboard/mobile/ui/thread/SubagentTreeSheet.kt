package app.switchboard.mobile.ui.thread

import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.ModalBottomSheet
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableLongStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import app.switchboard.mobile.data.thread.ThreadSubagentState
import app.switchboard.mobile.domain.thread.HubChatRef
import app.switchboard.mobile.domain.thread.SubagentTreeRow
import app.switchboard.mobile.domain.thread.SubagentTrees
import app.switchboard.mobile.domain.thread.formatSubagentRunningTime
import app.switchboard.mobile.domain.thread.runningSubagentCount
import app.switchboard.mobile.domain.thread.subagentKindWord
import app.switchboard.mobile.domain.thread.subagentRunningMs
import app.switchboard.mobile.domain.thread.subagentStatusWord
import app.switchboard.mobile.ui.theme.Surface
import app.switchboard.mobile.ui.theme.SwitchboardDimensions
import app.switchboard.mobile.ui.theme.TextDim
import app.switchboard.mobile.ui.theme.TextPrimary
import kotlinx.coroutines.delay

/**
 * The Subagents row (capability `subagent_tree_v1`): "Subagents · 3 · 1 running".
 * A tap opens a read-only sheet of the chat's tree: hub children, started
 * chats and Claude subagents, indented by depth, with Open on a node that
 * names another chat. No Stop: the phone only reads the tree.
 */
@Composable
internal fun SubagentTreeRow(
    subagents: ThreadSubagentState,
    viewedIds: Set<String>,
    onRefresh: () -> Unit,
    onOpen: (HubChatRef) -> Unit,
) {
    val tree = subagents.tree
    if (!subagents.available || tree == null || tree.nodes.isEmpty()) return
    var open by rememberSaveable(tree.chatId) { mutableStateOf(false) }
    val rows = SubagentTrees.rows(tree.nodes)
    val running = runningSubagentCount(tree.nodes)
    Row(
        modifier = Modifier
            .fillMaxWidth()
            .background(Surface)
            .heightIn(min = SwitchboardDimensions.minimumTouchTarget)
            .clickable {
                open = true
                onRefresh()
            }
            .padding(horizontal = 16.dp)
            .testTag(ThreadTestTags.SUBAGENT_CHIP),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Text(
            text = "Subagents · ${rows.size}" + if (running > 0) " · $running running" else "",
            color = TextPrimary,
            style = MaterialTheme.typography.labelLarge,
        )
    }
    if (open) {
        SubagentTreeSheet(
            rows = rows,
            running = running > 0,
            readError = subagents.readError,
            viewedIds = viewedIds,
            onOpen = { chat ->
                open = false
                onOpen(chat)
            },
            onDismiss = { open = false },
        )
    }
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
private fun SubagentTreeSheet(
    rows: List<SubagentTreeRow>,
    running: Boolean,
    readError: String?,
    viewedIds: Set<String>,
    onOpen: (HubChatRef) -> Unit,
    onDismiss: () -> Unit,
) {
    var now by remember { mutableLongStateOf(System.currentTimeMillis()) }
    // Running times tick each second while any node runs.
    LaunchedEffect(running) {
        while (running) {
            now = System.currentTimeMillis()
            delay(1000)
        }
    }
    ModalBottomSheet(onDismissRequest = onDismiss, modifier = Modifier.testTag(ThreadTestTags.SUBAGENT_SHEET)) {
        Text(
            "Subagents",
            style = MaterialTheme.typography.titleMedium,
            modifier = Modifier
                .padding(start = 24.dp, end = 24.dp, bottom = 12.dp)
                .semantics { heading() },
        )
        readError?.let {
            Text(
                text = "Could not read the subagents: $it",
                color = MaterialTheme.colorScheme.error,
                style = MaterialTheme.typography.labelSmall,
                modifier = Modifier.padding(horizontal = 24.dp),
            )
        }
        Column(
            modifier = Modifier
                .fillMaxWidth()
                .verticalScroll(rememberScrollState())
                .padding(bottom = 24.dp),
        ) {
            rows.forEach { row ->
                SubagentNodeRow(row, now, viewedIds, onOpen)
            }
        }
    }
}

@Composable
private fun SubagentNodeRow(row: SubagentTreeRow, now: Long, viewedIds: Set<String>, onOpen: (HubChatRef) -> Unit) {
    val node = row.node
    val chat = node.chat
    Row(
        modifier = Modifier
            .fillMaxWidth()
            .heightIn(min = SwitchboardDimensions.minimumTouchTarget)
            .padding(start = 24.dp + (row.depth.coerceAtMost(6) * 16).dp, end = 16.dp)
            .testTag(ThreadTestTags.subagentNode(node.id)),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        Column(modifier = Modifier.weight(1f).semantics(mergeDescendants = true) {}) {
            Text(
                text = node.title.ifEmpty { subagentKindWord(node.kind) },
                color = TextPrimary,
                style = MaterialTheme.typography.bodyMedium,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
            )
            val time = subagentRunningMs(node, now)?.let(::formatSubagentRunningTime)
            Text(
                text = listOfNotNull(
                    subagentStatusWord(node.status),
                    subagentKindWord(node.kind),
                    node.label.takeIf { it.isNotEmpty() },
                    time,
                ).joinToString(" · "),
                color = TextDim,
                style = MaterialTheme.typography.labelSmall,
                maxLines = 2,
                overflow = TextOverflow.Ellipsis,
            )
        }
        if (chat != null && SubagentTrees.opens(node, viewedIds)) {
            TextButton(onClick = { onOpen(chat.toHubChatRef()) }) { Text("Open") }
        }
    }
}
