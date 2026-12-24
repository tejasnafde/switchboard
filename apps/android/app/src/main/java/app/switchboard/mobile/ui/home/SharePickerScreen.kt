package app.switchboard.mobile.ui.home

import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.Add
import androidx.compose.material.icons.filled.Close
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.mutableStateMapOf
import androidx.compose.runtime.remember
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.liveRegion
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import app.switchboard.mobile.platform.share.SharedContent
import app.switchboard.mobile.ui.browse.BrowseSearchField
import app.switchboard.mobile.ui.components.InlineStatus
import app.switchboard.mobile.ui.components.InlineStatusProgress
import app.switchboard.mobile.ui.components.SwitchboardScaffold
import app.switchboard.mobile.ui.connections.ConnectionRowPresentation
import app.switchboard.mobile.ui.connections.ConnectionsPresentation
import app.switchboard.mobile.ui.theme.TextDim
import app.switchboard.mobile.ui.theme.TextWarning

/** Picks the chat that gets what another app shared: New chat first, then Recents. */
@Composable
internal fun SharePickerScreen(
    shared: SharedContent,
    recents: HomeRecentsPage,
    machines: ConnectionsPresentation,
    query: String,
    onQuery: (String) -> Unit,
    /** Why the last pick did not open a chat. */
    notice: String?,
    onNewChat: (ConnectionRowPresentation) -> Unit,
    onRecent: (HomeRecentRow) -> Unit,
    onShowMore: () -> Unit,
    onAddMachine: () -> Unit,
    onRetryMachines: () -> Unit,
    onCancel: () -> Unit,
) {
    val childrenOpen = remember { mutableStateMapOf<String, Boolean>() }
    SwitchboardScaffold(
        title = "Add to a chat",
        navigationIcon = {
            IconButton(onClick = onCancel, modifier = Modifier.size(48.dp)) {
                Icon(Icons.Default.Close, contentDescription = "Cancel")
            }
        },
    ) { padding ->
        LazyColumn(
            modifier = Modifier.fillMaxSize().padding(padding),
            contentPadding = PaddingValues(start = 20.dp, end = 20.dp, bottom = 24.dp),
        ) {
            if (shared.loading) {
                item { InlineStatus("Reading the shared items", progress = InlineStatusProgress.Indeterminate) }
                return@LazyColumn
            }
            item { SharedSummary(shared, notice) }
            if (shared.isEmpty) return@LazyColumn
            if (machines !is ConnectionsPresentation.Content) {
                item { MachinesStatus(machines, onAddMachine, onRetryMachines) }
                return@LazyColumn
            }
            items(machines.rows, key = { "new:${it.id}" }) { machine ->
                NewChatRow(machine, named = machines.rows.size > 1, onClick = { onNewChat(machine) })
                HorizontalDivider(color = MaterialTheme.colorScheme.outlineVariant.copy(alpha = 0.55f))
            }
            if (recents.items.isEmpty() && recents.snoozed.isEmpty() && query.isEmpty()) return@LazyColumn
            item { HomeSectionHeader("RECENTS") }
            item { BrowseSearchField(value = query, onValueChange = onQuery, label = "Search chats", inset = 0.dp) }
            recentRows(recents, childrenOpen, onRecent, onSnooze = null, onShowMore = onShowMore)
            if (recents.items.isEmpty()) {
                val line = if (query.isBlank()) "Your chats are snoozed. Search to find one." else "No chats match"
                item { Text(line, color = TextDim, modifier = Modifier.padding(vertical = 14.dp)) }
            }
        }
    }
}

@Composable
private fun SharedSummary(shared: SharedContent, notice: String?) {
    Column(modifier = Modifier.padding(bottom = 8.dp)) {
        shared.text?.let {
            Text(it.trim(), style = MaterialTheme.typography.bodyMedium, maxLines = 2, overflow = TextOverflow.Ellipsis)
        }
        if (shared.items.isNotEmpty()) {
            Text(
                text = shared.items.joinToString { it.name },
                color = TextDim,
                style = MaterialTheme.typography.bodySmall,
                maxLines = 2,
                overflow = TextOverflow.Ellipsis,
            )
        }
        (shared.refused + listOfNotNull(notice)).forEach { line ->
            Text(
                text = line,
                color = TextWarning,
                style = MaterialTheme.typography.bodySmall,
                modifier = Modifier
                    .padding(top = 4.dp)
                    .semantics { liveRegion = LiveRegionMode.Polite },
            )
        }
    }
}

@Composable
private fun NewChatRow(machine: ConnectionRowPresentation, named: Boolean, onClick: () -> Unit) {
    val detail = listOfNotNull(machine.label.takeIf { named || !machine.live }, machine.statusLabel.takeUnless { machine.live })
    Row(
        modifier = Modifier
            .fillMaxWidth()
            .heightIn(min = 56.dp)
            .clickable(role = Role.Button, onClick = onClick)
            .padding(vertical = 8.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Icon(Icons.Default.Add, contentDescription = null, modifier = Modifier.padding(end = 12.dp).size(20.dp))
        Column {
            Text("New chat", style = MaterialTheme.typography.titleMedium)
            if (detail.isNotEmpty()) {
                Text(
                    text = detail.joinToString(" · "),
                    color = TextDim,
                    style = MaterialTheme.typography.bodySmall,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
            }
        }
    }
}
