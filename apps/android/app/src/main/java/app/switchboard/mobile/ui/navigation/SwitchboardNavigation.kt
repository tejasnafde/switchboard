package app.switchboard.mobile.ui.navigation

import app.switchboard.mobile.domain.thread.HubChatRef
import app.switchboard.mobile.domain.thread.ResultCopy
import app.switchboard.mobile.domain.reviews.PullRequestRefresh
import app.switchboard.mobile.domain.thread.DETAILS_SHEET_CAPABILITY
import app.switchboard.mobile.domain.composer.ComposerFiles
import app.switchboard.mobile.platform.outbox.AndroidContentUriSource
import app.switchboard.mobile.platform.outbox.RemoteComposerFileUploader
import android.content.Context
import android.util.Log
import androidx.activity.compose.BackHandler
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.consumeWindowInsets
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.statusBars
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.ui.platform.LocalContext
import app.switchboard.mobile.platform.log.PerfMarks
import app.switchboard.mobile.platform.log.SbLog
import app.switchboard.mobile.platform.analytics.AndroidAnalytics
import app.switchboard.mobile.platform.log.ShareLog
import app.switchboard.mobile.platform.share.ShareInbox
import app.switchboard.mobile.platform.share.SharedContent
import androidx.compose.ui.platform.LocalUriHandler
import app.switchboard.mobile.BuildConfig
import app.switchboard.mobile.ui.demo.DemoStrip
import app.switchboard.mobile.ui.demo.DemoUriHandler
import app.switchboard.mobile.ui.demo.LeaveDemoDialog
import app.switchboard.mobile.ui.demo.LocalPhoneDemo
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.SideEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.key
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import app.switchboard.mobile.data.local.OfflineSnapshot
import app.switchboard.mobile.data.remote.BrowseCoordinator
import app.switchboard.mobile.data.remote.BrowseSnapshotStore
import app.switchboard.mobile.data.remote.ClientUsageRemote
import app.switchboard.mobile.data.remote.ChatSettleStore
import app.switchboard.mobile.data.remote.ChatTitleStore
import app.switchboard.mobile.data.remote.ChatSnoozeStore
import app.switchboard.mobile.data.remote.ProjectLinksSync
import app.switchboard.mobile.data.remote.HtmlLiveImages
import app.switchboard.mobile.data.remote.ReplyImages
import app.switchboard.mobile.data.remote.ToolOutputs
import app.switchboard.mobile.data.remote.NewSessionClock
import app.switchboard.mobile.data.remote.NewSessionCoordinator
import app.switchboard.mobile.data.remote.NewSessionEnqueue
import app.switchboard.mobile.data.remote.NewSessionIdSource
import app.switchboard.mobile.data.remote.NewSessionState
import app.switchboard.mobile.data.remote.ReadyClientLease
import app.switchboard.mobile.data.remote.SwitchboardBrowseRemote
import app.switchboard.mobile.data.remote.SwitchboardNewSessionRemote
import app.switchboard.mobile.data.remote.SwitchboardNewSessionWorktreeCreationPort
import app.switchboard.mobile.data.remote.UnavailableNewSessionWorktreeCreationPort
import app.switchboard.mobile.data.remote.WorktreeCreationIdSource
import app.switchboard.mobile.data.thread.SwitchboardThreadSessionRemote
import app.switchboard.mobile.data.thread.CachedThreadStateMapper
import app.switchboard.mobile.data.thread.ThreadEnqueuePort
import app.switchboard.mobile.data.thread.ThreadComposerPersistence
import app.switchboard.mobile.data.thread.ThreadSessionClock
import app.switchboard.mobile.data.thread.ThreadSessionCoordinator
import app.switchboard.mobile.domain.connection.ConnectionRuntimeState
import app.switchboard.mobile.domain.composer.ComposerAttachment
import app.switchboard.mobile.domain.composer.ComposerDraft
import app.switchboard.mobile.domain.composer.ComposerDraftKey
import app.switchboard.mobile.domain.composer.OutboxUiAction
import app.switchboard.mobile.domain.outbox.QueuedTurn
import app.switchboard.mobile.domain.remote.ChatMessage
import app.switchboard.mobile.domain.remote.ChatMove
import app.switchboard.mobile.domain.remote.ChatSettle
import app.switchboard.mobile.domain.remote.ChatSnooze
import app.switchboard.mobile.domain.remote.Conversation
import app.switchboard.mobile.domain.remote.ForkConversationOutcome
import app.switchboard.mobile.domain.remote.ForkDirtySource
import app.switchboard.mobile.domain.remote.AnchorMachineStatus
import app.switchboard.mobile.domain.remote.Project
import app.switchboard.mobile.domain.remote.ProjectAnchor
import app.switchboard.mobile.domain.remote.ProjectAnchorStorage
import app.switchboard.mobile.domain.remote.ProjectAnchorStore
import app.switchboard.mobile.domain.remote.ProjectVisibilityFilter
import app.switchboard.mobile.domain.remote.RemoteOutcome
import app.switchboard.mobile.domain.remote.TriageIssue
import app.switchboard.mobile.domain.remote.RuntimeMode
import app.switchboard.mobile.platform.protocol.ProtocolHubEvent
import app.switchboard.mobile.platform.notification.PendingNotificationRoute
import app.switchboard.mobile.platform.deeplink.PendingAppDeepLink
import app.switchboard.mobile.platform.google.GoogleAccountPresentation
import app.switchboard.mobile.platform.google.GoogleCredentialImportResult
import app.switchboard.mobile.platform.google.GoogleSignOutResult
import app.switchboard.mobile.ui.browse.BrowseLoadState
import app.switchboard.mobile.ui.browse.BrowseConversationRecord
import app.switchboard.mobile.ui.browse.BrowseProjectRecord
import app.switchboard.mobile.ui.browse.BrowseRequest
import app.switchboard.mobile.ui.browse.BrowseRoute
import app.switchboard.mobile.ui.browse.BrowseScreen
import app.switchboard.mobile.ui.browse.BrowseState
import app.switchboard.mobile.ui.connections.ConnectionIntent
import app.switchboard.mobile.ui.connections.ConnectionItem
import app.switchboard.mobile.ui.connections.ConnectionsLoadState
import app.switchboard.mobile.domain.usage.UsageMachine
import app.switchboard.mobile.ui.connections.ConnectionsPresenter
import app.switchboard.mobile.ui.connections.ConnectionsScreen
import app.switchboard.mobile.ui.connections.RuntimeConnectionsMapper
import app.switchboard.mobile.ui.google.GoogleAccountScreen
import app.switchboard.mobile.ui.home.HomeMachineSnapshot
import app.switchboard.mobile.ui.home.HomeProjectRefreshCoordinator
import app.switchboard.mobile.ui.home.HomeProjectsFold
import app.switchboard.mobile.ui.home.HomePresenter
import app.switchboard.mobile.ui.home.HomeRecentRow
import app.switchboard.mobile.ui.home.HomeScreen
import app.switchboard.mobile.ui.home.HomeSnoozeItem
import app.switchboard.mobile.ui.home.HomeSnoozeSheet
import app.switchboard.mobile.ui.home.SharePickerScreen
import app.switchboard.mobile.ui.thread.ThreadSnoozeLine
import app.switchboard.mobile.ui.browse.BrowseCachedActivity
import app.switchboard.mobile.ui.reviews.ConnectionTab
import app.switchboard.mobile.data.remote.SwitchboardReviewsRemote
import app.switchboard.mobile.data.remote.WorkOnPrStarter
import app.switchboard.mobile.domain.reviews.WorkOnPr
import app.switchboard.mobile.ui.newsession.NewSessionScreen
import app.switchboard.mobile.ui.pairing.PairingForm
import app.switchboard.mobile.ui.pairing.PairingSaveIntent
import app.switchboard.mobile.ui.pairing.PairingSaveResult
import app.switchboard.mobile.ui.pairing.PairingScreen
import app.switchboard.mobile.domain.iap.IapTarget
import app.switchboard.mobile.domain.iap.IapTargetSelection
import app.switchboard.mobile.ui.search.MessageSearchRouteHost
import app.switchboard.mobile.ui.search.MessageSearchScreen
import app.switchboard.mobile.data.remote.MessageSearchState
import app.switchboard.mobile.data.remote.ChatDetailsCoordinator
import app.switchboard.mobile.data.remote.GitContextCoordinator
import app.switchboard.mobile.data.remote.ConversationForkWire
import app.switchboard.mobile.ui.thread.ThreadLoadState
import app.switchboard.mobile.ui.thread.LocalHtmlLive
import app.switchboard.mobile.ui.thread.LocalReplyImages
import app.switchboard.mobile.ui.thread.LocalToolOutputs
import app.switchboard.mobile.ui.thread.LocalPhoneLiveRun
import app.switchboard.mobile.ui.thread.ThreadScreen
import app.switchboard.mobile.ui.thread.ThreadMoveBanner
import app.switchboard.mobile.ui.thread.ThreadComposerPresentation
import app.switchboard.mobile.ui.thread.ThreadDetails
import app.switchboard.mobile.ui.thread.ThreadSessionScreen
import app.switchboard.mobile.ui.thread.GitContextPresenter
import app.switchboard.mobile.ui.settings.SettingsPresenter
import app.switchboard.mobile.ui.settings.SettingsScreen
import app.switchboard.mobile.ui.settings.UsageRouteHost
import kotlin.coroutines.resume
import kotlinx.coroutines.delay
import kotlinx.coroutines.suspendCancellableCoroutine
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.collect

private const val SHARE_NEW_CHAT_NOTICE = "What you shared goes in the message box when the chat opens."
private const val SHARE_NOT_SAVED_NOTICE = "The text could not be saved in that chat. Try again."
private val NoShare = MutableStateFlow<SharedContent?>(null)
private val NoPhoneDemo = MutableStateFlow<PhoneDemoNavigationRuntime?>(null)
private val EmptyRuntimeStatuses = MutableStateFlow<Map<String, ConnectionRuntimeState>>(emptyMap())
private val SteerFollowUp = kotlinx.coroutines.flow.MutableStateFlow(app.switchboard.mobile.domain.thread.TurnDelivery.Steer)
private val PhoneLiveRunOff = kotlinx.coroutines.flow.MutableStateFlow(false)
private val EmptyComposerDrafts = MutableStateFlow<Map<ComposerDraftKey, ComposerDraft>>(emptyMap())
private val EmptyComposerErrors = MutableStateFlow<Map<ComposerDraftKey, String>>(emptyMap())
private val EmptyComposerUploads = MutableStateFlow<Map<ComposerDraftKey, List<String>>>(emptyMap())
private val EmptyQueuedTurns = MutableStateFlow<List<QueuedTurn>>(emptyList())

@Composable
fun SwitchboardNavigation(
    connectionsState: ConnectionsLoadState,
    buildStamp: String,
    resolveEditForm: (String) -> PairingForm?,
    onConnectionIntent: (ConnectionIntent) -> Unit,
    onPairingIntent: suspend (PairingSaveIntent) -> PairingSaveResult,
    googleAccountPresentation: GoogleAccountPresentation = GoogleAccountPresentation.SignedOut,
    onGoogleImportCredentials: suspend (String) -> GoogleCredentialImportResult = {
        GoogleCredentialImportResult.PersistenceFailed
    },
    onGoogleSignOut: suspend () -> GoogleSignOutResult = {
        GoogleSignOutResult.AlreadySignedOut
    },
    offlineSnapshot: OfflineSnapshot? = null,
    runtime: RootNavigationRuntime? = null,
    pendingNotificationRoute: PendingNotificationRoute? = null,
    notificationRouteWake: Long = 0,
    onNotificationRouteAccepted: (PendingNotificationRoute) -> Unit = {},
    pendingAppDeepLink: PendingAppDeepLink? = null,
    onAppDeepLinkAccepted: (PendingAppDeepLink) -> Unit = {},
    phoneDemo: PhoneDemoController? = null,
    shareInbox: ShareInbox? = null,
) {
    // The demo swaps in its own machine, runtime and an empty snapshot; the
    // stored ones are left untouched and come back on Leave demo.
    val demo by remember(phoneDemo) { phoneDemo?.active ?: NoPhoneDemo }.collectAsState()
    val active = demo
    SwitchboardNavigationHost(
        connectionsState = active?.connections ?: connectionsState,
        buildStamp = buildStamp,
        resolveEditForm = resolveEditForm,
        onConnectionIntent = onConnectionIntent,
        onPairingIntent = onPairingIntent,
        googleAccountPresentation = googleAccountPresentation,
        onGoogleImportCredentials = onGoogleImportCredentials,
        onGoogleSignOut = onGoogleSignOut,
        offlineSnapshot = if (active != null) emptyOfflineSnapshot() else offlineSnapshot,
        runtime = active ?: runtime,
        pendingNotificationRoute = pendingNotificationRoute.takeIf { active == null },
        notificationRouteWake = notificationRouteWake,
        onNotificationRouteAccepted = onNotificationRouteAccepted,
        pendingAppDeepLink = pendingAppDeepLink,
        onAppDeepLinkAccepted = onAppDeepLinkAccepted,
        demo = active,
        phoneDemo = phoneDemo,
        shareInbox = shareInbox,
    )
}

@Composable
private fun SwitchboardNavigationHost(
    connectionsState: ConnectionsLoadState,
    buildStamp: String,
    resolveEditForm: (String) -> PairingForm?,
    onConnectionIntent: (ConnectionIntent) -> Unit,
    onPairingIntent: suspend (PairingSaveIntent) -> PairingSaveResult,
    googleAccountPresentation: GoogleAccountPresentation = GoogleAccountPresentation.SignedOut,
    onGoogleImportCredentials: suspend (String) -> GoogleCredentialImportResult = {
        GoogleCredentialImportResult.PersistenceFailed
    },
    onGoogleSignOut: suspend () -> GoogleSignOutResult = {
        GoogleSignOutResult.AlreadySignedOut
    },
    offlineSnapshot: OfflineSnapshot? = null,
    runtime: RootNavigationRuntime? = null,
    pendingNotificationRoute: PendingNotificationRoute? = null,
    notificationRouteWake: Long = 0,
    onNotificationRouteAccepted: (PendingNotificationRoute) -> Unit = {},
    pendingAppDeepLink: PendingAppDeepLink? = null,
    onAppDeepLinkAccepted: (PendingAppDeepLink) -> Unit = {},
    demo: PhoneDemoNavigationRuntime?,
    phoneDemo: PhoneDemoController?,
    shareInbox: ShareInbox?,
) {
    var navigationState by rememberSaveable { mutableStateOf(NavigationState.root()) }
    val reviewsRegistry = remember { ReviewsCoordinatorRegistry() }
    val snoozeStore = remember { ChatSnoozeStore() }
    val settleStore = remember { ChatSettleStore() }
    val titleStore = remember { ChatTitleStore() }
    val runtimeStatuses by (runtime?.statuses ?: EmptyRuntimeStatuses).collectAsState()
    val shareContext = LocalContext.current
    val visibleConnections = remember(connectionsState, runtimeStatuses) {
        RuntimeConnectionsMapper.overlay(connectionsState, runtimeStatuses)
    }
    var confirmLeaveDemo by rememberSaveable { mutableStateOf(false) }

    // A stack restored after the process died can still name the demo machine.
    LaunchedEffect(demo == null) {
        if (demo == null && navigationState.backStack.any { it.connectionIdOrNull() == PhoneDemoNavigationRuntime.CONNECTION_ID }) {
            navigationState = NavigationState.root()
        }
    }

    /** Try the demo opens straight into its one project. */
    fun openDemo() {
        val started = phoneDemo?.start() ?: return
        navigationState = NavigationState.root()
            .push(AppRoute.Browse(started.connectionId, started.connectionLabel))
            .push(
                AppRoute.Browse(
                    connectionId = started.connectionId,
                    connectionLabel = started.connectionLabel,
                    projectPath = started.fixture.projectPath,
                    projectName = started.fixture.projectName,
                ),
            )
    }

    fun leaveDemo() {
        confirmLeaveDemo = false
        phoneDemo?.leave()
        navigationState = NavigationState.root()
    }
    val onTryDemo: (() -> Unit)? = if (phoneDemo != null && demo == null) ::openDemo else null
    val onLeaveDemo: (() -> Unit)? = if (demo != null) { { confirmLeaveDemo = true } } else null

    LaunchedEffect(pendingAppDeepLink?.requestId) {
        val pending = pendingAppDeepLink ?: return@LaunchedEffect
        navigationState = AppDeepLinkNavigationResolver.resolve(pending)
        onAppDeepLinkAccepted(pending)
    }

    LaunchedEffect(
        pendingNotificationRoute?.tapId,
        notificationRouteWake,
        visibleConnections,
        runtimeStatuses,
    ) {
        val pending = pendingNotificationRoute ?: return@LaunchedEffect
        val accepted = NotificationNavigationResolver.resolve(
            pending = pending,
            connections = visibleConnections,
            exactLeaseReady = runtime?.lease(pending.route.connectionId) != null,
        ) ?: return@LaunchedEffect
        navigationState = NavigationState.root().push(accepted)
        onNotificationRouteAccepted(pending)
    }

    // What another app shared waits for a chat; the demo has none to offer.
    val pendingShare by remember(shareInbox) { shareInbox?.pending ?: NoShare }.collectAsState()
    val shared = pendingShare.takeIf { demo == null }
    var shownShareId by rememberSaveable { mutableStateOf<String?>(null) }
    var shareNotice by remember(shared?.id) { mutableStateOf<String?>(null) }
    LaunchedEffect(shared?.id, navigationState.current == AppRoute.Connections) {
        val picking = AppRoute.Share in navigationState.backStack
        if (shared != null && (shared.id != shownShareId || !picking)) {
            shownShareId = shared.id
            navigationState = NavigationState.root().push(AppRoute.Share)
        } else if (shared == null && picking) {
            navigationState = NavigationState.root()
        }
    }

    fun navigateBack() {
        if (navigationState.current == AppRoute.Share) shareInbox?.discard()
        navigationState = navigationState.pop()
    }

    /**
     * Opens [route]. While the share picker is in the stack, the chat first gets
     * the shared content in its composer; the user still presses Send.
     */
    fun openChat(route: AppRoute.Thread, replace: Boolean = false) {
        if (shareInbox == null || AppRoute.Share !in navigationState.backStack) {
            navigationState = if (replace) navigationState.replace(route) else navigationState.push(route)
            return
        }
        val lease = runtime?.lease(route.connectionId)
        val waiting = shareInbox.pending.value
        // A new share is still being copied: its picker is up, or comes up next.
        if (waiting?.loading == true) return
        // Files go to the computer when they are attached, so they wait for it. A chat just created is never held back.
        if (!replace && lease == null && waiting != null &&
            ComposerFiles.sort(shareInbox.sources(waiting), uploads = false).refused.isNotEmpty()
        ) {
            shareNotice = "${route.connectionLabel} is offline. Files can be added when it is connected."
            runtime?.retry(route.connectionId)
            return
        }
        val key = ComposerDraftKey(route.connectionId, route.threadId)
        // The share is given up only once its text is saved.
        if (waiting?.text != null && runtime?.appendComposerTextBlocking(key, waiting.text) != true) {
            shareNotice = SHARE_NOT_SAVED_NOTICE
            navigationState = NavigationState.root().push(AppRoute.Share)
            return
        }
        shareInbox.take()?.let { taken ->
            if (taken.items.isNotEmpty()) {
                runtime?.addComposerImages(key, shareInbox.sources(taken), lease?.let { composerUploader(it, shareContext) })
            }
        }
        navigationState = NavigationState.root().push(route)
    }

    BackHandler(enabled = navigationState.canGoBack, onBack = ::navigateBack)

    @Composable
    fun BrowseRouteFor(route: AppRoute.Browse) {
        BrowseRouteHost(
            route = route,
            snapshot = offlineSnapshot ?: emptyOfflineSnapshot(),
            runtime = runtime,
            status = runtimeStatuses[route.connectionId],
            connections = (visibleConnections as? ConnectionsLoadState.Ready)?.connections.orEmpty(),
            onProjectTap = { project ->
                navigationState = navigationState.push(
                    if (AppRoute.Share in navigationState.backStack) {
                        AppRoute.NewSession(
                            connectionId = route.connectionId,
                            connectionLabel = route.connectionLabel,
                            projectPath = project.path,
                            projectName = project.name,
                        )
                    } else {
                        AppRoute.Browse(
                            connectionId = route.connectionId,
                            connectionLabel = route.connectionLabel,
                            projectPath = project.path,
                            projectName = project.name,
                        )
                    },
                )
            },
            onSessionTap = { conversation ->
                openChat(
                    AppRoute.Thread(
                        connectionId = route.connectionId,
                        connectionLabel = route.connectionLabel,
                        threadId = conversation.id,
                        projectPath = conversation.projectPath,
                        worktreePath = conversation.worktreePath,
                        title = conversation.title,
                        provider = conversation.agentType,
                    ),
                )
            },
            onNewSession = { projectPath, projectName ->
                navigationState = navigationState.push(
                    AppRoute.NewSession(
                        connectionId = route.connectionId,
                        connectionLabel = route.connectionLabel,
                        projectPath = projectPath,
                        projectName = projectName,
                    ),
                )
            },
            onMessageSearch = {
                navigationState = navigationState.push(
                    AppRoute.MessageSearch(
                        connectionId = route.connectionId,
                        connectionLabel = route.connectionLabel,
                    ),
                )
            },
            onBack = ::navigateBack,
        )
    }

    CompositionLocalProvider(
        LocalPhoneDemo provides (demo != null),
        LocalUriHandler provides if (demo != null) DemoUriHandler else LocalUriHandler.current,
    ) {
    Column(modifier = Modifier.fillMaxSize()) {
    onLeaveDemo?.let { DemoStrip(onLeave = it) }
    Box(
        modifier = Modifier
            .weight(1f)
            .fillMaxWidth()
            .then(if (demo != null) Modifier.consumeWindowInsets(WindowInsets.statusBars) else Modifier)
            .edgeSwipeBack(
                enabled = navigationState.canGoBack,
                onBack = ::navigateBack,
            ),
    ) {
        when (val route = navigationState.current) {
            AppRoute.Connections, AppRoute.Share -> HomeRouteHost(
                connectionsState = visibleConnections,
                snoozeStore = snoozeStore,
                settleStore = settleStore,
                snapshot = offlineSnapshot ?: emptyOfflineSnapshot(),
                runtime = runtime,
                googleAccountPresentation = googleAccountPresentation,
                onGoogleAccount = {
                    navigationState = navigationState.push(AppRoute.GoogleAccount)
                },
                onSettings = {
                    navigationState = navigationState.push(AppRoute.Settings)
                },
                onAdd = { navigationState = navigationState.push(AppRoute.Pair()) },
                onTryDemo = onTryDemo,
                onManageMachines = {
                    navigationState = navigationState.push(AppRoute.ManageConnections)
                },
                onMachine = { connectionId ->
                    navigationState = navigationState.push(
                        AppRoute.Browse(
                            connectionId = connectionId,
                            connectionLabel = visibleConnections.labelFor(connectionId),
                        ),
                    )
                },
                onRecent = { recent ->
                    openChat(
                        AppRoute.Thread(
                            connectionId = recent.connectionId,
                            connectionLabel = recent.connectionLabel,
                            threadId = recent.threadId,
                            projectPath = recent.projectPath,
                            worktreePath = recent.worktreePath,
                            title = recent.title,
                            provider = recent.provider,
                        ),
                    )
                },
                onRetry = { onConnectionIntent(ConnectionIntent.Retry) },
                onRescan = { connectionId ->
                    navigationState = navigationState.push(AppRoute.Pair(connectionId, rescan = true))
                },
                onUseIap = {
                    navigationState = navigationState.push(AppRoute.Pair(startIap = true))
                },
                onRemoveMachine = { connectionId ->
                    runtime?.remove(connectionId) ?: onConnectionIntent(ConnectionIntent.Remove(connectionId))
                },
                shared = shared?.takeIf { route == AppRoute.Share },
                shareNotice = shareNotice,
                onCancelShare = ::navigateBack,
            )

            AppRoute.ManageConnections -> ConnectionsScreen(
                presentation = ConnectionsPresenter.present(
                    visibleConnections,
                    requireEncryption = !BuildConfig.DEBUG,
                ),
                buildStamp = buildStamp,
                onAdd = { navigationState = navigationState.push(AppRoute.Pair()) },
                onTryDemo = onTryDemo,
                onManualAdd = {
                    navigationState = navigationState.push(AppRoute.Pair(startManual = true))
                },
                onEdit = { connectionId ->
                    navigationState = navigationState.push(AppRoute.Pair(connectionId))
                },
                onRescan = { connectionId ->
                    navigationState = navigationState.push(AppRoute.Pair(connectionId, rescan = true))
                },
                onUseIap = {
                    navigationState = navigationState.push(AppRoute.Pair(startIap = true))
                },
                googleAccount = googleAccountPresentation,
                onGoogleAccount = {
                    navigationState = navigationState.push(AppRoute.GoogleAccount)
                },
                onBack = ::navigateBack,
                onConnectionIntent = { intent ->
                    when (intent) {
                        is ConnectionIntent.Open -> {
                            navigationState = navigationState.push(
                                AppRoute.Browse(
                                    connectionId = intent.connectionId,
                                    connectionLabel = visibleConnections.labelFor(intent.connectionId),
                                ),
                            )
                        }

                        is ConnectionIntent.Connect -> runtime?.connect(intent.connectionId)
                            ?: onConnectionIntent(intent)

                        is ConnectionIntent.Disconnect -> runtime?.disconnect(intent.connectionId)
                            ?: onConnectionIntent(intent)

                        is ConnectionIntent.Remove -> {
                            val store = projectAnchorStore(shareContext)
                            store.saveVisibility(
                                ProjectAnchorStore.forgetMachineVisibility(store.loadVisibility(), intent.connectionId),
                            )
                            runtime?.remove(intent.connectionId) ?: onConnectionIntent(intent)
                        }

                        ConnectionIntent.Retry -> onConnectionIntent(intent)
                    }
                },
            )

            AppRoute.Settings -> {
                var shareUsageCounts by remember { mutableStateOf(AndroidAnalytics.preferences?.enabled ?: true) }
                SettingsScreen(
                    presentation = SettingsPresenter.present(
                        account = googleAccountPresentation,
                        connections = visibleConnections,
                        buildStamp = buildStamp,
                    ),
                    onBack = ::navigateBack,
                    onGoogleAccount = {
                        navigationState = navigationState.push(AppRoute.GoogleAccount)
                    },
                    onManageMachines = {
                        navigationState = navigationState.push(AppRoute.ManageConnections)
                    },
                    onUsage = { navigationState = navigationState.push(AppRoute.Usage) },
                    followUpDefault = (runtime?.followUpDefault ?: SteerFollowUp).collectAsState().value,
                    onFollowUpDefault = { runtime?.setFollowUpDefault(it) },
                    phoneLiveRun = (runtime?.phoneLiveRun ?: PhoneLiveRunOff).collectAsState().value,
                    onPhoneLiveRun = { runtime?.setPhoneLiveRun(it) },
                    shareUsageCounts = shareUsageCounts,
                    onShareUsageCounts = { on ->
                        AndroidAnalytics.preferences?.enabled = on
                        shareUsageCounts = on
                    },
                    onLeaveDemo = onLeaveDemo,
                    onShareLog = { ShareLog.share(shareContext) },
                    triageTargets = remember(visibleConnections, runtimeStatuses, runtime) {
                        val ready = visibleConnections as? ConnectionsLoadState.Ready
                        TriageIssue.targets(
                            ready?.connections.orEmpty().map { it.id to it.label },
                        ) { id -> runtime?.lease(id)?.capabilities }
                    },
                    onTriage = { target ->
                        val lease = runtime?.lease(target.connectionId)
                        if (lease == null) {
                            "${target.connectionLabel} is not connected"
                        } else {
                            val response = suspendCancellableCoroutine { continuation ->
                                lease.client.prepareTriage { continuation.resume(it) }
                            }
                            when (val outcome = response.outcome) {
                                is RemoteOutcome.Failure -> outcome.message
                                is RemoteOutcome.Success -> {
                                    val launch = TriageIssue.launch(outcome.value)
                                    navigationState = navigationState.push(
                                        AppRoute.NewSession(
                                            connectionId = target.connectionId,
                                            connectionLabel = target.connectionLabel,
                                            projectPath = launch.projectPath,
                                            projectName = launch.title,
                                            triage = launch,
                                        ),
                                    )
                                    null
                                }
                            }
                        }
                    },
                )
            }

            is AppRoute.Pair -> PairingScreen(
                editConnectionId = route.editConnectionId,
                startManual = route.startManual,
                rescan = route.rescan,
                startIap = route.startIap,
                initialForm = route.editConnectionId?.let(resolveEditForm),
                onBack = ::navigateBack,
                onSave = onPairingIntent,
                onSaved = ::navigateBack,
                googleAccountReady = GoogleAccountNavigationPolicy.isReady(
                    googleAccountPresentation,
                ),
                onGoogleAccountRequired = {
                    navigationState = navigationState.push(AppRoute.GoogleAccount)
                },
                discoverIapTargets = {
                    val ready = visibleConnections as? ConnectionsLoadState.Ready
                    val ids = ready?.connections.orEmpty().map { it.id }
                    val saved = ready?.connections.orEmpty().mapNotNull { connection ->
                        val form = resolveEditForm(connection.id)
                        if (form?.kind != app.switchboard.mobile.ui.pairing.PairingConnectionKind.IAP) {
                            null
                        } else {
                            val port = form.port.toIntOrNull() ?: return@mapNotNull null
                            IapTarget(form.project, form.zone, form.instance, port)
                        }
                    }
                    runtime?.discoverIapTargets(ids, saved)
                        ?: IapTargetSelection(emptyList(), 0, 0)
                },
            )

            AppRoute.Usage -> UsageRouteHost(
                machines = (visibleConnections as? ConnectionsLoadState.Ready)?.connections.orEmpty()
                    .filter { runtime?.lease(it.id) != null }
                    .map { UsageMachine(it.id, it.label) },
                remoteFor = { id -> runtime?.lease(id)?.let { ClientUsageRemote(it.client) } },
                onBack = ::navigateBack,
            )

            AppRoute.GoogleAccount -> GoogleAccountRouteHost(
                accountPresentation = googleAccountPresentation,
                onImportCredentials = onGoogleImportCredentials,
                onSignOut = onGoogleSignOut,
                onBack = ::navigateBack,
            )

            is AppRoute.MessageSearch -> {
                var searchQuery by rememberSaveable(route.connectionId) { mutableStateOf("") }
                val lease = runtime?.lease(route.connectionId)
                if (lease == null) {
                    MessageSearchScreen(
                        connectionLabel = route.connectionLabel,
                        state = MessageSearchState(
                            query = searchQuery,
                            error = RootNavigationPolicy.fallback(
                                runtimeStatuses[route.connectionId],
                            ).message(),
                        ),
                        onQueryChange = { searchQuery = it },
                        onRetry = { runtime?.retry(route.connectionId) },
                        onBack = ::navigateBack,
                        onOpenResult = {},
                    )
                } else {
                    MessageSearchRouteHost(
                        connectionLabel = route.connectionLabel,
                        lease = lease,
                        query = searchQuery,
                        onQueryChange = { searchQuery = it },
                        onBack = ::navigateBack,
                        onOpenResult = { result ->
                            openChat(
                                AppRoute.Thread(
                                    connectionId = route.connectionId,
                                    connectionLabel = route.connectionLabel,
                                    threadId = result.conversationId,
                                    projectPath = result.projectPath,
                                    worktreePath = result.worktreePath,
                                    title = result.conversationTitle,
                                    provider = result.agentType,
                                ),
                            )
                        },
                    )
                }
            }

            is AppRoute.Browse -> if (route.projectPath == null) {
                ProjectsTabHost(
                    connectionId = route.connectionId,
                    runtime = runtime,
                    status = runtimeStatuses[route.connectionId],
                    snapshot = offlineSnapshot ?: emptyOfflineSnapshot(),
                    registry = reviewsRegistry,
                    onTab = { tab ->
                        if (tab == ConnectionTab.Reviews) {
                            navigationState = navigationState.replace(
                                AppRoute.Reviews(route.connectionId, route.connectionLabel),
                            )
                        }
                    },
                ) {
                    BrowseRouteFor(route)
                }
            } else {
                BrowseRouteFor(route)
            }

            is AppRoute.Reviews -> ReviewsRouteHost(
                route = route,
                runtime = runtime,
                status = runtimeStatuses[route.connectionId],
                snapshot = offlineSnapshot ?: emptyOfflineSnapshot(),
                registry = reviewsRegistry,
                onTab = { tab ->
                    if (tab == ConnectionTab.Projects) {
                        navigationState = navigationState.replace(
                            AppRoute.Browse(route.connectionId, route.connectionLabel),
                        )
                    }
                },
                onOpen = { pr ->
                    navigationState = navigationState.push(
                        AppRoute.PullRequest(
                            connectionId = route.connectionId,
                            connectionLabel = route.connectionLabel,
                            host = pr.ref.host,
                            owner = pr.ref.owner,
                            name = pr.ref.name,
                            number = pr.ref.number,
                        ),
                    )
                },
                onBack = ::navigateBack,
            )

            is AppRoute.PullRequest -> PullRequestRouteHost(
                route = route,
                runtime = runtime,
                status = runtimeStatuses[route.connectionId],
                onBack = ::navigateBack,
                onOpenChat = { chat, pill ->
                    if (pill != null) {
                        runtime?.reviewPills?.set(ComposerDraftKey(route.connectionId, chat.id), pill)
                    }
                    openChat(
                        AppRoute.Thread(
                            connectionId = route.connectionId,
                            connectionLabel = route.connectionLabel,
                            threadId = chat.id,
                            projectPath = chat.projectPath,
                            title = chat.title,
                            provider = chat.agentType,
                        ),
                    )
                },
                onStartChat = { detail, plan ->
                    navigationState = navigationState.push(
                        AppRoute.NewSession(
                            connectionId = route.connectionId,
                            connectionLabel = route.connectionLabel,
                            projectPath = plan.projectPath,
                            projectName = plan.projectName,
                            workOnPr = WorkOnPr.intent(detail, plan),
                        ),
                    )
                },
            )

            is AppRoute.NewSession -> NewSessionRouteHost(
                route = route,
                runtime = runtime,
                status = runtimeStatuses[route.connectionId],
                onStarted = { started ->
                    val workOnPr = route.workOnPr
                    val lease = runtime?.lease(route.connectionId)
                    if (workOnPr != null && runtime != null && lease != null) {
                        WorkOnPrStarter(
                            connectionId = route.connectionId,
                            remote = SwitchboardReviewsRemote(lease.client),
                            pills = runtime.reviewPills,
                            saveDraft = runtime::saveComposerDraft,
                            log = { Log.w("WorkOnPr", it) },
                        ).onStarted(started, workOnPr)
                    }
                    openChat(
                        AppRoute.Thread(
                            connectionId = route.connectionId,
                            connectionLabel = route.connectionLabel,
                            threadId = started.threadId,
                            projectPath = started.projectPath,
                            worktreePath = started.worktreePath.takeIf { workOnPr != null },
                            title = started.title,
                        ),
                        replace = true,
                    )
                },
                onBack = ::navigateBack,
                notice = SHARE_NEW_CHAT_NOTICE.takeIf { AppRoute.Share in navigationState.backStack },
            )

            is AppRoute.Thread -> ThreadRouteHost(
                route = route,
                runtime = runtime,
                snoozeStore = snoozeStore,
                titleStore = titleStore,
                status = runtimeStatuses[route.connectionId],
                offlineSnapshot = offlineSnapshot,
                reviewsRegistry = reviewsRegistry,
                connections = (visibleConnections as? ConnectionsLoadState.Ready)?.connections.orEmpty(),
                onOpenThread = { next -> navigationState = navigationState.push(next) },
                onBack = ::navigateBack,
                onForked = { fork ->
                    navigationState = navigationState.push(
                        AppRoute.Thread(
                            connectionId = route.connectionId,
                            connectionLabel = route.connectionLabel,
                            threadId = fork.id,
                            projectPath = fork.projectPath,
                            worktreePath = fork.worktreePath,
                            title = fork.title,
                            provider = fork.agentType,
                        ),
                    )
                },
                onOpenHubChat = { chat ->
                    navigationState = navigationState.push(
                        AppRoute.Thread(
                            connectionId = route.connectionId,
                            connectionLabel = route.connectionLabel,
                            threadId = chat.id,
                            projectPath = chat.projectPath,
                            worktreePath = chat.worktreePath,
                            title = chat.title,
                            // Empty for a chat a tool result names: its history says which agent.
                            provider = chat.agentType.ifEmpty { null },
                        ),
                    )
                },
            )
        }
    }
    }
    if (confirmLeaveDemo && demo != null) {
        LeaveDemoDialog(onLeave = ::leaveDemo, onStay = { confirmLeaveDemo = false })
    }
    }
}

private fun AppRoute.connectionIdOrNull(): String? = when (this) {
    is AppRoute.Browse -> connectionId
    is AppRoute.Thread -> connectionId
    is AppRoute.NewSession -> connectionId
    is AppRoute.Reviews -> connectionId
    is AppRoute.PullRequest -> connectionId
    is AppRoute.MessageSearch -> connectionId
    AppRoute.Connections,
    AppRoute.Share,
    AppRoute.ManageConnections,
    AppRoute.Settings,
    AppRoute.GoogleAccount,
    AppRoute.Usage,
    is AppRoute.Pair,
    -> null
}

@Composable
private fun HomeRouteHost(
    connectionsState: ConnectionsLoadState,
    snoozeStore: ChatSnoozeStore,
    settleStore: ChatSettleStore,
    snapshot: OfflineSnapshot,
    runtime: RootNavigationRuntime?,
    googleAccountPresentation: GoogleAccountPresentation,
    onGoogleAccount: () -> Unit,
    onSettings: () -> Unit,
    onAdd: () -> Unit,
    onTryDemo: (() -> Unit)?,
    onManageMachines: () -> Unit,
    onMachine: (String) -> Unit,
    onRecent: (HomeRecentRow) -> Unit,
    onRetry: () -> Unit,
    onRescan: (String) -> Unit,
    onUseIap: () -> Unit,
    onRemoveMachine: (String) -> Unit,
    /** Set while the user picks a chat for what another app shared; the picker then replaces Home. */
    shared: SharedContent?,
    shareNotice: String?,
    onCancelShare: () -> Unit,
) {
    var recentLimit by rememberSaveable { mutableStateOf(HOME_RECENT_PAGE_SIZE) }
    val heldSnoozes by snoozeStore.state.collectAsState()
    val heldSettles by settleStore.state.collectAsState()
    var settleUndo by remember { mutableStateOf<ChatSettle.Undo?>(null) }
    LaunchedEffect(settleUndo) {
        if (settleUndo != null) {
            delay(ChatSettle.UNDO_MS)
            settleUndo = null
        }
    }
    val connectionItems = (connectionsState as? ConnectionsLoadState.Ready)
        ?.connections
        .orEmpty()
    val snapshotStore = remember(runtime, snapshot) {
        runtime?.browseSnapshotStore(snapshot)
    }
    val projectLinksSync = remember { ProjectLinksSync() }
    val machineSnapshots = connectionItems.map { connection ->
        val lease = runtime?.lease(connection.id)
        key(connection.id, lease?.scope) {
            val liveActivity = if (runtime != null && lease != null) {
                val activity by remember(runtime, lease.scope) {
                    runtime.browseActivity(lease.scope)
                }.collectAsState()
                activity
            } else {
                emptyMap()
            }
            if (runtime != null && lease != null) {
                // Asked on every Home visit: live events miss a turn that ended
                // while this app was disconnected or not yet connected.
                LaunchedEffect(runtime, lease.scope) { runtime.refreshLiveStatuses(lease) }
            }
            val cachedActivity = remember(snapshot, connection.id) {
                BrowseCachedActivity.from(snapshot, connection.id)
            }
            val projects = if (lease != null && snapshotStore != null) {
                val refreshCoordinator = remember(
                    connection.id,
                    connection.label,
                    lease.scope,
                    snapshotStore,
                ) {
                    HomeProjectRefreshCoordinator(
                        connectionId = connection.id,
                        connectionLabel = connection.label,
                        offlineSnapshot = snapshot,
                        remote = SwitchboardBrowseRemote(lease.client),
                        expectedGeneration = lease.scope.generation,
                        snapshotStore = snapshotStore,
                        onConversationSettled = lease.client::onConversationSettled,
                        onConversationTitled = lease.client::onConversationTitled,
                    )
                }
                DisposableEffect(refreshCoordinator) {
                    refreshCoordinator.start()
                    onDispose(refreshCoordinator::close)
                }
                val refreshed by refreshCoordinator.state.collectAsState()
                refreshed.projects.homeProjects()
            } else {
                remember(snapshotStore, connection.id) {
                    snapshotStore?.load(connection.id)?.projects.orEmpty()
                }
            }
            val settleCapable = lease != null && ChatSettle.CAPABILITY in lease.capabilities
            if (lease != null) {
                // Patch the row at once; a merged PR's settle offers Undo while Home is shown.
                DisposableEffect(settleStore, lease.scope) {
                    val subscription = lease.client.onConversationSettledEvent { event ->
                        settleStore.applyEvent(connection.id, event)
                        if (settleCapable) {
                            ChatSettle.undoOf(connection.id, event, System.currentTimeMillis())?.let { settleUndo = it }
                        }
                    }
                    onDispose(subscription::cancel)
                }
            }
            val heldHere = heldSettles[connection.id].orEmpty()
            LaunchedEffect(settleStore, projects, heldHere) {
                val sessions = projects.flatMap(Project::sessions)
                settleStore.reconcile(connection.id, sessions)
                // An entry the list never agreed with yields to it once held longer than a read.
                if (heldHere.isNotEmpty()) {
                    delay(ChatSettleStore.HOLD_MS)
                    settleStore.reconcile(connection.id, sessions)
                }
            }
            val snoozeCapable = lease != null && ChatSnooze.CAPABILITY in lease.capabilities
            if (lease != null && snoozeCapable) {
                DisposableEffect(snoozeStore, lease.scope) {
                    val subscription = lease.client.onConversationSnoozed { snoozeStore.applyEvent(connection.id, it) }
                    onDispose(subscription::cancel)
                }
                LaunchedEffect(snoozeStore, projects) {
                    snoozeStore.seed(connection.id, projects.flatMap(Project::sessions))
                }
                if (ChatSnooze.PRESETS_CAPABILITY in lease.capabilities) {
                    DisposableEffect(snoozeStore, lease.scope) {
                        val subscription = lease.client.onSnoozePresetsChanged { snoozeStore.putPresets(connection.id, it) }
                        snoozeStore.loadPresets(lease.client)
                        onDispose(subscription::cancel)
                    }
                }
            }
            val presetsCapable = lease != null && ChatSnooze.PRESETS_CAPABILITY in lease.capabilities
            if (lease != null && !presetsCapable) {
                LaunchedEffect(snoozeStore, lease.scope) { snoozeStore.forgetPresets(connection.id) }
            }
            val threadStates = projects
                .asSequence()
                .flatMap { it.sessions.asSequence() }
                .mapNotNull { session ->
                    runtime?.cachedThread(connection.id, session.id)?.let { session.id to it }
                }
                .toMap()
            val projectAnchorCapable = lease != null && ProjectAnchor.CAPABILITY in lease.capabilities
            if (lease != null && projectAnchorCapable) {
                LaunchedEffect(projectLinksSync, connection.id, lease.scope) {
                    projectLinksSync.refresh(connection.id, lease.client)
                }
            }
            HomeMachineSnapshot(
                connectionId = connection.id,
                connectionLabel = connection.label,
                projects = projects,
                threadStates = threadStates,
                activity = cachedActivity + liveActivity,
                snooze = snoozeCapable,
                snoozes = if (snoozeCapable) heldSnoozes[connection.id].orEmpty() else emptyMap(),
                settle = settleCapable,
                settled = heldHere.mapValues { it.value.settledAt },
                projectAnchor = projectAnchorCapable,
                alwaysOn = connection.alwaysOn,
                anchorStatus = connection.status.anchorStatus(),
                installId = connection.installId,
            )
        }
    }
    val homeContext = LocalContext.current
    val anchorStore = remember(homeContext) { projectAnchorStore(homeContext) }
    val homePrefs = remember(homeContext) { homeContext.getSharedPreferences(PROJECT_ANCHOR_PREFS, Context.MODE_PRIVATE) }
    var projectsExpanded by remember(homePrefs) {
        mutableStateOf(HomeProjectsFold.expanded(homePrefs.getBoolean(HomeProjectsFold.COLLAPSED_KEY, false)))
    }
    val linksByConnection by projectLinksSync.linksByConnection.collectAsState()
    val projectLinks = remember(linksByConnection) { linksByConnection.values.flatten() }
    var projectVisibility by remember(anchorStore) { mutableStateOf(anchorStore.loadVisibility()) }
    fun updateVisibility(next: ProjectVisibilityFilter) {
        projectVisibility = next
        anchorStore.saveVisibility(next)
    }
    val anchoredProjects = remember(machineSnapshots, projectLinks, projectVisibility) {
        HomePresenter.anchoredProjects(machineSnapshots, projectLinks, projectVisibility)
    }
    val recents = remember(machineSnapshots, recentLimit) {
        HomePresenter.recents(machineSnapshots, recentLimit)
    }
    var snoozeSheet by remember { mutableStateOf<HomeSnoozeSheet?>(null) }
    var snoozeNotice by remember { mutableStateOf<String?>(null) }
    LaunchedEffect(snoozeNotice) {
        if (snoozeNotice != null) {
            delay(SNOOZE_NOTICE_MS)
            snoozeNotice = null
        }
    }
    fun openSnooze(row: HomeRecentRow) {
        val lease = runtime?.lease(row.connectionId) ?: return
        val opened = HomeSnoozeSheet(
            row = row,
            shownAt = System.currentTimeMillis(),
            presets = snoozeStore.presetsOf(row.connectionId),
        )
        snoozeSheet = opened
        if (!row.canSnooze) return
        lease.client.pullRequestLinks(row.threadId) { response ->
            when (val outcome = response.outcome) {
                is RemoteOutcome.Failure -> SbLog.w("home:snooze", "could not read the PR links of ${row.threadId}: ${outcome.message}")
                is RemoteOutcome.Success -> snoozeSheet?.takeIf { it.isOpeningOf(opened) }?.let {
                    snoozeSheet = it.copy(pr = ChatSnooze.snoozePrOf(outcome.value))
                }
            }
        }
    }

    fun pickSnooze(item: HomeSnoozeItem) {
        val sheet = snoozeSheet ?: return
        val lease = runtime?.lease(sheet.row.connectionId)
        if (lease == null) {
            snoozeSheet = sheet.copy(notice = SNOOZE_NOT_CONNECTED)
            return
        }
        val now = System.currentTimeMillis()
        val request = HomePresenter.snoozeRequest(item.choice, now)
        if (request == null) {
            snoozeSheet = sheet.copy(notice = ChatSnooze.snoozeRefusalText("past"))
            return
        }
        snoozeSheet = sheet.copy(busy = true, notice = null)
        snoozeStore.snooze(lease.client, sheet.row.threadId, request.until, request.pr, request.preset, now) { refused ->
            val open = snoozeSheet?.takeIf { it.isOpeningOf(sheet) }
            when {
                open != null -> snoozeSheet = if (refused == null) null else open.copy(busy = false, notice = refused)
                // The sheet closed while the request ran: the refusal shows on Home instead.
                refused != null -> snoozeNotice = refused
            }
        }
    }

    fun settle(row: HomeRecentRow) {
        snoozeSheet = null
        val lease = runtime?.lease(row.connectionId)
        if (lease == null) {
            snoozeNotice = SNOOZE_NOT_CONNECTED
            return
        }
        val offered = ChatSettle.Undo(row.connectionId, row.threadId, System.currentTimeMillis(), ChatSettle.noticeText(row.title))
        settleUndo = offered
        settleStore.settle(lease.client, row.threadId, offered.settledAt) { refused ->
            if (refused != null) {
                if (settleUndo === offered) settleUndo = null
                snoozeNotice = refused
            }
        }
    }

    fun undoSettle() {
        val undo = settleUndo ?: return
        settleUndo = null
        val lease = runtime?.lease(undo.connectionId)
        if (lease == null) {
            snoozeNotice = SNOOZE_NOT_CONNECTED
            return
        }
        settleStore.undo(lease.client, undo, snoozeStore, System.currentTimeMillis()) { refused ->
            if (refused != null) snoozeNotice = refused
        }
    }

    fun wake(row: HomeRecentRow) {
        val lease = runtime?.lease(row.connectionId)
        if (lease == null) {
            snoozeNotice = SNOOZE_NOT_CONNECTED
            return
        }
        snoozeStore.wake(lease.client, row.threadId) { refused -> if (refused != null) snoozeNotice = refused }
    }
    if (connectionItems.isNotEmpty()) SideEffect { PerfMarks.cold("home_painted") }
    if (shared != null) {
        var query by rememberSaveable(shared.id) { mutableStateOf("") }
        SharePickerScreen(
            shared = shared,
            recents = if (query.isBlank()) recents else HomePresenter.searchRecents(machineSnapshots, query),
            machines = ConnectionsPresenter.present(connectionsState, requireEncryption = !BuildConfig.DEBUG),
            query = query,
            onQuery = { query = it },
            notice = shareNotice,
            onNewChat = { onMachine(it.id) },
            onRecent = onRecent,
            onShowMore = { recentLimit = (recentLimit + HOME_RECENT_PAGE_SIZE).coerceAtMost(recents.total) },
            onAddMachine = onAdd,
            onRetryMachines = onRetry,
            onCancel = onCancelShare,
        )
        return
    }
    HomeScreen(
        recents = recents,
        machines = ConnectionsPresenter.present(connectionsState, requireEncryption = !BuildConfig.DEBUG),
        googleAccount = googleAccountPresentation,
        onRecent = onRecent,
        onMachine = onMachine,
        onShowMore = {
            recentLimit = (recentLimit + HOME_RECENT_PAGE_SIZE).coerceAtMost(recents.total)
        },
        onManageMachines = onManageMachines,
        onAddMachine = onAdd,
        onTryDemo = onTryDemo,
        onGoogleAccount = onGoogleAccount,
        onSettings = onSettings,
        onRetryMachines = onRetry,
        onRescan = onRescan,
        onUseIap = onUseIap,
        onRemoveMachine = { connectionId ->
            projectLinksSync.forgetMachine(connectionId)
            updateVisibility(ProjectAnchorStore.forgetMachineVisibility(projectVisibility, connectionId))
            onRemoveMachine(connectionId)
        },
        snoozeSheet = snoozeSheet,
        onSnooze = if (machineSnapshots.any { it.snooze || it.settle }) ::openSnooze else null,
        onPickSnooze = ::pickSnooze,
        onCloseSnooze = { snoozeSheet = null },
        onWake = ::wake,
        snoozeNotice = snoozeNotice,
        onSettle = ::settle,
        settleNotice = settleUndo?.text,
        onUndoSettle = ::undoSettle,
        anchoredProjects = anchoredProjects,
        onLinkSuggestion = { suggestion ->
            projectLinksSync.linkSuggestion(suggestion) { id -> runtime?.lease(id)?.client }
        },
        onDismissSuggestion = { suggestion ->
            projectLinksSync.dismissSuggestion(suggestion) { id -> runtime?.lease(id)?.client }
        },
        onKeepSeparate = { member ->
            projectLinksSync.keepSeparate(member) { id -> runtime?.lease(id)?.client }
        },
        onUnlinkMember = { member ->
            projectLinksSync.unlinkMember(member) { id -> runtime?.lease(id)?.client }
        },
        onRestoreGrouping = { member ->
            projectLinksSync.restoreGrouping(member) { id -> runtime?.lease(id)?.client }
        },
        hiddenMachineIds = projectVisibility.hiddenMachineIds,
        onHideProject = { anchorKey ->
            updateVisibility(projectVisibility.copy(hiddenAnchorKeys = projectVisibility.hiddenAnchorKeys + anchorKey))
        },
        onShowProject = { anchorKey ->
            updateVisibility(projectVisibility.copy(hiddenAnchorKeys = projectVisibility.hiddenAnchorKeys - anchorKey))
        },
        onHideMachine = { machineId ->
            updateVisibility(projectVisibility.copy(hiddenMachineIds = projectVisibility.hiddenMachineIds + machineId))
        },
        onShowMachine = { machineId ->
            updateVisibility(projectVisibility.copy(hiddenMachineIds = projectVisibility.hiddenMachineIds - machineId))
        },
        onShowAllHidden = {
            updateVisibility(ProjectVisibilityFilter())
        },
        projectsExpanded = projectsExpanded,
        onToggleProjects = {
            projectsExpanded = !projectsExpanded
            homePrefs.edit().putBoolean(HomeProjectsFold.COLLAPSED_KEY, !projectsExpanded).apply()
        },
    )
}

/** Uploads the composer's files to the machine of [lease]; null when its backend cannot take them. */
private fun composerUploader(lease: ReadyClientLease, context: Context): RemoteComposerFileUploader? =
    if (ComposerFiles.UPLOAD_CAPABILITY in lease.capabilities) {
        RemoteComposerFileUploader(lease.client, AndroidContentUriSource(context.contentResolver))
    } else {
        null
    }

private const val PROJECT_ANCHOR_PREFS = "sb_project_anchor"

private fun projectAnchorStore(context: Context): ProjectAnchorStore {
    val prefs = context.getSharedPreferences(PROJECT_ANCHOR_PREFS, Context.MODE_PRIVATE)
    return ProjectAnchorStore(
        storage = object : ProjectAnchorStorage {
            override fun getString(key: String): String? = prefs.getString(key, null)

            override fun putString(key: String, value: String) {
                prefs.edit().putString(key, value).apply()
            }
        },
        ignoredMachineIds = setOf(PhoneDemoNavigationRuntime.CONNECTION_ID),
    )
}

private const val SNOOZE_NOTICE_MS = 5_000L
private const val SNOOZE_NOT_CONNECTED = "The machine is not connected"

/** The same opening of the sheet: a reply to an earlier opening of the same row does not apply. */
private fun HomeSnoozeSheet.isOpeningOf(other: HomeSnoozeSheet) =
    row.connectionId == other.row.connectionId && row.threadId == other.row.threadId && shownAt == other.shownAt

/**
 * The chats of [connectionId] that Home hides for a chat move, for its project
 * page. [here] is that machine's live project list; every other machine reads
 * the project list Home last saved for it.
 */
private fun browseMovedAwayIds(
    connections: List<ConnectionItem>,
    store: BrowseSnapshotStore?,
    connectionId: String,
    here: List<Project>?,
): Set<String> {
    if (connections.none { it.installId != null }) return emptySet()
    val machines = connections.map { connection ->
        HomeMachineSnapshot(
            connectionId = connection.id,
            connectionLabel = connection.label,
            projects = here?.takeIf { connection.id == connectionId }
                ?: store?.load(connection.id)?.projects.orEmpty(),
            anchorStatus = connection.status.anchorStatus(),
            installId = connection.installId,
        )
    }
    return HomePresenter.movedAwayIds(machines, connectionId)
}

private fun app.switchboard.mobile.ui.connections.ConnectionStatus.anchorStatus(): AnchorMachineStatus = when (this) {
    app.switchboard.mobile.ui.connections.ConnectionStatus.LIVE -> AnchorMachineStatus.CONNECTED
    app.switchboard.mobile.ui.connections.ConnectionStatus.CONNECTING -> AnchorMachineStatus.CONNECTING
    app.switchboard.mobile.ui.connections.ConnectionStatus.OFFLINE -> AnchorMachineStatus.OFFLINE
    app.switchboard.mobile.ui.connections.ConnectionStatus.ERROR -> AnchorMachineStatus.ERROR
}

private fun BrowseLoadState<BrowseProjectRecord>.homeProjects(): List<Project> = when (this) {
    is BrowseLoadState.Loading -> cached.map(BrowseProjectRecord::project)
    is BrowseLoadState.Ready -> items.map(BrowseProjectRecord::project)
    is BrowseLoadState.Failed -> cached.map(BrowseProjectRecord::project)
}

@Composable
private fun GoogleAccountRouteHost(
    accountPresentation: GoogleAccountPresentation,
    onImportCredentials: suspend (String) -> GoogleCredentialImportResult,
    onSignOut: suspend () -> GoogleSignOutResult,
    onBack: () -> Unit,
) {
    var showQrUnavailableNotice by rememberSaveable { mutableStateOf(false) }
    GoogleAccountScreen(
        accountPresentation = accountPresentation,
        onBack = onBack,
        onScanQr = { showQrUnavailableNotice = true },
        onImportCredentials = onImportCredentials,
        onSignOut = onSignOut,
        informationalNotice = if (showQrUnavailableNotice) {
            GoogleAccountNavigationPolicy.QrUnavailableNotice
        } else {
            null
        },
    )
}

@Composable
private fun BrowseRouteHost(
    route: AppRoute.Browse,
    snapshot: OfflineSnapshot,
    runtime: RootNavigationRuntime?,
    status: ConnectionRuntimeState?,
    connections: List<ConnectionItem>,
    onProjectTap: (Project) -> Unit,
    onSessionTap: (Conversation) -> Unit,
    onNewSession: (String, String) -> Unit,
    onMessageSearch: () -> Unit,
    onBack: () -> Unit,
) {
    val lease = remember(runtime, route.connectionId, status) {
        runtime?.lease(route.connectionId)
    }
    val snapshotStore = remember(runtime, snapshot) {
        runtime?.browseSnapshotStore(snapshot)
    }
    val browseRoute = route.projectPath?.let { path ->
        BrowseRoute.Conversations(path, requireNotNull(route.projectName))
    } ?: BrowseRoute.Projects

    if (lease == null || runtime == null) {
        val fallback = RootNavigationPolicy.fallback(status)
        BrowseScreen(
            state = BrowseState(
                connectionId = route.connectionId,
                connectionLabel = route.connectionLabel,
                offlineSnapshot = snapshot,
                projects = fallback.toBrowseLoadState<BrowseProjectRecord>(),
                conversationsByProject = route.projectPath?.let { path ->
                    mapOf(path to fallback.toBrowseLoadState<BrowseConversationRecord>())
                }.orEmpty(),
            ),
            route = browseRoute,
            movedAwayIds = remember(connections, snapshotStore, route.connectionId) {
                browseMovedAwayIds(connections, snapshotStore, route.connectionId, here = null)
            },
            onProjectTap = onProjectTap,
            onSessionTap = onSessionTap,
            onRetry = { runtime?.retry(route.connectionId) },
            onNewSession = onNewSession,
            onMessageSearch = onMessageSearch,
            onBack = onBack,
        )
        return
    }

    ConnectedBrowseRoute(
        route = route,
        browseRoute = browseRoute,
        snapshot = snapshot,
        runtime = runtime,
        lease = lease,
        connections = connections,
        onProjectTap = onProjectTap,
        onSessionTap = onSessionTap,
        onNewSession = onNewSession,
        onMessageSearch = onMessageSearch,
        onBack = onBack,
    )
}

@Composable
private fun ConnectedBrowseRoute(
    route: AppRoute.Browse,
    browseRoute: BrowseRoute,
    snapshot: OfflineSnapshot,
    runtime: RootNavigationRuntime,
    lease: ReadyClientLease,
    connections: List<ConnectionItem>,
    onProjectTap: (Project) -> Unit,
    onSessionTap: (Conversation) -> Unit,
    onNewSession: (String, String) -> Unit,
    onMessageSearch: () -> Unit,
    onBack: () -> Unit,
) {
    val initialCollapsed = remember(route.connectionId, snapshot) {
        runtime.collapsedWorkspaceIds(route.connectionId, snapshot)
    }
    val snapshotStore = remember(runtime, snapshot) {
        runtime.browseSnapshotStore(snapshot)
    }
    val coordinator = remember(route.connectionId, route.connectionLabel, lease.scope) {
        BrowseCoordinator(
            connectionId = route.connectionId,
            connectionLabel = route.connectionLabel,
            offlineSnapshot = snapshot,
            remote = SwitchboardBrowseRemote(lease.client),
            expectedGeneration = lease.scope.generation,
            initialCollapsedWorkspaceIds = initialCollapsed,
            collapsePreferenceStore = { connectionId, workspaceIds ->
                runtime.saveCollapsedWorkspaceIds(connectionId, workspaceIds)
            },
            snapshotStore = snapshotStore,
            supportsPendingRequests = "pending_requests_v1" in lease.capabilities,
            onPendingRequests = { threadId, pending -> runtime.seedPendingRequests(lease.scope, threadId, pending) },
        )
    }
    val state by coordinator.state.collectAsState()
    val threadActivity by remember(runtime, lease.scope) {
        runtime.browseActivity(lease.scope)
    }.collectAsState()

    LaunchedEffect(coordinator) {
        coordinator.refreshProjects()
    }
    LaunchedEffect(coordinator, snapshot) {
        coordinator.updateOfflineSnapshot(snapshot)
    }
    LaunchedEffect(coordinator, threadActivity) {
        coordinator.updateThreadActivity(threadActivity)
    }
    LaunchedEffect(coordinator, route.projectPath) {
        route.projectPath?.let(coordinator::refreshConversations)
    }

    val movedAwayIds = remember(connections, snapshotStore, route.connectionId, state.projects) {
        browseMovedAwayIds(connections, snapshotStore, route.connectionId, here = state.projects.homeProjects())
    }

    BrowseScreen(
        state = state,
        route = browseRoute,
        movedAwayIds = movedAwayIds,
        onProjectTap = onProjectTap,
        onSessionTap = onSessionTap,
        onRetry = { request ->
            when (request) {
                BrowseRequest.Projects -> coordinator.refreshProjects()
                is BrowseRequest.Conversations -> coordinator.refreshConversations(request.projectPath)
            }
        },
        onNewSession = onNewSession,
        onMessageSearch = onMessageSearch,
        onRenameConversation = coordinator::renameConversation,
        onRegenerateTitle = { conversationId ->
            lease.client.regenerateConversationTitle(conversationId) { response ->
                val refused = (response.outcome as? RemoteOutcome.Failure)?.message
                if (refused != null) Log.w("Browse", "a title could not be written: $refused")
            }
        },
        onToggleWorkspace = coordinator::toggleWorkspace,
        onBack = onBack,
    )
}

@Composable
private fun NewSessionRouteHost(
    route: AppRoute.NewSession,
    runtime: RootNavigationRuntime?,
    status: ConnectionRuntimeState?,
    onStarted: (app.switchboard.mobile.data.remote.NewSessionStarted) -> Unit,
    onBack: () -> Unit,
    notice: String?,
) {
    val lease = remember(runtime, route.connectionId, status) {
        runtime?.lease(route.connectionId)
    }
    if (lease == null || runtime == null) {
        val message = when (val fallback = RootNavigationPolicy.fallback(status)) {
            LeaseFallback.Loading -> "Connecting to ${route.connectionLabel}"
            is LeaseFallback.Retryable -> fallback.message
        }
        NewSessionScreen(
            state = NewSessionState(
                connectionId = route.connectionId,
                projectPath = route.projectPath,
                projectName = route.projectName,
                loadingInstances = false,
                loadingDefaults = false,
                error = message,
            ),
            onBack = onBack,
            onProvider = {},
            onRuntimeMode = {},
            onInstance = {},
            onModel = {},
            onWorkspace = {},
            onFirstMessage = {},
            onStart = { runtime?.retry(route.connectionId) },
            onReconcileWorktree = {},
            onRetryWorktree = {},
            onRunWorktreeSetup = {},
            onSkipWorktreeSetup = {},
            onRetainWorktree = {},
            onRemoveWorktree = {},
            onStartInProject = {},
            onCancelWorktree = {},
            notice = notice,
        )
        return
    }

    val coordinator = remember(route, lease.scope, runtime) {
        NewSessionCoordinator(
            connectionId = route.connectionId,
            generation = lease.scope.generation,
            projectPath = route.projectPath,
            projectName = route.projectName,
            remote = SwitchboardNewSessionRemote(lease.client),
            enqueue = NewSessionEnqueue(runtime::enqueue),
            ids = NewSessionIdSource {
                "mob-${java.lang.Long.toString(System.currentTimeMillis(), 36)}"
            },
            clock = NewSessionClock(System::currentTimeMillis),
            onStarted = onStarted,
            worktrees = if ("worktree_creation_v1" in lease.capabilities) {
                SwitchboardNewSessionWorktreeCreationPort(lease.client)
            } else {
                UnavailableNewSessionWorktreeCreationPort(route.connectionId, lease.scope.generation)
            },
            worktreeStore = runtime.worktreeCreations,
            creationIds = WorktreeCreationIdSource { java.util.UUID.randomUUID().toString() },
            worktreeAvailable = "worktree_creation_v1" in lease.capabilities,
            onCatalogProbeFailed = { message ->
                Log.w("NewSessionCoordinator", "catalog probe failed, keeping the static list: $message")
            },
            workOnPr = route.workOnPr,
            triage = route.triage,
        )
    }
    val state by coordinator.state.collectAsState()
    DisposableEffect(coordinator) {
        onDispose(coordinator::close)
    }
    LaunchedEffect(coordinator) { coordinator.load() }
    NewSessionScreen(
        state = state,
        onBack = onBack,
        onProvider = coordinator::selectProvider,
        onRuntimeMode = coordinator::selectRuntimeMode,
        onInstance = coordinator::selectInstance,
        onModel = coordinator::selectModel,
        onWorkspace = coordinator::selectWorkspace,
        onFirstMessage = coordinator::updateFirstMessage,
        onStart = coordinator::submit,
        onReconcileWorktree = coordinator::reconcileWorktreeCreation,
        onRetryWorktree = coordinator::retryWorktreeCreation,
        onRunWorktreeSetup = { coordinator.chooseWorktreeSetup(run = true) },
        onSkipWorktreeSetup = { coordinator.chooseWorktreeSetup(run = false) },
        onRetainWorktree = coordinator::retainWorktree,
        onRemoveWorktree = coordinator::removeWorktree,
        onStartInProject = coordinator::useParentCheckout,
        onCancelWorktree = coordinator::cancelWorktreeCreation,
        notice = notice,
    )
}

@Composable
private fun ThreadRouteHost(
    route: AppRoute.Thread,
    runtime: RootNavigationRuntime?,
    snoozeStore: ChatSnoozeStore,
    titleStore: ChatTitleStore,
    status: ConnectionRuntimeState?,
    offlineSnapshot: OfflineSnapshot?,
    reviewsRegistry: ReviewsCoordinatorRegistry,
    connections: List<ConnectionItem>,
    onOpenThread: (AppRoute.Thread) -> Unit,
    onBack: () -> Unit,
    onForked: (app.switchboard.mobile.domain.remote.ForkConversationState) -> Unit,
    onOpenHubChat: (HubChatRef) -> Unit,
) {
    val composerKey = remember(route.connectionId, route.threadId) {
        ComposerDraftKey(route.connectionId, route.threadId)
    }
    // A chat that moved to another machine, as the last list read says.
    val move = remember(runtime, offlineSnapshot, route.connectionId, route.threadId) {
        savedSession(runtime, offlineSnapshot, route.connectionId, route.threadId)?.second?.move
    }
    val moveReadOnly = ChatMove.isReadOnly(move)
    val openMoved: (() -> Unit)? = ChatMove.openTarget(move)?.let { target ->
        val machine = connections.firstOrNull { it.installId == target.installId }
        val conversationId = target.conversationId
        if (machine == null || conversationId == null) return@let null
        val open: () -> Unit = {
            onOpenThread(movedChatRoute(runtime, offlineSnapshot, route, machine, conversationId))
        }
        open
    }
    val moveBanner: @Composable () -> Unit = {
        ChatMove.bannerText(move)?.let { ThreadMoveBanner(it, readOnly = moveReadOnly, onOpen = openMoved) }
    }
    // A departed chat sends to the machine that holds it now, or keeps the draft with a notice.
    var moveNotice by remember(route.connectionId, route.threadId) { mutableStateOf<String?>(null) }
    val moveSend: (() -> Unit)? = if (ChatMove.sendTarget(move) == null) {
        null
    } else {
        {
            val machines = connections.map {
                ChatMove.Machine(it.id, it.installId, it.label, it.status == app.switchboard.mobile.ui.connections.ConnectionStatus.LIVE)
            }
            val sendRoute = ChatMove.phoneSendRoute(move, machines)
            if (sendRoute is ChatMove.SendRoute.Holder) {
                val machine = connections.first { it.id == sendRoute.connectionId }
                val next = movedChatRoute(runtime, offlineSnapshot, route, machine, sendRoute.conversationId)
                moveNotice = null
                runtime?.submitSavedComposerDraftTo(composerKey, ComposerDraftKey(next.connectionId, next.threadId))
                onOpenThread(next)
            } else if (sendRoute is ChatMove.SendRoute.Unreachable) {
                moveNotice = ChatMove.unreachableNotice(sendRoute.label)
            }
        }
    }
    val composerDrafts by (runtime?.composerDrafts ?: EmptyComposerDrafts).collectAsState()
    val composerErrors by (runtime?.composerErrors ?: EmptyComposerErrors).collectAsState()
    val composerUploads by (runtime?.composerUploads ?: EmptyComposerUploads).collectAsState()
    val uploading = composerUploads[composerKey]?.size ?: 0
    val allQueuedTurns by (runtime?.queuedTurns ?: EmptyQueuedTurns).collectAsState()
    val savedDraft = composerDrafts[composerKey]
    val queuedTurns = remember(allQueuedTurns, route.connectionId, route.threadId) {
        allQueuedTurns.filter {
            it.connectionId == route.connectionId && it.threadId == route.threadId
        }
    }
    val lease = remember(runtime, route.connectionId, status) {
        runtime?.lease(route.connectionId)
    }
    if (lease == null || runtime == null) {
        val cached = runtime?.cachedThread(route.connectionId, route.threadId)
            ?: offlineSnapshot?.let {
                CachedThreadStateMapper.from(it, route.connectionId, route.threadId)
            }
        val load = when (val fallback = RootNavigationPolicy.fallback(status)) {
            LeaseFallback.Loading -> ThreadLoadState.Loading(cached)
            is LeaseFallback.Retryable -> ThreadLoadState.Failed(fallback.message, cached)
        }
        var localDraft by remember(route.connectionId, route.threadId) {
            mutableStateOf(savedDraft ?: ComposerDraft(composerKey))
        }
        LaunchedEffect(savedDraft) {
            if (savedDraft != null) localDraft = savedDraft
        }
        val phoneLiveRun by (runtime?.phoneLiveRun ?: PhoneLiveRunOff).collectAsState()
        CompositionLocalProvider(LocalPhoneLiveRun provides phoneLiveRun) {
            ThreadScreen(
                threadId = route.threadId,
                title = route.title,
                backendLabel = route.connectionLabel,
                loadState = load,
                onRetry = { runtime?.retry(route.connectionId) },
                onAction = {},
                onBack = onBack,
                moveBanner = moveBanner,
                composer = runtime?.takeUnless { moveReadOnly }?.let {
                    ThreadComposerPresentation(
                        draft = localDraft.text,
                        // An offline pick, else the chat's own mode from the saved copy.
                        runtimeMode = (localDraft.runtimeMode ?: cached?.runtimeMode).toRuntimeMode(),
                        submitting = false,
                        interrupting = false,
                        modeChanging = false,
                        error = moveNotice ?: composerErrors[composerKey],
                        controlMessage = null,
                        focusRequest = 0,
                        showInterrupt = false,
                        attachments = localDraft.attachments,
                        editingOrigin = localDraft.editingOrigin,
                        uploading = uploading,
                    )
                },
                onDraftChange = { text ->
                    localDraft = localDraft.copy(text = text)
                    runtime?.saveComposerText(localDraft)
                },
                onRuntimeModeChange = { mode ->
                    localDraft = localDraft.copy(runtimeMode = mode.wire)
                    runtime?.saveComposerText(localDraft)
                },
                onImagesSelected = { sources -> runtime?.addComposerImages(composerKey, sources) },
                onRemoveImage = { attachmentId ->
                    runtime?.removeComposerImage(composerKey, attachmentId)
                },
                onSend = moveSend ?: { runtime?.submitSavedComposerDraft(composerKey); Unit },
                onSendOverride = { text ->
                    runtime?.submitComposerText(composerKey, text, localDraft.runtimeMode)
                },
                queuedTurns = queuedTurns,
                onOutboxAction = { origin, action ->
                    runtime?.performOutboxAction(composerKey, origin, action)
                },
            )
        }
        return
    }

    ConnectedThreadRoute(
        route = route,
        runtime = runtime,
        snoozeStore = snoozeStore,
        titleStore = titleStore,
        lease = lease,
        offlineSnapshot = offlineSnapshot,
        reviewsRegistry = reviewsRegistry,
        moveReadOnly = moveReadOnly,
        moveBanner = moveBanner,
        moveSend = moveSend,
        savedDraft = savedDraft,
        composerError = moveNotice ?: composerErrors[composerKey],
        uploading = uploading,
        queuedTurns = queuedTurns,
        onBack = onBack,
        onForked = onForked,
        onOpenHubChat = onOpenHubChat,
    )
}

@Composable
private fun ConnectedThreadRoute(
    route: AppRoute.Thread,
    runtime: RootNavigationRuntime,
    snoozeStore: ChatSnoozeStore,
    titleStore: ChatTitleStore,
    lease: ReadyClientLease,
    offlineSnapshot: OfflineSnapshot?,
    reviewsRegistry: ReviewsCoordinatorRegistry,
    moveReadOnly: Boolean,
    moveBanner: @Composable () -> Unit,
    moveSend: (() -> Unit)?,
    savedDraft: ComposerDraft?,
    composerError: String?,
    uploading: Int,
    queuedTurns: List<QueuedTurn>,
    onBack: () -> Unit,
    onForked: (app.switchboard.mobile.domain.remote.ForkConversationState) -> Unit,
    onOpenHubChat: (HubChatRef) -> Unit,
) {
    val composerKey = remember(route.connectionId, route.threadId) {
        ComposerDraftKey(route.connectionId, route.threadId)
    }
    val coroutineScope = rememberCoroutineScope()
    var forkError by remember(route.threadId) { mutableStateOf<String?>(null) }
    var pendingDirtyFork by remember(route.threadId) { mutableStateOf<PendingAndroidFork?>(null) }
    var forkAttemptKey by rememberSaveable(route.threadId) { mutableStateOf("") }
    var forkAttemptId by rememberSaveable(route.threadId) { mutableStateOf("") }
    fun requestIdFor(messageId: String, withWorktree: Boolean): String {
        val key = "$messageId:${if (withWorktree) "worktree" else "shared"}"
        if (forkAttemptKey != key || forkAttemptId.isBlank()) {
            forkAttemptKey = key
            forkAttemptId = java.util.UUID.randomUUID().toString()
        }
        return forkAttemptId
    }
    fun completeFork(conversation: app.switchboard.mobile.domain.remote.ForkConversationState) {
        forkAttemptKey = ""
        forkAttemptId = ""
        onForked(conversation)
    }
    val events = remember(runtime, lease.scope) { runtime.eventsFor(lease.scope) }
    val coordinator = remember(
        runtime,
        route.connectionId,
        route.threadId,
        route.projectPath,
        route.worktreePath,
        route.provider,
        lease.scope,
    ) {
        val bridge = ProtocolRuntimeEventBridge(
            scope = coroutineScope,
            expectedScope = lease.scope,
            events = events,
            isLeaseCurrent = { runtime.lease(route.connectionId)?.scope == lease.scope },
        )
        val commands = SwitchboardThreadSessionRemote(
            client = lease.client,
            scope = lease.scope.toThreadEventScope(),
        )
        ThreadSessionCoordinator(
            scope = lease.scope.toThreadEventScope(),
            threadId = route.threadId,
            initialCached = runtime.cachedThread(route.connectionId, route.threadId)
                ?: offlineSnapshot?.let {
                    CachedThreadStateMapper.from(it, route.connectionId, route.threadId)
                },
            remote = ProtocolHubThreadSessionRemote(commands, bridge) { listener ->
                runtime.observeProtocolEvents(lease.scope, listener)
            },
            enqueue = object : ThreadEnqueuePort {
                override fun enqueue(draft: app.switchboard.mobile.domain.outbox.OutgoingTurnDraft) =
                    runtime.enqueue(draft)

                override fun replace(
                    origin: String,
                    draft: app.switchboard.mobile.domain.outbox.OutgoingTurnDraft,
                ) = runtime.replaceQueued(origin, draft)

                override fun hold(connectionId: String, threadId: String, held: Boolean) =
                    runtime.holdQueued(connectionId, threadId, held)

                override fun withdraw(
                    origin: String,
                    existing: List<app.switchboard.mobile.domain.composer.ComposerAttachment>,
                ) = runtime.withdrawQueued(origin, existing)
            },
            clock = ThreadSessionClock(System::currentTimeMillis),
            initialComposer = savedDraft,
            snapshotStore = runtime.threadSnapshots,
            projectPath = route.projectPath,
            worktreePath = route.worktreePath,
            providerHint = route.provider,
            supportsPendingRequests = "pending_requests_v1" in lease.capabilities,
            capabilities = lease.capabilities,
            followUpDefault = { runtime.followUpDefault.value },
            composerPersistence = object : ThreadComposerPersistence {
                override fun save(draft: ComposerDraft) = runtime.saveComposerDraft(draft)

                override fun saveText(draft: ComposerDraft, added: List<ComposerAttachment>) =
                    runtime.saveComposerText(draft, added)

                override fun clear(key: ComposerDraftKey): Boolean =
                    runtime.clearComposerDraftBlocking(key)

                override fun uploading(key: ComposerDraftKey): Boolean = runtime.composerUploading(key)
            },
            reviewPills = runtime.reviewPills,
        )
    }

    LaunchedEffect(coordinator, savedDraft) {
        coordinator.installComposerDraft(savedDraft)
    }
    // Declared after the draft, so a finished upload's file is installed before send is enabled.
    LaunchedEffect(coordinator, uploading) {
        coordinator.installUploads(uploading)
    }
    val pendingPills by runtime.reviewPills.state.collectAsState()
    val pendingPill = pendingPills[composerKey]
    LaunchedEffect(coordinator, pendingPill) {
        coordinator.installReviewPill(pendingPill)
    }

    val viewingLeaseLifecycle = remember(runtime, lease.scope, route.threadId) {
        ThreadViewingLeaseLifecycle(
            expectedScope = lease.scope,
            threadId = route.threadId,
            currentScope = { runtime.lease(route.connectionId)?.scope },
            begin = runtime::beginViewing,
        )
    }
    val viewingRenewalRegistration = remember(runtime) {
        { callback: () -> Unit -> runtime.registerViewingLeaseRenewal(callback) }
    }
    // The agent's folder: the loaded history's worktree, as the session reattaches, else the route's.
    val workingFolder = coordinator.state.collectAsState().value.workingFolder
        ?: route.worktreePath
        ?: route.projectPath
    val gitContextCoordinator = remember(lease.scope, workingFolder, lease.client) {
        GitContextCoordinator(
            connectionId = route.connectionId,
            expectedGeneration = lease.scope.generation,
            cwd = workingFolder,
            branchHint = null,
            remote = lease.client,
        )
    }
    val gitContextState by gitContextCoordinator.state.collectAsState()
    LaunchedEffect(gitContextCoordinator) { gitContextCoordinator.refresh() }
    DisposableEffect(gitContextCoordinator) {
        onDispose(gitContextCoordinator::close)
    }
    val gitContext = remember(route.projectPath, route.worktreePath, gitContextState) {
        GitContextPresenter.present(
            projectPath = route.projectPath,
            worktreePath = route.worktreePath,
            state = gitContextState,
        )
    }

    // The Details sheet (`details_sheet_v1`); an older backend gets no button.
    val reviews = remember(reviewsRegistry, lease, runtime, offlineSnapshot) {
        reviewsRegistry.get(route.connectionId, lease, runtime, offlineSnapshot ?: emptyOfflineSnapshot())
    }
    val detailsCoordinator = remember(lease.scope, lease.client, lease.capabilities, workingFolder, reviews) {
        if (DETAILS_SHEET_CAPABILITY in lease.capabilities) {
            ChatDetailsCoordinator(
                expectedGeneration = lease.scope.generation,
                cwd = workingFolder,
                remote = lease.client,
                log = { Log.w("ChatDetails", it) },
                // Reads the Reviews list at most once a minute while the sheet shows, as the Reviews tab does on focus.
                onShown = {
                    reviews.setVisible(true)
                    reviews.refresh(PullRequestRefresh.Reason.Focus)
                },
                onHidden = { reviews.setVisible(false) },
            )
        } else {
            null
        }
    }
    // Leaving the chat, or a new reader, with the sheet open hides it from Reviews too.
    DisposableEffect(detailsCoordinator) {
        onDispose { detailsCoordinator?.close() }
    }
    val details = detailsCoordinator?.let { reader ->
        val detailsState by reader.state.collectAsState()
        val reviewsState by reviews.state.collectAsState()
        ThreadDetails(
            reader = reader,
            state = detailsState,
            prList = reviewsState.data,
            onOpen = reader::refresh,
            onClose = reader::close,
        )
    }

    val htmlLive = remember(lease.capabilities, route.threadId, lease.client) {
        HtmlLiveImages(lease.capabilities, route.threadId, lease.client)
    }
    val replyImages = remember(lease.capabilities, route.threadId, lease.client) {
        if (ReplyImages.CAPABILITY in lease.capabilities) ReplyImages(route.threadId, lease.client) else null
    }
    val context = LocalContext.current
    val uploader = remember(lease.capabilities, lease.client) { composerUploader(lease, context) }
    val snoozeCapable = ChatSnooze.CAPABILITY in lease.capabilities
    val heldSnoozes by snoozeStore.state.collectAsState()
    val snooze = heldSnoozes[route.connectionId]?.get(route.threadId)?.takeIf { snoozeCapable }
    if (snoozeCapable) {
        DisposableEffect(snoozeStore, lease.scope) {
            val subscription = lease.client.onConversationSnoozed { snoozeStore.applyEvent(route.connectionId, it) }
            onDispose(subscription::cancel)
        }
        // Only Home seeds the store, so a Thread that opens first (a restored process) reads the saved list.
        LaunchedEffect(snoozeStore, route.connectionId) {
            val saved = offlineSnapshot?.let(runtime::browseSnapshotStore)?.load(route.connectionId)?.projects
            if (saved != null) snoozeStore.seed(route.connectionId, saved.flatMap(Project::sessions))
        }
    }
    // Opening a woken chat, or a chat waking while it is open, clears its Woke mark.
    val woke = snooze?.woke == true
    LaunchedEffect(snoozeStore, lease.scope, route.threadId, woke) {
        if (woke) snoozeStore.markWokeSeen(lease.client, route.threadId)
    }
    val phoneLiveRun by runtime.phoneLiveRun.collectAsState()
    // The route's title is the one the list read, and this screen cannot read
    // it again. The broadcast says what the chat is called now, so it wins.
    DisposableEffect(titleStore, lease.scope, route.threadId) {
        titleStore.forgetChat(route.connectionId, route.threadId)
        val subscription = lease.client.onConversationTitled { titleStore.applyEvent(route.connectionId, it) }
        onDispose(subscription::cancel)
    }
    val liveTitles by titleStore.state.collectAsState()
    val liveTitle = liveTitles[route.connectionId]?.get(route.threadId)
    val loadToolOutput = remember(route.threadId, lease.client) { ToolOutputs(route.threadId, lease.client)::load }
    CompositionLocalProvider(
        LocalHtmlLive provides htmlLive,
        LocalReplyImages provides replyImages,
        LocalPhoneLiveRun provides phoneLiveRun,
        LocalToolOutputs provides loadToolOutput,
    ) {
        ThreadSessionScreen(
            coordinator = coordinator,
            threadId = route.threadId,
            title = liveTitle?.text ?: route.title,
            titlePending = liveTitle?.pending == true,
            backendLabel = route.connectionLabel,
            onBack = onBack,
            onImagesSelected = { sources -> runtime.addComposerImages(composerKey, sources, uploader) },
            onLargePaste = uploader?.let { files ->
                { paste, onFailed -> runtime.attachPastedText(composerKey, paste, files, onFailed) }
            },
            onRemoveImage = { attachmentId -> runtime.removeComposerImage(composerKey, attachmentId) },
            queuedTurns = queuedTurns,
            onOutboxAction = { origin, action ->
                runtime.performOutboxAction(composerKey, origin, action)
            },
            composerError = composerError,
            gitContext = gitContext,
            onRefreshGitContext = gitContextCoordinator::refresh,
            details = details,
            viewingLeaseLifecycle = viewingLeaseLifecycle,
            registerViewingLeaseRenewal = viewingRenewalRegistration,
            onOpenHubChat = onOpenHubChat,
            // A child a start_children row names: same open path as the hub row.
            onOpenResultChat = { link -> onOpenHubChat(ResultCopy.chatRef(link, route.projectPath)) },
            readOnly = moveReadOnly,
            moveBanner = moveBanner,
            sendElsewhere = moveSend,
            snoozeLine = {
                snooze?.takeIf { it.snoozed }?.let { state ->
                    ThreadSnoozeLine(state) { onDone -> snoozeStore.wake(lease.client, route.threadId, onDone) }
                }
            },
            offerWorktreeFork = GitContextPresenter.offersWorktreeFork(gitContextState),
            onFork = { messageId, withWorktree ->
                lease.client.loadSession(route.threadId) { loadedResponse ->
                    when (val loaded = loadedResponse.outcome) {
                        is RemoteOutcome.Failure -> forkError = loaded.message
                        is RemoteOutcome.Success -> {
                            val message = loaded.value.messages.singleOrNull { it.id == messageId }
                            if (message == null) {
                                forkError = "The selected message is no longer a unique canonical fork anchor."
                            } else {
                                val request = ConversationForkWire.request(
                                    requestIdFor(messageId, withWorktree),
                                    route.threadId,
                                    message,
                                    withWorktree,
                                    System.currentTimeMillis(),
                                )
                                lease.client.getConversationFork(request) { priorResponse ->
                                    when (val prior = priorResponse.outcome) {
                                        is RemoteOutcome.Failure -> forkError = prior.message
                                        is RemoteOutcome.Success -> {
                                            fun accept(outcome: ForkConversationOutcome) {
                                                when (outcome) {
                                                    is ForkConversationOutcome.Completed -> completeFork(outcome.result.conversation)
                                                    is ForkConversationOutcome.ConfirmationRequired -> {
                                                        pendingDirtyFork = PendingAndroidFork(
                                                            message,
                                                            outcome.dirtySource,
                                                            request.requestId,
                                                        )
                                                    }
                                                    is ForkConversationOutcome.Failed -> forkError = outcome.failureMessage()
                                                }
                                            }
                                            if (prior.value != null) {
                                                accept(prior.value)
                                            } else {
                                                lease.client.forkConversation(request) { createdResponse ->
                                                    when (val created = createdResponse.outcome) {
                                                        is RemoteOutcome.Failure -> forkError = created.message
                                                        is RemoteOutcome.Success -> accept(created.value)
                                                    }
                                                }
                                            }
                                        }
                                    }
                                }
                            }
                        }
                    }
                }
            },
        )
    }
    pendingDirtyFork?.let { pending ->
        AlertDialog(
            onDismissRequest = { pendingDirtyFork = null },
            title = { Text("Uncommitted changes will not be copied") },
            text = { Text("The new worktree starts from ${pending.dirty.headSha.take(8)}. ${pending.dirty.omittedChangeSummary}") },
            dismissButton = { TextButton(onClick = { pendingDirtyFork = null }) { Text("Cancel") } },
            confirmButton = {
                TextButton(onClick = {
                    pendingDirtyFork = null
                    val confirmed = ConversationForkWire.request(
                        pending.requestId,
                        route.threadId,
                        pending.message,
                        true,
                        System.currentTimeMillis(),
                        pending.dirty,
                    )
                    lease.client.forkConversation(confirmed) { response ->
                        when (val result = response.outcome) {
                            is RemoteOutcome.Failure -> forkError = result.message
                            is RemoteOutcome.Success -> when (val outcome = result.value) {
                                is ForkConversationOutcome.Completed -> completeFork(outcome.result.conversation)
                                is ForkConversationOutcome.Failed -> forkError = outcome.failureMessage()
                                is ForkConversationOutcome.ConfirmationRequired -> {
                                    pendingDirtyFork = pending.copy(dirty = outcome.dirtySource)
                                }
                            }
                        }
                    }
                }) { Text("Continue from HEAD") }
            },
        )
    }
    forkError?.let { message ->
        AlertDialog(
            onDismissRequest = { forkError = null },
            title = { Text("Fork failed") },
            text = { Text(message) },
            confirmButton = { TextButton(onClick = { forkError = null }) { Text("OK") } },
        )
    }
}

private data class PendingAndroidFork(
    val message: ChatMessage,
    val dirty: ForkDirtySource,
    val requestId: String,
)

private fun ForkConversationOutcome.Failed.failureMessage(): String = buildString {
    append(message)
    retainedPath?.let { append(" Retained worktree: $it") }
    retainedBranch?.let { append(" ($it)") }
}

private fun RootNavigationRuntime.performOutboxAction(
    key: ComposerDraftKey,
    origin: String,
    action: OutboxUiAction,
) {
    when (action) {
        OutboxUiAction.Retry -> retryQueued(origin)
        OutboxUiAction.Abandon -> abandonQueued(origin)
        OutboxUiAction.Edit -> beginQueuedEdit(key, origin)
        OutboxUiAction.Dismiss -> dismissQueued(origin)
    }
}

private fun String?.toRuntimeMode(): RuntimeMode =
    RuntimeMode.entries.firstOrNull { it.wire == this } ?: RuntimeMode.Sandbox

/** A chat's row in the machine's last saved project list, with its project. */
private fun savedSession(
    runtime: RootNavigationRuntime?,
    offlineSnapshot: OfflineSnapshot?,
    connectionId: String,
    threadId: String,
): Pair<Project, app.switchboard.mobile.domain.remote.SessionSummary>? {
    val projects = runtime?.browseSnapshotStore(offlineSnapshot ?: emptyOfflineSnapshot())
        ?.load(connectionId)
        ?.projects
        .orEmpty()
    for (project in projects) {
        val session = project.sessions.firstOrNull { it.id == threadId }
        if (session != null) return project to session
    }
    return null
}

/** The moved copy on its machine; the source's project and title stand in until that machine's list is read. */
private fun movedChatRoute(
    runtime: RootNavigationRuntime?,
    offlineSnapshot: OfflineSnapshot?,
    from: AppRoute.Thread,
    machine: ConnectionItem,
    conversationId: String,
): AppRoute.Thread {
    val found = savedSession(runtime, offlineSnapshot, machine.id, conversationId)
    return AppRoute.Thread(
        connectionId = machine.id,
        connectionLabel = machine.label,
        threadId = conversationId,
        projectPath = found?.first?.path ?: from.projectPath,
        worktreePath = found?.second?.worktreePath,
        title = found?.second?.title?.takeIf(String::isNotBlank) ?: from.title,
        provider = found?.second?.agentType,
    )
}

private fun ConnectionsLoadState.labelFor(connectionId: String): String =
    (this as? ConnectionsLoadState.Ready)
        ?.connections
        ?.firstOrNull { it.id == connectionId }
        ?.label
        ?: connectionId

private fun <T> LeaseFallback.toBrowseLoadState(): BrowseLoadState<T> = when (this) {
    LeaseFallback.Loading -> BrowseLoadState.Loading()
    is LeaseFallback.Retryable -> BrowseLoadState.Failed(message)
}

private fun LeaseFallback.message(): String = when (this) {
    LeaseFallback.Loading -> "Connecting to machine"
    is LeaseFallback.Retryable -> message
}

private fun emptyOfflineSnapshot() = OfflineSnapshot(
    connections = emptyList(),
    credentialRefs = emptyList(),
    nativeCredentialRefs = emptyList(),
    preferences = emptyList(),
    threadPreferences = emptyList(),
    collapsedWorkspaces = emptyList(),
    cachedThreads = emptyList(),
    feedRows = emptyList(),
    outbox = emptyList(),
    outboxAttachments = emptyList(),
    replayStates = emptyList(),
    pendingControlActions = emptyList(),
    quarantinedRecords = emptyList(),
)

private const val HOME_RECENT_PAGE_SIZE = 5
