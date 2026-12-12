package app.switchboard.mobile.data.remote

import app.switchboard.mobile.domain.remote.ProviderInstance
import app.switchboard.mobile.domain.remote.RemoteOutcome
import app.switchboard.mobile.domain.remote.RemoteResponse
import app.switchboard.mobile.domain.usage.ProviderUsage
import app.switchboard.mobile.domain.usage.UsageInstancesRead
import app.switchboard.mobile.domain.usage.UsageLoadState
import app.switchboard.mobile.domain.usage.UsageScreenModel
import app.switchboard.mobile.domain.usage.UsageStatus
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow

/** The two reads of the Usage screen. */
interface UsageRemote {
    fun listProviderInstances(callback: (RemoteResponse<List<ProviderInstance>>) -> Unit)

    /** With [force] the backend reads the provider again instead of answering from its cache. */
    fun providerUsage(instanceId: String, force: Boolean, callback: (RemoteResponse<ProviderUsage>) -> Unit)
}

/** Reads through a connected machine's client. */
class ClientUsageRemote(private val client: SwitchboardRemoteClient) : UsageRemote {
    override fun listProviderInstances(callback: (RemoteResponse<List<ProviderInstance>>) -> Unit) {
        client.listProviderInstances(callback)
    }

    override fun providerUsage(instanceId: String, force: Boolean, callback: (RemoteResponse<ProviderUsage>) -> Unit) {
        client.providerUsage(instanceId, force, callback)
    }
}

/**
 * Lists one machine's accounts, then reads each enabled account's limits. A
 * Refresh reads again with `{ force: true }` and keeps the old numbers on screen
 * until the new ones arrive. Answers from an older read are dropped.
 */
class UsageScreenLoader(
    private val remote: UsageRemote,
    private val log: (String) -> Unit = {},
) {
    private val mutableState = MutableStateFlow(UsageLoadState())
    val state: StateFlow<UsageLoadState> = mutableState.asStateFlow()
    private var request = 0L

    @Synchronized
    fun load(force: Boolean = false) {
        val token = ++request
        mutableState.value = mutableState.value.copy(refreshing = true)
        remote.listProviderInstances { response ->
            when (val outcome = response.outcome) {
                is RemoteOutcome.Failure -> {
                    log("listing the agent accounts failed: ${outcome.message}")
                    update(token) {
                        // Keep a list already on screen; only a first read fails the screen.
                        if (it.instances is UsageInstancesRead.Read) {
                            it.copy(refreshing = false)
                        } else {
                            UsageLoadState(UsageInstancesRead.Failed(outcome.message))
                        }
                    }
                }
                is RemoteOutcome.Success -> {
                    val accounts = UsageScreenModel.accountsToRead(outcome.value)
                    update(token) {
                        UsageLoadState(
                            instances = UsageInstancesRead.Read(outcome.value),
                            usage = it.usage.filterKeys { id -> accounts.any { a -> a.id == id } },
                            refreshing = accounts.isNotEmpty(),
                        )
                    }
                    val expected = accounts.map { it.id }.toSet()
                    val answered = mutableSetOf<String>()
                    accounts.forEach { account -> readUsage(token, account, force, expected, answered) }
                }
            }
        }
    }

    @Synchronized
    fun close() {
        request += 1
    }

    /** [answered] is only touched inside [update], which holds the lock. */
    private fun readUsage(
        token: Long,
        account: ProviderInstance,
        force: Boolean,
        expected: Set<String>,
        answered: MutableSet<String>,
    ) {
        remote.providerUsage(account.id, force) { response ->
            val usage = when (val outcome = response.outcome) {
                is RemoteOutcome.Success -> outcome.value
                is RemoteOutcome.Failure -> {
                    log("reading the usage limits of ${account.id} failed: ${outcome.message}")
                    ProviderUsage(instanceId = account.id, agentType = account.agentType, status = UsageStatus.Error)
                }
            }
            update(token) { state ->
                answered += account.id
                // A refresh keeps the old numbers on screen, so it is done once every account answered this read.
                state.copy(usage = state.usage + (account.id to usage), refreshing = !answered.containsAll(expected))
            }
        }
    }

    @Synchronized
    private fun update(token: Long, change: (UsageLoadState) -> UsageLoadState) {
        if (token != request) return
        mutableState.value = change(mutableState.value)
    }
}
