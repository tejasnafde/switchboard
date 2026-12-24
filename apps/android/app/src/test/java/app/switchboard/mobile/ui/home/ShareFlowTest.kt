package app.switchboard.mobile.ui.home

import android.content.Intent
import android.graphics.Bitmap
import android.graphics.Canvas
import android.graphics.Color
import android.graphics.LinearGradient
import android.graphics.Paint
import android.graphics.Shader
import android.net.Uri
import android.os.Handler
import android.os.Looper
import android.view.View
import androidx.activity.ComponentActivity
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.junit4.StateRestorationTester
import androidx.compose.ui.test.junit4.createAndroidComposeRule
import androidx.compose.ui.test.onAllNodesWithText
import androidx.compose.ui.test.onNodeWithContentDescription
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performTextInput
import app.switchboard.mobile.data.composer.ComposerDraftCoordinator
import app.switchboard.mobile.data.composer.ComposerFileUploader
import app.switchboard.mobile.data.local.OfflineSnapshot
import app.switchboard.mobile.data.outbox.OutboxImageMaterialization
import app.switchboard.mobile.data.outbox.OutboxRuntime
import app.switchboard.mobile.data.remote.BrowseSnapshotSeed
import app.switchboard.mobile.data.remote.BrowseSnapshotStore
import app.switchboard.mobile.data.remote.PhoneDemoTestFixture
import app.switchboard.mobile.data.remote.ReadyClientLease
import app.switchboard.mobile.domain.composer.ComposerAttachment
import app.switchboard.mobile.domain.composer.ComposerDraft
import app.switchboard.mobile.domain.composer.ComposerDraftKey
import app.switchboard.mobile.domain.composer.ComposerImageSource
import app.switchboard.mobile.domain.connection.ConnectionRuntimeState
import app.switchboard.mobile.domain.connection.ConnectionStatus
import app.switchboard.mobile.domain.remote.Conversation
import app.switchboard.mobile.domain.remote.Project
import app.switchboard.mobile.domain.remote.Workspace
import app.switchboard.mobile.platform.outbox.AndroidComposerAttachmentStager
import app.switchboard.mobile.platform.protocol.Cancelable
import app.switchboard.mobile.platform.protocol.TransportScheduler
import app.switchboard.mobile.platform.share.ShareInbox
import app.switchboard.mobile.platform.share.SharedContent
import app.switchboard.mobile.platform.share.clearFileProviderCache
import app.switchboard.mobile.runtime.DurableComposerRuntime
import app.switchboard.mobile.runtime.DurableComposerRuntimeUploadTest
import app.switchboard.mobile.ui.SwitchboardApp
import app.switchboard.mobile.ui.connections.ConnectionsLoadState
import app.switchboard.mobile.ui.connections.ConnectionsPresenter
import app.switchboard.mobile.ui.navigation.PhoneDemoController
import app.switchboard.mobile.ui.navigation.PhoneDemoNavigationRuntime
import app.switchboard.mobile.ui.navigation.RootNavigationRuntime
import app.switchboard.mobile.ui.theme.SwitchboardTheme
import java.io.ByteArrayOutputStream
import java.io.File
import java.time.Duration
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.Shadows.shadowOf
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode

/**
 * A share through the real navigation, on the demo machine with a real
 * composer. With SB_UI_SHOTS_DIR set it also draws the picker and the filled
 * composer there.
 */
@RunWith(RobolectricTestRunner::class)
@GraphicsMode(GraphicsMode.Mode.NATIVE)
@Config(sdk = [34], qualifiers = "w411dp-h891dp-xxhdpi", application = android.app.Application::class)
class ShareFlowTest {
    @get:Rule
    val compose = createAndroidComposeRule<ComponentActivity>()

    private class MainLooperScheduler : TransportScheduler {
        private val handler = Handler(Looper.getMainLooper())

        override fun schedule(delayMs: Long, block: () -> Unit): Cancelable {
            val runnable = Runnable(block)
            handler.postDelayed(runnable, delayMs)
            return Cancelable { handler.removeCallbacks(runnable) }
        }
    }

    private val outDir = System.getenv("SB_UI_SHOTS_DIR")?.takeIf(String::isNotBlank)
    private val inbox by lazy { ShareInbox(compose.activity, copyOn = { copyOn(it) }) }
    private var copyOn: (() -> Unit) -> Unit = { it() }
    private val drafts = DurableComposerRuntimeUploadTest.MemoryDraftStore()
    private val runtime by lazy {
        TestRuntime(
            demo = PhoneDemoController(
                readFixture = PhoneDemoTestFixture::json,
                newScheduler = { MainLooperScheduler() to {} },
                log = { _, _ -> },
            ).start()!!,
            composer = DurableComposerRuntime(
                coordinator = ComposerDraftCoordinator(
                    drafts,
                    AndroidComposerAttachmentStager(compose.activity),
                ),
                outbox = OutboxRuntime(
                    store = sent,
                    attachmentStager = DurableComposerRuntimeUploadTest.PassThroughStager,
                    imageMaterializer = { OutboxImageMaterialization.Success(emptyList()) },
                    clients = { null },
                    capabilities = { null },
                    clock = { 1L },
                    scheduler = DurableComposerRuntimeUploadTest.NoScheduler,
                    ids = { "origin" },
                    observer = DurableComposerRuntimeUploadTest.SilentObserver,
                ).also { it.onStartupReady() },
            ),
        )
    }
    private val sent = DurableComposerRuntimeUploadTest.FakeOutboxStore()

    @Before
    fun setUp() = clearFileProviderCache()

    @After
    fun tearDown() = runtime.composer.close()

    private fun settle(ms: Long = 1_000) {
        shadowOf(Looper.getMainLooper()).idleFor(Duration.ofMillis(ms))
        compose.waitForIdle()
    }

    private fun waitFor(what: String, met: () -> Boolean) {
        repeat(200) {
            if (met()) return
            settle(50)
            Thread.sleep(5)
        }
        throw AssertionError("$what never happened")
    }

    private fun shows(text: String) = compose.onAllNodesWithText(text, substring = true).fetchSemanticsNodes().isNotEmpty()

    private fun share(text: String?, vararg files: Pair<String, ByteArray>) {
        val uris = files.map { (name, bytes) ->
            Uri.parse("content://com.example.files/$name").also { uri ->
                shadowOf(compose.activity.contentResolver).registerInputStreamSupplier(uri) { bytes.inputStream() }
            }
        }
        val intent = Intent(Intent.ACTION_SEND_MULTIPLE).setType("*/*")
        text?.let { intent.putExtra(Intent.EXTRA_TEXT, it) }
        intent.putParcelableArrayListExtra(Intent.EXTRA_STREAM, ArrayList(uris))
        inbox.onIntent(intent, restored = false)
        settle()
    }

    private fun setApp(connections: ConnectionsLoadState = runtime.demo.connections): StateRestorationTester =
        StateRestorationTester(compose).also { tester ->
            tester.setContent {
                SwitchboardTheme {
                    SwitchboardApp(connectionsState = connections, navigationRuntime = runtime, shareInbox = inbox)
                }
            }
            settle()
        }

    private fun shot(name: String) {
        File(outDir ?: return).mkdirs()
        val view: View = compose.activity.window.decorView
        val bitmap = Bitmap.createBitmap(view.width, view.height, Bitmap.Config.ARGB_8888)
        view.draw(Canvas(bitmap))
        File(outDir, "$name.png").outputStream().use { bitmap.compress(Bitmap.CompressFormat.PNG, 100, it) }
    }

    private fun photo(): ByteArray {
        val bitmap = Bitmap.createBitmap(800, 600, Bitmap.Config.ARGB_8888)
        val paint = Paint().apply {
            shader = LinearGradient(0f, 0f, 800f, 600f, Color.rgb(240, 150, 70), Color.rgb(40, 70, 140), Shader.TileMode.CLAMP)
        }
        Canvas(bitmap).drawRect(0f, 0f, 800f, 600f, paint)
        return ByteArrayOutputStream().also { bitmap.compress(Bitmap.CompressFormat.JPEG, 90, it) }.toByteArray()
    }

    private fun draft(): ComposerDraft? = runtime.composerDrafts.value.values.singleOrNull()

    @Test
    fun `a picked chat gets the text below its draft and the image, once, and nothing is sent`() {
        val tester = setApp()
        waitFor("the demo chats") { shows(CHAT) }
        compose.onNodeWithText(CHAT).performClick()
        settle()
        val key = ComposerDraftKey(runtime.demo.connectionId, threadIdOf(CHAT))
        runtime.composer.save(ComposerDraft(key, text = "Match this layout."))

        share("https://example.com/design", "design.jpg" to photo())
        waitFor("the picker") { shows("Add to a chat") && shows(CHAT) }
        compose.onNodeWithText("New chat").assertIsDisplayed()
        shot("ac-android-share-picker-dark")
        // Recreated with the picker open: still one share, still the picker.
        tester.emulateSavedInstanceStateRestore()
        settle()
        waitFor("the picker again") { shows("Add to a chat") && shows(CHAT) }
        compose.onNodeWithText(CHAT).performClick()
        waitFor("the image in the draft") { draft()?.attachments?.size == 1 && !runtime.composerUploading(key) }
        settle()

        assertEquals(key, draft()?.key)
        assertEquals("Match this layout.\n\nhttps://example.com/design", draft()?.text)
        assertTrue(shows("https://example.com/design"))
        shot("ac-android-share-composer-dark")

        tester.emulateSavedInstanceStateRestore()
        settle()
        assertEquals("Match this layout.\n\nhttps://example.com/design", draft()?.text)
        assertEquals(1, draft()?.attachments?.size)
        assertNull(inbox.pending.value)
        assertTrue(sent.inserted.isEmpty())
    }

    @Test
    fun `search narrows the chats and cancel drops the share`() {
        setApp()
        share("a note")
        waitFor("the picker") { shows(CHAT) }
        compose.onNodeWithContentDescription("Search chats").performTextInput("pagination")
        settle()
        assertTrue(shows("Add pagination to the orders table"))
        assertTrue(!shows(CHAT))

        compose.onNodeWithContentDescription("Cancel").performClick()
        settle()
        assertNull(inbox.pending.value)
        assertTrue(!shows("Add to a chat"))
        assertTrue(runtime.composerDrafts.value.isEmpty())
    }

    @Test
    fun `new chat goes to the project, then the new session form`() {
        setApp()
        share("a note")
        waitFor("the picker") { shows("New chat") }
        compose.onNodeWithText("New chat").performClick()
        val project = runtime.demo.fixture.projectName
        waitFor("the projects") { shows(project) }
        compose.onAllNodesWithText(project)[0].performClick()
        waitFor("the form") { shows("What you shared goes in the message box when the chat opens.") }
        assertNotNull(inbox.pending.value)
    }

    @Test
    fun `an unpaired phone shows the pairing state and keeps the share`() {
        setApp(ConnectionsLoadState.Ready(emptyList()))
        share("a note")
        waitFor("the pairing state") { shows("Nothing paired yet") }
        assertTrue(shows("a note"))
        shot("ac-android-share-not-paired-dark")
        compose.onNodeWithText("Add").performClick()
        settle()
        assertEquals("a note", inbox.pending.value?.text)
    }

    @Test
    fun `files wait for an offline computer, text does not`() {
        setApp()
        waitFor("the demo chats") { shows(CHAT) }
        runtime.goOffline()
        share("a note", "spec.pdf" to byteArrayOf(1))
        waitFor("the saved chats") { shows(CHAT) }
        compose.onNodeWithText(CHAT).performClick()
        settle()
        assertTrue(shows("is offline. Files can be added when it is connected."))
        shot("ac-android-share-offline-dark")
        assertNotNull(inbox.pending.value)

        share("only text")
        compose.onNodeWithText(CHAT).performClick()
        settle()
        assertEquals("only text", draft()?.text)
        assertNull(inbox.pending.value)
    }

    @Test
    fun `no chat can be picked until the files are copied`() {
        var copy: (() -> Unit)? = null
        copyOn = { copy = it }
        setApp()
        waitFor("the demo chats") { shows(CHAT) }
        share("a note", "design.jpg" to photo())
        waitFor("the copy") { shows("Reading the shared items") }
        assertTrue(!shows("New chat"))
        assertTrue(!shows(CHAT))

        copy!!()
        waitFor("the chats") { shows("New chat") && shows(CHAT) }
        compose.onNodeWithText(CHAT).performClick()
        waitFor("the image in the draft") { draft()?.attachments?.size == 1 }
        assertEquals("a note", draft()?.text)
    }

    @Test
    fun `a share whose text could not be saved stays in the picker`() {
        setApp()
        share("a note", "design.jpg" to photo())
        waitFor("the picker") { shows(CHAT) }
        drafts.failSave = true
        compose.onNodeWithText(CHAT).performClick()
        settle()
        assertTrue(shows("Add to a chat"))
        assertTrue(shows("The text could not be saved in that chat. Try again."))
        assertEquals("a note", inbox.pending.value?.text)
        assertEquals("a note", ShareInbox(compose.activity).pending.value?.text)
        assertNull(draft())

        drafts.failSave = false
        compose.onNodeWithText(CHAT).performClick()
        waitFor("the image in the draft") { draft()?.attachments?.size == 1 }
        assertEquals("a note", draft()?.text)
        assertNull(inbox.pending.value)
    }

    @Test
    fun `search finds a chat when every chat is snoozed`() {
        val row = HomeRecentRow(
            connectionId = "demo", connectionLabel = "Demo", threadId = "t", title = "Sleeping chat", projectPath = "/p",
            projectName = "p", provider = "codex", worktreePath = null, worktreeBranch = null, startedAt = 1, status = null, unread = 0,
        )
        val machines = ConnectionsPresenter.present(runtime.demo.connections, requireEncryption = false)
        var typed = ""
        compose.setContent {
            SwitchboardTheme {
                SharePickerScreen(
                    shared = SharedContent("id", text = "a note"),
                    recents = HomeRecentsPage(emptyList(), 0, snoozed = listOf(row)),
                    machines = machines, query = "", onQuery = { typed = it }, notice = null,
                    onNewChat = {}, onRecent = {}, onShowMore = {}, onAddMachine = {}, onRetryMachines = {}, onCancel = {},
                )
            }
        }
        settle()
        assertTrue(shows("Your chats are snoozed. Search to find one."))
        compose.onNodeWithContentDescription("Search chats").performTextInput("sleep")
        assertEquals("sleep", typed)
    }

    private fun threadIdOf(title: String): String =
        runtime.saved.projects.flatMap(Project::sessions).first { it.title == title }.id

    /** The demo machine with a real composer, a saved project list, and a way to drop the connection. */
    private class TestRuntime(
        val demo: PhoneDemoNavigationRuntime,
        val composer: DurableComposerRuntime,
    ) : RootNavigationRuntime by demo {
        var saved = BrowseSnapshotSeed()
        private var online = true
        private val status = MutableStateFlow(demo.statuses.value)
        override val statuses: StateFlow<Map<String, ConnectionRuntimeState>> = status
        override val composerDrafts = composer.drafts
        override val composerErrors = composer.errors
        override val composerUploads = composer.uploads

        fun goOffline() {
            online = false
            status.value = status.value.mapValues { it.value.copy(status = ConnectionStatus.Disconnected) }
        }

        override fun lease(connectionId: String): ReadyClientLease? = demo.lease(connectionId).takeIf { online }

        override fun browseSnapshotStore(snapshot: OfflineSnapshot) = object : BrowseSnapshotStore {
            override fun load(connectionId: String) = saved
            override fun saveProjects(connectionId: String, projects: List<Project>) {
                saved = saved.copy(projects = projects)
            }
            override fun saveWorkspaces(connectionId: String, workspaces: List<Workspace>) = Unit
            override fun saveConversations(connectionId: String, projectPath: String, conversations: List<Conversation>) = Unit
        }

        override fun saveComposerDraft(draft: ComposerDraft) = composer.save(draft)
        override fun saveComposerText(draft: ComposerDraft, added: List<ComposerAttachment>) = composer.saveText(draft, added)
        override fun appendComposerTextBlocking(key: ComposerDraftKey, text: String) = composer.appendTextBlocking(key, text)
        override fun composerUploading(key: ComposerDraftKey) = composer.uploading(key)
        override fun addComposerImages(key: ComposerDraftKey, sources: List<ComposerImageSource>, uploader: ComposerFileUploader?) =
            composer.addAttachments(key, sources, uploader)
    }

    private companion object {
        const val CHAT = "Retry uploads when a signed URL expires"
    }
}
