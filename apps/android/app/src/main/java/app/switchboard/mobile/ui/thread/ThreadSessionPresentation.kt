package app.switchboard.mobile.ui.thread

import app.switchboard.mobile.data.thread.ThreadComposerState
import app.switchboard.mobile.data.thread.ThreadSessionControl
import app.switchboard.mobile.data.thread.ThreadSessionLoad
import app.switchboard.mobile.data.thread.ThreadSessionPlanAction
import app.switchboard.mobile.data.thread.ThreadSessionState
import app.switchboard.mobile.domain.remote.ApprovalDecision
import app.switchboard.mobile.domain.remote.RuntimeMode
import app.switchboard.mobile.domain.composer.ComposerAttachment
import app.switchboard.mobile.domain.thread.HeldTurnActions
import app.switchboard.mobile.domain.thread.QueueToggle
import app.switchboard.mobile.domain.thread.TurnDeliveryPolicy

data class ThreadComposerPresentation(
    val draft: String,
    val runtimeMode: RuntimeMode,
    val submitting: Boolean,
    val interrupting: Boolean,
    val modeChanging: Boolean,
    val error: String?,
    val controlMessage: String?,
    val focusRequest: Long,
    val showInterrupt: Boolean,
    val attachments: List<ComposerAttachment> = emptyList(),
    val editingOrigin: String? = null,
    val modelLabel: String? = null,
    /** Steer/queue chip for the next send; null when idle or the choice does not apply. */
    val queueToggle: QueueToggle? = null,
    /** Replaces the idle placeholder while a turn runs. */
    val runningPlaceholder: String? = null,
    /** The label of a review pill the next send carries; null without one. */
    val reviewPillLabel: String? = null,
    /** Files still uploading; Send shows but waits for them. */
    val uploading: Int = 0,
    /** The agent's suggested next prompt, shown as a chip above the composer; null hides it. */
    val promptSuggestion: String? = null,
) {
    val canSend: Boolean
        get() = canSendNow()

    /** Send shows instead of the microphone; [sendWaits] says whether it is enabled. */
    fun canSendNow(): Boolean =
        (draft.isNotBlank() || attachments.isNotEmpty() || reviewPillLabel != null || uploading > 0) && !submitting

    val sendWaits: Boolean
        get() = uploading > 0
}

/** Messages the backend holds until the running turn ends, as the feed shows them. */
data class ThreadHeldPresentation(
    val messageIds: Set<String> = emptySet(),
    val actions: HeldTurnActions = TurnDeliveryPolicy.heldTurnActions(null),
    val errors: Map<String, String> = emptyMap(),
    val busy: Set<String> = emptySet(),
    /** The queue waits for Resume after a failed or usage-limited turn. */
    val queueHeld: Boolean = false,
    /** Rows that could not start, with why; they offer only Cancel. */
    val failed: Map<String, String> = emptyMap(),
)

fun ThreadSessionState.toHeldPresentation(): ThreadHeldPresentation {
    val thread = when (val value = load) {
        is ThreadSessionLoad.Loading -> value.cached
        is ThreadSessionLoad.Ready -> value.thread
        is ThreadSessionLoad.Failed -> value.cached
    }
    // Only a backend that can act on a held message gets its controls.
    if (!followUp.canControlHeld || thread == null) return ThreadHeldPresentation()
    return ThreadHeldPresentation(
        messageIds = thread.heldTurns,
        actions = TurnDeliveryPolicy.heldTurnActions(thread.provider, thread.canSteer),
        errors = followUp.heldErrors,
        busy = followUp.heldBusy,
        queueHeld = thread.queueHeld,
        failed = thread.failedHeld,
    )
}

fun ThreadSessionLoad.toUiLoadState(): ThreadLoadState = when (this) {
    is ThreadSessionLoad.Loading -> ThreadLoadState.Loading(cached)
    is ThreadSessionLoad.Ready -> ThreadLoadState.Ready(
        thread = thread,
        cached = cached,
        refreshing = refreshing,
        recoveryMessage = recoveryMessage,
    )
    is ThreadSessionLoad.Failed -> ThreadLoadState.Failed(message, cached)
}

fun ThreadSessionState.toComposerPresentation(): ThreadComposerPresentation {
    val thread = when (val value = load) {
        is ThreadSessionLoad.Loading -> value.cached
        is ThreadSessionLoad.Ready -> value.thread
        is ThreadSessionLoad.Failed -> value.cached
    }
    val running = thread?.status == "running"
    val provider = thread?.provider
    val toggle = if (running && followUp.canQueue && TurnDeliveryPolicy.canSteer(provider, thread?.canSteer)) {
        TurnDeliveryPolicy.queueToggle(followUp.preferred, composer.flipNextDelivery)
    } else {
        null
    }
    return composer.toPresentation(
        controlMessage = controlMessage,
        showInterrupt = running,
        modelLabel = thread?.resolvedModel,
    ).copy(
        queueToggle = toggle,
        runningPlaceholder = if (running) TurnDeliveryPolicy.runningPlaceholder(provider, toggle?.queues == true, thread?.canSteer) else null,
        promptSuggestion = thread?.promptSuggestion?.takeIf {
            promptSuggestionAvailable && !running && composer.draft.isEmpty() && !composer.submitting
        },
    )
}

private fun ThreadComposerState.toPresentation(
    controlMessage: String?,
    showInterrupt: Boolean,
    modelLabel: String?,
) = ThreadComposerPresentation(
    draft = draft,
    runtimeMode = runtimeMode,
    modelLabel = modelLabel,
    submitting = submitting,
    interrupting = interrupting,
    modeChanging = modeChanging,
    error = error,
    controlMessage = controlMessage,
    focusRequest = focusRequest,
    showInterrupt = showInterrupt,
    attachments = attachments,
    editingOrigin = editingOrigin,
    reviewPillLabel = reviewPill?.label,
    uploading = uploading,
)

fun ThreadUiAction.toSessionControl(): ThreadSessionControl = when (this) {
    is ThreadUiAction.Approval -> ThreadSessionControl.Approval(
        requestId,
        when (decision) {
            ThreadApprovalDecision.APPROVE -> ApprovalDecision.Approve
            ThreadApprovalDecision.DENY -> ApprovalDecision.Deny
        },
        response,
    )
    is ThreadUiAction.AnswerQuestion -> ThreadSessionControl.AnswerQuestion(requestId, answers)
    is ThreadUiAction.Plan -> ThreadSessionControl.Plan(
        planId,
        when (action) {
            ThreadPlanAction.IMPLEMENT -> ThreadSessionPlanAction.Implement
            ThreadPlanAction.ITERATE -> ThreadSessionPlanAction.Iterate
        },
    )
    is ThreadUiAction.OpenFile -> ThreadSessionControl.OpenFile(fileEditId, repoRoot, relPath)
    is ThreadUiAction.SendUndelivered -> ThreadSessionControl.SendUndelivered(messageId, targetThreadId, text)
}
