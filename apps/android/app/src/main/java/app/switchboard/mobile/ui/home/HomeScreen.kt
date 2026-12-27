package app.switchboard.mobile.ui.home

import androidx.compose.animation.core.animate
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.combinedClickable
import androidx.compose.foundation.gestures.Orientation
import androidx.compose.foundation.gestures.draggable
import androidx.compose.foundation.gestures.rememberDraggableState
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.offset
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.statusBarsPadding
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.LazyListScope
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.AccountCircle
import androidx.compose.material.icons.filled.Add
import androidx.compose.material.icons.filled.Close
import androidx.compose.material.icons.filled.KeyboardArrowDown
import androidx.compose.material.icons.automirrored.filled.KeyboardArrowRight
import androidx.compose.material.icons.filled.Settings
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.ModalBottomSheet
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableFloatStateOf
import androidx.compose.runtime.mutableStateMapOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.alpha
import androidx.compose.ui.draw.clip
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.liveRegion
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.stateDescription
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.IntOffset
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import app.switchboard.mobile.domain.remote.AnchorMatchKind
import app.switchboard.mobile.domain.remote.BridgeOrigin
import app.switchboard.mobile.domain.remote.ChatMove
import app.switchboard.mobile.domain.remote.ChatSnooze
import app.switchboard.mobile.domain.remote.FolderLinkSuggestion
import app.switchboard.mobile.domain.remote.AnchoredProjectMember
import app.switchboard.mobile.domain.remote.HiddenProjectReason
import app.switchboard.mobile.domain.remote.ProjectAnchor
import app.switchboard.mobile.platform.google.GoogleAccountPresentation
import app.switchboard.mobile.ui.components.InlineStatus
import app.switchboard.mobile.ui.components.InlineStatusProgress
import app.switchboard.mobile.ui.components.SectionLabel
import app.switchboard.mobile.ui.components.StatusTone
import app.switchboard.mobile.ui.components.relativeTime
import app.switchboard.mobile.ui.components.rememberNow
import app.switchboard.mobile.ui.components.UnreadBadge
import app.switchboard.mobile.domain.connection.ConnectionSecurity
import app.switchboard.mobile.ui.connections.CertificateChangedSheet
import app.switchboard.mobile.ui.connections.ConnectionRow
import app.switchboard.mobile.ui.connections.ConnectionRowPresentation
import app.switchboard.mobile.ui.connections.ConnectionsPresentation
import app.switchboard.mobile.ui.connections.GoogleAccountAvatarPolicy
import app.switchboard.mobile.ui.connections.RefusedHint
import app.switchboard.mobile.ui.connections.RemoveMachineDialog
import app.switchboard.mobile.ui.demo.TryDemoButton
import app.switchboard.mobile.ui.theme.Accent
import app.switchboard.mobile.ui.theme.StatusError
import app.switchboard.mobile.ui.theme.StatusWarning
import app.switchboard.mobile.ui.theme.TextWarning
import app.switchboard.mobile.ui.theme.GeistMono
import app.switchboard.mobile.ui.theme.TextDim
import kotlin.math.roundToInt
import kotlinx.coroutines.launch

@Composable
fun HomeScreen(
    recents: HomeRecentsPage,
    machines: ConnectionsPresentation,
    googleAccount: GoogleAccountPresentation,
    onRecent: (HomeRecentRow) -> Unit,
    onMachine: (String) -> Unit,
    onShowMore: () -> Unit,
    onManageMachines: () -> Unit,
    onAddMachine: () -> Unit,
    onGoogleAccount: () -> Unit,
    onSettings: () -> Unit,
    onRetryMachines: () -> Unit,
    onRescan: (String) -> Unit,
    onUseIap: () -> Unit,
    onRemoveMachine: (String) -> Unit,
    modifier: Modifier = Modifier,
    onTryDemo: (() -> Unit)? = null,
    snoozeSheet: HomeSnoozeSheet? = null,
    /** Opens the Snooze sheet of a row; null when no machine can snooze. */
    onSnooze: ((HomeRecentRow) -> Unit)? = null,
    onPickSnooze: (HomeSnoozeItem) -> Unit = {},
    onCloseSnooze: () -> Unit = {},
    onWake: (HomeRecentRow) -> Unit = {},
    /** A Wake that did not happen. */
    snoozeNotice: String? = null,
    /** Settle from the row's sheet. */
    onSettle: (HomeRecentRow) -> Unit = {},
    /** "Settled <title>" while its Undo is offered. */
    settleNotice: String? = null,
    onUndoSettle: () -> Unit = {},
    /** Project-anchored view across machines (populated only when `project_anchor_v1` is advertised). */
    anchoredProjects: HomeAnchoredProjects = HomeAnchoredProjects(),
    onLinkSuggestion: (FolderLinkSuggestion) -> Unit = {},
    onDismissSuggestion: (FolderLinkSuggestion) -> Unit = {},
    onKeepSeparate: (AnchoredProjectMember) -> Unit = {},
    onUnlinkMember: (AnchoredProjectMember) -> Unit = {},
    onRestoreGrouping: (AnchoredProjectMember) -> Unit = {},
    hiddenMachineIds: Set<String> = emptySet(),
    onHideProject: (String) -> Unit = {},
    onShowProject: (String) -> Unit = {},
    onHideMachine: (String) -> Unit = {},
    onShowMachine: (String) -> Unit = {},
    onShowAllHidden: () -> Unit = {},
    /** The whole Projects (or Machines) section is open; folded, Home shows only Recents. */
    projectsExpanded: Boolean = true,
    onToggleProjects: () -> Unit = {},
) {
    var certificateRow by remember { mutableStateOf<ConnectionRowPresentation?>(null) }
    // A parent is folded, unless one of its children waits for the user; a tap wins after that.
    val childrenOpen = remember { mutableStateMapOf<String, Boolean>() }
    val anchoredOpen = remember { mutableStateMapOf<String, Boolean>() }
    var hiddenOpen by rememberSaveable { mutableStateOf(false) }
    var machinesExpanded by rememberSaveable { mutableStateOf(false) }
    var projectOptionsRow by remember { mutableStateOf<HomeAnchoredProjectRow?>(null) }
    var removeRow by remember { mutableStateOf<ConnectionRowPresentation?>(null) }
    var shelfOpen by rememberSaveable { mutableStateOf(false) }
    Column(modifier = modifier.fillMaxSize()) {
        HomeTopBar(
            googleAccount = googleAccount,
            onGoogleAccount = onGoogleAccount,
            onAddMachine = onAddMachine,
            onSettings = onSettings,
        )
        LazyColumn(
            modifier = Modifier.fillMaxSize(),
            contentPadding = PaddingValues(start = 20.dp, end = 20.dp, bottom = 120.dp),
        ) {
            item { HomeSectionHeader("RECENTS") }
            snoozeNotice?.let { notice ->
                item {
                    Text(
                        text = notice,
                        color = TextWarning,
                        style = MaterialTheme.typography.bodySmall,
                        modifier = Modifier
                            .padding(vertical = 8.dp)
                            .semantics { liveRegion = LiveRegionMode.Polite },
                    )
                }
            }
            settleNotice?.let { notice ->
                item(key = "settle-notice") {
                    SettleNotice(text = notice, onUndo = onUndoSettle)
                }
            }
            if (recents.items.isEmpty() && recents.snoozed.isEmpty()) {
                item {
                    Text(
                        text = "No recent chats yet",
                        style = MaterialTheme.typography.titleMedium,
                        modifier = Modifier.padding(top = 14.dp),
                    )
                    Text(
                        text = "Open a machine and choose a project to start or resume a chat.",
                        color = TextDim,
                        style = MaterialTheme.typography.bodyMedium,
                        modifier = Modifier.padding(top = 5.dp, bottom = 12.dp),
                    )
                }
            } else {
                recentRows(recents, childrenOpen, onRecent, onSnooze, onShowMore)
                if (recents.snoozed.isNotEmpty()) {
                    item(key = "snoozed-shelf") {
                        SnoozedShelf(
                            count = recents.snoozed.size,
                            open = shelfOpen,
                            onToggle = { shelfOpen = !shelfOpen },
                        )
                    }
                    if (shelfOpen) {
                        items(recents.snoozed, key = { "snoozed:${it.connectionId}:${it.threadId}" }) { row ->
                            SnoozedRow(row = row, onClick = { onRecent(row) }, onWake = { onWake(row) })
                            HorizontalDivider(color = MaterialTheme.colorScheme.outlineVariant.copy(alpha = 0.55f))
                        }
                    }
                }
            }

            val anchorReplacesMachines = !anchoredProjects.isEmpty
            val projectsCount = HomeProjectsFold.count(anchorReplacesMachines, anchoredProjects, machines)
            if (anchorReplacesMachines) {
                item(key = "anchored-projects-header") {
                    HomeSectionHeader(
                        label = "PROJECTS",
                        fold = HomeSectionFold(projectsExpanded, projectsCount, onToggleProjects),
                    )
                }
            }
            if (anchorReplacesMachines && projectsExpanded) {
                items(anchoredProjects.projects, key = { "anchor:${it.group.anchorKey}" }) { projectRow ->
                    val expanded = anchoredOpen[projectRow.group.anchorKey] == true
                    val group = projectRow.group
                    val badge = ProjectAnchor.projectMachineBadge(group)
                    Column(modifier = Modifier.fillMaxWidth()) {
                        Row(
                            modifier = Modifier
                                .fillMaxWidth()
                                .heightIn(min = 48.dp)
                                .combinedClickable(
                                    role = Role.Button,
                                    onLongClickLabel = "Project options",
                                    onClick = { anchoredOpen[group.anchorKey] = !expanded },
                                    onLongClick = { projectOptionsRow = projectRow },
                                )
                                .padding(vertical = 8.dp),
                            verticalAlignment = Alignment.CenterVertically,
                        ) {
                            Icon(
                                imageVector = if (expanded) Icons.Default.KeyboardArrowDown else Icons.AutoMirrored.Filled.KeyboardArrowRight,
                                contentDescription = null,
                                tint = TextDim,
                                modifier = Modifier.size(18.dp),
                            )
                            Spacer(Modifier.width(8.dp))
                            Column(modifier = Modifier.weight(1f)) {
                                Text(
                                    text = group.displayName,
                                    style = MaterialTheme.typography.titleSmall,
                                    maxLines = 1,
                                    overflow = TextOverflow.Ellipsis,
                                )
                                if (badge != null) {
                                    Text(
                                        text = badge.compactLabel,
                                        color = TextDim,
                                        style = MaterialTheme.typography.bodySmall,
                                        maxLines = 1,
                                        overflow = TextOverflow.Ellipsis,
                                    )
                                }
                            }
                            Text(
                                text = projectRow.chats.size.toString(),
                                color = TextDim,
                                fontFamily = GeistMono,
                                fontSize = 12.sp,
                            )
                        }
                        if (expanded) {
                            for (chat in projectRow.chats) {
                                val machineBadge = ProjectAnchor.chatRowMachineBadge(group, chat.recent.connectionLabel)
                                Row(
                                    modifier = Modifier
                                        .fillMaxWidth()
                                        .heightIn(min = 44.dp)
                                        .alpha(if (chat.connected) 1f else 0.6f)
                                        .clickable { onRecent(chat.recent) }
                                        .padding(start = 26.dp, top = 6.dp, bottom = 6.dp),
                                    verticalAlignment = Alignment.CenterVertically,
                                ) {
                                    Text(
                                        text = chat.recent.title,
                                        style = MaterialTheme.typography.bodyMedium,
                                        maxLines = 1,
                                        overflow = TextOverflow.Ellipsis,
                                        modifier = Modifier.weight(1f),
                                    )
                                    if (machineBadge != null) {
                                        Spacer(Modifier.width(8.dp))
                                        Text(
                                            text = machineBadge,
                                            color = TextDim,
                                            style = MaterialTheme.typography.bodySmall,
                                            maxLines = 1,
                                            overflow = TextOverflow.Ellipsis,
                                        )
                                    }
                                }
                            }
                        }
                        HorizontalDivider(color = MaterialTheme.colorScheme.outlineVariant.copy(alpha = 0.55f))
                    }
                }
                anchoredProjects.suggestionBanner?.let { banner ->
                    item(key = "anchored-suggestion-banner") {
                        Row(
                            modifier = Modifier
                                .fillMaxWidth()
                                .heightIn(min = 40.dp)
                                .padding(top = 6.dp),
                            verticalAlignment = Alignment.CenterVertically,
                        ) {
                            Text(
                                text = banner.label,
                                color = TextDim,
                                style = MaterialTheme.typography.bodySmall,
                                maxLines = 1,
                                overflow = TextOverflow.Ellipsis,
                                modifier = Modifier.weight(1f),
                            )
                            TextButton(onClick = { onLinkSuggestion(banner.primary) }) {
                                Text("Link", fontSize = 12.sp, color = Accent)
                            }
                            IconButton(
                                onClick = { onDismissSuggestion(banner.primary) },
                                modifier = Modifier
                                    .size(32.dp)
                                    .semantics { contentDescription = "Dismiss link suggestion" },
                            ) {
                                Icon(
                                    imageVector = Icons.Default.Close,
                                    contentDescription = null,
                                    tint = TextDim,
                                    modifier = Modifier.size(15.dp),
                                )
                            }
                        }
                    }
                }
                anchoredProjects.hiddenSummary?.let { summary ->
                    item(key = "anchored-hidden-summary") {
                        Column(
                            modifier = Modifier
                                .fillMaxWidth()
                                .padding(top = 2.dp),
                        ) {
                            Row(
                                modifier = Modifier
                                    .fillMaxWidth()
                                    .heightIn(min = 36.dp),
                                verticalAlignment = Alignment.CenterVertically,
                            ) {
                                Text(
                                    text = summary,
                                    color = TextDim,
                                    style = MaterialTheme.typography.bodySmall,
                                    modifier = Modifier
                                        .weight(1f)
                                        .clickable { hiddenOpen = !hiddenOpen }
                                        .padding(vertical = 8.dp),
                                )
                                TextButton(
                                    onClick = {
                                        onShowAllHidden()
                                        hiddenOpen = false
                                    },
                                ) {
                                    Text("Show all", fontSize = 12.sp, color = Accent)
                                }
                            }
                            if (hiddenOpen) {
                                for (machine in anchoredProjects.hiddenMachines) {
                                    Row(
                                        modifier = Modifier
                                            .fillMaxWidth()
                                            .heightIn(min = 36.dp),
                                        verticalAlignment = Alignment.CenterVertically,
                                    ) {
                                        Text(
                                            text = "${machine.label} (machine)",
                                            style = MaterialTheme.typography.bodySmall,
                                            color = TextDim,
                                            maxLines = 1,
                                            overflow = TextOverflow.Ellipsis,
                                            modifier = Modifier.weight(1f),
                                        )
                                        TextButton(onClick = { onShowMachine(machine.connectionId) }) {
                                            Text("Show", fontSize = 12.sp, color = Accent)
                                        }
                                    }
                                }
                                for (entry in anchoredProjects.hiddenGroups) {
                                    if (entry.reason != HiddenProjectReason.PROJECT) continue
                                    Row(
                                        modifier = Modifier
                                            .fillMaxWidth()
                                            .heightIn(min = 36.dp),
                                        verticalAlignment = Alignment.CenterVertically,
                                    ) {
                                        Text(
                                            text = entry.group.displayName,
                                            style = MaterialTheme.typography.bodySmall,
                                            color = TextDim,
                                            maxLines = 1,
                                            overflow = TextOverflow.Ellipsis,
                                            modifier = Modifier.weight(1f),
                                        )
                                        TextButton(onClick = { onShowProject(entry.group.anchorKey) }) {
                                            Text("Show", fontSize = 12.sp, color = Accent)
                                        }
                                    }
                                }
                            }
                        }
                    }
                }
                item(key = "anchored-quiet-machines") {
                    val machineCount = anchoredProjects.quietMachines.entries.size
                    val footerLabel = anchoredProjects.quietMachines.summaryLine
                        ?: "$machineCount ${if (machineCount == 1) "machine" else "machines"}"
                    Row(
                        modifier = Modifier
                            .fillMaxWidth()
                            .heightIn(min = 40.dp)
                            .padding(top = 4.dp),
                        verticalAlignment = Alignment.CenterVertically,
                    ) {
                        Text(
                            text = footerLabel,
                            color = TextDim,
                            style = MaterialTheme.typography.bodySmall,
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis,
                            modifier = Modifier
                                .weight(1f)
                                .clickable { machinesExpanded = !machinesExpanded }
                                .padding(vertical = 8.dp),
                        )
                        TextButton(onClick = { machinesExpanded = !machinesExpanded }) {
                            Text(
                                text = if (machinesExpanded) "Hide" else "Machines",
                                fontSize = 12.sp,
                                color = Accent,
                            )
                        }
                    }
                }
            }

            if (!anchorReplacesMachines) {
                item(key = "machines-header") {
                    HomeSectionHeader(
                        label = "MACHINES",
                        action = "Manage",
                        onAction = onManageMachines,
                        fold = HomeSectionFold(projectsExpanded, projectsCount, onToggleProjects),
                    )
                }
            } else if (projectsExpanded && machinesExpanded) {
                item(key = "machines-header") {
                    HomeSectionHeader(
                        label = "MACHINES",
                        action = "Manage",
                        onAction = onManageMachines,
                    )
                }
            }
            if (projectsExpanded && (!anchorReplacesMachines || machinesExpanded)) {
                when (machines) {
                    ConnectionsPresentation.Loading,
                    ConnectionsPresentation.Empty,
                    is ConnectionsPresentation.Failure,
                    -> item {
                        MachinesStatus(machines, onAddMachine, onRetryMachines)
                        if (machines == ConnectionsPresentation.Empty) {
                            onTryDemo?.let { TryDemoButton(onClick = it, modifier = Modifier.padding(top = 12.dp)) }
                        }
                    }

                    is ConnectionsPresentation.Content -> {
                        items(machines.rows.take(HOME_MACHINE_LIMIT), key = { it.id }) { row ->
                            Row(
                                modifier = Modifier.fillMaxWidth(),
                                verticalAlignment = Alignment.CenterVertically,
                            ) {
                                Box(modifier = Modifier.weight(1f)) {
                                    ConnectionRow(
                                        row = row,
                                        onOpen = {
                                            if (row.security == ConnectionSecurity.CERTIFICATE_CHANGED) {
                                                certificateRow = row
                                            } else {
                                                onMachine(row.id)
                                            }
                                        },
                                    )
                                }
                                if (anchoredProjects.enabled) {
                                    val isHidden = row.id in hiddenMachineIds
                                    TextButton(
                                        onClick = {
                                            if (isHidden) onShowMachine(row.id) else onHideMachine(row.id)
                                        },
                                    ) {
                                        Text(
                                            text = if (isHidden) "Show" else "Hide",
                                            fontSize = 11.sp,
                                            color = if (isHidden) Accent else TextDim,
                                        )
                                    }
                                }
                            }
                            if (row.security == ConnectionSecurity.REFUSED) {
                                RefusedHint(onScan = { onRescan(row.id) }, onUseIap = onUseIap)
                            }
                            HorizontalDivider(color = MaterialTheme.colorScheme.outlineVariant.copy(alpha = 0.55f))
                        }
                        machines.recoveryMessage?.let { message ->
                            item {
                                InlineStatus(
                                    message = "Some machines need attention",
                                    detail = message,
                                    tone = StatusTone.WARNING,
                                    modifier = Modifier
                                        .fillMaxWidth()
                                        .padding(top = 12.dp),
                                )
                            }
                        }
                    }
                }
            } else if (machines is ConnectionsPresentation.Content) {
                val securityRows = machines.rows.filter {
                    it.security == ConnectionSecurity.REFUSED || it.security == ConnectionSecurity.CERTIFICATE_CHANGED
                }
                if (securityRows.isNotEmpty()) {
                    items(securityRows, key = { "security:${it.id}" }) { row ->
                        ConnectionRow(
                            row = row,
                            onOpen = {
                                if (row.security == ConnectionSecurity.CERTIFICATE_CHANGED) {
                                    certificateRow = row
                                } else {
                                    onMachine(row.id)
                                }
                            },
                        )
                        if (row.security == ConnectionSecurity.REFUSED) {
                            RefusedHint(onScan = { onRescan(row.id) }, onUseIap = onUseIap)
                        }
                        HorizontalDivider(color = MaterialTheme.colorScheme.outlineVariant.copy(alpha = 0.55f))
                    }
                }
            }
        }
    }

    certificateRow?.let { row ->
        CertificateChangedSheet(
            row = row,
            onScan = {
                certificateRow = null
                onRescan(row.id)
            },
            onRemove = {
                certificateRow = null
                removeRow = row
            },
            onDismiss = { certificateRow = null },
        )
    }

    snoozeSheet?.let { sheet ->
        SnoozeSheet(
            sheet = sheet,
            onPick = onPickSnooze,
            onSettle = if (sheet.row.canSettle) ({ onSettle(sheet.row) }) else null,
            onDismiss = onCloseSnooze,
        )
    }

    projectOptionsRow?.let { projectRow ->
        ProjectOptionsSheet(
            projectRow = projectRow,
            onHideProject = {
                projectOptionsRow = null
                onHideProject(projectRow.group.anchorKey)
            },
            onKeepSeparate = { member ->
                projectOptionsRow = null
                onKeepSeparate(member)
            },
            onRestoreGrouping = { member ->
                projectOptionsRow = null
                onRestoreGrouping(member)
            },
            onUnlinkMember = { member ->
                projectOptionsRow = null
                onUnlinkMember(member)
            },
            onDismiss = { projectOptionsRow = null },
        )
    }

    removeRow?.let { row ->
        RemoveMachineDialog(
            row = row,
            onRemove = {
                removeRow = null
                onRemoveMachine(row.id)
            },
            onDismiss = { removeRow = null },
        )
    }
}

/** The Recents rows with their children, and Show more. */
internal fun LazyListScope.recentRows(
    recents: HomeRecentsPage,
    childrenOpen: MutableMap<String, Boolean>,
    onRecent: (HomeRecentRow) -> Unit,
    onSnooze: ((HomeRecentRow) -> Unit)?,
    onShowMore: () -> Unit,
) {
    items(recents.items, key = { "${it.connectionId}:${it.threadId}" }) { row ->
        val key = "${row.connectionId}:${row.threadId}"
        val open = childrenOpen[key] ?: row.childNeedsYou
        RecentRow(
            row = row,
            expanded = open,
            onToggleChildren = { childrenOpen[key] = !open }.takeIf { row.children.isNotEmpty() },
            onClick = { onRecent(row) },
            onSnooze = onSnooze?.takeIf { row.canSnooze || row.canSettle }?.let { sheet -> { sheet(row) } },
        )
        HorizontalDivider(color = MaterialTheme.colorScheme.outlineVariant.copy(alpha = 0.55f))
        if (open) {
            for (child in row.children) {
                HomeChildRow(row = child, onClick = { onRecent(child) })
                HorizontalDivider(color = MaterialTheme.colorScheme.outlineVariant.copy(alpha = 0.55f))
            }
        }
    }
    if (recents.hasMore) {
        item {
            TextButton(
                onClick = onShowMore,
                modifier = Modifier
                    .fillMaxWidth()
                    .heightIn(min = 48.dp),
            ) {
                Text("Show more")
            }
        }
    }
}

/** Why there are no machines to list: loading, none paired, or a failed read. */
@Composable
internal fun MachinesStatus(machines: ConnectionsPresentation, onAddMachine: () -> Unit, onRetryMachines: () -> Unit) {
    when (machines) {
        ConnectionsPresentation.Loading -> InlineStatus(
            message = "Loading machines",
            progress = InlineStatusProgress.Indeterminate,
        )
        ConnectionsPresentation.Empty -> InlineStatus(
            message = "Nothing paired yet",
            detail = "Add a machine to reach its projects and chats.",
            actionLabel = "Add",
            onAction = onAddMachine,
        )
        is ConnectionsPresentation.Failure -> InlineStatus(
            message = "Could not load machines",
            detail = machines.message,
            tone = StatusTone.ERROR,
            actionLabel = "Retry",
            onAction = onRetryMachines,
        )
        is ConnectionsPresentation.Content -> Unit
    }
}

@Composable
private fun HomeTopBar(
    googleAccount: GoogleAccountPresentation,
    onGoogleAccount: () -> Unit,
    onAddMachine: () -> Unit,
    onSettings: () -> Unit,
) {
    Row(
        modifier = Modifier
            .fillMaxWidth()
            .statusBarsPadding()
            .heightIn(min = 56.dp)
            .padding(horizontal = 16.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        IconButton(
            onClick = onGoogleAccount,
            modifier = Modifier
                .size(48.dp)
                .semantics {
                    contentDescription = "Google account"
                    stateDescription = when (googleAccount) {
                        GoogleAccountPresentation.SignedOut -> "Signed out"
                        is GoogleAccountPresentation.SignedIn -> "Signed in"
                        GoogleAccountPresentation.Blocked -> "Blocked"
                    }
                },
        ) {
            GoogleAccountAvatarPolicy.monogramOrNull(googleAccount)?.let { monogram ->
                Text(
                    text = monogram,
                    fontFamily = GeistMono,
                    fontWeight = FontWeight.Medium,
                )
            } ?: Icon(Icons.Filled.AccountCircle, contentDescription = null)
        }
        Spacer(Modifier.width(8.dp))
        Text(
            text = "Switchboard",
            style = MaterialTheme.typography.titleLarge,
            modifier = Modifier
                .weight(1f)
                .semantics { heading() },
        )
        IconButton(
            onClick = onSettings,
            modifier = Modifier
                .size(48.dp)
                .semantics { contentDescription = "Settings" },
        ) {
            Icon(Icons.Default.Settings, contentDescription = null)
        }
        IconButton(
            onClick = onAddMachine,
            modifier = Modifier
                .size(48.dp)
                .semantics { contentDescription = "Add machine" },
        ) {
            Icon(Icons.Default.Add, contentDescription = null)
        }
    }
}

/** A header that folds its section: a chevron, and the count while folded. */
internal class HomeSectionFold(val expanded: Boolean, val count: Int?, val onToggle: () -> Unit)

@Composable
internal fun HomeSectionHeader(
    label: String,
    action: String? = null,
    onAction: () -> Unit = {},
    fold: HomeSectionFold? = null,
) {
    Row(
        modifier = Modifier
            .fillMaxWidth()
            .padding(top = 24.dp, bottom = 8.dp),
        horizontalArrangement = Arrangement.SpaceBetween,
        verticalAlignment = Alignment.CenterVertically,
    ) {
        if (fold == null) {
            SectionLabel(label)
        } else {
            Row(
                modifier = Modifier
                    .weight(1f)
                    .heightIn(min = 44.dp)
                    .clip(RoundedCornerShape(8.dp))
                    .clickable(
                        role = Role.Button,
                        onClickLabel = HomeProjectsFold.clickLabel(label, fold.expanded),
                        onClick = fold.onToggle,
                    )
                    .semantics { stateDescription = HomeProjectsFold.stateDescription(fold.expanded) },
                verticalAlignment = Alignment.CenterVertically,
            ) {
                Icon(
                    imageVector = if (fold.expanded) Icons.Default.KeyboardArrowDown else Icons.AutoMirrored.Filled.KeyboardArrowRight,
                    contentDescription = null,
                    tint = TextDim,
                    modifier = Modifier.size(16.dp),
                )
                Spacer(Modifier.width(4.dp))
                SectionLabel(HomeProjectsFold.label(label, fold.expanded, fold.count))
            }
        }
        action?.let {
            TextButton(onClick = onAction, modifier = Modifier.heightIn(min = 44.dp)) {
                Text(it)
            }
        }
    }
}

/** A row of Recents. With [onSnooze], a long press or a leftward swipe opens its Snooze sheet; the row springs back. */
@Composable
private fun RecentRow(
    row: HomeRecentRow,
    onClick: () -> Unit,
    onSnooze: (() -> Unit)?,
    expanded: Boolean = false,
    /** Folds the chat's children in and out; null when it has none. */
    onToggleChildren: (() -> Unit)? = null,
) {
    val density = LocalDensity.current
    val scope = rememberCoroutineScope()
    val currentOnSnooze by rememberUpdatedState(onSnooze)
    var dragX by remember { mutableFloatStateOf(0f) }
    val dragState = rememberDraggableState { delta -> dragX = (dragX + delta).coerceAtMost(0f) }
    val press = if (onSnooze == null) {
        Modifier.clickable(role = Role.Button, onClick = onClick)
    } else {
        Modifier
            .draggable(
                state = dragState,
                orientation = Orientation.Horizontal,
                onDragStopped = { velocity ->
                    val commitPx = with(density) { SWIPE_COMMIT.toPx() }
                    val flingPx = with(density) { SWIPE_FLING.toPx() }
                    if (dragX <= -commitPx || velocity <= -flingPx) currentOnSnooze?.invoke()
                    scope.launch { animate(dragX, 0f) { value, _ -> dragX = value } }
                },
            )
            .combinedClickable(
                role = Role.Button,
                onLongClickLabel = when {
                    row.canSnooze && row.canSettle -> "Snooze or settle"
                    row.canSettle -> "Settle"
                    else -> "Snooze"
                },
                onClick = onClick,
                onLongClick = onSnooze,
            )
    }
    Row(
        modifier = Modifier
            .offset { IntOffset(dragX.roundToInt(), 0) }
            .fillMaxWidth()
            .heightIn(min = 68.dp)
            .clip(RoundedCornerShape(8.dp))
            .then(press)
            .padding(vertical = 10.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Column(modifier = Modifier.weight(1f)) {
            Text(
                text = row.title,
                style = MaterialTheme.typography.titleMedium,
                fontWeight = if (row.woke || row.status?.needsYou == true || row.unread > 0) {
                    FontWeight.Medium
                } else {
                    null
                },
                maxLines = 2,
                overflow = TextOverflow.Ellipsis,
            )
            Text(
                text = row.childSummary
                    ?: ChatMove.DIVERGED_LABEL.takeIf { row.movedDiverged }
                    ?: row.statusLine
                    ?: ("${row.projectName} · ${row.connectionLabel}" +
                        (row.bridgeOrigin?.let { " · ${BridgeOrigin.label(it)}" } ?: "") +
                        (row.bridgeOrigin?.checks?.let { " · ${BridgeOrigin.checksLabel(it)}" } ?: "")),
                color = TextDim,
                style = MaterialTheme.typography.bodySmall,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
                modifier = Modifier.padding(top = 3.dp),
            )
        }
        if (onToggleChildren != null) {
            IconButton(
                onClick = onToggleChildren,
                modifier = Modifier
                    .size(40.dp)
                    .semantics { stateDescription = if (expanded) "Expanded" else "Collapsed" },
            ) {
                Icon(
                    imageVector = if (expanded) {
                        Icons.Default.KeyboardArrowDown
                    } else {
                        Icons.AutoMirrored.Filled.KeyboardArrowRight
                    },
                    contentDescription = "Children of ${row.title}",
                    tint = TextDim,
                    modifier = Modifier.size(18.dp),
                )
            }
        }
        HomeRecentTrailing(row)
    }
}

/** One open child under its parent: indented, one line, its own state. A tap opens the child chat. */
@Composable
private fun HomeChildRow(row: HomeRecentRow, onClick: () -> Unit) {
    Row(
        modifier = Modifier
            .fillMaxWidth()
            .heightIn(min = 48.dp)
            .clip(RoundedCornerShape(8.dp))
            .clickable(role = Role.Button, onClick = onClick)
            .padding(start = 22.dp, top = 8.dp, bottom = 8.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Text(
            text = row.title,
            style = MaterialTheme.typography.bodyMedium,
            maxLines = 1,
            overflow = TextOverflow.Ellipsis,
            modifier = Modifier.weight(1f),
        )
        HomeRecentTrailing(row)
    }
}

@Composable
private fun HomeRecentTrailing(row: HomeRecentRow) {
    val status = row.status
    Column(
        horizontalAlignment = Alignment.End,
        modifier = Modifier.padding(start = 12.dp),
    ) {
        if (status != null) {
            HomeStatusMark(status)
        } else if (row.woke) {
            Text(
                text = "Woke",
                color = Accent,
                fontFamily = GeistMono,
                fontSize = 11.sp,
            )
        }
        Row(
            verticalAlignment = Alignment.CenterVertically,
            modifier = Modifier.padding(top = if (status != null || row.woke) 4.dp else 0.dp),
        ) {
            if (row.unread > 0) {
                UnreadBadge(
                    row.unread,
                    modifier = Modifier.padding(end = 6.dp),
                    size = 20.dp,
                    description = if (row.unread == 1) "1 unread" else "${row.unread} unread",
                )
            }
            Text(
                text = relativeTime(row.startedAt, rememberNow()),
                color = TextDim,
                fontFamily = GeistMono,
                fontSize = 11.sp,
            )
        }
    }
}

/** The state dot, a spinner while a turn runs, and the state word. */
@Composable
private fun HomeStatusMark(status: HomeRecentStatus) {
    val color = when (status) {
        HomeRecentStatus.Approval, HomeRecentStatus.Input, HomeRecentStatus.Plan -> StatusWarning
        HomeRecentStatus.Working -> Accent
        HomeRecentStatus.Failed -> StatusError
    }
    Row(verticalAlignment = Alignment.CenterVertically) {
        if (status == HomeRecentStatus.Working) {
            CircularProgressIndicator(
                modifier = Modifier.size(10.dp),
                color = color,
                strokeWidth = 1.5.dp,
            )
        } else {
            Box(
                modifier = Modifier
                    .size(7.dp)
                    .clip(CircleShape)
                    .background(color),
            )
        }
        Text(
            text = status.label,
            color = color,
            fontFamily = GeistMono,
            fontSize = 11.sp,
            modifier = Modifier.padding(start = 6.dp),
        )
    }
}

/** A settle's notice with Undo, above the Recents rows. */
@Composable
private fun SettleNotice(text: String, onUndo: () -> Unit) {
    Row(
        modifier = Modifier
            .fillMaxWidth()
            .padding(vertical = 4.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Text(
            text = text,
            style = MaterialTheme.typography.bodySmall,
            maxLines = 2,
            overflow = TextOverflow.Ellipsis,
            modifier = Modifier
                .weight(1f)
                .semantics { liveRegion = LiveRegionMode.Polite },
        )
        TextButton(onClick = onUndo, modifier = Modifier.heightIn(min = 48.dp)) {
            Text("Undo")
        }
    }
}

@Composable
private fun SnoozedShelf(count: Int, open: Boolean, onToggle: () -> Unit) {
    Row(
        modifier = Modifier
            .fillMaxWidth()
            .heightIn(min = 48.dp)
            .clip(RoundedCornerShape(8.dp))
            .clickable(role = Role.Button, onClick = onToggle)
            .semantics { stateDescription = if (open) "Expanded" else "Collapsed" },
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Icon(
            imageVector = if (open) Icons.Default.KeyboardArrowDown else Icons.AutoMirrored.Filled.KeyboardArrowRight,
            contentDescription = null,
            tint = TextDim,
            modifier = Modifier.size(18.dp),
        )
        Text(
            text = "Snoozed $count",
            color = TextDim,
            style = MaterialTheme.typography.bodyMedium,
            modifier = Modifier.padding(start = 6.dp),
        )
    }
}

/** A snoozed chat: a tap opens it, Wake ends the snooze. */
@Composable
private fun SnoozedRow(row: HomeRecentRow, onClick: () -> Unit, onWake: () -> Unit) {
    val now = System.currentTimeMillis()
    Row(
        modifier = Modifier
            .fillMaxWidth()
            .heightIn(min = 60.dp)
            .clip(RoundedCornerShape(8.dp))
            .clickable(role = Role.Button, onClick = onClick)
            .padding(vertical = 8.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Column(modifier = Modifier.weight(1f)) {
            Text(
                text = row.title,
                style = MaterialTheme.typography.titleMedium,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
            )
            Text(
                text = "${row.projectName} · ${row.connectionLabel}",
                color = TextDim,
                style = MaterialTheme.typography.bodySmall,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
                modifier = Modifier.padding(top = 3.dp),
            )
        }
        Text(
            text = ChatSnooze.wakeLabel(row.snooze.snoozedUntil, row.snooze.snoozePr, now),
            color = TextDim,
            fontFamily = GeistMono,
            fontSize = 11.sp,
            modifier = Modifier.padding(start = 12.dp),
        )
        TextButton(
            onClick = onWake,
            modifier = Modifier
                .heightIn(min = 48.dp)
                .semantics { contentDescription = "Wake ${row.title}" },
        ) {
            Text("Wake")
        }
    }
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
private fun SnoozeSheet(
    sheet: HomeSnoozeSheet,
    onPick: (HomeSnoozeItem) -> Unit,
    onSettle: (() -> Unit)?,
    onDismiss: () -> Unit,
) {
    ModalBottomSheet(onDismissRequest = onDismiss) {
        Text(
            text = "Snooze",
            style = MaterialTheme.typography.titleMedium,
            modifier = Modifier
                .padding(horizontal = 24.dp)
                .semantics { heading() },
        )
        Text(
            text = sheet.row.title,
            color = TextDim,
            style = MaterialTheme.typography.bodySmall,
            maxLines = 1,
            overflow = TextOverflow.Ellipsis,
            modifier = Modifier.padding(start = 24.dp, end = 24.dp, top = 2.dp, bottom = 8.dp),
        )
        sheet.items.forEach { item ->
            Row(
                modifier = Modifier
                    .fillMaxWidth()
                    .heightIn(min = 52.dp)
                    .clickable(enabled = !sheet.busy, role = Role.Button) { onPick(item) }
                    .padding(horizontal = 24.dp),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                Text(
                    text = item.label,
                    style = MaterialTheme.typography.bodyLarge,
                    modifier = Modifier.weight(1f),
                )
                if (item.detail.isNotEmpty()) {
                    Text(text = item.detail, color = TextDim, fontFamily = GeistMono, fontSize = 12.sp)
                }
            }
        }
        onSettle?.let { settle ->
            HorizontalDivider(
                color = MaterialTheme.colorScheme.outlineVariant.copy(alpha = 0.55f),
                modifier = Modifier.padding(horizontal = 24.dp, vertical = 4.dp),
            )
            Row(
                modifier = Modifier
                    .fillMaxWidth()
                    .heightIn(min = 52.dp)
                    .clickable(enabled = !sheet.busy, role = Role.Button, onClick = settle)
                    .padding(horizontal = 24.dp),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                Text(text = "Settle", style = MaterialTheme.typography.bodyLarge)
            }
        }
        sheet.notice?.let { notice ->
            Text(
                text = notice,
                color = TextWarning,
                style = MaterialTheme.typography.bodySmall,
                modifier = Modifier
                    .padding(horizontal = 24.dp, vertical = 8.dp)
                    .semantics { liveRegion = LiveRegionMode.Polite },
            )
        }
        Spacer(Modifier.height(16.dp))
    }
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
private fun ProjectOptionsSheet(
    projectRow: HomeAnchoredProjectRow,
    onHideProject: () -> Unit,
    onKeepSeparate: (AnchoredProjectMember) -> Unit,
    onRestoreGrouping: (AnchoredProjectMember) -> Unit,
    onUnlinkMember: (AnchoredProjectMember) -> Unit,
    onDismiss: () -> Unit,
) {
    val group = projectRow.group
    val primary = group.members.firstOrNull()
    ModalBottomSheet(onDismissRequest = onDismiss) {
        Text(
            text = group.displayName,
            style = MaterialTheme.typography.titleMedium,
            modifier = Modifier
                .padding(horizontal = 24.dp, vertical = 4.dp)
                .semantics { heading() },
        )
        Row(
            modifier = Modifier
                .fillMaxWidth()
                .heightIn(min = 52.dp)
                .clickable(role = Role.Button, onClick = onHideProject)
                .padding(horizontal = 24.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            Text(text = "Hide on this device", style = MaterialTheme.typography.bodyLarge)
        }
        if (group.members.size > 1 && (group.matchKind == AnchorMatchKind.GIT || group.matchKind == AnchorMatchKind.FILE)) {
            for (member in group.members) {
                Row(
                    modifier = Modifier
                        .fillMaxWidth()
                        .heightIn(min = 52.dp)
                        .clickable(role = Role.Button) { onKeepSeparate(member) }
                        .padding(horizontal = 24.dp),
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    Text(text = "Keep ${member.machineLabel} separate", style = MaterialTheme.typography.bodyLarge)
                }
            }
        }
        if (primary != null && primary.keptSeparate) {
            Row(
                modifier = Modifier
                    .fillMaxWidth()
                    .heightIn(min = 52.dp)
                    .clickable(role = Role.Button) { onRestoreGrouping(primary) }
                    .padding(horizontal = 24.dp),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                Text(text = "Restore auto-grouping", style = MaterialTheme.typography.bodyLarge)
            }
        }
        if (group.matchKind == AnchorMatchKind.MANUAL) {
            for (member in group.members) {
                Row(
                    modifier = Modifier
                        .fillMaxWidth()
                        .heightIn(min = 52.dp)
                        .clickable(role = Role.Button) { onUnlinkMember(member) }
                        .padding(horizontal = 24.dp),
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    Text(text = "Unlink ${member.machineLabel}", style = MaterialTheme.typography.bodyLarge)
                }
            }
        }
        Spacer(Modifier.height(16.dp))
    }
}

private const val HOME_MACHINE_LIMIT = 3

/** How far a leftward swipe must go, or how fast, to open the Snooze sheet. */
private val SWIPE_COMMIT = 72.dp
private val SWIPE_FLING = 500.dp
