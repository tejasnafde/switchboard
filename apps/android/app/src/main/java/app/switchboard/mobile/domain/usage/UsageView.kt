package app.switchboard.mobile.domain.usage

import app.switchboard.mobile.domain.remote.AcpAgents
import java.util.Locale
import java.util.TimeZone

/**
 * The Usage view as data, ported from `src/shared/usage-view.ts`: agent groups,
 * one row per account (Antigravity's buckets as child rows), the running-low
 * list and the age of the readings. Keep the rules and text in sync. The
 * desktop's exact-reset popover is not ported: the phone has no hover.
 */
data class UsageAccountInput(
    val instanceId: String,
    val agentType: String,
    val name: String,
    val isDefault: Boolean,
    /** Null until the reading arrives. */
    val usage: ProviderUsage?,
    /** The plan the backend kept from an earlier reading, shown until this one names it. */
    val lastPlan: String? = null,
)

sealed interface UsageCell {
    val column: String

    data class Limit(
        override val column: String,
        /** 0..100 left; null when the provider names the window but gives no number. */
        val left: Int?,
        val tone: LeftTone,
        /** Where the pace tick sits: the share of the window's time left. */
        val paceLeft: Int?,
        /** `resets in 2h 14m`, `resets Tue 15 Dec`, `not started`; null for a cap with no window. */
        val reset: String?,
        val detail: String? = null,
        /** A banked Codex reset frees this limit, so its note sits here. */
        val resetsHere: Boolean = false,
    ) : UsageCell

    data class Text(override val column: String, val text: String) : UsageCell
}

data class UsageBucketRow(val name: String, val cells: List<UsageCell?>)

enum class UsageAccountState { Ok, Loading, SignedOut, Error }

data class UsageAccountRow(
    val instanceId: String,
    val name: String,
    val plan: String?,
    val email: String?,
    val isDefault: Boolean,
    val state: UsageAccountState,
    /** The reading's own status, so an error can say why (`unsupported`). */
    val status: UsageStatus?,
    val message: String?,
    /** Aligned to the group's columns; empty unless [state] is Ok. All null for an account with buckets. */
    val cells: List<UsageCell?>,
    val buckets: List<UsageBucketRow>,
    val resetCredits: Int,
    val fetchedAtMs: Long?,
)

data class UsageGroup(
    val agentType: String,
    val name: String,
    val columns: List<String>,
    val accounts: List<UsageAccountRow>,
)

data class RunningLowItem(
    val instanceId: String,
    val left: Int,
    val tone: LeftTone,
    /** `Claude Code · acme · 5-hour`. */
    val text: String,
    val reset: String?,
)

data class UsageFreshness(val newestMs: Long?, val oldestMs: Long?)

data class FlatUsageCell(val label: String, val cell: UsageCell)

data class TightestLimit(
    val cell: UsageCell.Limit,
    /** The bucket row it sits on (Antigravity), or null for the account's own row. */
    val bucket: String?,
    /** `5-hour`, or `Claude and GPT · 5-hour` for a bucket. */
    val label: String,
)

object UsageView {
    /** The agents that report plan limits, in the order the Usage view lists them. */
    val USAGE_AGENT_TYPES = listOf("claude-code", "codex", "antigravity", "copilot", "opencode")

    /** At or below this much left, a limit is listed as running low. */
    private const val RUNNING_LOW_LEFT = USAGE_WARN_LEFT

    private const val BUCKET_SEP = " · "

    /** The desktop's `agentLabel`. */
    fun agentLabel(agentType: String?): String = when (agentType) {
        "codex" -> "Codex"
        "opencode" -> "OpenCode"
        "cursor" -> "Cursor"
        else -> AcpAgents.label(agentType) ?: "Claude Code"
    }

    /** False for an agent with no plan limits, or an account whose reading says none apply (an API key). OpenCode has them only on its own plan. */
    fun reportsUsageLimits(agentType: String, usage: ProviderUsage? = null): Boolean {
        if (agentType !in USAGE_AGENT_TYPES) return false
        return if (usage != null) usage.status != UsageStatus.NotApplicable else agentType != "opencode"
    }

    /** `5-hour session` reads `5-hour`; `Weekly (Opus)` reads `Weekly, Opus`. */
    fun columnLabel(windowLabel: String): String {
        val base = if (windowLabel == "5-hour session") "5-hour" else windowLabel
        return base.replace(Regex("^(.*) \\((.+)\\)$"), "$1, $2")
    }

    private data class Split(val bucket: String?, val column: String)

    /** Antigravity labels a window `<bucket> · <window>`. */
    private fun splitBucket(label: String): Split {
        val at = label.lastIndexOf(BUCKET_SEP)
        if (at < 0) return Split(null, columnLabel(label))
        return Split(label.substring(0, at), columnLabel(label.substring(at + BUCKET_SEP.length)))
    }

    /** 5-hour, Weekly, monthly, then model-scoped windows, then caps, then text cells. */
    private fun columnRank(w: UsageWindow?, column: String): Int {
        if (w == null) return 5
        val scoped = column.contains(", ")
        if (w.kind == "model" || scoped) return 3
        return when (w.kind) {
            "session" -> 0
            "weekly" -> 1
            "monthly" -> 2
            else -> 4
        }
    }

    private fun planLabel(plan: String?): String? {
        if (plan.isNullOrEmpty()) return null
        return plan.substring(0, 1).uppercase(Locale.ROOT) + plan.substring(1)
    }

    private fun limitCell(w: UsageWindow, column: String, nowMs: Long, locale: Locale, zone: TimeZone): UsageCell.Limit {
        val left = UsageMath.leftPercent(w.usedPercent)
        val tone = UsageMath.leftTone(left)
        val flagged = w.reached || (w.severity == "critical" && tone != LeftTone.Error)
        return UsageCell.Limit(
            column = column,
            left = left,
            tone = if (flagged) LeftTone.Error else tone,
            paceLeft = UsageMath.paceLeftPercent(w.resetsAtMs, w.windowMinutes, nowMs),
            reset = if (w.resetsAtMs == null && w.windowMinutes == null) {
                null
            } else {
                UsageMath.resetLabel(w.resetsAtMs, nowMs, locale, zone)
            },
            detail = w.detail?.takeIf { it.isNotEmpty() },
        )
    }

    private data class Placed(val bucket: String?, val rank: Int, var cell: UsageCell)

    /** Every window and enabled overage of one reading, with its bucket and column rank. */
    private fun placedCells(usage: ProviderUsage, nowMs: Long, locale: Locale, zone: TimeZone): List<Placed> {
        val cells = usage.windows.map { w ->
            val split = splitBucket(w.label)
            Placed(split.bucket, columnRank(w, split.column), limitCell(w, split.column, nowMs, locale, zone))
        }.toMutableList()
        for (o in usage.overage) {
            if (!o.enabled) continue
            val text = o.detail ?: o.usedPercent?.let { "${UsageMath.jsRound(it)}% used" }
            // Codex calls its prepaid balance Credits, which reads like the banked reset credits.
            val column = if (usage.agentType == "codex" && o.label == "Credits") "Spend balance" else o.label
            if (text != null) cells += Placed(null, columnRank(null, column), UsageCell.Text(column, text))
        }
        return cells
    }

    /** A reset frees the account's rate limits; its note goes on the one with the least left. */
    private fun markResetTarget(placed: List<Placed>) {
        var target: Placed? = null
        for (p in placed) {
            val cell = p.cell as? UsageCell.Limit ?: continue
            val left = cell.left ?: continue
            if (p.bucket != null) continue
            val best = (target?.cell as? UsageCell.Limit)?.left
            if (best == null || left < best) target = p
        }
        target?.let { it.cell = (it.cell as UsageCell.Limit).copy(resetsHere = true) }
    }

    /** `Claude and GPT models` reads `Claude and GPT` beside a column name. */
    fun shortBucket(name: String): String = name.removeSuffix(" models")

    private fun orderedColumns(placed: List<Placed>): List<String> {
        val first = LinkedHashMap<String, Pair<Int, Int>>()
        placed.forEachIndexed { index, p ->
            if (p.cell.column !in first) first[p.cell.column] = p.rank to index
        }
        return first.entries
            .sortedWith(compareBy<Map.Entry<String, Pair<Int, Int>>> { it.value.first }.thenBy { it.value.second })
            .map { it.key }
    }

    private fun align(placed: List<Placed>, columns: List<String>): List<UsageCell?> =
        columns.map { column -> placed.firstOrNull { it.cell.column == column }?.cell }

    private fun stateOf(usage: ProviderUsage?): UsageAccountState = when (usage?.status) {
        null -> UsageAccountState.Loading
        UsageStatus.Ok -> UsageAccountState.Ok
        UsageStatus.Unauthenticated -> UsageAccountState.SignedOut
        else -> UsageAccountState.Error
    }

    fun buildUsageGroups(
        accounts: List<UsageAccountInput>,
        nowMs: Long,
        locale: Locale = Locale.getDefault(),
        zone: TimeZone = TimeZone.getDefault(),
    ): List<UsageGroup> = USAGE_AGENT_TYPES.mapNotNull { agentType ->
        val members = accounts.filter { it.agentType == agentType && reportsUsageLimits(agentType, it.usage) }
        if (members.isEmpty()) return@mapNotNull null
        val placedByAccount = members.map { a ->
            val usage = a.usage
            if (usage != null && usage.status == UsageStatus.Ok) placedCells(usage, nowMs, locale, zone) else emptyList()
        }
        val columns = orderedColumns(placedByAccount.flatten())
        val rows = members.mapIndexed { i, a ->
            val placed = placedByAccount[i]
            val state = stateOf(a.usage)
            val resetCredits = a.usage?.takeIf { it.status == UsageStatus.Ok }?.resetCreditsAvailable ?: 0
            if (resetCredits > 0) markResetTarget(placed)
            val bucketNames = placed.mapNotNull { it.bucket }.distinct()
            UsageAccountRow(
                instanceId = a.instanceId,
                name = a.name,
                plan = if (state == UsageAccountState.SignedOut) null else planLabel(a.usage?.plan?.takeIf { it.isNotEmpty() } ?: a.lastPlan),
                email = a.usage?.account,
                isDefault = a.isDefault,
                state = state,
                status = a.usage?.status,
                message = if (state == UsageAccountState.Ok || state == UsageAccountState.Loading) null else a.usage?.message,
                cells = if (state != UsageAccountState.Ok) emptyList() else align(placed.filter { it.bucket == null }, columns),
                buckets = bucketNames.map { name -> UsageBucketRow(name, align(placed.filter { it.bucket == name }, columns)) },
                resetCredits = resetCredits,
                fetchedAtMs = a.usage?.fetchedAtMs,
            )
        }
        UsageGroup(agentType, agentLabel(agentType), columns, rows)
    }

    private data class BucketCell(val cell: UsageCell.Limit, val bucket: String?)

    private fun limitCells(row: UsageAccountRow): List<BucketCell> =
        row.cells.filterIsInstance<UsageCell.Limit>().map { BucketCell(it, null) } +
            row.buckets.flatMap { b -> b.cells.filterIsInstance<UsageCell.Limit>().map { BucketCell(it, b.name) } }

    /** Every limit at 20% left or less, lowest first. */
    fun runningLow(groups: List<UsageGroup>): List<RunningLowItem> = groups.flatMap { g ->
        g.accounts.flatMap { a ->
            limitCells(a).mapNotNull { (cell, bucket) ->
                val left = cell.left ?: return@mapNotNull null
                if (left > RUNNING_LOW_LEFT) return@mapNotNull null
                RunningLowItem(
                    instanceId = a.instanceId,
                    left = left,
                    tone = cell.tone,
                    text = "${g.name} · ${a.name}${bucket?.let { ", $it" } ?: ""} · ${cell.column}",
                    reset = cell.reset,
                )
            }
        }
    }.sortedBy { it.left }

    /** The limit with the least left, across buckets; null when none has a number. */
    fun tightestWindow(row: UsageAccountRow): TightestLimit? {
        var best: TightestLimit? = null
        for ((cell, bucket) in limitCells(row)) {
            val left = cell.left ?: continue
            if (best == null || left < (best.cell.left ?: Int.MAX_VALUE)) {
                best = TightestLimit(cell, bucket, if (bucket != null) "${shortBucket(bucket)}$BUCKET_SEP${cell.column}" else cell.column)
            }
        }
        return best
    }

    private fun isLow(cell: UsageCell?): Boolean =
        cell is UsageCell.Limit && cell.left != null && cell.left <= RUNNING_LOW_LEFT

    /**
     * The grid narrowed to what is running low: only accounts and bucket rows
     * with a low limit, only the columns that hold one, and every other cell
     * blank. Groups with nothing low drop out. The `N running low` filter.
     */
    fun runningLowGroups(groups: List<UsageGroup>): List<UsageGroup> = groups.mapNotNull { g ->
        val rows = g.accounts.mapNotNull { a ->
            val buckets = a.buckets.filter { b -> b.cells.any { isLow(it) } }
            if (a.cells.any { isLow(it) } || buckets.isNotEmpty()) a.copy(buckets = buckets) else null
        }
        val keep = g.columns.indices.filter { i ->
            rows.any { a -> isLow(a.cells.getOrNull(i)) || a.buckets.any { b -> isLow(b.cells.getOrNull(i)) } }
        }
        if (keep.isEmpty()) return@mapNotNull null
        fun narrow(cells: List<UsageCell?>): List<UsageCell?> = keep.map { i -> cells.getOrNull(i)?.takeIf { isLow(it) } }
        g.copy(
            columns = keep.map { g.columns[it] },
            accounts = rows.map { a ->
                a.copy(
                    cells = if (a.cells.isEmpty()) emptyList() else narrow(a.cells),
                    buckets = a.buckets.map { b -> b.copy(cells = narrow(b.cells)) },
                )
            },
        )
    }

    /** Every window of one reading, flat, with the bucket in the label (chat Details). */
    fun usageCellsFor(
        usage: ProviderUsage?,
        nowMs: Long,
        locale: Locale = Locale.getDefault(),
        zone: TimeZone = TimeZone.getDefault(),
    ): List<FlatUsageCell> {
        if (usage == null || usage.status != UsageStatus.Ok || !reportsUsageLimits(usage.agentType, usage)) return emptyList()
        val placed = placedCells(usage, nowMs, locale, zone)
        val columns = orderedColumns(placed)
        val buckets = placed.map { it.bucket }.distinct()
        return buckets.flatMap { bucket ->
            columns.mapNotNull { column ->
                val p = placed.firstOrNull { it.bucket == bucket && it.cell.column == column } ?: return@mapNotNull null
                FlatUsageCell(if (bucket != null) "$bucket$BUCKET_SEP$column" else column, p.cell)
            }
        }
    }

    /** The newest and the oldest reading's time, for `Updated N min ago`. */
    fun usageFreshness(accounts: List<UsageAccountInput>): UsageFreshness {
        val times = accounts.mapNotNull { a ->
            a.usage?.takeIf { reportsUsageLimits(a.agentType, it) }?.fetchedAtMs
        }
        if (times.isEmpty()) return UsageFreshness(null, null)
        return UsageFreshness(times.max(), times.min())
    }
}
