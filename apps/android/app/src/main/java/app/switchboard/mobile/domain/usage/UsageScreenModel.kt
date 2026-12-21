package app.switchboard.mobile.domain.usage

import app.switchboard.mobile.domain.remote.ProviderInstance
import java.util.Locale
import java.util.TimeZone

/** A connected machine the Usage screen can read. */
data class UsageMachine(val id: String, val label: String)

/** `provider-instances:list` for one machine. */
sealed interface UsageInstancesRead {
    data object Reading : UsageInstancesRead

    data class Failed(val message: String) : UsageInstancesRead

    data class Read(val instances: List<ProviderInstance>) : UsageInstancesRead
}

/** One machine's reads: its accounts, then each enabled account's reading by instance id. */
data class UsageLoadState(
    val instances: UsageInstancesRead = UsageInstancesRead.Reading,
    val usage: Map<String, ProviderUsage> = emptyMap(),
    val refreshing: Boolean = false,
)

/** One line of an account: a limit with its bar, or a text cell (spend balance, overage). */
data class UsageLine(
    /** `5-hour`, or `Claude and GPT · 5-hour` for a grouped account. */
    val label: String,
    val cell: UsageCell,
    /** `2 resets available` on the limit a banked Codex reset would clear. */
    val note: String? = null,
)

data class UsageAccountPresentation(
    val instanceId: String,
    val name: String,
    /** `Max · dev@example.com`; null when neither is known. */
    val subtitle: String?,
    /** One muted line in place of the limits (reading, signed out, failed). */
    val note: String?,
    val lines: List<UsageLine>,
)

data class UsageGroupPresentation(val name: String, val accounts: List<UsageAccountPresentation>)

data class UsageScreenPresentation(
    val machines: List<UsageMachine>,
    val selectedMachineId: String?,
    /** Filter chips show only when more than one machine is connected. */
    val showMachineChips: Boolean,
    /** `Updated 2 min ago`; null before any reading arrives. */
    val updated: String?,
    /** `2 running low`, the filter chip; null when nothing is. */
    val runningLowTitle: String?,
    /** The worst tone among the running-low limits, for the chip's dot. */
    val runningLowTone: LeftTone,
    /** True while the list is narrowed to the running-low rows. */
    val lowOnly: Boolean,
    val groups: List<UsageGroupPresentation>,
    /** The whole body when there is nothing else to show. */
    val empty: String?,
    val reading: Boolean,
)

object UsageScreenModel {
    const val NO_MACHINE = "Connect a machine to see its usage limits."
    const val NO_ACCOUNTS = "No agent accounts on this machine."
    const val READING = "Reading limits…"
    const val SIGNED_OUT = "Signed out. Sign in again on the computer."
    const val UNSUPPORTED = "This machine cannot read these limits."
    const val FAILED = "Could not read limits."

    /** The machine to show: the chosen one while it is still connected, else the first. */
    fun selectedMachine(machines: List<UsageMachine>, chosenId: String?): UsageMachine? =
        machines.firstOrNull { it.id == chosenId } ?: machines.firstOrNull()

    /** The enabled accounts, in the order the backend lists them. */
    fun accountsToRead(instances: List<ProviderInstance>): List<ProviderInstance> = instances.filter { it.enabled }

    fun inputs(load: UsageLoadState): List<UsageAccountInput> {
        val instances = (load.instances as? UsageInstancesRead.Read)?.instances ?: return emptyList()
        return accountsToRead(instances).map { instance ->
            UsageAccountInput(
                instanceId = instance.id,
                agentType = instance.agentType,
                name = instance.displayName,
                isDefault = instance.id == "${instance.agentType}-default",
                usage = load.usage[instance.id],
                lastPlan = instance.lastPlan,
            )
        }
    }

    fun present(
        machines: List<UsageMachine>,
        chosenMachineId: String?,
        load: UsageLoadState?,
        nowMs: Long,
        /** The `N running low` filter; it turns itself off once nothing runs low. */
        lowOnly: Boolean = false,
        locale: Locale = Locale.getDefault(),
        zone: TimeZone = TimeZone.getDefault(),
    ): UsageScreenPresentation {
        val machine = selectedMachine(machines, chosenMachineId)
        fun body(
            empty: String?,
            groups: List<UsageGroupPresentation> = emptyList(),
            low: List<RunningLowItem> = emptyList(),
            updated: String? = null,
            reading: Boolean = false,
        ) = UsageScreenPresentation(
            machines = machines,
            selectedMachineId = machine?.id,
            showMachineChips = machines.size > 1,
            updated = updated,
            runningLowTitle = if (low.isEmpty()) null else "${low.size} running low",
            runningLowTone = low.firstOrNull()?.tone ?: LeftTone.Neutral,
            lowOnly = lowOnly && low.isNotEmpty(),
            groups = groups,
            empty = empty,
            reading = reading,
        )
        if (machine == null || load == null) return body(NO_MACHINE)
        when (load.instances) {
            UsageInstancesRead.Reading -> return body(null, reading = true)
            is UsageInstancesRead.Failed -> return body(FAILED)
            is UsageInstancesRead.Read -> Unit
        }
        val accounts = inputs(load)
        val groups = UsageView.buildUsageGroups(accounts, nowMs, locale, zone)
        if (groups.isEmpty()) return body(NO_ACCOUNTS)
        val oldest = UsageView.usageFreshness(accounts).oldestMs
        val low = UsageView.runningLow(groups)
        val shown = if (lowOnly && low.isNotEmpty()) UsageView.runningLowGroups(groups) else groups
        return body(
            empty = null,
            groups = shown.map { group ->
                UsageGroupPresentation(group.name, group.accounts.map(::account))
            },
            low = low,
            updated = oldest?.let { "Updated ${UsageMath.formatUpdatedAgo(it, nowMs)}" },
            reading = load.refreshing || accounts.any { it.usage == null },
        )
    }

    private fun account(row: UsageAccountRow): UsageAccountPresentation {
        val credit = "${row.resetCredits} ${if (row.resetCredits == 1) "reset" else "resets"} available"
        fun line(bucket: String?, cell: UsageCell) = UsageLine(
            label = bucket?.let { "${UsageView.shortBucket(it)} · ${cell.column}" } ?: cell.column,
            cell = cell,
            note = credit.takeIf { cell is UsageCell.Limit && cell.resetsHere && row.resetCredits > 0 },
        )
        val lines = row.cells.filterNotNull().map { line(null, it) } +
            row.buckets.flatMap { bucket -> bucket.cells.filterNotNull().map { line(bucket.name, it) } }
        return UsageAccountPresentation(
            instanceId = row.instanceId,
            name = row.name,
            subtitle = listOfNotNull(row.plan, row.email).takeIf { it.isNotEmpty() }?.joinToString(" · "),
            note = note(row),
            lines = lines,
        )
    }

    private fun note(row: UsageAccountRow): String? = when (row.state) {
        UsageAccountState.Ok -> null
        UsageAccountState.Loading -> READING
        UsageAccountState.SignedOut -> SIGNED_OUT
        UsageAccountState.Error -> when (row.status) {
            UsageStatus.Unsupported -> UNSUPPORTED
            UsageStatus.RefreshPending -> READING
            else -> FAILED
        }
    }
}
