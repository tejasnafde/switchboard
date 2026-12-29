package app.switchboard.mobile.ui.thread

import android.app.Activity
import android.content.Context
import android.content.ContextWrapper
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.remember
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.LifecycleEventObserver
import androidx.lifecycle.LifecycleOwner
import app.switchboard.mobile.data.thread.ThreadSessionCoordinator
import app.switchboard.mobile.domain.composer.ComposerFiles
import app.switchboard.mobile.domain.composer.ComposerImageSource
import app.switchboard.mobile.domain.composer.OutboxUiAction
import app.switchboard.mobile.domain.outbox.QueuedTurn
import app.switchboard.mobile.domain.thread.HubChatRef
import app.switchboard.mobile.domain.thread.ResultLink
import app.switchboard.mobile.ui.navigation.ThreadViewingLeaseLifecycle
import java.io.Closeable
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.launch

private val ProcessThreadCommandDispatcher = run {
    val scope = CoroutineScope(SupervisorJob() + Dispatchers.IO)
    ThreadCommandDispatcher { command -> scope.launch { command() } }
}

@Composable
fun ThreadSessionScreen(
    coordinator: ThreadSessionCoordinator,
    threadId: String,
    title: String,
    /** A model is writing this chat's title: the header shows what it has, dimmed. */
    titlePending: Boolean = false,
    backendLabel: String,
    onBack: () -> Unit,
    modifier: Modifier = Modifier,
    commandDispatcher: ThreadCommandDispatcher? = null,
    onImagesSelected: (List<ComposerImageSource>) -> Unit = {},
    /** Takes a paste over 32 KiB as a file; null when the backend cannot. */
    onLargePaste: ((paste: ComposerFiles.LargePaste, onFailed: (String) -> Boolean) -> Unit)? = null,
    onRemoveImage: (String) -> Unit = {},
    queuedTurns: List<QueuedTurn> = emptyList(),
    onOutboxAction: (String, OutboxUiAction) -> Unit = { _, _ -> },
    composerError: String? = null,
    gitContext: GitContextPresentation? = null,
    onRefreshGitContext: () -> Unit = {},
    viewingLeaseLifecycle: ThreadViewingLeaseLifecycle? = null,
    registerViewingLeaseRenewal: ((() -> Unit) -> Closeable)? = null,
    onFork: (messageId: String, withWorktree: Boolean) -> Unit = { _, _ -> },
    offerWorktreeFork: Boolean = true,
    onOpenHubChat: (HubChatRef) -> Unit = {},
    onOpenResultChat: ((ResultLink) -> Unit)? = null,
    snoozeLine: @Composable () -> Unit = {},
    details: ThreadDetails? = null,
    /** The chat is moving to another machine: no composer, only [moveBanner]. */
    readOnly: Boolean = false,
    moveBanner: @Composable () -> Unit = {},
    /** Replaces the send: a departed chat's draft goes to the machine that holds it now. */
    sendElsewhere: (() -> Unit)? = null,
) {
    val session by coordinator.state.collectAsState()
    val router = remember(coordinator, commandDispatcher) {
        ThreadSessionCommandRouter(
            commands = CoordinatorThreadSessionCommandPort(coordinator),
            dispatcher = commandDispatcher ?: ProcessThreadCommandDispatcher,
        )
    }
    DisposableEffect(coordinator) {
        coordinator.start()
        onDispose(coordinator::close)
    }
    ThreadViewingLeaseEffect(viewingLeaseLifecycle, registerViewingLeaseRenewal)
    ThreadScreen(
        threadId = threadId,
        title = title,
        titlePending = titlePending,
        backendLabel = backendLabel,
        loadState = session.load.toUiLoadState(),
        onRetry = coordinator::refresh,
        onLoadOlder = coordinator::loadOlder,
        olderCursor = coordinator.currentThread()?.nextBeforeId,
        onAction = router::perform,
        onBack = onBack,
        modifier = modifier,
        composer = if (readOnly) {
            null
        } else {
            session.toComposerPresentation().let { presentation ->
                if (composerError == null) presentation else presentation.copy(error = composerError)
            }
        },
        onDraftChange = coordinator::updateDraft,
        onSend = sendElsewhere ?: router::send,
        onToggleDelivery = coordinator::toggleNextDelivery,
        held = session.toHeldPresentation(),
        onHeldAction = { messageId, promote ->
            (commandDispatcher ?: ProcessThreadCommandDispatcher).dispatch { coordinator.actOnHeld(messageId, promote) }
        },
        onHeldResume = { messageId ->
            (commandDispatcher ?: ProcessThreadCommandDispatcher).dispatch { coordinator.resumeHeld(messageId) }
        },
        onSendOverride = router::sendText,
        onInterrupt = router::interrupt,
        onRuntimeModeChange = router::selectRuntimeMode,
        models = session.models,
        profiles = session.profiles,
        archive = session.archive,
        gitContext = gitContext,
        onModelChange = coordinator::selectModel,
        onRefreshModels = coordinator::refreshModels,
        onProfileChange = coordinator::selectProfile,
        onRefreshProfiles = coordinator::refreshProfiles,
        onArchive = { coordinator.archive(onBack) },
        onRefreshGitContext = onRefreshGitContext,
        onClearLocalFeed = router::clearVisibleFeed,
        skills = session.skills,
        pendingActions = session.pendingActions,
        onImagesSelected = onImagesSelected,
        onLargePaste = onLargePaste,
        onRemoveImage = onRemoveImage,
        onRemoveReviewPill = coordinator::removeReviewPill,
        onQuote = coordinator::addQuote.takeUnless { readOnly },
        queuedTurns = queuedTurns,
        onOutboxAction = onOutboxAction,
        forkMetadata = session.forkMetadata,
        onFork = onFork,
        offerWorktreeFork = offerWorktreeFork,
        prLinks = session.prLinks,
        onUnlinkPrLink = { ref ->
            (commandDispatcher ?: ProcessThreadCommandDispatcher).dispatch { coordinator.unlinkPrLink(ref) }
        },
        mergeBack = session.mergeBack,
        onOpenMergeBackSend = {
            (commandDispatcher ?: ProcessThreadCommandDispatcher).dispatch { coordinator.openSendBack() }
        },
        onOpenMergeBackEdit = coordinator::openEditMergeBack,
        onMergeBackTextChange = coordinator::setMergeBackText,
        onMergeBackClose = coordinator::closeMergeBack,
        onMergeBackSubmit = {
            (commandDispatcher ?: ProcessThreadCommandDispatcher).dispatch { coordinator.submitMergeBack() }
        },
        onDiscardMergeBack = { id ->
            (commandDispatcher ?: ProcessThreadCommandDispatcher).dispatch { coordinator.discardMergeBack(id) }
        },
        limitResume = session.limitResume,
        compactionPolicy = session.compactionPolicy,
        onResumeLimitNow = {
            (commandDispatcher ?: ProcessThreadCommandDispatcher).dispatch { coordinator.resumeLimitNow() }
        },
        onCancelLimitResume = {
            (commandDispatcher ?: ProcessThreadCommandDispatcher).dispatch { coordinator.cancelLimitResume() }
        },
        hub = session.hub,
        onToggleHub = coordinator::toggleHubExpanded,
        onRetryHub = coordinator::retryHub,
        onStopHubChild = { childId ->
            (commandDispatcher ?: ProcessThreadCommandDispatcher).dispatch { coordinator.stopHubChild(childId) }
        },
        onStopAllHubChildren = {
            (commandDispatcher ?: ProcessThreadCommandDispatcher).dispatch { coordinator.stopAllHubChildren() }
        },
        onOpenHubChat = onOpenHubChat,
        subagents = session.subagents,
        onRefreshSubagents = coordinator::refreshSubagents,
        onOpenResultChat = onOpenResultChat,
        snoozeLine = snoozeLine,
        details = details,
        moveBanner = moveBanner,
    )
}

@Composable
private fun ThreadViewingLeaseEffect(
    owner: ThreadViewingLeaseLifecycle?,
    registerRenewal: ((() -> Unit) -> Closeable)?,
) {
    if (owner == null || registerRenewal == null) return
    val activity = LocalContext.current.findActivity()
    val lifecycleOwner = activity as? LifecycleOwner
    DisposableEffect(owner, registerRenewal, lifecycleOwner) {
        owner.onVisible()
        val renewal = registerRenewal(owner::onForegroundRenewal)
        val observer = LifecycleEventObserver { _, event ->
            if (
                event == Lifecycle.Event.ON_STOP &&
                activity?.isChangingConfigurations != true
            ) {
                owner.onBackground()
            }
        }
        lifecycleOwner?.lifecycle?.addObserver(observer)
        onDispose {
            lifecycleOwner?.lifecycle?.removeObserver(observer)
            renewal.close()
            owner.close()
        }
    }
}

private tailrec fun Context.findActivity(): Activity? = when (this) {
    is Activity -> this
    is ContextWrapper -> baseContext.findActivity()
    else -> null
}
