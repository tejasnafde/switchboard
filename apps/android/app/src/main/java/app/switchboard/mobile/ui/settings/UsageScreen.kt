package app.switchboard.mobile.ui.settings

import android.util.Log
import androidx.compose.foundation.background
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.statusBarsPadding
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.ArrowBack
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.FilterChip
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableLongStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import app.switchboard.mobile.data.remote.UsageRemote
import app.switchboard.mobile.data.remote.UsageScreenLoader
import app.switchboard.mobile.domain.usage.LeftTone
import app.switchboard.mobile.domain.usage.UsageAccountPresentation
import app.switchboard.mobile.domain.usage.UsageCell
import app.switchboard.mobile.domain.usage.UsageLine
import app.switchboard.mobile.domain.usage.UsageMachine
import app.switchboard.mobile.domain.usage.UsageMath
import app.switchboard.mobile.domain.usage.UsageScreenModel
import app.switchboard.mobile.domain.usage.UsageScreenPresentation
import app.switchboard.mobile.ui.components.SectionLabel
import app.switchboard.mobile.ui.theme.BarFill
import app.switchboard.mobile.ui.theme.StatusError
import app.switchboard.mobile.ui.theme.StatusWarning
import app.switchboard.mobile.ui.theme.TextDim
import app.switchboard.mobile.ui.theme.TextError
import app.switchboard.mobile.ui.theme.TextPrimary
import app.switchboard.mobile.ui.theme.TextWarning
import app.switchboard.mobile.ui.thread.UsageMeter
import kotlinx.coroutines.delay

private const val TAG = "UsageScreen"

/** How often `Updated N min ago` and the reset countdowns are redrawn. */
private const val CLOCK_MS = 30_000L

private val TONE_TEXT = mapOf(LeftTone.Neutral to TextPrimary, LeftTone.Warning to TextWarning, LeftTone.Error to TextError)
private val TONE_FILL = mapOf(LeftTone.Neutral to BarFill, LeftTone.Warning to StatusWarning, LeftTone.Error to StatusError)

/**
 * Settings > Usage: reads one connected machine's accounts and their limits
 * each time it opens; Refresh reads again past the backend's cache.
 * [remoteFor] answers null for a machine that is not connected.
 */
@Composable
fun UsageRouteHost(
    machines: List<UsageMachine>,
    remoteFor: (String) -> UsageRemote?,
    onBack: () -> Unit,
) {
    var chosen by rememberSaveable { mutableStateOf<String?>(null) }
    var lowOnly by rememberSaveable { mutableStateOf(false) }
    val machine = UsageScreenModel.selectedMachine(machines, chosen)
    val loader = remember(machine?.id) {
        machine?.let { m -> remoteFor(m.id)?.let { remote -> UsageScreenLoader(remote) { Log.w(TAG, it) } } }
    }
    DisposableEffect(loader) {
        loader?.load()
        onDispose { loader?.close() }
    }
    val load = loader?.let { it.state.collectAsState().value }
    var now by remember { mutableLongStateOf(System.currentTimeMillis()) }
    LaunchedEffect(Unit) {
        while (true) {
            delay(CLOCK_MS)
            now = System.currentTimeMillis()
        }
    }
    UsageScreen(
        presentation = UsageScreenModel.present(machines, machine?.id, load, now, lowOnly),
        onBack = onBack,
        onMachine = { chosen = it },
        onRefresh = { loader?.load(force = true) },
        onToggleLowOnly = { lowOnly = !lowOnly },
    )
}

@Composable
fun UsageScreen(
    presentation: UsageScreenPresentation,
    onBack: () -> Unit,
    onMachine: (String) -> Unit,
    onRefresh: () -> Unit,
    onToggleLowOnly: () -> Unit,
    modifier: Modifier = Modifier,
) {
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
                text = "Usage",
                style = MaterialTheme.typography.headlineLarge,
                modifier = Modifier.semantics { heading() },
            )
        }
        LazyColumn(
            modifier = Modifier.fillMaxSize().testTag(UsageTestTags.SCREEN),
            contentPadding = PaddingValues(start = 20.dp, end = 20.dp, bottom = 120.dp),
        ) {
            if (presentation.showMachineChips) {
                item {
                    Row(
                        modifier = Modifier.horizontalScroll(rememberScrollState()).padding(top = 8.dp),
                        horizontalArrangement = Arrangement.spacedBy(8.dp),
                    ) {
                        presentation.machines.forEach { m ->
                            FilterChip(
                                selected = m.id == presentation.selectedMachineId,
                                onClick = { onMachine(m.id) },
                                label = { Text(m.label, maxLines = 1, overflow = TextOverflow.Ellipsis) },
                                modifier = Modifier.testTag(UsageTestTags.machine(m.id)),
                            )
                        }
                    }
                }
            }
            if (presentation.selectedMachineId != null && presentation.empty != UsageScreenModel.NO_MACHINE) {
                item {
                    Row(
                        modifier = Modifier.fillMaxWidth().heightIn(min = 48.dp),
                        verticalAlignment = Alignment.CenterVertically,
                    ) {
                        Text(
                            presentation.updated ?: if (presentation.reading) UsageScreenModel.READING else "",
                            color = TextDim,
                            style = MaterialTheme.typography.bodySmall,
                            modifier = Modifier.weight(1f),
                        )
                        if (presentation.reading) {
                            CircularProgressIndicator(modifier = Modifier.size(20.dp), strokeWidth = 2.dp)
                        } else {
                            TextButton(onClick = onRefresh, modifier = Modifier.testTag(UsageTestTags.REFRESH)) {
                                Text("Refresh")
                            }
                        }
                    }
                }
            }
            presentation.runningLowTitle?.let { title ->
                item {
                    FilterChip(
                        selected = presentation.lowOnly,
                        onClick = onToggleLowOnly,
                        label = { Text(title) },
                        leadingIcon = {
                            Box(
                                Modifier
                                    .size(8.dp)
                                    .clip(CircleShape)
                                    .background(TONE_FILL.getValue(presentation.runningLowTone)),
                            )
                        },
                        modifier = Modifier.testTag(UsageTestTags.RUNNING_LOW),
                    )
                }
            }
            presentation.empty?.let { empty ->
                item {
                    Text(empty, color = TextDim, modifier = Modifier.padding(vertical = 16.dp))
                }
            }
            presentation.groups.forEach { group ->
                item(key = "group-${group.name}") {
                    SectionLabel(group.name.uppercase(), Modifier.padding(top = 24.dp, bottom = 8.dp))
                }
                group.accounts.forEach { account ->
                    item(key = "account-${account.instanceId}") { Account(account) }
                }
            }
        }
    }
}

@Composable
private fun Account(account: UsageAccountPresentation) {
    Column(
        Modifier
            .fillMaxWidth()
            .padding(vertical = 8.dp)
            .testTag(UsageTestTags.account(account.instanceId)),
    ) {
        Text(account.name, color = TextPrimary, style = MaterialTheme.typography.titleSmall)
        account.subtitle?.let { Text(it, color = TextDim, style = MaterialTheme.typography.bodySmall) }
        val note = account.note
        if (note != null) {
            Text(note, color = TextDim, style = MaterialTheme.typography.bodySmall, modifier = Modifier.padding(top = 4.dp))
        } else {
            account.lines.forEach { Line(it) }
        }
    }
}

@Composable
private fun Line(line: UsageLine) {
    val limit = line.cell as? UsageCell.Limit
    val tone = limit?.tone ?: LeftTone.Neutral
    val figure = when (val cell = line.cell) {
        is UsageCell.Text -> cell.text
        is UsageCell.Limit -> cell.left?.let(UsageMath::leftText) ?: "Not reported"
    }
    val meta = listOfNotNull(limit?.reset, line.note).joinToString(" · ")
    val spoken = when {
        limit == null -> figure
        limit.left != null -> "${limit.left} percent left"
        else -> "not reported"
    }
    val description = listOfNotNull(line.label, spoken, limit?.reset, line.note).joinToString(", ")
    Column(
        Modifier
            .fillMaxWidth()
            .padding(top = 8.dp)
            .semantics(mergeDescendants = true) { contentDescription = description },
    ) {
        Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceBetween) {
            Text(
                line.label,
                color = TextPrimary,
                style = MaterialTheme.typography.bodyMedium,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
                modifier = Modifier.weight(1f, fill = false),
            )
            Text(figure, color = TONE_TEXT.getValue(tone), style = MaterialTheme.typography.bodyMedium)
        }
        if (limit?.left != null) {
            UsageMeter(
                left = limit.left,
                paceLeft = limit.paceLeft,
                fill = TONE_FILL.getValue(tone),
                modifier = Modifier.padding(top = 6.dp, bottom = 4.dp),
            )
        }
        if (meta.isNotEmpty()) Text(meta, color = TextDim, style = MaterialTheme.typography.bodySmall)
    }
}

object UsageTestTags {
    const val SCREEN = "usage-screen"
    const val REFRESH = "usage-refresh"
    const val RUNNING_LOW = "usage-running-low"
    fun machine(id: String) = "usage-machine-$id"
    fun account(id: String) = "usage-account-$id"
}
