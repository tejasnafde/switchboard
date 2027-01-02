package app.switchboard.mobile.ui.thread

import android.content.ClipData
import android.content.ClipboardManager
import android.net.Uri
import android.graphics.BitmapFactory
import android.util.Base64
import androidx.activity.compose.BackHandler
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.Image
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.interaction.MutableInteractionSource
import androidx.compose.foundation.interaction.collectIsPressedAsState
import androidx.compose.foundation.text.selection.DisableSelection
import androidx.compose.foundation.text.selection.LocalTextSelectionColors
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.foundation.text.selection.TextSelectionColors
import androidx.compose.foundation.text.InlineTextContent
import androidx.compose.foundation.text.appendInlineContent
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.ColumnScope
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.RowScope
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.statusBarsPadding
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.layout.wrapContentWidth
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.lazy.itemsIndexed
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Card
import androidx.compose.material3.CardDefaults
import androidx.compose.material3.AssistChip
import androidx.compose.material3.Checkbox
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.ModalBottomSheet
import androidx.compose.material3.SegmentedButton
import androidx.compose.material3.SegmentedButtonDefaults
import androidx.compose.material3.SingleChoiceSegmentedButtonRow
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.RadioButton
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.material3.TextField
import androidx.compose.material3.TextFieldDefaults
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.ArrowBack
import androidx.compose.material.icons.filled.Close
import androidx.compose.material.icons.filled.MoreVert
import androidx.compose.material.icons.outlined.Info
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.staticCompositionLocalOf
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.produceState
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.asImageBitmap
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.clipToBounds
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.focus.focusRequester
import androidx.compose.ui.focus.onFocusChanged
import androidx.compose.foundation.selection.selectable
import androidx.compose.foundation.selection.toggleable
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.semantics.collapse
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.expand
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.liveRegion
import androidx.compose.ui.semantics.stateDescription
import androidx.compose.ui.text.Placeholder
import androidx.compose.ui.text.PlaceholderVerticalAlign
import androidx.compose.ui.text.SpanStyle
import androidx.compose.ui.text.buildAnnotatedString
import androidx.compose.ui.text.rememberTextMeasurer
import androidx.compose.ui.text.withStyle
import androidx.compose.ui.text.font.FontStyle
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.em
import androidx.compose.ui.unit.sp
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.window.Dialog
import androidx.compose.ui.window.DialogProperties
import app.switchboard.mobile.data.remote.ToolOutputRef
import app.switchboard.mobile.domain.composer.ComposerAttachment
import app.switchboard.mobile.domain.composer.ComposerFiles
import app.switchboard.mobile.domain.composer.ComposerImageSource
import app.switchboard.mobile.domain.composer.OutboxPresentationPolicy
import app.switchboard.mobile.domain.composer.OutboxUiAction
import app.switchboard.mobile.domain.outbox.OutboxDeliveryState
import app.switchboard.mobile.domain.outbox.QueuedTurn
import app.switchboard.mobile.domain.remote.ApprovalDecision
import app.switchboard.mobile.domain.thread.AgentDigest
import app.switchboard.mobile.domain.thread.CodexDirectives
import app.switchboard.mobile.domain.thread.CompactionOfferPolicy
import app.switchboard.mobile.domain.thread.FollowUpSuggestion
import app.switchboard.mobile.domain.thread.FeedItem
import app.switchboard.mobile.domain.thread.FileDiffStorage
import app.switchboard.mobile.domain.thread.HostWriteCards
import app.switchboard.mobile.domain.thread.SecretInstructionPart
import app.switchboard.mobile.domain.thread.SecretRequestCard
import app.switchboard.mobile.domain.thread.SecretRequestCards
import app.switchboard.mobile.domain.thread.HostWritePreview
import app.switchboard.mobile.domain.thread.HUB_REMOTE_CHILD_NO_REPORT
import app.switchboard.mobile.domain.thread.HUB_REMOTE_CHILD_READ_NOTE
import app.switchboard.mobile.domain.thread.HubChatRef
import app.switchboard.mobile.domain.thread.ResultLink
import app.switchboard.mobile.domain.thread.HubChildView
import app.switchboard.mobile.domain.thread.HubChildren
import app.switchboard.mobile.domain.thread.LimitOutlook
import app.switchboard.mobile.domain.thread.LimitResume
import app.switchboard.mobile.domain.thread.LimitState
import app.switchboard.mobile.domain.thread.MergeBackRow
import app.switchboard.mobile.domain.thread.PrLink
import app.switchboard.mobile.domain.thread.PrLinkRef
import app.switchboard.mobile.domain.thread.ChatDetails
import app.switchboard.mobile.domain.thread.PrLinkRows
import app.switchboard.mobile.domain.thread.PromptSuggestions
import app.switchboard.mobile.domain.thread.QueueToggle
import app.switchboard.mobile.domain.thread.SyntheticTone
import app.switchboard.mobile.domain.thread.SystemMarkers
import app.switchboard.mobile.domain.thread.TurnDeliveryPolicy
import app.switchboard.mobile.domain.thread.UsageLimitRows
import app.switchboard.mobile.domain.remote.RuntimeMode
import app.switchboard.mobile.domain.remote.ProviderSkill
import app.switchboard.mobile.domain.remote.ForkLineageMetadata
import app.switchboard.mobile.data.thread.MergeBackSheet
import app.switchboard.mobile.data.thread.MergeBackSheetMode
import app.switchboard.mobile.data.thread.MergeBackSheetPhase
import app.switchboard.mobile.data.thread.ThreadCompactionPolicy
import app.switchboard.mobile.data.thread.ThreadHubState
import app.switchboard.mobile.data.thread.ThreadSubagentState
import app.switchboard.mobile.data.thread.ThreadLimitResumeState
import app.switchboard.mobile.data.thread.ThreadMergeBackState
import app.switchboard.mobile.data.thread.ThreadPendingActions
import app.switchboard.mobile.data.thread.ThreadArchiveState
import app.switchboard.mobile.data.thread.ThreadModelState
import app.switchboard.mobile.data.thread.ThreadProfileState
import app.switchboard.mobile.data.thread.ThreadSessionCoordinator
import app.switchboard.mobile.domain.usage.UsageMath
import app.switchboard.mobile.platform.outbox.composerSource
import app.switchboard.mobile.ui.theme.Accent
import app.switchboard.mobile.ui.theme.StatusError
import app.switchboard.mobile.ui.theme.StatusSuccess
import app.switchboard.mobile.ui.theme.StatusWarning
import app.switchboard.mobile.ui.theme.TextError
import app.switchboard.mobile.ui.theme.TextSuccess
import app.switchboard.mobile.ui.theme.TextWarning
import app.switchboard.mobile.ui.theme.ChipLabel
import app.switchboard.mobile.ui.theme.GeistMono
import app.switchboard.mobile.ui.theme.Surface
import app.switchboard.mobile.ui.theme.SurfaceRaised
import app.switchboard.mobile.ui.theme.TextDim
import app.switchboard.mobile.ui.theme.TextPrimary
import app.switchboard.mobile.ui.theme.TextFaint
import app.switchboard.mobile.ui.theme.Violet
import app.switchboard.mobile.ui.components.InlineStatus
import app.switchboard.mobile.ui.components.InlineStatusProgress
import app.switchboard.mobile.ui.components.SectionLabel
import app.switchboard.mobile.ui.components.StatusTone
import app.switchboard.mobile.ui.components.SwitchboardListRow
import app.switchboard.mobile.ui.components.SwitchboardScaffold
import app.switchboard.mobile.ui.components.SwitchboardTopBarAction
import app.switchboard.mobile.ui.theme.SwitchboardDimensions
import app.switchboard.mobile.ui.reviews.ReviewsGlyph
import app.switchboard.mobile.ui.reviews.ReviewsGlyphIcon
import app.switchboard.mobile.ui.voice.ThreadVoicePrimaryControl
import app.switchboard.mobile.ui.voice.VoiceNoticeRow
import app.switchboard.mobile.ui.voice.rememberVoiceComposer
import app.switchboard.mobile.ui.demo.DemoBadge
import app.switchboard.mobile.ui.demo.LocalPhoneDemo
import app.switchboard.mobile.ui.demo.PhoneDemoCopy
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.delay
import kotlinx.coroutines.withContext
import java.io.File
import java.util.concurrent.atomic.AtomicBoolean
import java.util.Date
import java.util.Locale

@Composable
fun ThreadScreen(
    threadId: String,
    title: String,
    /** A model is writing this chat's title: the header shows what it has, dimmed. */
    titlePending: Boolean = false,
    backendLabel: String,
    loadState: ThreadLoadState,
    onRetry: () -> Unit,
    onLoadOlder: () -> Unit = {},
    olderCursor: String? = null,
    onAction: (ThreadUiAction) -> Unit,
    onBack: () -> Unit,
    modifier: Modifier = Modifier,
    composer: ThreadComposerPresentation? = null,
    onDraftChange: (String) -> Unit = {},
    onSend: () -> Unit = {},
    onInterrupt: () -> Unit = {},
    onRuntimeModeChange: (RuntimeMode) -> Unit = {},
    models: ThreadModelState = ThreadModelState(),
    profiles: ThreadProfileState = ThreadProfileState(),
    archive: ThreadArchiveState = ThreadArchiveState(),
    gitContext: GitContextPresentation? = null,
    onModelChange: (String) -> Unit = {},
    onRefreshModels: () -> Unit = {},
    onProfileChange: (String) -> Unit = {},
    onRefreshProfiles: () -> Unit = {},
    onArchive: () -> Unit = {},
    onRefreshGitContext: () -> Unit = {},
    onClearLocalFeed: () -> Unit = {},
    skills: List<ProviderSkill> = emptyList(),
    pendingActions: ThreadPendingActions = ThreadPendingActions(),
    onImagesSelected: (List<ComposerImageSource>) -> Unit = {},
    /** Takes a paste over 32 KiB as a file; null when the backend cannot. */
    onLargePaste: ((paste: ComposerFiles.LargePaste, onFailed: (String) -> Boolean) -> Unit)? = null,
    onRemoveImage: (String) -> Unit = {},
    onRemoveReviewPill: () -> Unit = {},
    /** Puts a quote chip in the composer; null in a chat that takes no message. */
    onQuote: ((agent: String, text: String, messageId: String?) -> Unit)? = null,
    queuedTurns: List<QueuedTurn> = emptyList(),
    onOutboxAction: (String, OutboxUiAction) -> Unit = { _, _ -> },
    forkMetadata: ForkLineageMetadata? = null,
    onFork: (messageId: String, withWorktree: Boolean) -> Unit = { _, _ -> },
    offerWorktreeFork: Boolean = true,
    onSendOverride: (String) -> Unit = {},
    onToggleDelivery: () -> Unit = {},
    held: ThreadHeldPresentation = ThreadHeldPresentation(),
    onHeldAction: (messageId: String, promote: Boolean) -> Unit = { _, _ -> },
    prLinks: List<PrLink> = emptyList(),
    onUnlinkPrLink: (PrLinkRef) -> Unit = {},
    onHeldResume: (messageId: String) -> Unit = {},
    mergeBack: ThreadMergeBackState = ThreadMergeBackState(),
    onOpenMergeBackSend: () -> Unit = {},
    onOpenMergeBackEdit: (id: String, forkTitle: String, text: String) -> Unit = { _, _, _ -> },
    onMergeBackTextChange: (String) -> Unit = {},
    onMergeBackSubmit: () -> Unit = {},
    onMergeBackClose: () -> Unit = {},
    onDiscardMergeBack: (id: String) -> Unit = {},
    limitResume: ThreadLimitResumeState = ThreadLimitResumeState(),
    /** The chat's idle compaction policy; null until read, so a chat set to Never never flashes the banner. */
    compactionPolicy: ThreadCompactionPolicy? = null,
    onResumeLimitNow: () -> Unit = {},
    onCancelLimitResume: () -> Unit = {},
    hub: ThreadHubState = ThreadHubState(),
    onToggleHub: () -> Unit = {},
    onRetryHub: () -> Unit = {},
    onStopHubChild: (childId: String) -> Unit = {},
    onStopAllHubChildren: () -> Unit = {},
    onOpenHubChat: (HubChatRef) -> Unit = {},
    subagents: ThreadSubagentState = ThreadSubagentState(),
    onRefreshSubagents: () -> Unit = {},
    /** Opens a chat a tool result names (a child start_children started); null shows no Open. */
    onOpenResultChat: ((ResultLink) -> Unit)? = null,
    /** The snoozed chat's line ([ThreadSnoozeLine]); empty when it is not snoozed. */
    snoozeLine: @Composable () -> Unit = {},
    details: ThreadDetails? = null,
    /** A moved chat's banner ([ThreadMoveBanner]); empty for a chat that is not leaving. */
    moveBanner: @Composable () -> Unit = {},
) {
    BackHandler(onBack = onBack)
    var selections by rememberSaveable(threadId) { mutableStateOf(QuestionSelections.empty()) }
    var lightboxUrl by rememberSaveable(threadId) { mutableStateOf<String?>(null) }
    var settingsOpen by rememberSaveable(threadId) { mutableStateOf(false) }
    var messageTarget by remember(threadId) { mutableStateOf<MessageTarget?>(null) }
    var forkMessageId by rememberSaveable(threadId) { mutableStateOf<String?>(null) }
    // Local to this screen, like the desktop's per-turn expansion.
    var expandedFileGroups by rememberSaveable(threadId) { mutableStateOf(emptySet<String>()) }
    // Per-thread, in memory only - a fresh screen instance re-offers.
    var compactionDismissed by rememberSaveable(threadId) { mutableStateOf(false) }
    // Keep holds for this idle period: the last message's time it was tapped at.
    var compactionKeptAt by rememberSaveable(threadId) { mutableStateOf<Long?>(null) }
    // Bumped by a follow-up chip tap so the composer takes focus.
    var composerFocus by remember(threadId) { mutableStateOf(0) }
    // onSendOverride is fire-and-forget (dispatched onto a worker coroutine), so
    // there is no synchronous result to gate a second tap on. Hide the offer the
    // instant it is tapped - that removes the Compact action before a second tap
    // can land. Two ways back: the durable enqueue itself failed (composer.error),
    // or the compact turn finished (metadata.lastTurnAt advances past the tap) -
    // composer.submitting is NOT that signal, it clears when the enqueue lands,
    // long before the turn completes. Once cleared, the ordinary token/idle
    // thresholds in CompactionOfferPolicy decide whether to offer again, so this
    // does not re-show the banner right after compacting.
    var compactionAwaitingResult by rememberSaveable(threadId) { mutableStateOf(false) }
    var compactionSubmittedAtMs by rememberSaveable(threadId) { mutableStateOf(0L) }
    val presentation = remember(loadState) { ThreadPresenter.present(loadState) }
    val metadata = presentation.metadataOrNull()
    val latestQuote by rememberUpdatedState(onQuote)
    val latestAttach by rememberUpdatedState(onImagesSelected)
    val quoteProvider by rememberUpdatedState(metadata?.provider)
    val canQuote = onQuote != null
    val holdActions = remember(threadId, canQuote) {
        HoldActions(
            onQuote = if (!canQuote) null else { target, text ->
                latestQuote?.invoke(
                    if (target.own) "you" else ThreadChromePolicy.quoteAuthor(quoteProvider),
                    text,
                    target.messageId,
                )
                composerFocus += 1
            },
            onAttach = if (!canQuote) null else { source ->
                latestAttach(listOf(source))
                composerFocus += 1
            },
            onFork = { forkMessageId = it },
        )
    }
    LaunchedEffect(threadId, composer?.error, metadata?.lastTurnAt) {
        if (!compactionAwaitingResult) return@LaunchedEffect
        val turnCompleted = (metadata?.lastTurnAt ?: 0L) > compactionSubmittedAtMs
        if (composer?.error != null || turnCompleted) {
            compactionAwaitingResult = false
            compactionDismissed = false
        }
    }
    val usageLine = metadata?.let(ThreadChromePolicy::usageLine)
    var usageVisible by rememberSaveable(threadId) { mutableStateOf(false) }
    var prSheetOpen by rememberSaveable(threadId) { mutableStateOf(false) }
    var detailsOpen by rememberSaveable(threadId) { mutableStateOf(false) }
    val detailsAccount = profiles.selectedInstanceId ?: ChatDetails.defaultInstanceId(metadata?.provider)
    // Keyed on the reader, so an open sheet reads again after a rotation or a reconnect.
    LaunchedEffect(details?.reader, detailsOpen, detailsAccount) {
        if (detailsOpen) details?.onOpen(detailsAccount)
    }
    val rows = (presentation as? ThreadPresentation.Content)?.rows.orEmpty()
    val pendingApproval = ThreadChromePolicy.pendingApproval(rows)
    LaunchedEffect(prLinks.isEmpty()) {
        if (prLinks.isEmpty()) prSheetOpen = false
    }

    // Same 60s tick as the desktop pane and ThreadScreen.tsx: nothing else
    // re-renders an idle thread, so staleness needs its own clock source.
    var now by remember(threadId) { mutableStateOf(System.currentTimeMillis()) }
    LaunchedEffect(threadId) {
        while (true) {
            delay(60_000)
            now = System.currentTimeMillis()
        }
    }
    // Seeded history has no lastTurnAt yet, so the last user row's time stands in.
    val lastUserAt = remember(rows) {
        rows.asReversed().firstNotNullOfOrNull { (it as? ThreadRowPresentation.User)?.source?.at }
    }
    val lastMessageAt = metadata?.let { listOfNotNull(it.lastTurnAt, lastUserAt).maxOrNull() }
    val offerCompaction = !compactionDismissed && compactionKeptAt != lastMessageAt && metadata != null &&
        compactionPolicy != null && CompactionOfferPolicy.shouldOffer(
            CompactionOfferPolicy.Input(
                provider = metadata.provider,
                usedTokens = metadata.usedTokens,
                lastMessageAtMs = lastMessageAt,
                busy = metadata.status in ThreadSessionCoordinator.ACTIVE_PROVIDER_STATUSES,
                nowMs = now,
                policy = compactionPolicy.policy,
            ),
        )

    if (settingsOpen && composer != null) {
        ThreadAgentSettingsScreen(
            settings = ThreadComposerPresentationPolicy.settingsAffordance(
                modelLabel = composer.modelLabel,
                runtimeMode = composer.runtimeMode,
            ),
            usage = metadata?.let(ThreadChromePolicy::metadataSummary).orEmpty(),
            selectedMode = composer.runtimeMode,
            modeEnabled = !composer.modeChanging,
            models = models,
            profiles = profiles,
            profileEnabled = metadata?.status?.let { it != "running" && it != "connecting" } == true,
            archive = archive,
            gitContext = gitContext,
            archiveEnabled = ThreadArchivePolicy.canArchive(metadata?.status, archive.archiving),
            onModeSelected = onRuntimeModeChange,
            onModelSelected = onModelChange,
            onRefreshModels = onRefreshModels,
            onProfileSelected = onProfileChange,
            onRefreshProfiles = onRefreshProfiles,
            onArchive = onArchive,
            onRefreshGitContext = onRefreshGitContext,
            onBack = { settingsOpen = false },
            modifier = modifier,
        )
        return
    }

    SwitchboardScaffold(
        title = title,
        titleDimmed = titlePending,
        // A chat title is a sentence, and one line cut it after about 20 characters.
        titleMaxLines = 2,
        subtitle = metadata?.let(ThreadChromePolicy::subtitle) ?: backendLabel,
        onTitleClick = usageLine?.let { { usageVisible = !usageVisible } },
        titleClickLabel = if (usageVisible) "Hide usage" else "Show usage",
        modifier = modifier.fillMaxSize(),
        navigationIcon = {
            SwitchboardTopBarAction(contentDescription = "Back", onClick = onBack) {
                Icon(Icons.AutoMirrored.Filled.ArrowBack, contentDescription = null)
            }
        },
        actions = {
            DemoBadge(Modifier.align(Alignment.CenterVertically).padding(end = 4.dp))
            if (details != null) {
                SwitchboardTopBarAction(
                    contentDescription = "Chat details",
                    onClick = { detailsOpen = true },
                    modifier = Modifier.testTag(ThreadTestTags.DETAILS_ACTION),
                ) {
                    Icon(Icons.Outlined.Info, contentDescription = null)
                }
            }
            if (prLinks.isNotEmpty()) {
                PrLinksChip(links = prLinks, onClick = { prSheetOpen = true })
            }
            if (composer != null) {
                SwitchboardTopBarAction(
                    contentDescription = "Agent settings",
                    onClick = { settingsOpen = true },
                ) {
                    Icon(Icons.Filled.MoreVert, contentDescription = null)
                }
            }
        },
        bottomBar = {
            ThreadBottomArea(
                contentStatus = presentation.contentStatusOrNull(),
                pendingApproval = pendingApproval,
                pendingDecision = pendingApproval?.let {
                    pendingActions.approvalDecisions[it.source.requestId]
                },
                backendLabel = backendLabel,
                backendTakesPhoneApproval = pendingActions.backendTakesPhoneApproval,
                backendAsyncApproval = pendingActions.backendAsyncApproval,
                composer = composer,
                switchHint = (presentation as? ThreadPresentation.Content)?.switchHint,
                queuedTurns = queuedTurns,
                onRetry = onRetry,
                onAction = onAction,
                onOutboxAction = onOutboxAction,
                onDraftChange = onDraftChange,
                composerFocus = composerFocus,
                onTakeSuggestion = { text ->
                    onDraftChange(text)
                    composerFocus += 1
                },
                onSend = onSend,
                onToggleDelivery = onToggleDelivery,
                onInterrupt = onInterrupt,
                onOpenSettings = { settingsOpen = true },
                onRuntimeModeChange = onRuntimeModeChange,
                onClearLocalFeed = onClearLocalFeed,
                skills = skills,
                onCompact = { onSendOverride("/compact") }.takeIf {
                    ThreadSlashPolicy.compacts(metadata?.provider, skills)
                },
                onImagesSelected = onImagesSelected,
                onLargePaste = onLargePaste,
                onRemoveImage = onRemoveImage,
                onRemoveReviewPill = onRemoveReviewPill,
            )
        },
    ) { scaffoldPadding ->
        Column(
            modifier = Modifier
                .fillMaxSize()
                .padding(scaffoldPadding),
        ) {
            moveBanner()
            if (usageVisible) usageLine?.let { ThreadUsageLine(it, metadata?.let(ThreadChromePolicy::usageSpokenLine) ?: it) }
            if (profiles.changing) {
                InlineStatus(
                    message = "Switching to ${profiles.switchingTo}...",
                    detail = "Send is held; you can keep typing.",
                    tone = StatusTone.INFO,
                    progress = InlineStatusProgress.Indeterminate,
                )
            }
            profiles.error?.let { error ->
                InlineStatus(message = "Could not switch profile", detail = error, tone = StatusTone.ERROR)
            }
            if (offerCompaction && metadata?.usedTokens != null) {
                CompactionOfferBanner(
                    usedTokens = metadata.usedTokens,
                    onCompact = {
                        compactionDismissed = true
                        compactionAwaitingResult = true
                        compactionSubmittedAtMs = System.currentTimeMillis()
                        onSendOverride("/compact")
                    },
                    onKeep = { compactionKeptAt = lastMessageAt },
                )
            }
            forkMetadata?.let {
                ForkLineageBanner(
                    metadata = it,
                    onSendBack = onOpenMergeBackSend.takeIf { mergeBack.available },
                )
            }
            HubRow(
                hub = hub,
                onToggle = onToggleHub,
                onRetry = onRetryHub,
                onStop = onStopHubChild,
                onStopAll = onStopAllHubChildren,
                onOpen = onOpenHubChat,
            )
            SubagentTreeRow(
                subagents = subagents,
                viewedIds = setOf(threadId) + hub.view?.self?.familyIds.orEmpty(),
                onRefresh = onRefreshSubagents,
                onOpen = onOpenHubChat,
            )
            LimitResumeRow(limitResume, onResumeNow = onResumeLimitNow, onCancel = onCancelLimitResume)
            snoozeLine()
            Box(modifier = Modifier.weight(1f)) {
            when (presentation) {
                ThreadPresentation.Loading -> FullPageLoading()
                is ThreadPresentation.Failure -> FullPageFailure(presentation.message, onRetry)
                is ThreadPresentation.Empty -> Column(Modifier.fillMaxSize()) {
                    EmptyThread()
                }

                is ThreadPresentation.Content -> key(threadId) {
                    val switchAgent: (() -> Unit)? = if (
                        composer != null &&
                        UsageLimitRows.offersSwitch(profiles.options.map { it.id }, profiles.selectedInstanceId)
                    ) {
                        { settingsOpen = true }
                    } else {
                        null
                    }
                    val feedRows = remember(presentation.rows, expandedFileGroups) {
                        ThreadFeedLayoutPolicy.declarationOrder(
                            ThreadFileGroups.collapse(ThreadChromePolicy.feedRows(presentation.rows), expandedFileGroups),
                        )
                    }
                    val feedKeys = remember(feedRows) { ThreadFeedLayoutPolicy.listKeys(feedRows.map { it.key }) }
                    // Newest first: only the chat's last limit row says whether it resumes by itself.
                    val lastUsageLimitKey = remember(feedRows) {
                        feedRows.firstOrNull { it is ThreadRowPresentation.UsageLimit }?.key
                    }
                    CompositionLocalProvider(LocalHoldActions provides holdActions) {
                        LazyColumn(
                            modifier = Modifier
                                .fillMaxSize()
                                .testTag(ThreadTestTags.FEED),
                            reverseLayout = true,
                            contentPadding = PaddingValues(top = 12.dp, bottom = 8.dp),
                        ) {
                            itemsIndexed(
                                feedRows,
                                key = { index, _ -> feedKeys[index] },
                            ) { _, row ->
                                if (row == feedRows.lastOrNull()) {
                                    LaunchedEffect(row.key, olderCursor) { onLoadOlder() }
                                }
                                ThreadRow(
                                    row = row,
                                    backendLabel = backendLabel,
                                    selections = selections,
                                    onSelectionsChange = { selections = it },
                                    pendingActions = pendingActions,
                                    onAction = onAction,
                                    onImageOpen = { lightboxUrl = it },
                                    onMessageActions = { messageTarget = it },
                                    held = held,
                                    onHeldAction = onHeldAction,
                                    onHeldResume = onHeldResume,
                                    onToggleFileGroup = { key ->
                                        expandedFileGroups = if (key in expandedFileGroups) expandedFileGroups - key else expandedFileGroups + key
                                    },
                                    mergeBack = mergeBack,
                                    onOpenMergeBackEdit = onOpenMergeBackEdit,
                                    onDiscardMergeBack = onDiscardMergeBack,
                                    onOpenResultChat = onOpenResultChat,
                                    nowMs = now,
                                    onSwitchAgent = switchAgent,
                                    limitOutlook = limitResume.outlook.takeIf { row.key == lastUsageLimitKey },
                                    onCancelLimitResume = onCancelLimitResume,
                                    onFollowUp = { prompt ->
                                        composer?.let {
                                            onDraftChange(ThreadPresenter.draftWithFollowUp(it.draft, prompt))
                                            composerFocus += 1
                                        }
                                    },
                                )
                            }
                        }
                    }
                }
            }
        }
        }
    }
    if (prSheetOpen && prLinks.isNotEmpty()) {
        PrLinksSheet(links = prLinks, onUnlink = onUnlinkPrLink, onDismiss = { prSheetOpen = false })
    }
    if (detailsOpen && details != null) {
        ChatDetailsSheet(
            machine = backendLabel,
            state = details.state,
            links = prLinks,
            prList = details.prList,
            contextUsed = metadata?.usedTokens?.let { metadata.contextFraction?.times(100.0) },
            provider = metadata?.provider,
            onDismiss = {
                detailsOpen = false
                details.onClose()
            },
        )
    }
    lightboxUrl?.let { url ->
        ThreadImageLightbox(url = url, onDismiss = { lightboxUrl = null })
    }
    mergeBack.sheet?.let { sheet ->
        MergeBackSheetDialog(
            sheet = sheet,
            onTextChange = onMergeBackTextChange,
            onSubmit = onMergeBackSubmit,
            onClose = onMergeBackClose,
        )
    }
    messageTarget?.let { target ->
        MessageActionsSheet(
            target = target,
            onQuote = holdActions.onQuote?.let { quote -> { text -> quote(target, text) } },
            onFork = target.messageId?.let { id -> { forkMessageId = id } },
            onDismiss = { messageTarget = null },
        )
    }
    forkMessageId?.let { messageId ->
        Dialog(onDismissRequest = { forkMessageId = null }) {
            Surface(shape = RoundedCornerShape(12.dp), color = SurfaceRaised) {
                Column(Modifier.padding(20.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
                    Text("Fork conversation", style = MaterialTheme.typography.titleMedium)
                    TextButton(onClick = {
                        forkMessageId = null
                        onFork(messageId, false)
                    }) { Text("Fork conversation here") }
                    if (offerWorktreeFork) {
                        TextButton(onClick = {
                            forkMessageId = null
                            onFork(messageId, true)
                        }) { Text("Fork into a new worktree from current HEAD") }
                    }
                    TextButton(onClick = { forkMessageId = null }) { Text("Cancel") }
                }
            }
        }
    }
}

/** Compact form of tokens for banner text - mirrors formatTokens in
 *  src/shared/format.ts (128000 -> "128.0k", not the comma-grouped form
 *  the usage line uses for the context meter). */
private fun formatTokensCompact(tokens: Long): String = when {
    tokens >= 1_000_000 -> String.format(Locale.US, "%.1fM", tokens / 1_000_000.0)
    tokens >= 1_000 -> String.format(Locale.US, "%.1fk", tokens / 1_000.0)
    else -> tokens.toString()
}

@Composable
private fun CompactionOfferBanner(
    usedTokens: Long,
    onCompact: () -> Unit,
    onKeep: () -> Unit,
) {
    Row(
        modifier = Modifier
            .fillMaxWidth()
            .background(Surface)
            .padding(horizontal = 16.dp, vertical = 4.dp)
            .semantics {
                contentDescription = "Resume with less context. " +
                    "${formatTokensCompact(usedTokens)} tokens from earlier."
            },
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Text(
            text = "Resume with less context · ${formatTokensCompact(usedTokens)} tokens from earlier",
            color = TextDim,
            style = MaterialTheme.typography.labelSmall,
            maxLines = 1,
            overflow = TextOverflow.Ellipsis,
            modifier = Modifier.weight(1f),
        )
        TextButton(onClick = onCompact) { Text("Compact", color = Accent) }
        TextButton(
            onClick = onKeep,
            modifier = Modifier.semantics { contentDescription = "Keep full history" },
        ) { Text("Keep", color = Accent) }
    }
}

@Composable
private fun ForkLineageBanner(metadata: ForkLineageMetadata, onSendBack: (() -> Unit)? = null) {
    val resume = if (metadata.resumeMode == "native") "native resume" else "transcript handoff"
    val git = metadata.branch?.let { branch ->
        " · $branch${metadata.baseSha?.let { " from ${it.take(8)}" }.orEmpty()}"
    }.orEmpty()
    Column(
        modifier = Modifier
            .fillMaxWidth()
            .background(Surface)
            .padding(horizontal = 16.dp, vertical = 8.dp),
    ) {
        Text(
            text = "Forked from ${metadata.parentTitle} · ${metadata.anchorPreview} · $resume$git",
            modifier = Modifier
                .fillMaxWidth()
                .semantics { contentDescription = "Conversation fork lineage. Forked from ${metadata.parentTitle}. $resume." },
            color = TextDim,
            style = MaterialTheme.typography.labelSmall,
            maxLines = 2,
            overflow = TextOverflow.Ellipsis,
        )
        if (onSendBack != null) {
            TextButton(
                onClick = onSendBack,
                modifier = Modifier.testTag(ThreadTestTags.MERGE_BACK_SEND_BACK_ACTION),
            ) {
                Text("Send back to \"${metadata.parentTitle}\"", color = Accent, style = MaterialTheme.typography.labelSmall)
            }
        }
    }
}

/**
 * The Limited row (flag `limit_auto_resume`): "Usage limit. Resumes 15:40."
 * over what happens next, with Resume now and Cancel auto-resume while a
 * resume is armed. The same row as the desktop and the Expo app.
 */
@Composable
private fun LimitResumeRow(row: ThreadLimitResumeState, onResumeNow: () -> Unit, onCancel: () -> Unit) {
    // Follows the phone's 24-hour setting, not only the locale.
    val context = LocalContext.current
    val timeFormat = remember(context) { android.text.format.DateFormat.getTimeFormat(context) }
    val title = LimitResume.text(row.state) { timeFormat.format(Date(it)) } ?: return
    Column(
        modifier = Modifier
            .fillMaxWidth()
            .background(Surface)
            .padding(horizontal = 16.dp, vertical = 8.dp)
            .testTag(ThreadTestTags.LIMIT_RESUME_ROW),
    ) {
        Column(Modifier.semantics(mergeDescendants = true) { liveRegion = LiveRegionMode.Polite }) {
            Text(text = title, color = TextPrimary, style = MaterialTheme.typography.labelLarge)
            LimitResume.detail(row.state)?.let {
                Text(text = it, color = TextDim, style = MaterialTheme.typography.labelSmall)
            }
            row.note?.let {
                Text(text = it, color = MaterialTheme.colorScheme.error, style = MaterialTheme.typography.labelSmall)
            }
        }
        if (row.state is LimitState.Armed) {
            Row(
                modifier = Modifier.padding(top = 6.dp),
                horizontalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                Button(
                    onClick = onResumeNow,
                    enabled = !row.busy,
                    modifier = Modifier.heightIn(min = 48.dp).testTag(ThreadTestTags.LIMIT_RESUME_NOW),
                ) { Text("Resume now") }
                OutlinedButton(
                    onClick = onCancel,
                    enabled = !row.busy,
                    modifier = Modifier.heightIn(min = 48.dp).testTag(ThreadTestTags.LIMIT_RESUME_CANCEL),
                ) { Text("Cancel auto-resume") }
            }
        }
    }
}

/** The bar above a child chat: whose child it is, and the way back to it. */
@Composable
private fun HubParentBar(parent: HubChatRef, onOpen: () -> Unit) {
    Row(
        modifier = Modifier
            .fillMaxWidth()
            .background(Surface)
            .heightIn(min = SwitchboardDimensions.minimumTouchTarget)
            .padding(start = 16.dp, end = 4.dp)
            .testTag(ThreadTestTags.HUB_PARENT_BAR),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Text(
            text = "Child of ${parent.title}",
            style = MaterialTheme.typography.labelLarge,
            color = TextDim,
            maxLines = 1,
            overflow = TextOverflow.Ellipsis,
            modifier = Modifier.weight(1f),
        )
        TextButton(
            onClick = onOpen,
            modifier = Modifier.heightIn(min = SwitchboardDimensions.minimumTouchTarget),
        ) {
            Text("Open parent")
        }
    }
}

/**
 * The Hub row (flag `hub_children`): "Hub · 3 children · Waiting for children",
 * a tap opens the children list with Open and Stop on each and Stop all. A
 * minimal version of the desktop children strip.
 */
@Composable
internal fun HubRow(
    hub: ThreadHubState,
    onToggle: () -> Unit,
    onStop: (String) -> Unit,
    onStopAll: () -> Unit,
    onOpen: (HubChatRef) -> Unit,
    onRetry: () -> Unit = {},
) {
    if (!hub.available) return
    val view = hub.view
    // An open child is driven through its parent, so it always offers the way back.
    view?.parent?.let { parent -> HubParentBar(parent) { onOpen(parent) } }
    if (view == null || view.children.isEmpty()) {
        hub.readError?.let { HubReadError(it, onRetry) }
        return
    }
    var remoteChild by remember(view.self?.id) { mutableStateOf<HubChildView?>(null) }
    Column(
        modifier = Modifier
            .fillMaxWidth()
            .background(Surface)
            .padding(horizontal = 16.dp, vertical = 4.dp)
            .testTag(ThreadTestTags.HUB_ROW),
    ) {
        Row(
            modifier = Modifier
                .fillMaxWidth()
                .heightIn(min = SwitchboardDimensions.minimumTouchTarget)
                .clickable(onClick = onToggle)
                .semantics { stateDescription = if (hub.expanded) "Expanded" else "Collapsed" }
                .testTag(ThreadTestTags.HUB_CHIP),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            Text(
                text = HubChildren.chipText(if (hub.remoteAvailable) view else view.withoutRemote()),
                color = TextPrimary,
                style = MaterialTheme.typography.labelLarge,
                modifier = Modifier.weight(1f),
            )
            if (hub.expanded && view.children.any(HubChildren::canStop)) {
                TextButton(
                    onClick = onStopAll,
                    enabled = !hub.stoppingAll,
                    modifier = Modifier.testTag(ThreadTestTags.HUB_STOP_ALL),
                ) { Text("Stop all") }
            }
        }
        hub.note?.let {
            Text(text = it, color = MaterialTheme.colorScheme.error, style = MaterialTheme.typography.labelSmall)
        }
        hub.readError?.let { HubReadError(it, onRetry) }
        if (hub.expanded) {
            // Bounded like the desktop strip, so many children never push the feed and composer off screen.
            Column(
                modifier = Modifier
                    .heightIn(max = 240.dp)
                    .verticalScroll(rememberScrollState())
                    .testTag(ThreadTestTags.HUB_LIST),
            ) {
                view.children.forEach { child ->
                    HubChildRow(
                        child = child,
                        showMachine = hub.remoteAvailable,
                        stopping = child.chat.id in hub.stopping,
                        onOpen = { if (child.remote != null) remoteChild = child else onOpen(child.chat) },
                        onStop = { onStop(child.chat.id) },
                    )
                }
            }
        }
    }
    remoteChild?.let { child ->
        val remote = child.remote ?: return@let
        AlertDialog(
            onDismissRequest = { remoteChild = null },
            title = { Text(child.chat.title) },
            text = {
                Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
                    if (hub.remoteAvailable) {
                        Text(remote.machine, fontFamily = GeistMono, color = TextDim, style = MaterialTheme.typography.labelSmall)
                    }
                    Text(HubChildren.childStateLabel(child.shown(hub.remoteAvailable)), style = MaterialTheme.typography.bodyMedium)
                    Text(child.lastWake?.summary ?: HUB_REMOTE_CHILD_NO_REPORT, style = MaterialTheme.typography.bodyMedium)
                    Text(HUB_REMOTE_CHILD_READ_NOTE, color = TextDim, style = MaterialTheme.typography.bodySmall)
                }
            },
            confirmButton = { TextButton(onClick = { remoteChild = null }) { Text("Close") } },
        )
    }
}

/** A failed read of the children, with Retry. */
@Composable
private fun HubReadError(message: String, onRetry: () -> Unit) {
    Row(
        modifier = Modifier.fillMaxWidth().testTag(ThreadTestTags.HUB_READ_ERROR),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Text(
            text = "Could not read the child chats: $message",
            color = MaterialTheme.colorScheme.error,
            style = MaterialTheme.typography.labelSmall,
            modifier = Modifier.weight(1f),
        )
        TextButton(onClick = onRetry) { Text("Retry") }
    }
}

@Composable
private fun HubChildRow(child: HubChildView, showMachine: Boolean, stopping: Boolean, onOpen: () -> Unit, onStop: () -> Unit) {
    val shown = child.shown(showMachine)
    Row(
        modifier = Modifier
            .fillMaxWidth()
            .heightIn(min = SwitchboardDimensions.minimumTouchTarget)
            .testTag(ThreadTestTags.hubChild(child.chat.id)),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        Column(modifier = Modifier.weight(1f).semantics(mergeDescendants = true) {}) {
            Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                Text(
                    text = child.chat.title,
                    color = TextPrimary,
                    style = MaterialTheme.typography.bodyMedium,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                    modifier = Modifier.weight(1f, fill = false),
                )
                shown.remote?.let {
                    Text(
                        text = it.machine,
                        color = TextDim,
                        fontFamily = GeistMono,
                        style = MaterialTheme.typography.labelSmall,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                        modifier = Modifier.widthIn(max = 120.dp),
                    )
                }
            }
            Text(
                text = HubChildren.childStateLabel(shown) + child.lastWake?.let { ": ${it.summary}" }.orEmpty(),
                color = TextDim,
                style = MaterialTheme.typography.labelSmall,
                maxLines = 2,
                overflow = TextOverflow.Ellipsis,
            )
        }
        TextButton(onClick = onOpen) { Text("Open") }
        if (HubChildren.canStop(child)) {
            TextButton(onClick = onStop, enabled = !stopping) { Text("Stop") }
        }
    }
}

/** A child as its row shows it: without its machine while the backend does not advertise `hub_remote_children_v1`. */
private fun HubChildView.shown(showMachine: Boolean) = if (showMachine || remote == null) this else copy(remote = null)

/** The linked pull requests in the app bar: "#9 +1". A tap opens [PrLinksSheet]. */
@Composable
private fun PrLinksChip(links: List<PrLink>, onClick: () -> Unit) {
    Box(
        modifier = Modifier.heightIn(min = SwitchboardDimensions.minimumTouchTarget),
        contentAlignment = Alignment.Center,
    ) {
        AssistChip(
            onClick = onClick,
            label = { Text(PrLinkRows.chipLabel(links), style = MaterialTheme.typography.bodySmall) },
            leadingIcon = {
                ReviewsGlyphIcon(ReviewsGlyph.PullRequest, tint = MaterialTheme.colorScheme.onSurfaceVariant, size = 14.dp)
            },
            border = BorderStroke(1.dp, MaterialTheme.colorScheme.outlineVariant),
            modifier = Modifier
                .height(32.dp)
                .testTag(ThreadTestTags.PR_CHIP)
                .semantics { contentDescription = "Linked pull requests, ${links.size}" },
        )
    }
}

/** One row per pull request linked to this chat, each with an Unlink action
 *  behind a confirm dialog. Mirrors PrLinks.tsx on the Expo app. */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
private fun PrLinksSheet(links: List<PrLink>, onUnlink: (PrLinkRef) -> Unit, onDismiss: () -> Unit) {
    var confirmTarget by remember { mutableStateOf<PrLink?>(null) }
    ModalBottomSheet(
        onDismissRequest = onDismiss,
        modifier = Modifier.testTag(ThreadTestTags.PR_SHEET),
    ) {
        Text(
            "Linked pull requests",
            style = MaterialTheme.typography.titleMedium,
            modifier = Modifier
                .padding(start = 24.dp, end = 24.dp, bottom = 12.dp)
                .semantics { heading() },
        )
        Column(
            modifier = Modifier
                .fillMaxWidth()
                .verticalScroll(rememberScrollState())
                .padding(bottom = 16.dp),
        ) {
            links.forEach { link ->
                val sheetRow = PrLinkRows.sheetRow(link)
                Row(
                    modifier = Modifier
                        .fillMaxWidth()
                        .heightIn(min = 64.dp)
                        .padding(start = 24.dp, end = 12.dp),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(16.dp),
                ) {
                    ReviewsGlyphIcon(
                        if (link.state == "merged") ReviewsGlyph.Merged else ReviewsGlyph.PullRequest,
                        tint = MaterialTheme.colorScheme.primary,
                        size = 20.dp,
                    )
                    Column(
                        modifier = Modifier
                            .weight(1f)
                            .semantics(mergeDescendants = true) { contentDescription = PrLinkRows.text(link) },
                    ) {
                        Text(
                            text = buildAnnotatedString {
                                val number = "#${link.ref.number}"
                                pushStyle(SpanStyle(fontWeight = FontWeight.SemiBold))
                                append(number)
                                pop()
                                append(sheetRow.primary.removePrefix(number))
                            },
                            style = MaterialTheme.typography.bodyMedium,
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis,
                        )
                        Text(
                            text = sheetRow.secondary,
                            color = MaterialTheme.colorScheme.onSurfaceVariant,
                            style = MaterialTheme.typography.bodySmall,
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis,
                        )
                    }
                    TextButton(
                        onClick = { confirmTarget = link },
                        modifier = Modifier
                            .heightIn(min = SwitchboardDimensions.minimumTouchTarget)
                            .semantics { contentDescription = PrLinkRows.unlinkLabel(link.ref) },
                    ) {
                        Text("Unlink")
                    }
                }
            }
        }
    }
    confirmTarget?.let { target ->
        AlertDialog(
            onDismissRequest = { confirmTarget = null },
            title = { Text("Unlink #${target.ref.number}?") },
            text = { Text("It will not be linked to this chat again automatically.") },
            confirmButton = {
                TextButton(
                    onClick = {
                        confirmTarget = null
                        onUnlink(target.ref)
                    },
                    colors = ButtonDefaults.textButtonColors(contentColor = MaterialTheme.colorScheme.error),
                ) {
                    Text("Unlink")
                }
            },
            dismissButton = {
                TextButton(onClick = { confirmTarget = null }) { Text("Cancel") }
            },
        )
    }
}

private fun ThreadPresentation.metadataOrNull(): ThreadMetadataPresentation? = when (this) {
    is ThreadPresentation.Content -> metadata
    is ThreadPresentation.Empty -> metadata
    ThreadPresentation.Loading,
    is ThreadPresentation.Failure -> null
}

private fun ThreadPresentation.contentStatusOrNull(): ThreadContentStatus? = when (this) {
    is ThreadPresentation.Content -> contentStatus
    is ThreadPresentation.Empty -> contentStatus
    ThreadPresentation.Loading,
    is ThreadPresentation.Failure -> null
}

@Composable
private fun ThreadBottomArea(
    contentStatus: ThreadContentStatus?,
    pendingApproval: ThreadRowPresentation.Approval?,
    pendingDecision: ApprovalDecision?,
    backendLabel: String,
    backendTakesPhoneApproval: Boolean,
    backendAsyncApproval: Boolean,
    composer: ThreadComposerPresentation?,
    switchHint: String?,
    queuedTurns: List<QueuedTurn>,
    onRetry: () -> Unit,
    onAction: (ThreadUiAction) -> Unit,
    onOutboxAction: (String, OutboxUiAction) -> Unit,
    onDraftChange: (String) -> Unit,
    composerFocus: Int,
    onTakeSuggestion: (String) -> Unit,
    onSend: () -> Unit,
    onToggleDelivery: () -> Unit,
    onInterrupt: () -> Unit,
    onOpenSettings: () -> Unit,
    onRuntimeModeChange: (RuntimeMode) -> Unit,
    onClearLocalFeed: () -> Unit,
    skills: List<ProviderSkill>,
    /** Sends `/compact`; null when the agent does not compact. */
    onCompact: (() -> Unit)?,
    onImagesSelected: (List<ComposerImageSource>) -> Unit,
    onLargePaste: ((paste: ComposerFiles.LargePaste, onFailed: (String) -> Boolean) -> Unit)?,
    onRemoveImage: (String) -> Unit,
    onRemoveReviewPill: () -> Unit,
) {
    Column(modifier = Modifier.fillMaxWidth()) {
        contentStatus?.takeIf { it.shouldRenderInline() }?.let {
            ContentStatus(it, onRetry)
        }
        if (queuedTurns.isNotEmpty()) {
            OutboxTray(queuedTurns, onOutboxAction)
        }
        if (pendingApproval != null) {
            Box(
                modifier = Modifier
                    .fillMaxWidth()
                    .background(MaterialTheme.colorScheme.background)
                    .testTag(ThreadTestTags.APPROVAL_SLOT),
            ) {
                ApprovalRow(
                    pendingApproval.source,
                    pendingDecision,
                    backendTakesPhoneApproval,
                    backendAsyncApproval,
                    machineLabel = backendLabel,
                    onAction = onAction,
                )
            }
        }
        if (composer != null && switchHint != null) {
            Text(
                text = switchHint,
                style = MaterialTheme.typography.bodySmall,
                color = MaterialTheme.colorScheme.onSurfaceVariant,
                modifier = Modifier
                    .fillMaxWidth()
                    .padding(horizontal = 16.dp, vertical = 6.dp)
                    .testTag(ThreadTestTags.SWITCH_HINT),
            )
        }
        composer?.promptSuggestion?.let { suggestion ->
            PromptSuggestionChip(suggestion, onTake = { onTakeSuggestion(suggestion) })
        }
        if (composer != null) {
            ThreadComposer(
                state = composer,
                onDraftChange = onDraftChange,
                focusNudge = composerFocus,
                onSend = onSend,
                onToggleDelivery = onToggleDelivery,
                onInterrupt = onInterrupt,
                onOpenSettings = onOpenSettings,
                onRuntimeModeChange = onRuntimeModeChange,
                onClearLocalFeed = onClearLocalFeed,
                skills = skills,
                onCompact = onCompact,
                onImagesSelected = onImagesSelected,
                onLargePaste = onLargePaste,
                onRemoveImage = onRemoveImage,
                onRemoveReviewPill = onRemoveReviewPill,
            )
        }
    }
}

private fun ThreadContentStatus.shouldRenderInline(): Boolean =
    kind != ThreadContentStatusKind.NORMAL || showProgress || canRetry || detail != null

@Composable
private fun ThreadComposer(
    state: ThreadComposerPresentation,
    onDraftChange: (String) -> Unit,
    /** Bumped by a follow-up chip tap: focuses the field. */
    focusNudge: Int,
    onSend: () -> Unit,
    onToggleDelivery: () -> Unit,
    onInterrupt: () -> Unit,
    onOpenSettings: () -> Unit,
    onRuntimeModeChange: (RuntimeMode) -> Unit,
    onClearLocalFeed: () -> Unit,
    skills: List<ProviderSkill>,
    /** Sends `/compact`; null when the agent does not compact. */
    onCompact: (() -> Unit)?,
    onImagesSelected: (List<ComposerImageSource>) -> Unit,
    onLargePaste: ((paste: ComposerFiles.LargePaste, onFailed: (String) -> Boolean) -> Unit)?,
    onRemoveImage: (String) -> Unit,
    onRemoveReviewPill: () -> Unit,
) {
    val context = LocalContext.current
    val demo = LocalPhoneDemo.current
    // The demo asks for no microphone: the button says what it cannot do instead.
    var demoNotice by remember { mutableStateOf<String?>(null) }
    val voice = rememberVoiceComposer(
        draft = state.draft,
        onDraft = onDraftChange,
    ).let { binding ->
        if (demo) binding.withStart { demoNotice = PhoneDemoCopy.NOT_IN_DEMO } else binding
    }
    fun attachUris(uris: List<Uri>) {
        onImagesSelected(uris.map(context.contentResolver::composerSource))
    }
    val imagePicker = rememberLauncherForActivityResult(
        ActivityResultContracts.OpenMultipleDocuments(),
    ) { uris -> attachUris(uris) }
    // A large paste that could not be saved as a file comes back into the field with why.
    var pasteError by remember { mutableStateOf<String?>(null) }
    val currentDraft by rememberUpdatedState(state.draft)
    // A refusal can arrive after this screen is gone; the runtime then restores the stored draft.
    val shown = remember { AtomicBoolean(true) }
    DisposableEffect(Unit) { onDispose { shown.set(false) } }
    val focusRequester = remember { FocusRequester() }
    var focused by remember { mutableStateOf(false) }
    val slashQuery = ThreadSlashPolicy.query(state.draft)
    val canCompact = onCompact != null
    val slashCommands = remember(skills, slashQuery, canCompact) {
        slashQuery?.let { ThreadSlashPolicy.filter(ThreadSlashPolicy.commands(skills, canCompact), it) }.orEmpty()
    }
    fun runSlash(command: ThreadSlashCommand) {
        val action = command.action
        onDraftChange(if (action is ThreadSlashAction.Insert) action.text else "")
        when (action) {
            is ThreadSlashAction.SetMode -> onRuntimeModeChange(action.mode)
            ThreadSlashAction.ClearLocalFeed -> onClearLocalFeed()
            ThreadSlashAction.Interrupt -> onInterrupt()
            ThreadSlashAction.Compact -> onCompact?.invoke()
            ThreadSlashAction.AttachImage ->
                if (demo) demoNotice = PhoneDemoCopy.NOT_IN_DEMO else imagePicker.launch(arrayOf("*/*"))
            is ThreadSlashAction.Insert -> focusRequester.requestFocus()
        }
    }
    LaunchedEffect(state.focusRequest) {
        if (state.focusRequest > 0) focusRequester.requestFocus()
    }
    LaunchedEffect(focusNudge) {
        if (focusNudge > 0) focusRequester.requestFocus()
    }
    val density = ThreadComposerPresentationPolicy.density(
        focused = focused,
        hasAttachments = state.attachments.isNotEmpty(),
        hasTransientContent = state.error != null ||
            state.controlMessage != null ||
            (slashQuery != null && slashCommands.isNotEmpty()),
    )
    val settings = ThreadComposerPresentationPolicy.settingsAffordance(
        modelLabel = state.modelLabel,
        runtimeMode = state.runtimeMode,
    )
    val showsSecondaryActions = ThreadComposerPresentationPolicy.showsSecondaryActions(
        density,
        running = state.showInterrupt,
    )
    val inputLayout = ThreadComposerPresentationPolicy.inputLayout(density)
    Column(
        modifier = Modifier
            .fillMaxWidth()
            .background(Surface)
            .padding(
                start = 16.dp,
                end = 16.dp,
                top = 12.dp,
                bottom = if (density == ThreadComposerDensity.Compact) 8.dp else 12.dp,
            ),
        verticalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        state.error?.let {
            Text(it, color = TextError, style = MaterialTheme.typography.bodySmall)
        }
        state.controlMessage?.let {
            Text(it, color = TextWarning, style = MaterialTheme.typography.bodySmall)
        }
        demoNotice?.let {
            Text(it, color = Violet, style = MaterialTheme.typography.bodySmall)
        }
        pasteError?.let {
            Text(it, color = TextError, style = MaterialTheme.typography.bodySmall)
        }
        if (state.sendWaits) {
            val files = if (state.uploading == 1) "1 file" else "${state.uploading} files"
            Text("Adding $files. Send waits until ${if (state.uploading == 1) "it is" else "they are"} ready.", color = TextDim, style = MaterialTheme.typography.bodySmall)
        }
        if (slashQuery != null && slashCommands.isNotEmpty()) {
            ThreadSlashMenu(slashCommands, ::runSlash)
        }
        state.reviewPillLabel?.let { label ->
            ComposerReviewPill(label = label, enabled = !state.submitting, onRemove = onRemoveReviewPill)
        }
        if (state.attachments.isNotEmpty() || state.uploading > 0) {
            Row(
                modifier = Modifier
                    .fillMaxWidth()
                    .horizontalScroll(rememberScrollState()),
                horizontalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                state.attachments.forEach { attachment ->
                    ComposerAttachmentPreview(
                        attachment = attachment,
                        onRemove = { onRemoveImage(attachment.id) },
                    )
                }
                repeat(state.uploading) { ComposerLoadingTile() }
            }
        }
        Surface(
            modifier = Modifier.fillMaxWidth(),
            shape = MaterialTheme.shapes.large,
            color = MaterialTheme.colorScheme.surface,
            border = BorderStroke(1.dp, MaterialTheme.colorScheme.outlineVariant),
            tonalElevation = 0.dp,
        ) {
            Column(modifier = Modifier.padding(horizontal = 4.dp, vertical = 4.dp)) {
            Row(verticalAlignment = Alignment.Bottom) {
                if (!demo) {
                    ComposerAttachMenu(
                        enabled = !state.submitting,
                        onUris = ::attachUris,
                        onNotice = { pasteError = it },
                    )
                }
                TextField(
                    value = state.draft,
                    onValueChange = { text ->
                        demoNotice = null
                        pasteError = null
                        val fold = onLargePaste
                        val paste = fold?.let { ComposerFiles.largePaste(state.draft, text) }
                        if (fold != null && paste != null) {
                            onDraftChange(paste.kept)
                            fold(paste) { reason ->
                                shown.get().also { open ->
                                    if (open) {
                                        pasteError = reason
                                        onDraftChange(paste.restore(currentDraft))
                                    }
                                }
                            }
                        } else {
                            voice.userEdited(text)
                            onDraftChange(text)
                        }
                    },
                    modifier = Modifier
                        .weight(1f)
                        .testTag(ThreadTestTags.COMPOSER_INPUT)
                        .focusRequester(focusRequester)
                        .onFocusChanged { focused = it.isFocused }
                        .heightIn(min = SwitchboardDimensions.minimumTouchTarget),
                    placeholder = {
                        Text(state.runningPlaceholder ?: "Message the agent…")
                    },
                    singleLine = inputLayout.singleLine,
                    minLines = 1,
                    maxLines = inputLayout.maxLines,
                    colors = TextFieldDefaults.colors(
                        focusedContainerColor = Color.Transparent,
                        unfocusedContainerColor = Color.Transparent,
                        disabledContainerColor = Color.Transparent,
                        focusedIndicatorColor = Color.Transparent,
                        unfocusedIndicatorColor = Color.Transparent,
                        disabledIndicatorColor = Color.Transparent,
                    ),
                )
                ThreadVoicePrimaryControl(
                    voice = voice,
                    canSend = state.canSend,
                    agentRunning = state.showInterrupt,
                    enabled = !state.submitting && !state.interrupting && !state.sendWaits,
                    onSend = onSend,
                    onStopAgent = onInterrupt,
                    modifier = Modifier.padding(bottom = 1.dp),
                )
            }
            if (showsSecondaryActions) {
                ComposerFooter(
                    queueToggle = state.queueToggle,
                    settingsLabel = settings.label,
                    settingsEnabled = !state.modeChanging,
                    onToggleDelivery = onToggleDelivery,
                    onOpenSettings = onOpenSettings,
                )
            }
            }
        }
        if (showsSecondaryActions) {
            VoiceNoticeRow(voice = voice)
        }
    }
}

/** Inside the composer card: the Steer | Queue segment while a turn runs, then the model and mode chip. */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
private fun ComposerFooter(
    queueToggle: QueueToggle?,
    settingsLabel: String,
    settingsEnabled: Boolean,
    onToggleDelivery: () -> Unit,
    onOpenSettings: () -> Unit,
) {
    Row(
        modifier = Modifier
            .fillMaxWidth()
            .padding(start = 4.dp, end = 4.dp, top = 4.dp, bottom = 6.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        queueToggle?.let { toggle ->
            SingleChoiceSegmentedButtonRow(
                modifier = Modifier
                    .heightIn(min = SwitchboardDimensions.minimumTouchTarget)
                    .testTag(ThreadTestTags.QUEUE_TOGGLE)
                    .semantics {
                        contentDescription = toggle.accessibilityLabel
                        stateDescription = toggle.hint
                    },
            ) {
                listOf(false to "Steer", true to "Queue").forEachIndexed { index, (queues, label) ->
                    SegmentedButton(
                        selected = toggle.queues == queues,
                        onClick = { if (toggle.queues != queues) onToggleDelivery() },
                        shape = SegmentedButtonDefaults.itemShape(index = index, count = 2),
                        colors = SegmentedButtonDefaults.colors(
                            activeContainerColor = MaterialTheme.colorScheme.secondaryContainer,
                        ),
                        icon = {},
                        modifier = Modifier.height(32.dp),
                    ) {
                        Text(label, style = MaterialTheme.typography.bodySmall)
                    }
                }
            }
        }
        Box(Modifier.weight(1f), contentAlignment = Alignment.CenterEnd) {
        AssistChip(
            onClick = onOpenSettings,
            enabled = settingsEnabled,
            label = {
                Text(
                    settingsLabel,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                    style = MaterialTheme.typography.bodySmall,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
            },
            border = BorderStroke(1.dp, MaterialTheme.colorScheme.outlineVariant),
            modifier = Modifier.testTag(ThreadTestTags.AGENT_SETTINGS_ACTION),
        )
        }
    }
}

@Composable
private fun ThreadAgentSettingsScreen(
    settings: ThreadSettingsAffordance,
    usage: List<String>,
    selectedMode: RuntimeMode,
    modeEnabled: Boolean,
    models: ThreadModelState,
    profiles: ThreadProfileState,
    profileEnabled: Boolean,
    archive: ThreadArchiveState,
    archiveEnabled: Boolean,
    gitContext: GitContextPresentation?,
    onModeSelected: (RuntimeMode) -> Unit,
    onModelSelected: (String) -> Unit,
    onRefreshModels: () -> Unit,
    onProfileSelected: (String) -> Unit,
    onRefreshProfiles: () -> Unit,
    onArchive: () -> Unit,
    onRefreshGitContext: () -> Unit,
    onBack: () -> Unit,
    modifier: Modifier = Modifier,
) {
    BackHandler(onBack = onBack)
    var confirmArchive by rememberSaveable { mutableStateOf(false) }
    SwitchboardScaffold(
        title = "Agent settings",
        subtitle = "Applied to this thread",
        modifier = modifier
            .fillMaxSize()
            .testTag(ThreadTestTags.AGENT_SETTINGS_SCREEN),
        navigationIcon = {
            SwitchboardTopBarAction(
                contentDescription = "Back to thread",
                onClick = onBack,
                modifier = Modifier.testTag(ThreadTestTags.AGENT_SETTINGS_BACK),
            ) {
                Icon(Icons.AutoMirrored.Filled.ArrowBack, contentDescription = null)
            }
        },
    ) { padding ->
        Column(
            modifier = Modifier
                .fillMaxSize()
                .padding(padding)
                .verticalScroll(rememberScrollState()),
        ) {
            if (usage.isNotEmpty()) {
                SectionLabel(
                    text = "Usage",
                    modifier = Modifier.padding(
                        start = SwitchboardDimensions.screenHorizontalPadding,
                        end = SwitchboardDimensions.screenHorizontalPadding,
                        top = 20.dp,
                        bottom = 8.dp,
                    ),
                )
                SwitchboardListRow(
                    title = usage.first(),
                    supportingText = usage.drop(1).joinToString(" · ").takeIf(String::isNotEmpty),
                    showDivider = false,
                )
            }
            gitContext?.let { context ->
                SectionLabel(
                    text = "Workspace",
                    modifier = Modifier.padding(
                        start = SwitchboardDimensions.screenHorizontalPadding,
                        end = SwitchboardDimensions.screenHorizontalPadding,
                        top = 20.dp,
                        bottom = 8.dp,
                    ),
                )
                SwitchboardListRow(
                    title = context.branchLabel,
                    supportingText = buildString {
                        append(context.checkoutLabel)
                        append(" · ")
                        append(context.checkoutPath)
                        context.parentProjectPath?.let { parent ->
                            append("\nParent · ")
                            append(parent)
                        }
                    },
                    showDivider = false,
                    trailingContent = if (context.loading) {
                        {
                            CircularProgressIndicator(
                                modifier = Modifier.size(20.dp),
                                strokeWidth = 2.dp,
                            )
                        }
                    } else {
                        null
                    },
                )
                context.error?.let { error ->
                    InlineStatus(
                        message = "Could not refresh branch",
                        detail = error,
                        tone = StatusTone.WARNING,
                        actionLabel = "Retry",
                        onAction = onRefreshGitContext,
                        modifier = Modifier.padding(
                            horizontal = SwitchboardDimensions.screenHorizontalPadding,
                            vertical = 8.dp,
                        ),
                    )
                }
            }
            if (profiles.changing) {
                InlineStatus(
                    message = "Switching to ${profiles.switchingTo}...",
                    tone = StatusTone.INFO,
                    progress = InlineStatusProgress.Indeterminate,
                )
            }
            if (profiles.loading) {
                InlineStatus(
                    message = "Loading profiles",
                    tone = StatusTone.INFO,
                    progress = InlineStatusProgress.Indeterminate,
                    modifier = Modifier.padding(
                        horizontal = SwitchboardDimensions.screenHorizontalPadding,
                        vertical = 12.dp,
                    ),
                )
            } else if (profiles.options.isNotEmpty()) {
                SectionLabel(
                    text = "Profile",
                    modifier = Modifier.padding(
                        start = SwitchboardDimensions.screenHorizontalPadding,
                        end = SwitchboardDimensions.screenHorizontalPadding,
                        top = 20.dp,
                        bottom = 8.dp,
                    ),
                )
                profiles.options.forEachIndexed { index, profile ->
                    SwitchboardListRow(
                        title = profile.displayName.ifBlank { profile.id },
                        supportingText = profileAuthLabel(profile.authMode),
                        onClick = if (profileEnabled && !profiles.changing) {
                            ({ onProfileSelected(profile.id) })
                        } else {
                            null
                        },
                        showDivider = index != profiles.options.lastIndex,
                        trailingContent = {
                            RadioButton(
                                selected = profile.id == profiles.selectedInstanceId,
                                onClick = null,
                                enabled = profileEnabled && !profiles.changing,
                            )
                        },
                    )
                }
            }
            profiles.error?.let { error ->
                InlineStatus(
                    message = "Could not switch profile",
                    detail = error,
                    tone = StatusTone.ERROR,
                    actionLabel = "Refresh",
                    onAction = onRefreshProfiles,
                    modifier = Modifier.padding(
                        horizontal = SwitchboardDimensions.screenHorizontalPadding,
                        vertical = 12.dp,
                    ),
                )
            }
            if (models.loading) {
                InlineStatus(
                    message = "Loading models",
                    tone = StatusTone.INFO,
                    progress = InlineStatusProgress.Indeterminate,
                    modifier = Modifier.padding(
                        horizontal = SwitchboardDimensions.screenHorizontalPadding,
                        vertical = 12.dp,
                    ),
                )
            } else if (models.options.isNotEmpty()) {
                SectionLabel(
                    text = "Model",
                    modifier = Modifier.padding(
                        start = SwitchboardDimensions.screenHorizontalPadding,
                        end = SwitchboardDimensions.screenHorizontalPadding,
                        top = 20.dp,
                        bottom = 8.dp,
                    ),
                )
                models.options.forEachIndexed { index, model ->
                    SwitchboardListRow(
                        title = model.label.ifBlank { model.id },
                        supportingText = model.tier.takeIf(String::isNotBlank),
                        onClick = if (!models.changing) ({ onModelSelected(model.id) }) else null,
                        showDivider = index != models.options.lastIndex,
                        trailingContent = {
                            RadioButton(
                                selected = model.id == models.selectedModelId,
                                onClick = null,
                                enabled = !models.changing,
                            )
                        },
                    )
                }
            }
            models.error?.let { error ->
                InlineStatus(
                    message = "Could not update model",
                    detail = error,
                    tone = StatusTone.ERROR,
                    actionLabel = "Retry",
                    onAction = onRefreshModels,
                    modifier = Modifier.padding(
                        horizontal = SwitchboardDimensions.screenHorizontalPadding,
                        vertical = 12.dp,
                    ),
                )
            }
            SectionLabel(
                text = "Permission mode",
                modifier = Modifier.padding(
                    start = SwitchboardDimensions.screenHorizontalPadding,
                    end = SwitchboardDimensions.screenHorizontalPadding,
                    top = 24.dp,
                    bottom = 8.dp,
                ),
            )
            RuntimeMode.entries.forEachIndexed { index, mode ->
                SwitchboardListRow(
                    title = mode.presentationLabel(),
                    supportingText = mode.supportingDescription(),
                    onClick = if (modeEnabled) ({ onModeSelected(mode) }) else null,
                    showDivider = index != RuntimeMode.entries.lastIndex,
                    trailingContent = {
                        RadioButton(
                            selected = mode == selectedMode,
                            onClick = null,
                            enabled = modeEnabled,
                        )
                    },
                )
            }
            Text(
                text = "Permission changes affect future tool calls. They do not rewrite earlier messages.",
                color = MaterialTheme.colorScheme.onSurfaceVariant,
                style = MaterialTheme.typography.bodySmall,
                modifier = Modifier.padding(
                    horizontal = SwitchboardDimensions.screenHorizontalPadding,
                    vertical = 20.dp,
                ),
            )
            SectionLabel(
                text = "Conversation",
                modifier = Modifier.padding(
                    start = SwitchboardDimensions.screenHorizontalPadding,
                    end = SwitchboardDimensions.screenHorizontalPadding,
                    top = 12.dp,
                    bottom = 8.dp,
                ),
            )
            SwitchboardListRow(
                title = if (archive.archiving) "Archiving conversation" else "Archive conversation",
                supportingText = "Remove it from active lists without deleting its history.",
                onClick = if (archiveEnabled) ({ confirmArchive = true }) else null,
                showDivider = false,
                modifier = Modifier.testTag(ThreadTestTags.ARCHIVE_ACTION),
                trailingContent = if (archive.archiving) {
                    {
                        CircularProgressIndicator(
                            modifier = Modifier.size(20.dp),
                            strokeWidth = 2.dp,
                        )
                    }
                } else {
                    null
                },
            )
            archive.error?.let { error ->
                InlineStatus(
                    message = "Could not archive conversation",
                    detail = error,
                    tone = StatusTone.ERROR,
                    modifier = Modifier.padding(
                        horizontal = SwitchboardDimensions.screenHorizontalPadding,
                        vertical = 12.dp,
                    ),
                )
            }
        }
    }
    if (confirmArchive) {
        AlertDialog(
            onDismissRequest = { confirmArchive = false },
            title = { Text("Archive this conversation?") },
            text = { Text("It will leave active lists, but its history and local cached copy will be kept.") },
            confirmButton = {
                TextButton(
                    onClick = {
                        confirmArchive = false
                        onArchive()
                    },
                    colors = ButtonDefaults.textButtonColors(
                        contentColor = MaterialTheme.colorScheme.error,
                    ),
                    modifier = Modifier.testTag(ThreadTestTags.ARCHIVE_CONFIRM),
                ) {
                    Text("Archive")
                }
            },
            dismissButton = {
                TextButton(onClick = { confirmArchive = false }) {
                    Text("Cancel")
                }
            },
        )
    }
}

private fun RuntimeMode.supportingDescription(): String = when (this) {
    RuntimeMode.Plan -> "Read-only planning and questions"
    RuntimeMode.Sandbox -> "Run commands in the workspace sandbox"
    RuntimeMode.AcceptEdits -> "Allow file edits while protecting broader access"
    RuntimeMode.Auto -> "The agent approves routine actions; OpenCode still asks"
    RuntimeMode.FullAccess -> "Allow commands and file access without prompts"
}

@Composable
private fun ThreadSlashMenu(
    commands: List<ThreadSlashCommand>,
    onPick: (ThreadSlashCommand) -> Unit,
) {
    Card(
        colors = CardDefaults.cardColors(containerColor = SurfaceRaised),
        modifier = Modifier.fillMaxWidth(),
    ) {
        Column(
            modifier = Modifier
                .fillMaxWidth()
                .heightIn(max = 260.dp)
                .verticalScroll(rememberScrollState())
                .padding(vertical = 6.dp),
        ) {
            var previousSource: ThreadSlashSource? = null
            commands.forEach { command ->
                if (command.source != previousSource) {
                    Text(
                        text = command.source.menuLabel(),
                        color = TextDim,
                        fontFamily = GeistMono,
                        fontSize = 10.sp,
                        modifier = Modifier.padding(start = 12.dp, top = 8.dp, bottom = 3.dp),
                    )
                    previousSource = command.source
                }
                PressableLine(enabled = true, onClick = { onPick(command) }) {
                    Text(
                        text = "/${command.name}",
                        color = Accent,
                        fontFamily = GeistMono,
                        fontWeight = FontWeight.SemiBold,
                    )
                    command.argumentHint?.takeIf(String::isNotBlank)?.let {
                        Text(" $it", color = TextDim, fontFamily = GeistMono)
                    }
                    Spacer(Modifier.weight(1f))
                    Text(
                        text = command.description,
                        color = TextDim,
                        style = MaterialTheme.typography.labelSmall,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                        modifier = Modifier.padding(start = 10.dp),
                    )
                }
            }
        }
    }
}

private fun ThreadSlashSource.menuLabel(): String = when (this) {
    ThreadSlashSource.Switchboard -> "SWITCHBOARD"
    is ThreadSlashSource.Agent -> value.uppercase()
}

/** The review pill the next send carries: "Review" and its label, with a remove button. */
@Composable
private fun ComposerReviewPill(label: String, enabled: Boolean, onRemove: () -> Unit) {
    Row(
        modifier = Modifier
            .fillMaxWidth()
            .clip(RoundedCornerShape(10.dp))
            .background(SurfaceRaised)
            .testTag(ThreadTestTags.REVIEW_PILL)
            .padding(start = 10.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Text("Review", color = Accent, style = ChipLabel)
        Text(
            text = label,
            color = TextDim,
            style = ChipLabel,
            maxLines = 1,
            overflow = TextOverflow.Ellipsis,
            modifier = Modifier
                .weight(1f)
                .padding(start = 8.dp),
        )
        IconButton(
            onClick = onRemove,
            enabled = enabled,
            modifier = Modifier
                .size(SwitchboardDimensions.minimumTouchTarget)
                .semantics { contentDescription = "Remove review pill" },
        ) {
            Icon(Icons.Default.Close, contentDescription = null, tint = TextDim, modifier = Modifier.size(16.dp))
        }
    }
}

@Composable
internal fun ComposerAttachmentPreview(
    attachment: ComposerAttachment,
    onRemove: () -> Unit,
) {
    if (ComposerFiles.isUploaded(attachment.mimeType)) {
        val quoted = remember(attachment) { ComposerFiles.uploaded(attachment.privateUri, attachment.mimeType)?.quote != null }
        return ComposerFileChip(attachment.displayName, quoted, onRemove)
    }
    val bitmap by produceState<androidx.compose.ui.graphics.ImageBitmap?>(
        initialValue = null,
        key1 = attachment.privateUri,
    ) {
        value = withContext(Dispatchers.IO) {
            decodeThumbnail(attachment.privateUri)?.asImageBitmap()
        }
    }
    Box(
        modifier = Modifier
            .size(COMPOSER_TILE)
            .clip(RoundedCornerShape(8.dp))
            .background(SurfaceRaised),
    ) {
        bitmap?.let {
            Image(
                bitmap = it,
                contentDescription = attachment.displayName,
                contentScale = ContentScale.Crop,
                modifier = Modifier.fillMaxSize(),
            )
        } ?: Text(
            text = attachment.displayName,
            maxLines = 2,
            overflow = TextOverflow.Ellipsis,
            style = MaterialTheme.typography.labelSmall,
            modifier = Modifier.padding(6.dp),
        )
        IconButton(
            onClick = onRemove,
            modifier = Modifier
                .align(Alignment.TopEnd)
                .size(SwitchboardDimensions.minimumTouchTarget),
        ) {
            // A small disc in the corner, so it reads on any photo and leaves the photo visible.
            Box(Modifier.fillMaxSize().padding(4.dp), contentAlignment = Alignment.TopEnd) {
                Icon(
                    imageVector = Icons.Filled.Close,
                    contentDescription = "Remove ${attachment.displayName}",
                    tint = Color.White,
                    modifier = Modifier
                        .size(22.dp)
                        .background(Color.Black.copy(alpha = 0.6f), CircleShape)
                        .padding(4.dp),
                )
            }
        }
    }
}

private val COMPOSER_TILE = 80.dp

/** A picked file that is still being shrunk or uploaded. */
@Composable
internal fun ComposerLoadingTile() {
    Box(
        modifier = Modifier
            .size(COMPOSER_TILE)
            .clip(RoundedCornerShape(8.dp))
            .background(SurfaceRaised),
        contentAlignment = Alignment.Center,
    ) {
        CircularProgressIndicator(modifier = Modifier.size(20.dp), strokeWidth = 2.dp)
    }
}

/** A file saved on the computer, or a quote: its glyph and its label, in the attachment tile's style. */
@Composable
private fun ComposerFileChip(label: String, quoted: Boolean, onRemove: () -> Unit) {
    Row(
        modifier = Modifier
            .height(COMPOSER_TILE)
            .widthIn(max = 220.dp)
            .clip(RoundedCornerShape(8.dp))
            .background(SurfaceRaised)
            .padding(start = 10.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Text(if (quoted) "\u201C" else toolGlyph(ToolIconKind.READ), color = TextDim, style = MaterialTheme.typography.labelMedium)
        Text(
            text = label,
            maxLines = 2,
            overflow = TextOverflow.Ellipsis,
            style = MaterialTheme.typography.labelSmall,
            modifier = Modifier
                .weight(1f, fill = false)
                .padding(start = 6.dp),
        )
        IconButton(onClick = onRemove, modifier = Modifier.size(SwitchboardDimensions.minimumTouchTarget)) {
            Icon(imageVector = Icons.Filled.Close, contentDescription = "Remove $label")
        }
    }
}

private fun decodeThumbnail(path: String, maxDimension: Int = 256): android.graphics.Bitmap? {
    val bounds = BitmapFactory.Options().apply { inJustDecodeBounds = true }
    BitmapFactory.decodeFile(path, bounds)
    if (bounds.outWidth <= 0 || bounds.outHeight <= 0) return null
    var sampleSize = 1
    while (bounds.outWidth / sampleSize > maxDimension * 2 ||
        bounds.outHeight / sampleSize > maxDimension * 2
    ) {
        sampleSize *= 2
    }
    return BitmapFactory.decodeFile(
        path,
        BitmapFactory.Options().apply { inSampleSize = sampleSize },
    )
}

@Composable
private fun OutboxTray(
    turns: List<QueuedTurn>,
    onAction: (String, OutboxUiAction) -> Unit,
) {
    Column(
        modifier = Modifier
            .fillMaxWidth()
            .background(SurfaceRaised)
            .padding(horizontal = 12.dp, vertical = 8.dp),
        verticalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        turns.forEach { turn ->
            val (label, reason) = when (val state = turn.deliveryState) {
                OutboxDeliveryState.Pending -> "Queued" to null
                is OutboxDeliveryState.Ambiguous -> "Delivery uncertain" to state.reason
                is OutboxDeliveryState.Terminal -> "Not delivered" to state.reason
                is OutboxDeliveryState.Acknowledged -> "Delivered" to null
            }
            Card(colors = CardDefaults.cardColors(containerColor = Surface)) {
                Column(Modifier.padding(10.dp)) {
                    Text(label, style = MaterialTheme.typography.labelMedium)
                    if (turn.text.isNotBlank()) {
                        Text(turn.text, maxLines = 2, overflow = TextOverflow.Ellipsis)
                    }
                    reason?.let { Text(it, color = TextError, style = MaterialTheme.typography.labelSmall) }
                    Row(horizontalArrangement = Arrangement.spacedBy(4.dp)) {
                        OutboxPresentationPolicy.actions(turn).forEach { action ->
                            TextButton(onClick = { onAction(turn.origin, action) }) {
                                Text(action.name)
                            }
                        }
                    }
                }
            }
        }
    }
}

/** Tokens, cost and the last turn's time, shown under the app bar on a title tap. */
@Composable
private fun ThreadUsageLine(text: String, spoken: String) {
    Text(
        text = text,
        color = MaterialTheme.colorScheme.onSurfaceVariant,
        style = MaterialTheme.typography.bodySmall,
        maxLines = 2,
        overflow = TextOverflow.Ellipsis,
        modifier = Modifier
            .fillMaxWidth()
            .testTag(ThreadTestTags.USAGE_LINE)
            .padding(start = 16.dp, end = 16.dp, bottom = 10.dp)
            .semantics(mergeDescendants = true) { contentDescription = spoken },
    )
}

@Composable
private fun ContentStatus(status: ThreadContentStatus, onRetry: () -> Unit) {
    InlineStatus(
        message = status.label,
        detail = status.detail,
        tone = when (status.kind) {
            ThreadContentStatusKind.NORMAL -> StatusTone.NEUTRAL
            ThreadContentStatusKind.CACHED -> StatusTone.INFO
            ThreadContentStatusKind.ERROR -> StatusTone.ERROR
        },
        progress = if (status.showProgress) {
            InlineStatusProgress.Indeterminate
        } else {
            InlineStatusProgress.None
        },
        actionLabel = if (status.canRetry) "Retry" else null,
        onAction = if (status.canRetry) onRetry else null,
        modifier = Modifier
            .fillMaxWidth()
            .background(MaterialTheme.colorScheme.background)
            .padding(horizontal = 12.dp, vertical = 6.dp),
    )
}

/** Internal, not private: the render tests draw real rows with it. */
@Composable
internal fun ThreadRow(
    row: ThreadRowPresentation,
    backendLabel: String,
    selections: QuestionSelections,
    onSelectionsChange: (QuestionSelections) -> Unit,
    pendingActions: ThreadPendingActions,
    onAction: (ThreadUiAction) -> Unit,
    onImageOpen: (String) -> Unit,
    onMessageActions: (MessageTarget) -> Unit = {},
    held: ThreadHeldPresentation = ThreadHeldPresentation(),
    onHeldAction: (String, Boolean) -> Unit = { _, _ -> },
    onHeldResume: (String) -> Unit = {},
    onToggleFileGroup: (String) -> Unit = {},
    mergeBack: ThreadMergeBackState = ThreadMergeBackState(),
    onOpenMergeBackEdit: (id: String, forkTitle: String, text: String) -> Unit = { _, _, _ -> },
    onDiscardMergeBack: (id: String) -> Unit = {},
    onOpenResultChat: ((ResultLink) -> Unit)? = null,
    nowMs: Long = System.currentTimeMillis(),
    /** Opens the agent settings with the profile picker; null when there is nothing to switch to. */
    onSwitchAgent: (() -> Unit)? = null,
    /** Set only on the chat's last usage limit row: whether the chat resumes by itself. */
    limitOutlook: LimitOutlook? = null,
    onCancelLimitResume: () -> Unit = {},
    /** Puts a follow-up suggestion's prompt in the composer. */
    onFollowUp: (String) -> Unit = {},
) {
    when (row) {
        is ThreadRowPresentation.User -> UserRow(
            row.source,
            onImageOpen,
            onMessageActions,
            heldMessageId = TurnDeliveryPolicy.heldMessageId(held.messageIds, row.source.id),
            held = held,
            onHeldAction = onHeldAction,
            onHeldResume = onHeldResume,
        )
        is ThreadRowPresentation.Text -> TextRow(
            row,
            onMessageActions,
            onFollowUp,
        )
        is ThreadRowPresentation.Tool -> ToolRow(row, onOpenChat = onOpenResultChat)
        is ThreadRowPresentation.Denial -> NoticeCard(
            title = "Blocked · ${row.source.toolName}",
            body = "${row.source.reason} (${row.source.mode})",
            tint = StatusError,
        )

        is ThreadRowPresentation.Approval -> ApprovalRow(
            row.source,
            pendingActions.approvalDecisions[row.source.requestId],
            pendingActions.backendTakesPhoneApproval,
            pendingActions.backendAsyncApproval,
            machineLabel = backendLabel,
            onAction = onAction,
        )
        is ThreadRowPresentation.Retry -> NoticeCard(
            title = if (row.source.active) "Retrying" else "Retry finished",
            body = row.source.message,
            tint = StatusWarning,
            progress = row.source.active,
        )

        is ThreadRowPresentation.Error -> NoticeCard("Error", row.source.message, StatusError)
        is ThreadRowPresentation.UsageLimit ->
            UsageLimitRowView(row, nowMs, onSwitchAgent, limitOutlook, onCancelLimitResume)
        is ThreadRowPresentation.Plan -> PlanRow(
            row.source,
            row.source.planId in pendingActions.planIds,
            onAction,
        )
        is ThreadRowPresentation.Question -> QuestionRow(
            item = row.source,
            selections = selections,
            onSelectionsChange = onSelectionsChange,
            submitting = row.source.requestId in pendingActions.questionRequestIds,
            onAction = onAction,
        )

        is ThreadRowPresentation.FileEdit -> FileEditRow(row, backendLabel)
        is ThreadRowPresentation.FileGroup -> FileGroupRow(row) { onToggleFileGroup(row.key) }
        is ThreadRowPresentation.Drift -> NoticeCard(
            "Worktree changed",
            "${row.source.branch}\n${row.source.worktreePath}",
            StatusWarning,
        )

        is ThreadRowPresentation.SpendBlocked -> SpendRow(row.source)
        is ThreadRowPresentation.Peer -> PeerRow(row.source)
        is ThreadRowPresentation.Undelivered -> UndeliveredRow(
            row,
            sending = row.messageId in pendingActions.undeliveredIds,
            onSend = { onAction(ThreadUiAction.SendUndelivered(row.messageId, row.row.to, row.row.text)) },
        )
        is ThreadRowPresentation.MergeBack -> MergeBackRowView(
            row = row,
            available = mergeBack.available,
            discarding = row.row.id in mergeBack.discardingIds,
            error = mergeBack.rowErrors[row.row.id],
            onEdit = { onOpenMergeBackEdit(row.row.id, row.row.forkTitle, row.row.text) },
            onDiscard = { onDiscardMergeBack(row.row.id) },
        )
        is ThreadRowPresentation.Todo -> TodoRow(row.source)
        is ThreadRowPresentation.Notice -> NoticeCard(
            title = row.title,
            body = row.body,
            tint = TextDim,
        )
        is ThreadRowPresentation.Synthetic -> SyntheticRow(row)
        is ThreadRowPresentation.Subagent -> SubagentRow(row)
        is ThreadRowPresentation.RawNotice -> NoticeCard(
            title = "Unsupported event · ${row.eventType}",
            body = "${row.source.text}\n${row.raw}",
            tint = TextDim,
        )
    }
}

@Composable
internal fun SyntheticRow(row: ThreadRowPresentation.Synthetic) {
    var expanded by rememberSaveable(row.key) { mutableStateOf(false) }
    val tint = when (row.tone) {
        SyntheticTone.OK -> StatusSuccess
        SyntheticTone.ERROR -> StatusError
        SyntheticTone.WARN -> StatusWarning
        SyntheticTone.MUTED -> TextFaint
    }
    Column(
        modifier = Modifier
            .fillMaxWidth()
            .padding(horizontal = 16.dp, vertical = 4.dp)
            .then(
                // Command output can run to many lines; the clamp lifts on tap.
                if (row.detail != null || row.monospace) {
                    Modifier.clickable(role = Role.Button) { expanded = !expanded }
                } else {
                    Modifier
                },
            )
    ) {
        Row(verticalAlignment = Alignment.CenterVertically) {
            Box(Modifier.size(6.dp).clip(CircleShape).background(tint))
            Spacer(Modifier.width(8.dp))
            Text(
                text = row.label,
                color = TextDim,
                style = MaterialTheme.typography.bodySmall,
                fontFamily = if (row.monospace) GeistMono else null,
                maxLines = if (expanded) Int.MAX_VALUE else 2,
                overflow = TextOverflow.Ellipsis,
            )
        }
        if (expanded && row.detail != null) {
            Text(
                text = row.detail,
                color = TextFaint,
                style = MaterialTheme.typography.bodySmall,
                fontFamily = GeistMono,
                modifier = Modifier.padding(start = 14.dp, top = 4.dp),
            )
        }
    }
}

@Composable
private fun UserRow(
    item: FeedItem.User,
    onImageOpen: (String) -> Unit,
    onMessageActions: (MessageTarget) -> Unit = {},
    heldMessageId: String? = null,
    held: ThreadHeldPresentation = ThreadHeldPresentation(),
    onHeldAction: (String, Boolean) -> Unit = { _, _ -> },
    onHeldResume: (String) -> Unit = {},
) {
    val target = MessageTarget(
        messageId = item.id.takeIf { it.startsWith("h-") }?.removePrefix("h-"),
        text = PillBodyPresenter.plainText(item.text, item.pillsMeta),
        own = true,
    )
    val onWhole = { onMessageActions(target) }
    val hold = rememberMessageHold(target, onWhole)
    Row(
        modifier = Modifier
            .fillMaxWidth()
            .wholeMessageHold(hold, onWhole)
            .padding(horizontal = 16.dp, vertical = 7.dp),
        horizontalArrangement = Arrangement.End,
    ) {
        Box(
            modifier = Modifier.fillMaxWidth(0.86f),
            contentAlignment = Alignment.CenterEnd,
        ) {
            Column(
                modifier = Modifier
                    .wrapContentWidth()
                    .clip(MaterialTheme.shapes.medium)
                    .background(MaterialTheme.colorScheme.primary)
                    .padding(horizontal = 14.dp, vertical = 11.dp),
                verticalArrangement = Arrangement.spacedBy(10.dp),
            ) {
                if (item.text.isNotBlank()) {
                    // The bubble has the accent as its background, so accent handles would not show on it.
                    val onBubble = MaterialTheme.colorScheme.onPrimary
                    CompositionLocalProvider(
                        LocalTextSelectionColors provides TextSelectionColors(TextPrimary, onBubble.copy(alpha = 0.35f)),
                    ) {
                        SelectableMessage(hold) { UserMessageBody(item) }
                    }
                }
                if (item.images.isNotEmpty()) {
                    Row(
                        modifier = Modifier.horizontalScroll(rememberScrollState()),
                        horizontalArrangement = Arrangement.spacedBy(8.dp),
                    ) {
                        CompositionLocalProvider(LocalMessageHold provides hold) {
                            item.images.forEach { image ->
                                HoldablePart(
                                    HeldPart(image.name ?: "image", imageUrl = image.url),
                                    onClick = { onImageOpen(image.url) },
                                ) {
                                    ThreadHistoryImage(
                                        url = image.url,
                                        name = image.name,
                                        onOpen = { onImageOpen(image.url) }.takeIf { hold == null },
                                    )
                                }
                            }
                        }
                    }
                }
                heldMessageId?.let { messageId ->
                    HeldTurnBar(
                        messageId = messageId,
                        held = held,
                        onPromote = { onHeldAction(messageId, true) },
                        onResume = { onHeldResume(messageId) },
                        onCancel = { onHeldAction(messageId, false) },
                    )
                }
            }
        }
    }
}

/**
 * The foot of a user bubble the backend holds: Queued, then Send now and
 * Cancel. A held queue (after a failed turn) offers Resume instead of Send
 * now; a message that could not start offers only Cancel.
 */
@Composable
private fun HeldTurnBar(
    messageId: String,
    held: ThreadHeldPresentation,
    onPromote: () -> Unit,
    onResume: () -> Unit,
    onCancel: () -> Unit,
) {
    val onBubble = MaterialTheme.colorScheme.onPrimary
    val error = held.errors[messageId]
    val busy = messageId in held.busy
    val failed = held.failed[messageId]
    val label = when {
        failed != null -> "Not sent · ${error ?: failed}"
        held.queueHeld -> "Held · ${error ?: "Held after a stop or a failed turn. Resume sends the queue."}"
        else -> "Queued · ${error ?: held.actions.hint}"
    }
    Column(
        modifier = Modifier.testTag(ThreadTestTags.heldBar(messageId)),
        verticalArrangement = Arrangement.spacedBy(2.dp),
    ) {
        Text(
            text = label,
            color = if (error != null) TextError else onBubble.copy(alpha = 0.8f),
            style = MaterialTheme.typography.labelSmall,
            maxLines = 2,
            modifier = Modifier.semantics { liveRegion = LiveRegionMode.Polite },
        )
        Row(horizontalArrangement = Arrangement.spacedBy(4.dp)) {
            if (failed == null && held.queueHeld) {
                TextButton(
                    onClick = onResume,
                    enabled = !busy,
                    modifier = Modifier
                        .heightIn(min = SwitchboardDimensions.minimumTouchTarget)
                        .testTag(ThreadTestTags.heldResume(messageId)),
                ) {
                    Text("Resume", color = onBubble.copy(alpha = if (!busy) 1f else 0.5f))
                }
            } else if (failed == null) {
                TextButton(
                    onClick = onPromote,
                    enabled = held.actions.canPromote && !busy,
                    modifier = Modifier
                        .heightIn(min = SwitchboardDimensions.minimumTouchTarget)
                        .testTag(ThreadTestTags.heldSendNow(messageId)),
                ) {
                    Text("Send now", color = onBubble.copy(alpha = if (held.actions.canPromote && !busy) 1f else 0.5f))
                }
            }
            TextButton(
                onClick = onCancel,
                enabled = !busy,
                modifier = Modifier
                    .heightIn(min = SwitchboardDimensions.minimumTouchTarget)
                    .testTag(ThreadTestTags.heldCancel(messageId)),
            ) {
                Text("Cancel", color = onBubble)
            }
        }
    }
}

@Composable
private fun UserMessageBody(item: FeedItem.User) {
    val segments = remember(item.text, item.pillsMeta) {
        PillBodyPresenter.parse(item.text, item.pillsMeta)
    }
    val inlineKeys = segments.mapIndexedNotNull { index, segment ->
        (segment as? PillBodySegment.Pill)?.let { index to it }
    }
    val body = remember(segments) {
        buildAnnotatedString {
            segments.forEachIndexed { index, segment ->
                when (segment) {
                    is PillBodySegment.Text -> append(segment.value)
                    is PillBodySegment.Pill -> appendInlineContent(
                        id = "message-pill-$index",
                        alternateText = segment.label,
                    )
                }
            }
        }
    }
    val measurer = rememberTextMeasurer()
    val density = LocalDensity.current
    val inlineContent = inlineKeys.associate { (index, pill) ->
        // The label's real width in ChipLabel, plus the 7 dp padding on each side.
        val labelSp = with(density) { measurer.measure(pill.label, ChipLabel).size.width.toSp().value }
        val width = (labelSp + 16f).coerceIn(48f, 180f).sp
        "message-pill-$index" to InlineTextContent(
            placeholder = Placeholder(
                width = width,
                height = 22.sp,
                placeholderVerticalAlign = PlaceholderVerticalAlign.Center,
            ),
        ) {
            Box(
                modifier = Modifier
                    .fillMaxSize()
                    .clip(RoundedCornerShape(6.dp))
                    .background(MaterialTheme.colorScheme.onPrimary.copy(alpha = 0.14f))
                    .semantics { contentDescription = "Context: ${pill.label}" },
                contentAlignment = Alignment.Center,
            ) {
                // The body's own text already carries the label, so a selection takes it once.
                DisableSelection {
                    Text(
                        text = pill.label,
                        color = MaterialTheme.colorScheme.onPrimary,
                        style = ChipLabel,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                        modifier = Modifier.padding(horizontal = 7.dp),
                    )
                }
            }
        }
    }

    Text(
        text = body,
        inlineContent = inlineContent,
        color = MaterialTheme.colorScheme.onPrimary,
        style = MaterialTheme.typography.bodyMedium,
        modifier = Modifier.selectableWords(),
    )
}

@Composable
private fun ThreadHistoryImage(
    url: String,
    name: String?,
    /** Null when a [HoldablePart] around the picture takes the tap. */
    onOpen: (() -> Unit)?,
) {
    val bitmap by rememberThreadImage(url, maxDimension = 512)
    Box(
        modifier = Modifier
            .size(180.dp)
            .clip(RoundedCornerShape(10.dp))
            .background(Surface)
            .then(if (onOpen == null) Modifier else Modifier.clickable(enabled = bitmap != null, onClick = onOpen)),
        contentAlignment = Alignment.Center,
    ) {
        bitmap?.let {
            Image(
                bitmap = it,
                contentDescription = name ?: "Attached image",
                contentScale = ContentScale.Fit,
                modifier = Modifier.fillMaxSize(),
            )
        } ?: Text(
            text = "Image unavailable",
            color = TextDim,
            style = MaterialTheme.typography.labelSmall,
            modifier = Modifier.padding(12.dp),
        )
    }
}

@Composable
internal fun ThreadImageLightbox(url: String, onDismiss: () -> Unit) {
    val bitmap by rememberThreadImage(url, maxDimension = 2048)
    Dialog(
        onDismissRequest = onDismiss,
        properties = DialogProperties(usePlatformDefaultWidth = false),
    ) {
        Box(
            modifier = Modifier
                .fillMaxSize()
                .background(androidx.compose.ui.graphics.Color.Black)
                .clickable(onClick = onDismiss),
            contentAlignment = Alignment.Center,
        ) {
            bitmap?.let {
                Image(
                    bitmap = it,
                    contentDescription = "Attached image preview",
                    contentScale = ContentScale.Fit,
                    modifier = Modifier
                        .fillMaxSize()
                        .padding(18.dp),
                )
            } ?: CircularProgressIndicator()
            TextButton(
                onClick = onDismiss,
                modifier = Modifier
                    .align(Alignment.TopEnd)
                    .statusBarsPadding()
                    .padding(8.dp),
            ) { Text("Close") }
        }
    }
}

@Composable
private fun rememberThreadImage(
    url: String,
    maxDimension: Int,
) = produceState<androidx.compose.ui.graphics.ImageBitmap?>(
    initialValue = null,
    key1 = url,
    key2 = maxDimension,
) {
    value = withContext(Dispatchers.IO) {
        decodeThreadImage(url, maxDimension)?.asImageBitmap()
    }
}

internal fun decodeThreadImage(url: String, maxDimension: Int): android.graphics.Bitmap? {
    ThreadImageFile.parse(url)?.let { source ->
        val file = File(source.path)
        val size = runCatching { file.length() }.getOrNull() ?: return null
        if (!file.isFile || size !in 1..ThreadImageData.MaxDecodedBytes.toLong()) return null
        val bounds = BitmapFactory.Options().apply { inJustDecodeBounds = true }
        BitmapFactory.decodeFile(file.path, bounds)
        if (bounds.outWidth <= 0 || bounds.outHeight <= 0) return null
        return BitmapFactory.decodeFile(
            file.path,
            BitmapFactory.Options().apply {
                inSampleSize = imageSampleSize(bounds.outWidth, bounds.outHeight, maxDimension)
            },
        )
    }
    val image = ThreadImageData.parse(url) ?: return null
    val bytes = runCatching { Base64.decode(image.base64, Base64.DEFAULT) }.getOrNull() ?: return null
    if (bytes.size != image.decodedBytes) return null
    val bounds = BitmapFactory.Options().apply { inJustDecodeBounds = true }
    BitmapFactory.decodeByteArray(bytes, 0, bytes.size, bounds)
    if (bounds.outWidth <= 0 || bounds.outHeight <= 0) return null
    return BitmapFactory.decodeByteArray(
        bytes,
        0,
        bytes.size,
        BitmapFactory.Options().apply {
            inSampleSize = imageSampleSize(bounds.outWidth, bounds.outHeight, maxDimension)
        },
    )
}

private fun imageSampleSize(width: Int, height: Int, maxDimension: Int): Int {
    var sampleSize = 1
    while (width / sampleSize > maxDimension * 2 || height / sampleSize > maxDimension * 2) {
        sampleSize *= 2
    }
    return sampleSize
}

@Composable
internal fun TextRow(
    row: ThreadRowPresentation.Text,
    onMessageActions: (MessageTarget) -> Unit = {},
    onFollowUp: (String) -> Unit = {},
) {
    var expanded by rememberSaveable(row.key) { mutableStateOf(false) }
    var durationVisible by rememberSaveable(row.key) { mutableStateOf(false) }
    val reasoning = row.kind == ThreadRowKind.REASONING
    // Show more only when the collapsed text really hides something.
    var clipped by rememberSaveable(row.key) { mutableStateOf(false) }
    // <agent_digest> status tags drive the conversation-list preview
    // (see BrowseScreen.kt), not the transcript - stripped here the
    // same way the desktop MessageBubble strips them. streaming =
    // !done, so a finished message that merely quotes the tag
    // literally is not chopped off.
    // Codex's follow-up directives never show as text: the newest reply
    // draws them as chips below (ThreadPresenter.withFollowUps).
    val shown = remember(row.source.text, row.source.done, row.kind) {
        if (reasoning) return@remember row.source.text.trim()
        val text = AgentDigest.stripDigest(row.source.text, streaming = !row.source.done)
        if (row.kind == ThreadRowKind.ASSISTANT) CodexDirectives.extractFollowUps(text).text else text
    }
    val target = MessageTarget(
        messageId = row.source.messageId.takeIf { row.source.id.startsWith("h-") },
        text = shown,
        own = false,
    )
    val onWhole = {
        durationVisible = true
        onMessageActions(target)
    }
    val hold = rememberMessageHold(target, onWhole)
    Column(
        modifier = Modifier
            .fillMaxWidth()
            .wholeMessageHold(hold, onWhole)
            .padding(start = 16.dp, end = 16.dp, top = 20.dp),
        verticalArrangement = Arrangement.spacedBy(6.dp),
    ) {
        // The row's only cue of who wrote the text, for the eye and for TalkBack:
        // a user's words are a bubble, an agent's are plain prose.
        Text(
            text = when (row.kind) {
                ThreadRowKind.REASONING -> "REASONING"
                ThreadRowKind.PLAN_STREAM -> "PLAN"
                else -> "AGENT"
            },
            color = if (row.kind == ThreadRowKind.PLAN_STREAM) Accent else TextDim,
            style = MaterialTheme.typography.bodySmall,
            fontSize = 12.sp,
            letterSpacing = 0.04.em,
        )
        SelectableMessage(hold) {
            if (reasoning) {
                Text(
                    text = shown,
                    style = MaterialTheme.typography.bodyMedium,
                    fontStyle = FontStyle.Italic,
                    maxLines = if (!expanded) 4 else Int.MAX_VALUE,
                    overflow = TextOverflow.Ellipsis,
                    onTextLayout = { if (!expanded) clipped = it.hasVisualOverflow },
                    modifier = Modifier.selectableWords(),
                )
            } else {
                ThreadRichText(shown)
            }
        }
        if (row.followUps.isNotEmpty()) {
            FollowUpChips(row.followUps, onFollowUp)
        }
        if (reasoning && clipped) {
            TextButton(
                onClick = { expanded = !expanded },
                modifier = Modifier.heightIn(min = 48.dp),
            ) {
                Text(if (expanded) "Show less" else "Show more")
            }
        }
        row.durationLabel?.takeIf { durationVisible || ThreadChromePolicy.showsTurnDuration(row.durationMs) }?.let {
            Text("Worked for $it", color = TextDim, style = MaterialTheme.typography.bodySmall)
        }
    }
}

/** The agent's suggested next prompt above the composer. A tap puts it in the draft; it does not send. */
@Composable
private fun PromptSuggestionChip(text: String, onTake: () -> Unit) {
    AssistChip(
        onClick = onTake,
        label = {
            Text(
                text,
                style = MaterialTheme.typography.bodySmall,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
            )
        },
        border = BorderStroke(1.dp, MaterialTheme.colorScheme.outlineVariant),
        modifier = Modifier
            .padding(horizontal = 16.dp)
            .testTag(ThreadTestTags.PROMPT_SUGGESTION_CHIP)
            .semantics { contentDescription = PromptSuggestions.contentDescription(text) },
    )
}

/** Suggested next messages under the newest reply. A tap puts the prompt in the composer; it does not send. */
@Composable
private fun FollowUpChips(followUps: List<FollowUpSuggestion>, onFollowUp: (String) -> Unit) {
    FlowRow(
        horizontalArrangement = Arrangement.spacedBy(8.dp),
        modifier = Modifier.semantics { contentDescription = "Suggested follow-ups" },
    ) {
        followUps.forEach { followUp ->
            AssistChip(
                onClick = { onFollowUp(followUp.prompt) },
                label = {
                    Text(
                        followUp.label,
                        style = MaterialTheme.typography.bodySmall,
                        maxLines = 2,
                        overflow = TextOverflow.Ellipsis,
                    )
                },
                border = BorderStroke(1.dp, MaterialTheme.colorScheme.outlineVariant),
                modifier = Modifier.testTag(ThreadTestTags.FOLLOW_UP_CHIP),
            )
        }
    }
}

/** Reads the rest of a cut tool output; null where no machine is connected. */
val LocalToolOutputs = staticCompositionLocalOf<(suspend (ToolOutputRef) -> String?)?> { null }

@Composable
internal fun ToolRow(
    row: ThreadRowPresentation.Tool,
    /** A subagent's step: no side inset, a lighter label. */
    quiet: Boolean = false,
    initiallyExpanded: Boolean = false,
    /** Opens a chat the result names (a started child); null leaves the links out. */
    onOpenChat: ((ResultLink) -> Unit)? = null,
) {
    var expanded by rememberSaveable(row.key) { mutableStateOf(initiallyExpanded) }
    val interactionSource = remember { MutableInteractionSource() }
    val pressed by interactionSource.collectIsPressedAsState()
    val toggle = { expanded = !expanded }
    val detail = row.resultLine?.text ?: row.detail
    val accessibilityLabel = listOf(row.label, detail)
        .filter(String::isNotBlank)
        .joinToString(", ")
    val interactionModifier = if (row.hasOutput) {
        Modifier.clickable(
            interactionSource = interactionSource,
            indication = null,
            role = Role.Button,
            onClickLabel = if (expanded) "Hide output" else "Show output",
            onClick = toggle,
        )
    } else {
        Modifier
    }

    Column(
        modifier = Modifier
            .fillMaxWidth()
            .padding(horizontal = if (quiet) 0.dp else 16.dp)
            .testTag(ThreadTestTags.toolContainer(row.key)),
    ) {
        Row(
            modifier = Modifier
                .fillMaxWidth()
                .heightIn(min = ToolActivityLayoutPolicy.CollapsedRowHeightDp.dp)
                .clip(RoundedCornerShape(6.dp))
                .background(if (pressed) SurfaceRaised else Color.Transparent)
                .then(interactionModifier)
                .semantics(mergeDescendants = true) {
                    contentDescription = accessibilityLabel
                    stateDescription = when (row.activityState) {
                        ToolActivityState.RUNNING -> "Running"
                        ToolActivityState.COMPLETED -> if (row.hasOutput) {
                            if (expanded) "Completed, expanded" else "Completed, collapsed"
                        } else {
                            "Completed"
                        }
                    }
                    if (row.hasOutput) {
                        if (expanded) {
                            collapse {
                                toggle()
                                true
                            }
                        } else {
                            expand {
                                toggle()
                                true
                            }
                        }
                    }
                }
                .testTag(ThreadTestTags.toolRow(row.key)),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            Box(
                modifier = Modifier
                    .width(24.dp)
                    .height(ToolActivityLayoutPolicy.CollapsedRowHeightDp.dp)
                    .testTag(ThreadTestTags.toolStatus(row.key))
                    // Tag first: clearAndSetSemantics drops every semantics modifier after it.
                    .clearAndSetSemantics { },
                contentAlignment = Alignment.CenterStart,
            ) {
                if (row.activityState == ToolActivityState.RUNNING) {
                    CircularProgressIndicator(
                        color = Accent,
                        modifier = Modifier.size(15.dp),
                        strokeWidth = 2.dp,
                    )
                } else {
                    Text(
                        text = toolGlyph(row.iconKind),
                        color = TextSuccess.copy(alpha = 0.78f),
                        fontFamily = GeistMono,
                        fontSize = 12.sp,
                        maxLines = 1,
                    )
                }
            }
            Text(
                text = row.label,
                fontWeight = if (quiet) FontWeight.Medium else FontWeight.SemiBold,
                color = if (quiet) TextDim else Color.Unspecified,
                style = MaterialTheme.typography.bodySmall,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
                modifier = (if (detail.isEmpty()) Modifier.weight(1f) else Modifier.widthIn(max = 200.dp))
                    .testTag(ThreadTestTags.toolLabel(row.key)),
            )
            if (detail.isNotEmpty()) {
                Spacer(Modifier.width(8.dp))
                Text(
                    text = detail,
                    color = if (row.resultLine?.failed == true) TextError else TextDim,
                    fontFamily = if (row.monospaceDetail && row.resultLine == null) GeistMono else null,
                    style = MaterialTheme.typography.bodySmall,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                    modifier = Modifier
                        .weight(1f)
                        .testTag(ThreadTestTags.toolDetail(row.key)),
                )
            }
            if (row.hasOutput) {
                Box(
                    modifier = Modifier
                        .width(24.dp)
                        .height(ToolActivityLayoutPolicy.CollapsedRowHeightDp.dp)
                        .testTag(ThreadTestTags.toolDisclosure(row.key))
                        // Tag first: clearAndSetSemantics drops every semantics modifier after it.
                        .clearAndSetSemantics { },
                    contentAlignment = Alignment.CenterEnd,
                ) {
                    Text(
                        text = if (expanded) "⌃" else "⌄",
                        color = TextDim,
                        fontSize = 14.sp,
                    )
                }
            }
        }
        val links = row.resultLine?.links.orEmpty()
        if (onOpenChat != null && links.isNotEmpty()) {
            Column(modifier = Modifier.padding(start = 24.dp)) {
                links.forEach { link ->
                    TextButton(
                        onClick = { onOpenChat(link) },
                        modifier = Modifier.heightIn(min = 48.dp),
                    ) {
                        Text(
                            text = "Open ${link.label}",
                            color = Accent,
                            style = MaterialTheme.typography.bodySmall,
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis,
                        )
                    }
                }
            }
        }
        if (expanded && row.hasOutput) {
            // Kept while the row is on screen; opening it again reads it again.
            var whole by remember(row.key, row.output) { mutableStateOf<String?>(null) }
            var attempt by remember(row.key) { mutableIntStateOf(0) }
            val loadOutput = LocalToolOutputs.current
            var loading by remember(row.key, row.output) { mutableStateOf(row.rest != null && loadOutput != null) }
            LaunchedEffect(row.key, row.rest, row.output, loadOutput, attempt) {
                if (row.rest == null || loadOutput == null || whole != null) return@LaunchedEffect
                loading = true
                whole = loadOutput(row.rest)
                loading = false
            }
            val partial = row.rest != null && whole == null
            val output = whole ?: row.output.orEmpty()
            val outputPages = remember(output) { ToolOutputPresenter.pages(output) }
            val context = LocalContext.current
            Column(
                modifier = Modifier
                    .fillMaxWidth()
                    .background(SurfaceRaised)
                    .padding(horizontal = 10.dp, vertical = 9.dp)
                    .testTag(ThreadTestTags.toolOutput(row.key)),
            ) {
                LazyColumn(
                    modifier = Modifier
                        .fillMaxWidth()
                        .heightIn(max = 320.dp)
                        .testTag(ThreadTestTags.toolOutputList(row.key)),
                ) {
                    items(
                        count = outputPages.pageCount,
                        key = { page -> page },
                    ) { page ->
                        SelectionContainer {
                            Text(
                                text = outputPages.page(page),
                                color = MaterialTheme.colorScheme.onSurfaceVariant,
                                fontFamily = GeistMono,
                                fontSize = 11.sp,
                            )
                        }
                    }
                }
                if (partial) {
                    Text(
                        text = if (loading) "Loading the rest..." else "Only the start is shown",
                        color = TextDim,
                        style = MaterialTheme.typography.bodySmall,
                        modifier = Modifier.padding(top = 8.dp),
                    )
                }
                if (partial && !loading && loadOutput != null) {
                    TextButton(onClick = { attempt++ }, modifier = Modifier.heightIn(min = 48.dp)) {
                        Text("Load the rest")
                    }
                }
                if (!partial) {
                    TextButton(
                        onClick = {
                            context.getSystemService(ClipboardManager::class.java)
                                .setPrimaryClip(ClipData.newPlainText("Tool output", output))
                        },
                        modifier = Modifier.heightIn(min = 48.dp),
                    ) {
                        Text("Copy output")
                    }
                }
            }
        }
    }
}

private fun toolGlyph(kind: ToolIconKind): String = when (kind) {
    ToolIconKind.SHELL -> ">_"
    ToolIconKind.READ -> "▤"
    ToolIconKind.WRITE -> "+"
    ToolIconKind.EDIT -> "✎"
    ToolIconKind.SEARCH -> "⌕"
    ToolIconKind.FILES -> "▣"
    ToolIconKind.WEB -> "◎"
    ToolIconKind.TASK -> "✦"
    ToolIconKind.NOTEBOOK -> "▦"
    ToolIconKind.TODO -> "✓"
    ToolIconKind.OTHER -> "◇"
}

@Composable
private fun ApprovalRow(
    item: FeedItem.Approval,
    pendingDecision: ApprovalDecision?,
    backendTakesPhoneApproval: Boolean,
    backendAsyncApproval: Boolean,
    machineLabel: String? = null,
    onAction: (ThreadUiAction) -> Unit,
) {
    // Only a backend with agent_secret_request_v1 sends the card; an older backend's card stays the plain approval.
    val secret = item.secretRequest
    if (secret != null) {
        SecretRequestRow(item, secret, pendingDecision, machineLabel = machineLabel, onAction = onAction)
        return
    }
    val pending = item.state == "pending"
    val actions = remember(item, backendTakesPhoneApproval) {
        ThreadInteractionPolicy.approvalActions(item, backendTakesPhoneApproval)
    }
    var expanded by rememberSaveable(item.requestId) { mutableStateOf(false) }
    val offersQuiet = ThreadInteractionPolicy.offersQuiet(item, backendAsyncApproval)
    var quiet by rememberSaveable(item.requestId) { mutableStateOf(false) }
    val approvable = actions !is ApprovalActions.HostWrite || ThreadInteractionPolicy.hostWriteApprovable(actions, expanded)
    CardContainer(tint = if (pending) StatusWarning else TextDim) {
        Text(
            if (pending) "Approval needed" else item.state.replaceFirstChar(Char::uppercaseChar),
            fontWeight = FontWeight.SemiBold,
        )
        val card = item.hostWrite
        if (card != null) {
            Text(HostWriteCards.title(card), fontWeight = FontWeight.SemiBold)
            Text(HostWriteCards.context(card), color = Accent, fontFamily = GeistMono)
        } else {
            Text(item.toolName, color = Accent, style = MaterialTheme.typography.titleSmall)
        }
        item.reason?.let { Text("Reason: $it", style = MaterialTheme.typography.bodyMedium, maxLines = 4, overflow = TextOverflow.Ellipsis) }
        if (actions is ApprovalActions.HostWrite) {
            HostWritePreviewBlock(actions.preview, expanded) { expanded = !expanded }
        } else {
            Text(item.detail, style = MaterialTheme.typography.bodyMedium)
        }
        if (pending) {
            when (actions) {
                is ApprovalActions.DenyOnly -> {
                    val target = machineLabel?.trim()?.takeIf { it.isNotEmpty() } ?: "the desktop"
                    Text("Approve this on $target. You can deny it here.", color = TextDim)
                }
                is ApprovalActions.HostWrite -> {
                    Text(if (approvable) "Posts as shown. Edit on the desktop." else "Show the full draft to approve it.", color = TextDim)
                    Text(HostWriteCards.LIFETIME_TEXT, color = TextDim)
                    actions.buttons.forEach { button ->
                        button.problem?.let { Text("${button.label}: $it", color = TextDim) }
                    }
                }
                ApprovalActions.Plain -> Unit
            }
            if (offersQuiet && pendingDecision == null) {
                // The whole row is the one checkbox a screen reader sees and a tap toggles.
                Row(
                    modifier = Modifier
                        .heightIn(min = 48.dp)
                        .toggleable(value = quiet, role = Role.Checkbox, onValueChange = { quiet = it })
                        .testTag(ThreadTestTags.APPROVAL_QUIET),
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    Checkbox(checked = quiet, onCheckedChange = null)
                    Text("Don't wake the agent", color = TextDim)
                }
            }
            if (pendingDecision != null) {
                Row(
                    modifier = Modifier.heightIn(min = 48.dp),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(9.dp),
                ) {
                    CircularProgressIndicator(modifier = Modifier.size(16.dp), strokeWidth = 2.dp)
                    Text(
                        if (pendingDecision == ApprovalDecision.Approve) "Approving…" else "Denying…",
                        color = TextDim,
                    )
                }
            } else FlowRow(
                horizontalArrangement = Arrangement.spacedBy(8.dp),
                verticalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                // Approve and Deny share the card's width, so the targets are as
                // wide as the phone allows. A card with its own buttons keeps them
                // at their natural width, since their labels are sentences.
                val answer = if (actions is ApprovalActions.Plain) {
                    Modifier.heightIn(min = 48.dp).weight(1f)
                } else {
                    Modifier.heightIn(min = 48.dp)
                }
                when (actions) {
                    ApprovalActions.Plain -> Button(
                        onClick = {
                            ThreadInteractionPolicy.approval(item, ThreadApprovalDecision.APPROVE, ThreadInteractionPolicy.quietly(null, quiet))
                                ?.let(onAction)
                        },
                        modifier = answer,
                    ) { Text(if (quiet) "Approve quietly" else "Approve") }
                    is ApprovalActions.HostWrite -> actions.buttons.forEach { button ->
                        val onClick = {
                            ThreadInteractionPolicy.approval(item, ThreadApprovalDecision.APPROVE, ThreadInteractionPolicy.quietly(button.response, quiet))
                                ?.let(onAction)
                            Unit
                        }
                        if (button.primary) {
                            Button(
                                onClick = onClick,
                                enabled = approvable && button.problem == null,
                                modifier = answer.testTag(ThreadTestTags.hostWriteButton(button.id)),
                            ) { Text(if (quiet) "${button.label} quietly" else button.label) }
                        } else {
                            OutlinedButton(
                                onClick = onClick,
                                enabled = approvable && button.problem == null,
                                modifier = answer.testTag(ThreadTestTags.hostWriteButton(button.id)),
                            ) { Text(if (quiet) "${button.label} quietly" else button.label) }
                        }
                    }
                    is ApprovalActions.DenyOnly -> Unit
                }
                OutlinedButton(
                    onClick = {
                        ThreadInteractionPolicy.approval(item, ThreadApprovalDecision.DENY, ThreadInteractionPolicy.quietly(null, quiet))
                            ?.let(onAction)
                    },
                    modifier = answer,
                ) { Text(if (quiet) "Dismiss" else "Deny") }
            }
        }
    }
}

/** Secret cards this phone declined, so their closed line reads Declined until the result row replaces it. */
private val secretsDeclinedHere = mutableSetOf<String>()

/**
 * An agent's secret request, read-only: who asked, the title, the
 * instructions with each URL's host in bold, and Decline. The value is only
 * ever typed on the computer; Decline is the ordinary deny with no response.
 * Once answered it is one line until the result row replaces it.
 */
@Composable
internal fun SecretRequestRow(
    item: FeedItem.Approval,
    card: SecretRequestCard,
    pendingDecision: ApprovalDecision?,
    machineLabel: String? = null,
    onAction: (ThreadUiAction) -> Unit,
) {
    if (item.state != "pending") {
        // A close that is not a save also arrives as a deny (expiry, withdraw, archive): Declined only for this phone's tap.
        val line = when {
            item.state == "approve" -> "Saved ${card.name}"
            item.requestId in secretsDeclinedHere -> "Declined ${card.name}"
            else -> "${card.name} closed"
        }
        NoticeCard(title = line, body = "", tint = TextDim)
        return
    }
    CardContainer(tint = StatusWarning) {
        Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            Text(toolGlyph(ToolIconKind.SHELL), color = TextDim, fontFamily = GeistMono)
            Text(
                SecretRequestCards.HEADER,
                color = TextDim,
                style = MaterialTheme.typography.labelMedium,
                fontWeight = FontWeight.SemiBold,
            )
        }
        Text(card.title, fontWeight = FontWeight.SemiBold)
        Text(
            buildAnnotatedString {
                SecretRequestCards.instructionParts(card.instructions).forEach { part ->
                    when (part) {
                        is SecretInstructionPart.Text -> append(part.text)
                        is SecretInstructionPart.Host -> {
                            withStyle(SpanStyle(fontWeight = FontWeight.SemiBold)) { append(part.host) }
                            append(part.rest)
                        }
                    }
                }
            },
            style = MaterialTheme.typography.bodyMedium,
            color = TextDim,
        )
        Text(SecretRequestCards.answerOnMachine(card.machineLabel ?: machineLabel), color = TextDim)
        if (pendingDecision != null) {
            Row(
                modifier = Modifier.heightIn(min = 48.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(9.dp),
            ) {
                CircularProgressIndicator(modifier = Modifier.size(16.dp), strokeWidth = 2.dp)
                Text("Declining…", color = TextDim)
            }
        } else {
            OutlinedButton(
                onClick = {
                    ThreadInteractionPolicy.approval(item, ThreadApprovalDecision.DENY)?.let {
                        secretsDeclinedHere += item.requestId
                        onAction(it)
                    }
                },
                modifier = Modifier.heightIn(min = 48.dp).testTag(ThreadTestTags.SECRET_DECLINE),
            ) { Text("Decline") }
        }
    }
}

/**
 * Everything a host write card posts, uncapped. A long draft shows its first
 * lines until opened; opened, it scrolls inside the card so the buttons stay
 * in reach when the card sits above the composer.
 */
@Composable
private fun HostWritePreviewBlock(preview: HostWritePreview, expanded: Boolean, onToggle: () -> Unit) {
    val bounds = when {
        !preview.long -> Modifier
        expanded -> Modifier.heightIn(max = 360.dp).verticalScroll(rememberScrollState())
        else -> Modifier.heightIn(max = 160.dp).clipToBounds()
    }
    SelectionContainer {
        Column(
            modifier = bounds.testTag(ThreadTestTags.HOST_WRITE_PREVIEW),
            verticalArrangement = Arrangement.spacedBy(6.dp),
        ) {
            preview.sections.forEach { section ->
                Text(section.label, color = TextDim, style = MaterialTheme.typography.bodySmall)
                Text(section.text, style = MaterialTheme.typography.bodyMedium)
            }
        }
    }
    if (preview.long) {
        TextButton(onClick = onToggle, modifier = Modifier.testTag(ThreadTestTags.HOST_WRITE_EXPAND)) {
            Text(if (expanded) "Show less" else "Show the full draft")
        }
    }
}

@Composable
internal fun QuestionRow(
    item: FeedItem.Question,
    selections: QuestionSelections,
    onSelectionsChange: (QuestionSelections) -> Unit,
    submitting: Boolean,
    onAction: (ThreadUiAction) -> Unit,
) {
    val answered = item.answers != null
    CardContainer(tint = Accent) {
        Text(if (answered) "Answered" else "Question", fontWeight = FontWeight.SemiBold)
        item.questions.forEachIndexed { questionIndex, question ->
            if (question.header.isNotBlank()) {
                Text(question.header, color = TextDim, style = MaterialTheme.typography.labelSmall)
            }
            Text(question.question, style = MaterialTheme.typography.bodyMedium)
            if (question.multiSelect && !answered) {
                Text("Select one or more.", color = TextDim, style = MaterialTheme.typography.labelSmall)
            }
            val shown = item.answers ?: selections.forRequest(item.requestId)
            question.options.forEachIndexed { optionIndex, option ->
                val selected = option.label in shown.getOrNull(questionIndex).orEmpty()
                // One tappable row: the label and description stack in the
                // weighted column, so a long description cannot squeeze the
                // label to one character per line.
                Row(
                    verticalAlignment = Alignment.CenterVertically,
                    modifier = Modifier
                        .testTag(ThreadTestTags.questionOption(item.requestId, questionIndex, optionIndex))
                        .fillMaxWidth()
                        .heightIn(min = 48.dp)
                        .selectable(
                            selected = selected,
                            enabled = !answered && !submitting,
                            role = if (question.multiSelect) Role.Checkbox else Role.RadioButton,
                            onClick = {
                                onSelectionsChange(
                                    QuestionSelectionReducer.toggle(selections, item, questionIndex, option.label),
                                )
                            },
                        )
                        .padding(vertical = 6.dp),
                ) {
                    Column(Modifier.weight(1f)) {
                        Text(
                            "${optionIndex + 1}. ${option.label}",
                            color = if (selected) Accent else MaterialTheme.colorScheme.onSurface,
                            style = MaterialTheme.typography.bodyMedium,
                            modifier = Modifier.testTag(ThreadTestTags.questionOptionLabel(item.requestId, questionIndex, optionIndex)),
                        )
                        option.description?.takeIf { it != option.label }?.let {
                            Text(it, color = TextDim, style = MaterialTheme.typography.labelSmall)
                        }
                    }
                    // Decorative: the row carries the selected state and the click.
                    if (question.multiSelect) {
                        Checkbox(checked = selected, onCheckedChange = null, enabled = !answered && !submitting)
                    } else {
                        RadioButton(selected = selected, onClick = null, enabled = !answered && !submitting)
                    }
                }
            }
            if (answered) {
                // An answer that matches no option was typed.
                shown.getOrNull(questionIndex).orEmpty()
                    .filter { answer -> question.options.none { it.label == answer } }
                    .forEach { Text(it, style = MaterialTheme.typography.bodyMedium) }
            } else {
                OutlinedTextField(
                    value = selections.otherFor(item.requestId).getOrNull(questionIndex).orEmpty(),
                    onValueChange = { onSelectionsChange(QuestionSelectionReducer.type(selections, item, questionIndex, it)) },
                    enabled = !submitting,
                    placeholder = { Text("None of the above - let me explain…") },
                    modifier = Modifier
                        .testTag(ThreadTestTags.questionOther(item.requestId, questionIndex))
                        .fillMaxWidth(),
                )
            }
        }
        if (!answered) {
            Button(
                onClick = {
                    ThreadInteractionPolicy.answer(item, selections)?.let(onAction)
                },
                enabled = !submitting && QuestionSelectionReducer.canSubmit(selections, item),
                modifier = Modifier
                    .fillMaxWidth()
                    .heightIn(min = 48.dp),
            ) { Text(if (submitting) "Submitting…" else "Submit answers") }
        }
    }
}

@Composable
private fun PlanRow(
    item: FeedItem.Plan,
    pending: Boolean,
    onAction: (ThreadUiAction) -> Unit,
) {
    CardContainer(tint = Accent) {
        Text("Proposed Plan", fontWeight = FontWeight.SemiBold)
        ThreadRichText(item.markdown)
        Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            Button(
                onClick = { onAction(ThreadInteractionPolicy.plan(item, ThreadPlanAction.IMPLEMENT)) },
                enabled = !pending,
                modifier = Modifier
                    .weight(1f)
                    .heightIn(min = 48.dp),
            ) { Text(if (pending) "Starting…" else "Implement") }
            OutlinedButton(
                onClick = { onAction(ThreadInteractionPolicy.plan(item, ThreadPlanAction.ITERATE)) },
                enabled = !pending,
                modifier = Modifier
                    .weight(1f)
                    .heightIn(min = 48.dp),
            ) { Text("Iterate") }
        }
    }
}

@Composable
private fun FileGroupRow(row: ThreadRowPresentation.FileGroup, onToggle: () -> Unit) {
    CardContainer(tint = StatusSuccess) {
        PressableLine(
            enabled = true,
            onClick = onToggle,
            modifier = Modifier
                .testTag(ThreadTestTags.fileGroup(row.key))
                .semantics { stateDescription = if (row.expanded) "Expanded" else "Collapsed" },
        ) {
            Text(row.label, fontWeight = FontWeight.SemiBold, modifier = Modifier.weight(1f))
            Text("+${row.addedLines}", color = TextSuccess, fontFamily = GeistMono)
            Text("-${row.removedLines}", color = TextError, fontFamily = GeistMono, modifier = Modifier.padding(start = 8.dp))
            Text(
                if (row.expanded) "Hide" else "Show",
                color = Accent,
                style = MaterialTheme.typography.labelMedium,
                modifier = Modifier.padding(start = 12.dp),
            )
        }
    }
}

@Composable
private fun FileEditRow(
    row: ThreadRowPresentation.FileEdit,
    backendLabel: String,
) {
    var expanded by rememberSaveable(row.key) { mutableStateOf(false) }
    CardContainer(tint = StatusSuccess) {
        PressableLine(
            enabled = row.diff.lines.isNotEmpty(),
            onClick = { expanded = !expanded },
        ) {
            Column(modifier = Modifier.weight(1f)) {
                Text(
                    row.relPath,
                    fontWeight = FontWeight.SemiBold,
                    fontFamily = GeistMono,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
                Row(horizontalArrangement = Arrangement.spacedBy(10.dp)) {
                    val approximation = if (row.diff.countsExact) "" else "~"
                    Text("$approximation+${row.addedLines}", color = TextSuccess, fontFamily = GeistMono)
                    Text("$approximation-${row.removedLines}", color = TextError, fontFamily = GeistMono)
                    Text(
                        "Changed on $backendLabel · ${row.source.changeKind}",
                        color = TextDim,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                    )
                }
            }
            if (row.diff.lines.isNotEmpty()) {
                Text(
                    if (expanded) "Hide" else "Review",
                    color = Accent,
                    style = MaterialTheme.typography.labelMedium,
                    modifier = Modifier.padding(start = 12.dp),
                )
            }
        }
        if (row.diffOmitted != null) {
            Text(
                FileDiffStorage.OMITTED_NOTICE,
                color = TextDim,
                style = MaterialTheme.typography.labelSmall,
            )
        }
        if (expanded) {
            Column(
                modifier = Modifier
                    .fillMaxWidth()
                    .clip(RoundedCornerShape(8.dp))
                    .background(SurfaceRaised),
            ) {
                row.diff.lines.forEach { line -> CompactDiffRow(line) }
            }
            Text(
                if (row.diff.truncated) {
                    "Read-only preview · large diff truncated"
                } else {
                    "Read-only preview"
                },
                color = TextDim,
                style = MaterialTheme.typography.labelSmall,
            )
        }
    }
}

@Composable
private fun CompactDiffRow(line: CompactDiffLine) {
    val marker = when (line.kind) {
        DiffLineKind.Added -> "+"
        DiffLineKind.Removed -> "-"
        DiffLineKind.Context -> " "
        DiffLineKind.Omitted -> "…"
    }
    val tint = when (line.kind) {
        DiffLineKind.Added -> StatusSuccess.copy(alpha = 0.09f)
        DiffLineKind.Removed -> StatusError.copy(alpha = 0.09f)
        else -> Color.Transparent
    }
    val textColor = when (line.kind) {
        DiffLineKind.Added -> StatusSuccess
        DiffLineKind.Removed -> StatusError
        DiffLineKind.Omitted -> TextDim
        DiffLineKind.Context -> MaterialTheme.colorScheme.onSurface
    }
    Row(
        modifier = Modifier
            .fillMaxWidth()
            .background(tint)
            .padding(horizontal = 8.dp, vertical = 3.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Text(
            line.oldLine?.toString().orEmpty(),
            color = TextDim,
            fontFamily = GeistMono,
            fontSize = 10.sp,
            textAlign = androidx.compose.ui.text.style.TextAlign.End,
            modifier = Modifier.width(28.dp),
        )
        Text(
            line.newLine?.toString().orEmpty(),
            color = TextDim,
            fontFamily = GeistMono,
            fontSize = 10.sp,
            textAlign = androidx.compose.ui.text.style.TextAlign.End,
            modifier = Modifier.width(28.dp),
        )
        Text(
            marker,
            color = textColor,
            fontFamily = GeistMono,
            modifier = Modifier.padding(horizontal = 7.dp),
        )
        Text(
            line.text,
            color = textColor,
            fontFamily = GeistMono,
            fontSize = 11.sp,
            maxLines = 1,
            overflow = TextOverflow.Ellipsis,
        )
    }
}

@Composable
private fun SpendRow(item: FeedItem.SpendBlocked) {
    val target = listOfNotNull(item.instanceId, item.model).joinToString(" · ")
    val detail = listOfNotNull(
        target.takeIf(String::isNotBlank),
        item.reason,
        "scope: ${item.scope}",
        item.resetsAtMs?.let { UsageMath.resetLabel(it, System.currentTimeMillis()) },
    ).joinToString("\n")
    NoticeCard("Spend blocked", detail, StatusError)
}

/** How a profile signs in, in words: never the raw `oauth_dir` / `env` mode. */
internal fun profileAuthLabel(authMode: String): String = when (authMode) {
    "oauth_dir" -> "Signed-in account"
    "env" -> "API key or custom setup"
    else -> "Account"
}

@Composable
private fun PeerRow(item: FeedItem.Peer) {
    CardContainer(tint = Accent) {
        Text(
            "${item.direction.replaceFirstChar(Char::uppercaseChar)} · ${item.peerLabel}",
            color = Accent,
            style = MaterialTheme.typography.labelSmall,
        )
        Text(item.text, style = MaterialTheme.typography.bodyMedium)
        Text(
            "${item.initiator} · ${item.peerThreadId}",
            color = TextDim,
            style = MaterialTheme.typography.labelSmall,
        )
    }
}

/** A message a session link refused, kept for the user. Send delivers it as the user's own send. */
@Composable
private fun UndeliveredRow(row: ThreadRowPresentation.Undelivered, sending: Boolean, onSend: () -> Unit) {
    var expanded by rememberSaveable(row.key) { mutableStateOf(false) }
    val message = row.row
    val long = message.text.length > 200 || message.text.lines().size > UNDELIVERED_CLAMP_LINES
    CardContainer(tint = TextDim) {
        Text(SystemMarkers.undeliveredHeading(message), fontWeight = FontWeight.SemiBold)
        if (!message.sent) {
            Text(SystemMarkers.reasonText(message), color = TextDim, style = MaterialTheme.typography.bodySmall)
        }
        Text(
            message.text,
            style = MaterialTheme.typography.bodyMedium,
            maxLines = if (long && !expanded) UNDELIVERED_CLAMP_LINES else Int.MAX_VALUE,
            overflow = TextOverflow.Ellipsis,
        )
        if (long) {
            TextButton(onClick = { expanded = !expanded }) { Text(if (expanded) "Show less" else "Show more", color = Accent) }
        }
        if (!message.sent) {
            OutlinedButton(
                onClick = onSend,
                enabled = !sending,
                modifier = Modifier.heightIn(min = 48.dp).testTag(ThreadTestTags.UNDELIVERED_SEND),
            ) { Text(if (sending) "Sending…" else "Send") }
        }
    }
}

@Composable
private fun UsageLimitRowView(
    row: ThreadRowPresentation.UsageLimit,
    nowMs: Long,
    onSwitchAgent: (() -> Unit)?,
    outlook: LimitOutlook?,
    onCancelLimitResume: () -> Unit,
) {
    var expanded by rememberSaveable(row.key) { mutableStateOf(false) }
    val context = LocalContext.current
    val timeFormat = remember(context) { android.text.format.DateFormat.getTimeFormat(context) }
    CardContainer(tint = StatusError) {
        Text(UsageLimitRows.text(row.row, nowMs), color = StatusError, fontWeight = FontWeight.SemiBold)
        if (outlook != null) {
            Text(
                LimitResume.outlookText(outlook) { timeFormat.format(Date(it)) },
                color = TextDim,
                style = MaterialTheme.typography.bodySmall,
                modifier = Modifier.testTag(ThreadTestTags.LIMIT_OUTLOOK),
            )
            if (outlook is LimitOutlook.Resumes) {
                TextButton(onClick = onCancelLimitResume, modifier = Modifier.heightIn(min = 48.dp)) {
                    Text("Cancel", color = Accent)
                }
            }
        }
        if (row.row.message.isNotBlank()) {
            TextButton(onClick = { expanded = !expanded }) {
                Text(if (expanded) "Hide details" else "Details", color = TextDim)
            }
            if (expanded) {
                Text(row.row.message, color = TextDim, style = MaterialTheme.typography.bodySmall)
            }
        }
        if (onSwitchAgent != null) {
            TextButton(
                onClick = onSwitchAgent,
                modifier = Modifier.heightIn(min = 48.dp),
            ) { Text(UsageLimitRows.SWITCH_HINT, color = Accent) }
        }
    }
}

private const val UNDELIVERED_CLAMP_LINES = 4
private const val MERGE_BACK_CLAMP_LINES = 4

@Composable
private fun MergeBackRowView(
    row: ThreadRowPresentation.MergeBack,
    available: Boolean,
    discarding: Boolean,
    error: String?,
    onEdit: () -> Unit,
    onDiscard: () -> Unit,
) {
    val data = row.row
    if (data.state == "delivered") {
        var expanded by rememberSaveable(row.key) { mutableStateOf(false) }
        val long = data.text.length > 200 || data.text.lines().size > MERGE_BACK_CLAMP_LINES
        CardContainer(tint = TextDim) {
            Text(SystemMarkers.title(data), fontWeight = FontWeight.SemiBold)
            Text(
                data.text,
                style = MaterialTheme.typography.bodyMedium,
                maxLines = if (long && !expanded) MERGE_BACK_CLAMP_LINES else Int.MAX_VALUE,
                overflow = TextOverflow.Ellipsis,
            )
            if (long) {
                TextButton(onClick = { expanded = !expanded }) { Text(if (expanded) "Show less" else "Show more", color = Accent) }
            }
        }
        return
    }
    CardContainer(tint = TextDim) {
        Text(SystemMarkers.title(data), fontWeight = FontWeight.SemiBold)
        SystemMarkers.details(data).forEach { line ->
            Text(line, style = MaterialTheme.typography.bodyMedium)
        }
        if (available) {
            Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                OutlinedButton(
                    onClick = onEdit,
                    enabled = !discarding,
                    modifier = Modifier.testTag(ThreadTestTags.mergeBackEdit(data.id)),
                ) { Text("Edit") }
                OutlinedButton(
                    onClick = onDiscard,
                    enabled = !discarding,
                    modifier = Modifier.testTag(ThreadTestTags.mergeBackDiscard(data.id)),
                ) { Text(if (discarding) "Discarding…" else "Discard") }
            }
            Text("Goes to the agent with your next message.", color = TextDim, style = MaterialTheme.typography.labelSmall)
        }
        error?.let { Text(it, color = MaterialTheme.colorScheme.error, style = MaterialTheme.typography.bodySmall) }
    }
}

@Composable
private fun MergeBackSheetDialog(
    sheet: MergeBackSheet,
    onTextChange: (String) -> Unit,
    onSubmit: () -> Unit,
    onClose: () -> Unit,
) {
    val title = when (val mode = sheet.mode) {
        is MergeBackSheetMode.Send -> "Send back to \"${mode.parentTitle}\""
        is MergeBackSheetMode.Edit -> "Edit the summary from fork \"${mode.forkTitle}\""
    }
    val description = when (sheet.mode) {
        is MergeBackSheetMode.Send ->
            "The parent chat keeps this summary and gives it to its agent with your next message there, as context. Nothing is merged in git."
        is MergeBackSheetMode.Edit -> "This goes to the agent with your next message in this chat."
    }
    Dialog(onDismissRequest = { if (!sheet.saving) onClose() }) {
        Surface(
            shape = RoundedCornerShape(12.dp),
            color = SurfaceRaised,
            modifier = Modifier.testTag(ThreadTestTags.MERGE_BACK_SHEET),
        ) {
            Column(Modifier.padding(20.dp), verticalArrangement = Arrangement.spacedBy(10.dp)) {
                Text(title, style = MaterialTheme.typography.titleMedium)
                Text(description, color = TextDim, style = MaterialTheme.typography.bodySmall)
                when (val phase = sheet.phase) {
                    MergeBackSheetPhase.Loading -> Text("Building the summary…", color = TextDim)
                    is MergeBackSheetPhase.Blocked -> Text(phase.message, style = MaterialTheme.typography.bodyMedium)
                    is MergeBackSheetPhase.Ready -> {
                        phase.note?.let { Text(it, color = TextDim, style = MaterialTheme.typography.labelSmall) }
                        if (phase.replacesPending) {
                            Text(
                                "A summary from this fork is already waiting in the parent. Sending replaces it.",
                                style = MaterialTheme.typography.bodySmall,
                            )
                        }
                        OutlinedTextField(
                            value = sheet.text,
                            onValueChange = onTextChange,
                            enabled = !sheet.saving,
                            modifier = Modifier
                                .fillMaxWidth()
                                .heightIn(min = 160.dp, max = 320.dp)
                                .testTag(ThreadTestTags.MERGE_BACK_SHEET_TEXT),
                        )
                        sheet.error?.let {
                            Text(it, color = MaterialTheme.colorScheme.error, style = MaterialTheme.typography.bodySmall)
                        }
                    }
                }
                Row(horizontalArrangement = Arrangement.End, modifier = Modifier.fillMaxWidth()) {
                    TextButton(
                        onClick = onClose,
                        enabled = !sheet.saving,
                        modifier = Modifier.testTag(ThreadTestTags.MERGE_BACK_SHEET_CANCEL),
                    ) { Text("Cancel") }
                    if (sheet.phase is MergeBackSheetPhase.Ready) {
                        Button(
                            onClick = onSubmit,
                            enabled = !sheet.saving && sheet.text.isNotBlank(),
                            modifier = Modifier.testTag(ThreadTestTags.MERGE_BACK_SHEET_SUBMIT),
                        ) {
                            Text(
                                when (sheet.mode) {
                                    is MergeBackSheetMode.Send -> if (sheet.saving) "Sending…" else "Send back"
                                    is MergeBackSheetMode.Edit -> if (sheet.saving) "Saving…" else "Save"
                                },
                            )
                        }
                    }
                }
            }
        }
    }
}

@Composable
private fun TodoRow(item: FeedItem.Todo) {
    CardContainer(tint = Accent) {
        Text("Todo", fontWeight = FontWeight.SemiBold)
        item.items.forEach { todo ->
            val marker = when (todo.status) {
                "completed" -> "[x]"
                "in_progress" -> "[~]"
                else -> "[ ]"
            }
            Text("$marker ${todo.text}", fontFamily = GeistMono, style = MaterialTheme.typography.bodyMedium)
        }
    }
}

@Composable
private fun NoticeCard(
    title: String,
    body: String,
    tint: androidx.compose.ui.graphics.Color,
    progress: Boolean = false,
) {
    CardContainer(tint) {
        Row(verticalAlignment = Alignment.CenterVertically) {
            if (progress) {
                CircularProgressIndicator(color = tint, modifier = Modifier.size(16.dp), strokeWidth = 2.dp)
                Spacer(Modifier.width(9.dp))
            }
            Text(title, color = tint, fontWeight = FontWeight.SemiBold)
        }
        if (body.isNotEmpty()) Text(body, style = MaterialTheme.typography.bodyMedium)
    }
}

@Composable
private fun CardContainer(
    tint: androidx.compose.ui.graphics.Color,
    content: @Composable ColumnScope.() -> Unit,
) {
    Card(
        colors = CardDefaults.cardColors(containerColor = Surface),
        border = BorderStroke(1.dp, tint.copy(alpha = 0.22f)),
        modifier = Modifier
            .fillMaxWidth()
            .padding(horizontal = 16.dp, vertical = 7.dp),
    ) {
        Column(
            modifier = Modifier
                .fillMaxWidth()
                .padding(14.dp),
            verticalArrangement = Arrangement.spacedBy(9.dp),
        ) { content() }
    }
}

@Composable
private fun PressableLine(
    enabled: Boolean,
    onClick: () -> Unit,
    modifier: Modifier = Modifier,
    content: @Composable RowScope.() -> Unit,
) {
    val interactionSource = remember { MutableInteractionSource() }
    val pressed by interactionSource.collectIsPressedAsState()
    Row(
        modifier = modifier
            .fillMaxWidth()
            .heightIn(min = 48.dp)
            .clip(RoundedCornerShape(8.dp))
            .background(if (pressed && enabled) SurfaceRaised else Surface)
            .clickable(
                enabled = enabled,
                interactionSource = interactionSource,
                indication = null,
                role = if (enabled) Role.Button else null,
                onClick = onClick,
            )
            .padding(horizontal = 4.dp),
        verticalAlignment = Alignment.CenterVertically,
        content = content,
    )
}

@Composable
private fun FullPageLoading() {
    Column(
        modifier = Modifier.fillMaxSize(),
        horizontalAlignment = Alignment.CenterHorizontally,
        verticalArrangement = Arrangement.Center,
    ) {
        CircularProgressIndicator(modifier = Modifier.size(28.dp), strokeWidth = 2.dp)
        Text("Loading thread", color = TextDim, modifier = Modifier.padding(top = 16.dp))
    }
}

@Composable
private fun EmptyThread() {
    Column(
        modifier = Modifier.fillMaxSize(),
        horizontalAlignment = Alignment.CenterHorizontally,
        verticalArrangement = Arrangement.Center,
    ) {
        Text("No messages yet", style = MaterialTheme.typography.titleMedium)
        Text("This thread has no visible history.", color = TextDim, modifier = Modifier.padding(top = 8.dp))
    }
}

@Composable
private fun FullPageFailure(message: String, onRetry: () -> Unit) {
    Column(
        modifier = Modifier
            .fillMaxSize()
            .padding(32.dp),
        horizontalAlignment = Alignment.CenterHorizontally,
        verticalArrangement = Arrangement.Center,
    ) {
        Text("Could not load thread", style = MaterialTheme.typography.titleMedium)
        Text(message, color = TextDim, modifier = Modifier.padding(top = 8.dp, bottom = 20.dp))
        OutlinedButton(onClick = onRetry, modifier = Modifier.heightIn(min = 48.dp)) {
            Text("Retry")
        }
    }
}
