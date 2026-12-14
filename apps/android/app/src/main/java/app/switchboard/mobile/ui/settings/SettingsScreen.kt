package app.switchboard.mobile.ui.settings

import android.util.Log
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.statusBarsPadding
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.ArrowBack
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.ListItem
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Switch
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import kotlinx.coroutines.launch
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.unit.dp
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.selection.selectableGroup
import androidx.compose.foundation.selection.toggleable
import androidx.compose.material3.FilterChip
import androidx.compose.ui.platform.LocalUriHandler
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.role
import app.switchboard.mobile.domain.remote.TriageIssue
import app.switchboard.mobile.domain.thread.TurnDelivery
import app.switchboard.mobile.ui.components.SectionLabel
import app.switchboard.mobile.ui.demo.PhoneDemoCopy
import app.switchboard.mobile.ui.theme.TextDim
import app.switchboard.mobile.ui.theme.TextError
import app.switchboard.mobile.ui.theme.Violet

@Composable
fun SettingsScreen(
    presentation: SettingsPresentation,
    onBack: () -> Unit,
    onGoogleAccount: () -> Unit,
    onManageMachines: () -> Unit,
    modifier: Modifier = Modifier,
    onUsage: () -> Unit = {},
    followUpDefault: TurnDelivery = TurnDelivery.Steer,
    onFollowUpDefault: (TurnDelivery) -> Unit = {},
    phoneLiveRun: Boolean = false,
    onPhoneLiveRun: (Boolean) -> Unit = {},
    shareUsageCounts: Boolean = true,
    onShareUsageCounts: (Boolean) -> Unit = {},
    /** Set while the demo runs: Settings is the second way out of it. */
    onLeaveDemo: (() -> Unit)? = null,
    /** Answers null when the share sheet opened, else the line to show. */
    onShareLog: (suspend () -> String?)? = null,
    /** Machines that advertise `triage_issue_v1`; empty hides the entry. */
    triageTargets: List<TriageIssue.Target> = emptyList(),
    /** Prepares triage and opens the new chat; answers null on success, else the line to show. */
    onTriage: suspend (TriageIssue.Target) -> String? = { null },
) {
    val uriHandler = LocalUriHandler.current
    val shareScope = rememberCoroutineScope()
    var shareError by remember { mutableStateOf<String?>(null) }
    var triageBusy by remember { mutableStateOf<String?>(null) }
    var triageError by remember { mutableStateOf<Pair<String, String>?>(null) }
    Column(modifier = modifier.fillMaxSize()) {
        Row(
            modifier = Modifier
                .fillMaxWidth()
                .statusBarsPadding()
                .heightIn(min = 56.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            IconButton(onClick = onBack, modifier = Modifier.size(48.dp)) {
                Icon(Icons.AutoMirrored.Filled.ArrowBack, contentDescription = "Back")
            }
            Text(
                text = "Settings",
                style = MaterialTheme.typography.headlineLarge,
                modifier = Modifier.semantics { heading() },
            )
        }
        LazyColumn(
            modifier = Modifier.fillMaxSize(),
            contentPadding = androidx.compose.foundation.layout.PaddingValues(
                start = 20.dp,
                end = 20.dp,
                bottom = 120.dp,
            ),
        ) {
            item { SectionLabel("ACCOUNT", Modifier.padding(top = 24.dp, bottom = 8.dp)) }
            item {
                SettingsNavigationRow(
                    title = "Google account",
                    detail = presentation.accountDetail,
                    onClick = onGoogleAccount,
                )
            }
            item { HorizontalDivider() }

            item { SectionLabel("CONNECTIONS", Modifier.padding(top = 24.dp, bottom = 8.dp)) }
            item {
                SettingsNavigationRow(
                    title = "Machines",
                    detail = presentation.machinesDetail,
                    onClick = onManageMachines,
                )
            }
            item { HorizontalDivider() }

            item { SectionLabel("USAGE", Modifier.padding(top = 24.dp, bottom = 8.dp)) }
            item {
                SettingsNavigationRow(
                    title = "Usage limits",
                    detail = SettingsCopy.USAGE,
                    onClick = onUsage,
                    modifier = Modifier.testTag(SettingsTestTags.USAGE),
                )
            }
            item { HorizontalDivider() }

            item { SectionLabel("CHAT", Modifier.padding(top = 24.dp, bottom = 8.dp)) }
            item { FollowUpDefaultRow(followUpDefault, onFollowUpDefault) }
            item { HorizontalDivider() }

            item { SectionLabel("LABS", Modifier.padding(top = 24.dp, bottom = 8.dp)) }
            item {
                ListItem(
                    headlineContent = { Text("Run live pages") },
                    supportingContent = { Text(SettingsCopy.LIVE_PAGES, color = TextDim, maxLines = 2) },
                    trailingContent = { Switch(checked = phoneLiveRun, onCheckedChange = null) },
                    modifier = Modifier
                        .toggleable(value = phoneLiveRun, role = Role.Switch, onValueChange = onPhoneLiveRun)
                        .testTag(SettingsTestTags.PHONE_LIVE_RUN),
                )
            }
            triageTargets.forEach { target ->
                item(key = "triage-${target.connectionId}") {
                    val busy = triageBusy == target.connectionId
                    val error = triageError?.takeIf { it.first == target.connectionId }?.second
                    ListItem(
                        headlineContent = {
                            Text(if (triageTargets.size > 1) "Triage an issue on ${target.connectionLabel}" else "Triage an issue")
                        },
                        supportingContent = {
                            Text(
                                when {
                                    error != null -> error
                                    busy -> "Preparing on ${target.connectionLabel}…"
                                    else -> SettingsCopy.TRIAGE
                                },
                                color = if (error != null) TextError else TextDim,
                                maxLines = 3,
                            )
                        },
                        trailingContent = {
                            if (busy) {
                                CircularProgressIndicator(modifier = Modifier.size(20.dp), strokeWidth = 2.dp)
                            } else {
                                Text("Start", color = MaterialTheme.colorScheme.primary)
                            }
                        },
                        modifier = Modifier
                            .clickable(enabled = triageBusy == null, role = Role.Button) {
                                triageBusy = target.connectionId
                                triageError = null
                                shareScope.launch {
                                    try {
                                        onTriage(target)?.let { triageError = target.connectionId to it }
                                    } finally {
                                        triageBusy = null
                                    }
                                }
                            }
                            .testTag(SettingsTestTags.triage(target.connectionId)),
                    )
                }
            }
            item { HorizontalDivider() }

            item { SectionLabel("APP", Modifier.padding(top = 24.dp, bottom = 8.dp)) }
            item {
                ListItem(
                    headlineContent = { Text("Switchboard") },
                    supportingContent = { Text(presentation.versionDetail, color = TextDim) },
                    modifier = Modifier.testTag(SettingsTestTags.BUILD_STAMP),
                )
            }
            onShareLog?.let { share ->
                item {
                    ListItem(
                        headlineContent = { Text("App log") },
                        supportingContent = {
                            Text(
                                shareError ?: SettingsCopy.APP_LOG,
                                color = if (shareError != null) TextError else TextDim,
                                maxLines = 3,
                            )
                        },
                        trailingContent = { Text("Share", color = MaterialTheme.colorScheme.primary) },
                        modifier = Modifier
                            .clickable(role = Role.Button) {
                                shareError = null
                                shareScope.launch { shareError = share() }
                            }
                            .testTag(SettingsTestTags.SHARE_LOG),
                    )
                }
            }
            item {
                ListItem(
                    headlineContent = { Text("Share anonymous usage counts") },
                    supportingContent = { Text(SettingsCopy.SHARE_USAGE, color = TextDim, maxLines = 3) },
                    trailingContent = { Switch(checked = shareUsageCounts, onCheckedChange = null) },
                    modifier = Modifier
                        .toggleable(value = shareUsageCounts, role = Role.Switch, onValueChange = onShareUsageCounts)
                        .testTag(SettingsTestTags.SHARE_USAGE),
                )
            }
            item {
                ListItem(
                    headlineContent = { Text("Privacy policy") },
                    supportingContent = { Text("tn07.dev/privacy", color = TextDim) },
                    trailingContent = { Text("Open", color = MaterialTheme.colorScheme.primary) },
                    modifier = Modifier
                        .clickable(role = Role.Button) {
                            // No browser installed throws; the row then does nothing rather than crash Settings.
                            runCatching { uriHandler.openUri(PRIVACY_POLICY_URL) }
                                .onFailure { Log.w("SettingsScreen", "privacy policy open failed", it) }
                        }
                        .testTag(SettingsTestTags.PRIVACY_POLICY),
                )
            }
            onLeaveDemo?.let { leave ->
                item {
                    ListItem(
                        headlineContent = { Text(PhoneDemoCopy.LEAVE) },
                        supportingContent = { Text(SettingsCopy.LEAVE_DEMO, color = TextDim, maxLines = 2) },
                        trailingContent = { Text(PhoneDemoCopy.LEAVE, color = Violet) },
                        modifier = Modifier
                            .clickable(role = Role.Button, onClick = leave)
                            .testTag(SettingsTestTags.LEAVE_DEMO),
                    )
                }
            }
        }
    }
}

/**
 * One sentence of help per row, the same words as the iOS Settings screen
 * (`SETTINGS_COPY` in apps/mobile/src/screens/SettingsScreen.tsx).
 */
object SettingsCopy {
    const val USAGE = "How much of each agent's limits is left."
    const val FOLLOW_UP = "Enter steers the running turn or queues the message."
    const val LIVE_PAGES = "Run supported live pages on this phone, one at a time."
    const val TRIAGE = "A chat that reads your logs and database, read-only, to find what went wrong."
    const val APP_LOG = "Connection events from this phone for a bug report, with no keys or messages."
    const val LEAVE_DEMO = "Sample data on this phone. Leaving keeps nothing."
    const val SHARE_USAGE =
        "Counts of app launches and pairings, with the app version and a random install ID. Never chats, names or addresses."
}

/** Enter's default while a turn runs; the composer chip flips it for one send. */
@Composable
private fun FollowUpDefaultRow(value: TurnDelivery, onChange: (TurnDelivery) -> Unit) {
    ListItem(
        headlineContent = { Text("Follow-up while working") },
        supportingContent = {
            Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                Text(SettingsCopy.FOLLOW_UP, color = TextDim)
                Row(
                    modifier = Modifier.selectableGroup(),
                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                ) {
                    TurnDelivery.entries.forEach { option ->
                        FilterChip(
                            selected = option == value,
                            onClick = { onChange(option) },
                            label = { Text(if (option == TurnDelivery.Steer) "Steer" else "Queue") },
                            modifier = Modifier
                                .testTag(SettingsTestTags.followUp(option))
                                .semantics { role = Role.RadioButton },
                        )
                    }
                }
            }
        },
    )
}

/** Same URL as the desktop and iOS (`src/shared/privacy-policy.ts`). */
const val PRIVACY_POLICY_URL = "https://tn07.dev/privacy"

object SettingsTestTags {
    const val PRIVACY_POLICY = "settings-privacy-policy"
    const val LEAVE_DEMO = "settings-leave-demo"
    const val PHONE_LIVE_RUN = "settings-phone-live-run"
    const val SHARE_USAGE = "settings-share-usage"
    const val SHARE_LOG = "settings-share-log"
    const val USAGE = "settings-usage"
    const val BUILD_STAMP = "settings-build-stamp"
    fun triage(connectionId: String) = "settings-triage-$connectionId"
    fun followUp(option: TurnDelivery) = "settings-follow-up-${option.wire}"
}

@Composable
private fun SettingsNavigationRow(
    title: String,
    detail: String,
    onClick: () -> Unit,
    modifier: Modifier = Modifier,
) {
    ListItem(
        headlineContent = { Text(title) },
        supportingContent = { Text(detail, color = TextDim, maxLines = 2) },
        trailingContent = { Text("Open", color = MaterialTheme.colorScheme.primary) },
        modifier = modifier.clickable(role = Role.Button, onClick = onClick),
    )
}
