package app.switchboard.mobile

import android.app.Application
import android.content.Intent
import app.switchboard.mobile.data.connection.ConnectionFleet
import app.switchboard.mobile.data.connection.NativeConnectionRepository
import app.switchboard.mobile.data.outbox.OutboxRuntime
import app.switchboard.mobile.data.remote.ReadyClientRegistry
import app.switchboard.mobile.data.remote.RoomBrowseSnapshotStore
import app.switchboard.mobile.data.remote.RoomWorktreeCreationStore
import app.switchboard.mobile.data.thread.RoomThreadSnapshotStore
import app.switchboard.mobile.platform.analytics.AndroidAnalytics
import app.switchboard.mobile.platform.notification.AndroidNotificationPermissionController
import app.switchboard.mobile.platform.notification.NotificationRouteInbox
import app.switchboard.mobile.platform.push.AndroidRemotePushIntent
import app.switchboard.mobile.platform.protocol.ProtocolEventHub
import app.switchboard.mobile.platform.protocol.TransportScope
import app.switchboard.mobile.platform.share.ShareInbox
import app.switchboard.mobile.platform.startup.AndroidStartupRuntime
import app.switchboard.mobile.platform.startup.GoogleStartupState
import app.switchboard.mobile.platform.startup.StartupRuntimeState
import app.switchboard.mobile.platform.storage.RetiredUpdaterCleanup
import app.switchboard.mobile.runtime.NativeAndroidRuntime
import app.switchboard.mobile.runtime.DurableComposerRuntime
import app.switchboard.mobile.runtime.GoogleAccountRuntime
import app.switchboard.mobile.ui.browse.BrowseThreadActivity
import app.switchboard.mobile.data.remote.PhoneDemoFixture
import app.switchboard.mobile.ui.navigation.PhoneDemoController
import java.io.Closeable
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow

class SwitchboardApplication : Application() {
    lateinit var startupRuntime: AndroidStartupRuntime
        private set
    lateinit var connectionRepository: NativeConnectionRepository
        private set
    lateinit var connectionFleet: ConnectionFleet
        private set
    lateinit var readyClients: ReadyClientRegistry
        private set
    lateinit var protocolEvents: ProtocolEventHub
        private set
    lateinit var outboxRuntime: OutboxRuntime
        private set
    lateinit var composerRuntime: DurableComposerRuntime
        private set
    lateinit var googleAccountRuntime: GoogleAccountRuntime
        private set
    lateinit var notificationRoutes: NotificationRouteInbox
        private set
    lateinit var notificationPermissions: AndroidNotificationPermissionController
        private set
    lateinit var browseSnapshotStore: RoomBrowseSnapshotStore
        private set
    lateinit var worktreeCreationStore: RoomWorktreeCreationStore
        private set
    lateinit var threadSnapshotStore: RoomThreadSnapshotStore
        private set

    /** What other apps shared, until a chat takes it. */
    val shareInbox: ShareInbox by lazy { ShareInbox(this) }

    /** The offline demo. Memory only: the fixture asset is read when it starts. */
    val phoneDemo: PhoneDemoController by lazy {
        PhoneDemoController(
            readFixture = {
                assets.open(PhoneDemoFixture.ASSET_NAME).bufferedReader().use { it.readText() }
            },
        )
    }

    private val mutableStartupState = MutableStateFlow<StartupRuntimeState>(StartupRuntimeState.Loading)
    val startupState = mutableStartupState.asStateFlow()
    private val mutableGoogleStartupState = MutableStateFlow<GoogleStartupState>(GoogleStartupState.Pending)
    val googleStartupState = mutableGoogleStartupState.asStateFlow()
    private lateinit var nativeRuntime: NativeAndroidRuntime
    private var startupObservation: Closeable? = null
    private var googleStartupObservation: Closeable? = null

    override fun onCreate() {
        super.onCreate()
        AndroidAnalytics.install(this)
        AndroidAnalytics.trackAppLaunched()
        RetiredUpdaterCleanup.run(this)
        nativeRuntime = NativeAndroidRuntime.create(this)
        startupRuntime = nativeRuntime.startup
        connectionRepository = nativeRuntime.connectionRepository
        connectionFleet = nativeRuntime.connectionFleet
        readyClients = nativeRuntime.readyClients
        protocolEvents = nativeRuntime.protocolEvents
        outboxRuntime = nativeRuntime.outbox
        composerRuntime = nativeRuntime.composer
        googleAccountRuntime = nativeRuntime.googleAccount
        notificationRoutes = nativeRuntime.notificationRoutes
        notificationPermissions = nativeRuntime.notificationPermissions
        browseSnapshotStore = nativeRuntime.browseSnapshots
        worktreeCreationStore = nativeRuntime.worktreeCreations
        threadSnapshotStore = nativeRuntime.threadSnapshots
        startupObservation = nativeRuntime.observeStartup { mutableStartupState.value = it }
        googleStartupObservation = nativeRuntime.observeGoogleStartup { mutableGoogleStartupState.value = it }
        nativeRuntime.start()
    }

    override fun onTerminate() {
        startupObservation?.close()
        startupObservation = null
        googleStartupObservation?.close()
        googleStartupObservation = null
        if (::nativeRuntime.isInitialized) nativeRuntime.close()
        super.onTerminate()
    }

    fun removeConnection(connectionId: String) {
        nativeRuntime.removeConnection(connectionId)
    }

    fun retryStartup() {
        startupRuntime.start()
    }

    fun registerViewingLeaseRenewal(callback: () -> Unit): Closeable =
        nativeRuntime.viewingLeaseRenewals.register(callback)

    fun beginPushViewing(scope: TransportScope, threadId: String): Closeable =
        nativeRuntime.beginViewing(scope, threadId)

    fun onFcmToken(token: String) {
        if (::nativeRuntime.isInitialized) nativeRuntime.onFcmToken(token)
    }

    fun ingestRemoteNotificationIntent(intent: Intent?): Boolean =
        AndroidRemotePushIntent.ingest(intent, notificationRoutes)

    fun browseActivity(scope: TransportScope): StateFlow<Map<String, BrowseThreadActivity>> =
        nativeRuntime.browseActivity(scope)

    fun saveCollapsedWorkspaceIds(connectionId: String, workspaceIds: Set<String>) {
        nativeRuntime.saveCollapsedWorkspaceIds(connectionId, workspaceIds)
    }

    fun savePreference(key: String, value: String) = nativeRuntime.savePreference(key, value)

    fun refreshLiveStatuses(lease: app.switchboard.mobile.data.remote.ReadyClientLease) =
        nativeRuntime.refreshLiveStatuses(lease)

    fun seedPendingRequests(
        scope: TransportScope,
        threadId: String,
        pending: List<app.switchboard.mobile.protocol.JsonObject>,
    ) = nativeRuntime.seedPendingRequests(scope, threadId, pending)

    val followUpDefault: StateFlow<app.switchboard.mobile.domain.thread.TurnDelivery>
        get() = nativeRuntime.followUpDefault

    fun setFollowUpDefault(value: app.switchboard.mobile.domain.thread.TurnDelivery) =
        nativeRuntime.setFollowUpDefault(value)

    val phoneLiveRun: StateFlow<Boolean>
        get() = nativeRuntime.phoneLiveRun

    fun setPhoneLiveRun(value: Boolean) = nativeRuntime.setPhoneLiveRun(value)
}
