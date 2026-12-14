package app.switchboard.mobile.ui.thread

import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxHeight
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.offset
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.ModalBottomSheet
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.SpanStyle
import androidx.compose.ui.text.buildAnnotatedString
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.text.withStyle
import androidx.compose.ui.unit.dp
import app.switchboard.mobile.data.remote.ChatDetailsState
import app.switchboard.mobile.domain.reviews.PrListData
import app.switchboard.mobile.domain.thread.ChangesValue
import app.switchboard.mobile.domain.thread.ChatDetails
import app.switchboard.mobile.domain.thread.DetailsValue
import app.switchboard.mobile.domain.thread.PrLink
import app.switchboard.mobile.domain.thread.UsageBar
import app.switchboard.mobile.domain.usage.LeftTone
import app.switchboard.mobile.domain.usage.UsageMath
import app.switchboard.mobile.ui.theme.BarFill
import app.switchboard.mobile.ui.theme.BarTrack
import app.switchboard.mobile.ui.theme.StatusError
import app.switchboard.mobile.ui.theme.StatusWarning
import app.switchboard.mobile.ui.theme.TextError
import app.switchboard.mobile.ui.theme.TextSuccess
import app.switchboard.mobile.ui.theme.TextWarning
import app.switchboard.mobile.ui.theme.Tick
import app.switchboard.mobile.ui.theme.SurfaceRaised
import app.switchboard.mobile.ui.theme.TextDim
import app.switchboard.mobile.ui.theme.TextPrimary

/** The chat Details sheet's inputs; a thread gets none when the backend lacks `details_sheet_v1`. */
class ThreadDetails(
    /** Changes when the reads restart from nothing (a new connection or folder), so an open sheet reads again. */
    val reader: Any,
    val state: ChatDetailsState,
    /** The Reviews list, for the linked PR's title and checks; null before it is read. */
    val prList: PrListData?,
    /** Runs while the sheet shows: on open, on a new [reader] and when the chat's account changes. */
    val onOpen: (instanceId: String) -> Unit,
    val onClose: () -> Unit,
)

/** Every text colour of the sheet reads at 4.5:1 or better on [DETAILS_SURFACE] (`ChatDetailsTest`). */
internal val DETAILS_SURFACE = SurfaceRaised
internal val LEFT_COLOUR = mapOf(LeftTone.Neutral to TextDim, LeftTone.Warning to TextWarning, LeftTone.Error to TextError)

/** A bar's fill: neutral grey, or the status colour when the limit runs low. */
internal val LEFT_FILL = mapOf(LeftTone.Neutral to BarFill, LeftTone.Warning to StatusWarning, LeftTone.Error to StatusError)

/**
 * Machine, branch, linked pull request and working-tree changes, then every
 * limit of the chat's account beside the chat's context use. Same rows
 * as the desktop's Details popover and the iOS ChatDetailsSheet.tsx.
 */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
internal fun ChatDetailsSheet(
    machine: String,
    state: ChatDetailsState,
    links: List<PrLink>,
    prList: PrListData?,
    contextUsed: Double?,
    /** The chat's agent: one with no plan limits shows no limit rows. */
    provider: String?,
    onDismiss: () -> Unit,
) {
    val pr = ChatDetails.pr(links, prList)
    ModalBottomSheet(
        onDismissRequest = onDismiss,
        containerColor = DETAILS_SURFACE,
        modifier = Modifier.testTag(ThreadTestTags.DETAILS_SHEET),
    ) {
        Column(Modifier.fillMaxWidth().padding(bottom = 24.dp)) {
            Text(
                "Details",
                style = MaterialTheme.typography.titleMedium,
                color = TextPrimary,
                modifier = Modifier
                    .padding(start = 24.dp, end = 24.dp, bottom = 12.dp)
                    .semantics { heading() },
            )
            DetailsRow("Machine") { Value(DetailsValue(machine)) }
            DetailsRow("Branch") { Value(ChatDetails.branch(state.branch)) }
            DetailsRow("PR") {
                if (pr == null) {
                    Value(DetailsValue("None", muted = true))
                } else {
                    Text(pr.title, color = TextPrimary, maxLines = 1, overflow = TextOverflow.Ellipsis)
                    Text(
                        buildAnnotatedString {
                            pr.detail.forEachIndexed { i, part ->
                                if (i > 0) append(" · ")
                                if (part.bad) withStyle(SpanStyle(color = TextError)) { append(part.text) } else append(part.text)
                            }
                        },
                        color = TextDim,
                        style = MaterialTheme.typography.bodySmall,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                    )
                }
            }
            DetailsRow("Changes") {
                when (val changes = ChatDetails.changes(state.diff)) {
                    is ChangesValue.Text -> Value(changes.value)
                    is ChangesValue.Lines -> Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                        Text("+${changes.added}", color = TextSuccess)
                        Text("-${changes.removed}", color = TextError)
                    }
                }
            }
            HorizontalDivider(Modifier.padding(horizontal = 24.dp, vertical = 8.dp))
            val bars = ChatDetails.usageBars(
                usage = state.usage,
                reading = state.usageReading,
                contextUsed = contextUsed,
                nowMs = System.currentTimeMillis(),
                provider = provider,
            )
            val limited = bars.any { it.label != "Context" }
            state.accountName?.takeIf { limited }?.let { name ->
                Note("Limits for $name")
            }
            bars.forEach { Bar(it) }
            if (bars.any { it.paceLeft != null }) Note(ChatDetails.PACE_TICK_LEGEND)
        }
    }
}

@Composable
private fun Note(text: String) {
    Text(
        text,
        color = TextDim,
        style = MaterialTheme.typography.bodySmall,
        modifier = Modifier.padding(horizontal = 24.dp, vertical = 4.dp),
    )
}

@Composable
private fun DetailsRow(label: String, content: @Composable () -> Unit) {
    Row(
        modifier = Modifier
            .fillMaxWidth()
            .padding(horizontal = 24.dp, vertical = 8.dp)
            .semantics(mergeDescendants = true) {},
        horizontalArrangement = Arrangement.spacedBy(12.dp),
    ) {
        Text(label, color = TextDim, style = MaterialTheme.typography.bodySmall, modifier = Modifier.width(72.dp))
        Column(Modifier.weight(1f)) { content() }
    }
}

@Composable
private fun Value(value: DetailsValue) {
    Text(
        value.text,
        color = if (value.muted) TextDim else TextPrimary,
        maxLines = 1,
        overflow = TextOverflow.Ellipsis,
    )
}

@Composable
private fun Bar(bar: UsageBar) {
    Column(
        Modifier
            .fillMaxWidth()
            .padding(horizontal = 24.dp, vertical = 8.dp)
            .semantics(mergeDescendants = true) { contentDescription = ChatDetails.barDescription(bar) },
    ) {
        Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceBetween) {
            Text(bar.label, color = TextPrimary, maxLines = 1, overflow = TextOverflow.Ellipsis, modifier = Modifier.weight(1f, fill = false))
            when {
                bar.text != null -> Text(bar.text, color = TextDim)
                bar.left != null -> Text(UsageMath.leftText(bar.left), color = LEFT_COLOUR.getValue(bar.tone))
                else -> Text(if (bar.pending) "…" else "Unavailable", color = TextDim)
            }
        }
        bar.reset?.let { Text(it, color = TextDim, style = MaterialTheme.typography.bodySmall) }
        if (bar.text == null && (bar.left != null || bar.pending)) {
            UsageMeter(left = bar.left, paceLeft = bar.paceLeft, fill = LEFT_FILL.getValue(bar.tone), modifier = Modifier.padding(top = 6.dp))
        }
    }
}

/** A 4dp bar filled to [left] percent, with the pace tick when known. Shared with the Usage screen. */
@Composable
internal fun UsageMeter(left: Int?, paceLeft: Int?, fill: Color, modifier: Modifier = Modifier) {
    BoxWithConstraints(
        modifier
            .fillMaxWidth()
            .height(4.dp)
            .clip(RoundedCornerShape(2.dp))
            .background(BarTrack),
    ) {
        left?.let {
            Box(
                Modifier
                    .fillMaxWidth(it.coerceIn(0, 100) / 100f)
                    .fillMaxHeight()
                    .background(fill),
            )
        }
        paceLeft?.let { pace ->
            val x = (maxWidth - 2.dp) * (pace.coerceIn(0, 100) / 100f)
            Box(
                Modifier
                    .offset(x = x)
                    .width(2.dp)
                    .fillMaxHeight()
                    .background(Tick),
            )
        }
    }
}
