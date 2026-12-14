package app.switchboard.mobile.data.remote

import app.switchboard.mobile.domain.remote.CurrentBranchResult
import app.switchboard.mobile.domain.remote.ProviderInstance
import app.switchboard.mobile.domain.remote.RemoteOutcome
import app.switchboard.mobile.domain.remote.RemoteResponse
import app.switchboard.mobile.domain.thread.BranchName
import app.switchboard.mobile.domain.thread.ChatDetails
import app.switchboard.mobile.domain.thread.DetailsRead
import app.switchboard.mobile.domain.thread.DiffStat
import app.switchboard.mobile.domain.usage.ProviderUsage
import app.switchboard.mobile.platform.protocol.RequestSubmission
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow

/** The reads of the chat Details sheet (`details_sheet_v1`). */
interface ChatDetailsRemote {
    fun currentBranch(cwd: String, callback: (RemoteResponse<CurrentBranchResult>) -> Unit): RequestSubmission
    fun diffStat(cwd: String, callback: (RemoteResponse<DiffStat?>) -> Unit): RequestSubmission
    fun instanceUsage(instanceId: String, callback: (RemoteResponse<ProviderUsage>) -> Unit): RequestSubmission

    /** The machine's accounts, to name the chat's account when its agent has several. Null sends nothing. */
    fun listProviderInstances(callback: (RemoteResponse<List<ProviderInstance>>) -> Unit): RequestSubmission? = null
}

data class ChatDetailsState(
    val branch: DetailsRead<BranchName> = DetailsRead.Reading,
    val diff: DetailsRead<DiffStat> = DetailsRead.Reading,
    /** The account's whole reading; null while reading, or when the call failed. */
    val usage: ProviderUsage? = null,
    val usageReading: Boolean = false,
    /** The chat's account name when its agent has more than one enabled account; null otherwise. */
    val accountName: String? = null,
)

/**
 * Reads the branch, the diff stat and the account's usage limits each time
 * the sheet opens or its account changes. A response from an older read, or
 * from another connection generation, is dropped. [onShown] runs when the
 * sheet opens and [onHidden] when it closes or the coordinator is dropped
 * while open (the Reviews list reads while the sheet shows its checks).
 */
class ChatDetailsCoordinator(
    private val expectedGeneration: Long,
    private val cwd: String,
    private val remote: ChatDetailsRemote,
    private val log: (String) -> Unit = {},
    private val onShown: () -> Unit = {},
    private val onHidden: () -> Unit = {},
) {
    private val mutableState = MutableStateFlow(ChatDetailsState())
    val state: StateFlow<ChatDetailsState> = mutableState.asStateFlow()
    private var request = 0L
    private var open = false

    @Synchronized
    fun refresh(instanceId: String) {
        if (!open) {
            open = true
            onShown()
        }
        val token = ++request
        mutableState.value = ChatDetailsState(usageReading = true)
        submitted(token, remote.currentBranch(cwd) { response ->
            update(token, response) {
                val branch = when (val outcome = response.outcome) {
                    is RemoteOutcome.Success -> when (val result = outcome.value) {
                        is CurrentBranchResult.Available -> DetailsRead.Read(BranchName(result.branch))
                        is CurrentBranchResult.Unavailable -> DetailsRead.Failed
                    }
                    is RemoteOutcome.Failure -> failed("branch", outcome.message)
                }
                it.copy(branch = branch)
            }
        }) { it.copy(branch = DetailsRead.Failed) }
        submitted(token, remote.diffStat(cwd) { response ->
            update(token, response) {
                val diff = when (val outcome = response.outcome) {
                    is RemoteOutcome.Success -> outcome.value?.let { stat -> DetailsRead.Read(stat) } ?: DetailsRead.Failed
                    is RemoteOutcome.Failure -> failed("diff stat", outcome.message)
                }
                it.copy(diff = diff)
            }
        }) { it.copy(diff = DetailsRead.Failed) }
        remote.listProviderInstances { response ->
            update(token, response) {
                when (val outcome = response.outcome) {
                    is RemoteOutcome.Success -> it.copy(accountName = ChatDetails.accountLabel(outcome.value, instanceId))
                    is RemoteOutcome.Failure -> {
                        log("listing the accounts failed: ${outcome.message}")
                        it
                    }
                }
            }
        }
        submitted(token, remote.instanceUsage(instanceId) { response ->
            update(token, response) {
                val usage = when (val outcome = response.outcome) {
                    is RemoteOutcome.Success -> outcome.value
                    is RemoteOutcome.Failure -> {
                        log("reading the usage limits failed: ${outcome.message}")
                        null
                    }
                }
                it.copy(usage = usage, usageReading = false)
            }
        }) { it.copy(usageReading = false) }
    }

    @Synchronized
    fun close() {
        request += 1
        if (open) {
            open = false
            onHidden()
        }
    }

    private fun failed(what: String, message: String): DetailsRead<Nothing> {
        log("reading the $what failed: $message")
        return DetailsRead.Failed
    }

    @Synchronized
    private fun <T> update(token: Long, response: RemoteResponse<T>, change: (ChatDetailsState) -> ChatDetailsState) {
        if (token != request || response.key.generation != expectedGeneration) return
        mutableState.value = change(mutableState.value)
    }

    /** A request the client never sent fails its row at once. */
    @Synchronized
    private fun submitted(token: Long, submission: RequestSubmission, failed: (ChatDetailsState) -> ChatDetailsState) {
        if (submission is RequestSubmission.Rejected && token == request) mutableState.value = failed(mutableState.value)
    }
}
