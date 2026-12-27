package app.switchboard.mobile.ui.navigation

import app.switchboard.mobile.data.composer.ComposerFileUploader
import app.switchboard.mobile.data.remote.ReadyClientLease
import app.switchboard.mobile.data.remote.BrowseSnapshotStore
import app.switchboard.mobile.data.remote.EmptyBrowseSnapshotStore
import app.switchboard.mobile.data.remote.EmptyNewSessionWorktreeCreationStore
import app.switchboard.mobile.data.remote.NewSessionWorktreeCreationStore
import app.switchboard.mobile.data.local.OfflineSnapshot
import app.switchboard.mobile.data.thread.ThreadSessionRemote
import app.switchboard.mobile.data.thread.ThreadSnapshotStore
import app.switchboard.mobile.data.thread.ThreadState
import app.switchboard.mobile.data.thread.NoOpThreadSnapshotStore
import app.switchboard.mobile.data.thread.PendingReviewPills
import app.switchboard.mobile.domain.reviews.PhonePrFilters
import app.switchboard.mobile.domain.reviews.PhonePullRequests
import app.switchboard.mobile.domain.connection.ConnectionRuntimeState
import app.switchboard.mobile.domain.connection.ConnectionStatus
import app.switchboard.mobile.domain.outbox.EnqueueResult
import app.switchboard.mobile.domain.outbox.OutgoingTurnDraft
import app.switchboard.mobile.domain.outbox.QueuedTurn
import app.switchboard.mobile.domain.iap.IapTarget
import app.switchboard.mobile.domain.iap.IapTargetSelection
import app.switchboard.mobile.domain.composer.ComposerAttachment
import app.switchboard.mobile.domain.composer.ComposerDraft
import app.switchboard.mobile.domain.composer.ComposerFiles
import app.switchboard.mobile.domain.composer.ComposerDraftKey
import app.switchboard.mobile.domain.composer.ComposerImageSource
import app.switchboard.mobile.domain.thread.ThreadEventScope
import app.switchboard.mobile.platform.protocol.Cancelable
import app.switchboard.mobile.platform.protocol.ProtocolHubEvent
import app.switchboard.mobile.platform.protocol.TransportScope
import app.switchboard.mobile.protocol.RuntimeEventPayload
import app.switchboard.mobile.ui.browse.BrowseCollapsePreferences
import app.switchboard.mobile.ui.browse.BrowseThreadActivity
import java.io.Closeable
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.CoroutineStart
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.launch

private val EmptyBrowseActivity = MutableStateFlow<Map<String, BrowseThreadActivity>>(emptyMap())
private val DefaultFollowUp = MutableStateFlow(app.switchboard.mobile.domain.thread.TurnDelivery.Steer)
private val DefaultPhoneLiveRun = MutableStateFlow(false)
private val EmptyComposerDrafts = MutableStateFlow<Map<ComposerDraftKey, ComposerDraft>>(emptyMap())
private val EmptyComposerErrors = MutableStateFlow<Map<ComposerDraftKey, String>>(emptyMap())
private val EmptyComposerUploads = MutableStateFlow<Map<ComposerDraftKey, List<String>>>(emptyMap())
private val EmptyQueuedTurns = MutableStateFlow<List<QueuedTurn>>(emptyList())

/** Process-wide, so a pill left by Reviews survives the Activity being recreated. */
private val ProcessReviewPills = PendingReviewPills()

interface RootNavigationRuntime {
    val statuses: StateFlow<Map<String, ConnectionRuntimeState>>
    val composerDrafts: StateFlow<Map<ComposerDraftKey, ComposerDraft>>
        get() = EmptyComposerDrafts
    val composerErrors: StateFlow<Map<ComposerDraftKey, String>>
        get() = EmptyComposerErrors

    /** Names of the files each draft is still uploading. */
    val composerUploads: StateFlow<Map<ComposerDraftKey, List<String>>>
        get() = EmptyComposerUploads
    val queuedTurns: StateFlow<List<QueuedTurn>>
        get() = EmptyQueuedTurns
    val threadSnapshots: ThreadSnapshotStore
        get() = NoOpThreadSnapshotStore
    val worktreeCreations: NewSessionWorktreeCreationStore
        get() = EmptyNewSessionWorktreeCreationStore

    fun lease(connectionId: String): ReadyClientLease?

    suspend fun discoverIapTargets(
        connectionIds: List<String>,
        saved: List<IapTarget>,
    ): IapTargetSelection = IapTargetSelection(emptyList(), 0, 0)

    fun connect(connectionId: String)

    fun disconnect(connectionId: String)

    fun retry(connectionId: String)

    fun remove(connectionId: String)

    fun enqueue(draft: OutgoingTurnDraft): EnqueueResult

    fun replaceQueued(origin: String, draft: OutgoingTurnDraft): EnqueueResult = enqueue(draft)

    fun holdQueued(connectionId: String, threadId: String, held: Boolean) = Unit

    fun withdrawQueued(
        origin: String,
        existing: List<app.switchboard.mobile.domain.composer.ComposerAttachment>,
    ): app.switchboard.mobile.data.thread.WithdrawnTurn? = null

    fun saveComposerDraft(draft: ComposerDraft) = Unit

    /** Saves a text or mode edit; the draft keeps its stored attachments, plus [added]. */
    fun saveComposerText(draft: ComposerDraft, added: List<ComposerAttachment> = emptyList()) = Unit

    /** Picked files: images are staged, other files go to [uploader], or are refused without one. */
    fun addComposerImages(key: ComposerDraftKey, sources: List<ComposerImageSource>, uploader: ComposerFileUploader? = null) = Unit

    fun attachPastedText(
        key: ComposerDraftKey,
        paste: ComposerFiles.LargePaste,
        uploader: ComposerFileUploader,
        onFailed: (String) -> Boolean,
    ) = Unit

    /** A pick or a paste is still on its way into the draft. */
    fun composerUploading(key: ComposerDraftKey): Boolean = false

    fun removeComposerImage(key: ComposerDraftKey, attachmentId: String) = Unit

    fun clearComposerDraftBlocking(key: ComposerDraftKey): Boolean = true

    /** Adds [text] below what the draft holds; saved on return. */
    fun appendComposerTextBlocking(key: ComposerDraftKey, text: String): Boolean = false

    fun submitSavedComposerDraft(key: ComposerDraftKey) = Unit

    /** Sends the saved draft of [from] as a turn in [to] and clears [from]. */
    fun submitSavedComposerDraftTo(from: ComposerDraftKey, to: ComposerDraftKey) = Unit

    /** One-tap actions (the compaction-offer banner's "Compact"): send this
     *  text as its own turn, leaving the saved draft untouched. */
    fun submitComposerText(key: ComposerDraftKey, text: String, runtimeMode: String?) = Unit

    fun beginQueuedEdit(key: ComposerDraftKey, origin: String) = Unit

    fun retryQueued(origin: String) = Unit

    fun abandonQueued(origin: String) = Unit

    fun dismissQueued(origin: String) = Unit

    fun observeProtocolEvents(scope: TransportScope, listener: (ProtocolHubEvent) -> Unit): Cancelable? = null

    fun eventsFor(scope: TransportScope): Flow<ProtocolHubEvent>

    fun browseActivity(scope: TransportScope): StateFlow<Map<String, BrowseThreadActivity>> =
        EmptyBrowseActivity

    /** Re-read every chat's status from `provider:list-sessions`, for the Home recents. */
    fun refreshLiveStatuses(lease: ReadyClientLease) = Unit

    /** A chat's open cards from `provider:get-pending-requests`, for Needs you. */
    fun seedPendingRequests(scope: TransportScope, threadId: String, pending: List<app.switchboard.mobile.protocol.JsonObject>) = Unit

    /** The device's "Follow-up while the agent works" choice. */
    val followUpDefault: StateFlow<app.switchboard.mobile.domain.thread.TurnDelivery>
        get() = DefaultFollowUp

    fun setFollowUpDefault(value: app.switchboard.mobile.domain.thread.TurnDelivery) = Unit

    /** Settings > Labs "Run live pages" (`phone_html_live_run`). */
    val phoneLiveRun: StateFlow<Boolean>
        get() = DefaultPhoneLiveRun

    fun setPhoneLiveRun(value: Boolean) = Unit

    fun collapsedWorkspaceIds(connectionId: String, snapshot: OfflineSnapshot): Set<String> =
        BrowseCollapsePreferences.initial(snapshot, connectionId)

    fun saveCollapsedWorkspaceIds(connectionId: String, workspaceIds: Set<String>) = Unit

    /** Review pills waiting in a chat's composer (Reviews > Work on PR). */
    val reviewPills: PendingReviewPills
        get() = ProcessReviewPills

    /** The Reviews filter sheet, saved per connection. */
    fun reviewFilters(connectionId: String, snapshot: OfflineSnapshot): PhonePrFilters =
        PhonePullRequests.decodeFilters(
            snapshot.preferences.firstOrNull { it.key == PhonePullRequests.filtersKey(connectionId) }?.value,
        )

    fun saveReviewFilters(connectionId: String, filters: PhonePrFilters) = Unit

    fun browseSnapshotStore(snapshot: OfflineSnapshot): BrowseSnapshotStore = EmptyBrowseSnapshotStore

    fun cachedThread(connectionId: String, threadId: String): ThreadState? =
        threadSnapshots.get(connectionId, threadId)

    fun beginViewing(scope: TransportScope, threadId: String): Closeable = Closeable {}

    fun registerViewingLeaseRenewal(callback: () -> Unit): Closeable = Closeable {}
}

sealed interface LeaseFallback {
    data object Loading : LeaseFallback

    data class Retryable(val message: String) : LeaseFallback
}

object RootNavigationPolicy {
    fun fallback(status: ConnectionRuntimeState?): LeaseFallback = when (status?.status) {
        ConnectionStatus.Connecting,
        ConnectionStatus.Connected,
        -> LeaseFallback.Loading

        ConnectionStatus.Error -> LeaseFallback.Retryable(
            status.detail.takeIf(String::isNotBlank) ?: "Machine connection failed",
        )

        ConnectionStatus.Disconnected,
        null,
        -> LeaseFallback.Retryable("Machine is offline")
    }
}

class ProtocolRuntimeEventBridge(
    private val scope: CoroutineScope,
    private val expectedScope: TransportScope,
    private val events: Flow<ProtocolHubEvent>,
    private val isLeaseCurrent: () -> Boolean,
) {
    fun subscribeGaps(listener: (ThreadEventScope) -> Unit): Cancelable {
        val job = scope.launch(start = CoroutineStart.UNDISPATCHED) {
            events.collect { event ->
                if (event is ProtocolHubEvent.ReplayGap && event.scope == expectedScope && isLeaseCurrent()) {
                    listener(expectedScope.toThreadEventScope())
                }
            }
        }
        return Cancelable(job::cancel)
    }

    fun subscribe(listener: (ThreadEventScope, RuntimeEventPayload) -> Unit): Cancelable {
        val job = scope.launch(start = CoroutineStart.UNDISPATCHED) {
            events.collect { event ->
                if (
                    event is ProtocolHubEvent.Runtime &&
                    event.scope == expectedScope &&
                    isLeaseCurrent()
                ) {
                    listener(expectedScope.toThreadEventScope(), event.event)
                }
            }
        }
        return Cancelable(job::cancel)
    }
}

fun TransportScope.toThreadEventScope(): ThreadEventScope =
    ThreadEventScope(connectionId, generation)

class ProtocolHubThreadSessionRemote(
    commands: ThreadSessionRemote,
    private val bridge: ProtocolRuntimeEventBridge,
    private val observe: (((ProtocolHubEvent) -> Unit) -> Cancelable?)? = null,
) : ThreadSessionRemote by commands {
    override fun subscribe(
        listener: (ThreadEventScope, RuntimeEventPayload) -> Unit,
    ): Cancelable = observe?.invoke { event ->
        if (event is ProtocolHubEvent.Runtime) listener(event.scope.toThreadEventScope(), event.event)
    } ?: bridge.subscribe(listener)

    override fun subscribeGaps(listener: (ThreadEventScope) -> Unit): Cancelable =
        observe?.invoke { event ->
            if (event is ProtocolHubEvent.ReplayGap) listener(event.scope.toThreadEventScope())
        } ?: bridge.subscribeGaps(listener)
}
