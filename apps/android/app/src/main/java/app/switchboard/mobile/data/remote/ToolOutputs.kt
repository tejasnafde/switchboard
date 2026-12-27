package app.switchboard.mobile.data.remote

import app.switchboard.mobile.domain.remote.RemoteOutcome
import app.switchboard.mobile.platform.protocol.RequestSubmission
import java.util.concurrent.atomic.AtomicBoolean
import kotlin.coroutines.resume
import kotlinx.coroutines.suspendCancellableCoroutine

/** Where a cut tool output came from. [messageId] is empty for a live row, which has no message yet. */
data class ToolOutputRef(val messageId: String, val toolId: String)

/** Reads the whole of a tool output that arrived as its start. */
class ToolOutputs(
    private val threadId: String,
    private val remote: SwitchboardRemoteClient,
) {
    /** The output, or null when the call failed or the machine no longer has it. */
    suspend fun load(ref: ToolOutputRef): String? = suspendCancellableCoroutine { continuation ->
        // A rejected submission may never call back, so whichever answers first counts.
        val answered = AtomicBoolean(false)
        val done = { value: String? -> if (answered.compareAndSet(false, true)) continuation.resume(value) }
        val submission = remote.loadToolOutput(threadId, ref) {
            done((it.outcome as? RemoteOutcome.Success)?.value?.text)
        }
        if (submission is RequestSubmission.Rejected) done(null)
    }
}
