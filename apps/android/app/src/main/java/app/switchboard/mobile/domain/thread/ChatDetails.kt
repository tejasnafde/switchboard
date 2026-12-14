package app.switchboard.mobile.domain.thread

import app.switchboard.mobile.domain.remote.ProviderInstance
import app.switchboard.mobile.domain.reviews.PrListData
import app.switchboard.mobile.domain.reviews.PrSummary
import app.switchboard.mobile.domain.reviews.RepoRef
import app.switchboard.mobile.domain.usage.LeftTone
import app.switchboard.mobile.domain.usage.ProviderUsage
import app.switchboard.mobile.domain.usage.UsageCell
import app.switchboard.mobile.domain.usage.UsageMath
import app.switchboard.mobile.domain.usage.UsageStatus
import app.switchboard.mobile.domain.usage.UsageView
import java.util.Locale
import java.util.TimeZone

/**
 * The chat Details sheet: machine, branch, linked pull request, working-tree
 * changes and the usage bars. Port of the desktop's `chat-details-model.ts`,
 * `src/shared/usage-view.ts` and the iOS app's `lib/chat-details.ts`; keep
 * the rules and text in sync.
 */
const val DETAILS_SHEET_CAPABILITY = "details_sheet_v1"

/** `git:current-branch` and `git:diff-stat` answers. */
sealed interface DetailsRead<out T> {
    data object Reading : DetailsRead<Nothing>
    data class Read<T>(val value: T) : DetailsRead<T>

    /** Not a repository, a missing folder or a failed call: the row shows None. */
    data object Failed : DetailsRead<Nothing>
}

/** A null name is a detached HEAD. */
data class BranchName(val name: String?)

data class DiffStat(val added: Long, val removed: Long)

data class DetailsValue(val text: String, val muted: Boolean = false)

sealed interface ChangesValue {
    data class Text(val value: DetailsValue) : ChangesValue
    data class Lines(val added: Long, val removed: Long) : ChangesValue
}

/** One part of the PR row's second line. A `bad` part reads in red. */
data class PrPart(val text: String, val bad: Boolean = false)

data class PrValue(val title: String, val detail: List<PrPart>)

/** One row under the divider: a limit, a text cell (credits), or the context meter. */
data class UsageBar(
    val label: String,
    /** 0..100, the % left and the fill width; null when there is no number. */
    val left: Int?,
    val tone: LeftTone,
    /** No number yet because the read is in flight (not Unavailable). */
    val pending: Boolean = false,
    /** Where the pace tick sits, 0..100; null when unknown. */
    val paceLeft: Int? = null,
    /** `resets in 47m`; null for the context meter and a cap with no window. */
    val reset: String? = null,
    /** A text cell (overage, credits) shows this instead of a bar. */
    val text: String? = null,
)

object ChatDetails {
    private val PENDING = DetailsValue("…", muted = true)
    private val NONE = DetailsValue("None", muted = true)

    /** `defaultInstanceId`: a chat with no profile reads its agent's seed account. */
    fun defaultInstanceId(provider: String?): String =
        "${if (provider == null || provider == "claude") "claude-code" else provider}-default"

    fun branch(read: DetailsRead<BranchName>): DetailsValue = when (read) {
        DetailsRead.Reading -> PENDING
        DetailsRead.Failed -> NONE
        is DetailsRead.Read -> read.value.name?.let(::DetailsValue) ?: DetailsValue("Detached HEAD")
    }

    fun changes(read: DetailsRead<DiffStat>): ChangesValue = when (read) {
        DetailsRead.Reading -> ChangesValue.Text(PENDING)
        DetailsRead.Failed -> ChangesValue.Text(NONE)
        is DetailsRead.Read -> if (read.value.added == 0L && read.value.removed == 0L) {
            ChangesValue.Text(DetailsValue("No changes", muted = true))
        } else {
            ChangesValue.Lines(read.value.added, read.value.removed)
        }
    }

    private class Row(val link: PrLink, val pr: PrSummary?, val state: String?)

    /** `linkHeaderState`: the link's stored state when read after the Reviews list, else the list's. */
    private fun row(link: PrLink, list: PrListData?): Row {
        val key = RepoRef(link.ref.host, link.ref.owner, link.ref.name).key + "#${link.ref.number}"
        val pr = list?.prs?.firstOrNull { it.ref.key == key }
        val listState = pr?.state
        val state = if (link.state != null && (listState == null || (link.stateAt ?: 0) > (list?.fetchedAt ?: 0))) {
            link.state
        } else {
            listState ?: link.state
        }
        return Row(link, pr, state)
    }

    private fun checks(row: Row): PrPart? {
        if (row.state != "open") return row.state?.let(::PrPart)
        val checks = row.pr?.checks ?: return PrPart("open")
        return when (checks.state) {
            "failure" -> PrPart("${checks.failed} ${if (checks.failed == 1) "check" else "checks"} failed", bad = true)
            "pending" -> PrPart("checks running")
            "success" -> PrPart("checks passed")
            else -> PrPart("no checks")
        }
    }

    /**
     * The first open linked PR, else the newest (created time when the Reviews
     * list has it, else link time, then the higher number); null when none is linked.
     */
    fun pr(links: List<PrLink>, list: PrListData?): PrValue? {
        val row = links.map { row(it, list) }
            .sortedWith(
                compareByDescending<Row> { it.state == "open" }
                    .thenByDescending { it.pr?.createdAt ?: it.link.linkedAt }
                    .thenByDescending { it.link.ref.number },
            )
            .firstOrNull() ?: return null
        return PrValue(
            title = row.pr?.title ?: "${row.link.ref.owner}/${row.link.ref.name}",
            detail = listOfNotNull(PrPart("#${row.link.ref.number}"), checks(row)),
        )
    }

    private const val LIMITS_LABEL = "Limits"

    /**
     * Every window of the chat's account, then the context meter. [usage] is
     * null while the read is in flight or after it failed ([reading] tells
     * them apart). An agent with no limits (not-applicable, or ok with no
     * windows) shows only the context meter; any other status reads Unavailable.
     * [provider] is the chat's agent (`claude` or `claude-code`, `codex`, ...):
     * one with no plan limits shows no Limits row even before the read lands.
     */
    fun usageBars(
        usage: ProviderUsage?,
        reading: Boolean,
        contextUsed: Double?,
        nowMs: Long,
        locale: Locale = Locale.getDefault(),
        zone: TimeZone = TimeZone.getDefault(),
        provider: String? = null,
    ): List<UsageBar> {
        val agentType = if (provider == null || provider == "claude") "claude-code" else provider
        val limits: List<UsageBar> = when {
            !UsageView.reportsUsageLimits(agentType) -> emptyList()
            usage == null -> listOf(UsageBar(LIMITS_LABEL, null, LeftTone.Neutral, pending = reading))
            usage.status == UsageStatus.NotApplicable -> emptyList()
            !UsageView.reportsUsageLimits(usage.agentType, usage) -> emptyList()
            usage.status == UsageStatus.Ok -> UsageView.usageCellsFor(usage, nowMs, locale, zone).map { (label, cell) ->
                when (cell) {
                    is UsageCell.Limit -> UsageBar(
                        label = label,
                        left = cell.left,
                        tone = cell.tone,
                        paceLeft = cell.paceLeft,
                        reset = cell.reset,
                    )
                    is UsageCell.Text -> UsageBar(label = label, left = null, tone = LeftTone.Neutral, text = cell.text)
                }
            }
            else -> listOf(UsageBar(LIMITS_LABEL, null, LeftTone.Neutral))
        }
        val contextLeft = UsageMath.leftPercent(contextUsed)
        return limits + UsageBar("Context", contextLeft, UsageMath.leftTone(contextLeft))
    }

    /** One line under the limit bars: the tick has no hover on a phone. `PACE_TICK_LEGEND` in `src/shared/usage-view.ts`. */
    const val PACE_TICK_LEGEND = "The tick marks an even pace: where the bar would be if use were spread over the window."

    /**
     * The chat's account name when its agent has more than one enabled account
     * on the machine (Usage lists them all); null otherwise or for an unknown
     * account. `chatAccountLabel` in `src/shared/usage-view.ts`.
     */
    fun accountLabel(accounts: List<ProviderInstance>, instanceId: String): String? {
        val own = accounts.firstOrNull { it.id == instanceId } ?: return null
        val siblings = accounts.count { it.enabled && it.agentType == own.agentType }
        return if (own.enabled && siblings > 1) own.displayName else null
    }

    /** "Weekly, 42 percent left", or "Weekly, unavailable". */
    fun barDescription(bar: UsageBar): String = when {
        bar.text != null -> "${bar.label}, ${bar.text}"
        bar.left != null -> "${bar.label}, ${bar.left} percent left" + (bar.reset?.let { ", $it" } ?: "")
        bar.pending -> "${bar.label}, reading"
        else -> "${bar.label}, unavailable"
    }
}
