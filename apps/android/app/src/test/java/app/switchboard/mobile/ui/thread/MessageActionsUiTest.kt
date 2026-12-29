package app.switchboard.mobile.ui.thread

import android.graphics.Bitmap
import android.graphics.Canvas
import android.view.View
import androidx.activity.ComponentActivity
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.compose.ui.semantics.SemanticsActions
import androidx.compose.ui.test.assertIsEnabled
import androidx.compose.ui.test.assertIsNotEnabled
import androidx.compose.ui.test.click
import androidx.compose.ui.test.junit4.createAndroidComposeRule
import androidx.compose.ui.test.longClick
import androidx.compose.ui.test.onNodeWithContentDescription
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performSemanticsAction
import androidx.compose.ui.test.performTouchInput
import app.switchboard.mobile.data.thread.ThreadState
import app.switchboard.mobile.domain.composer.ComposerAttachment
import app.switchboard.mobile.domain.composer.ComposerFiles
import app.switchboard.mobile.domain.remote.RuntimeMode
import app.switchboard.mobile.domain.thread.FeedItem
import app.switchboard.mobile.ui.theme.SwitchboardTheme
import java.io.File
import org.junit.Assert.assertEquals
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode

/** Long press on a message: quote, select, copy, fork. Writes build/message-actions-shots. */
@RunWith(RobolectricTestRunner::class)
@GraphicsMode(GraphicsMode.Mode.NATIVE)
@Config(sdk = [34], qualifiers = "w411dp-h891dp-xxhdpi")
class MessageActionsUiTest {
    @get:Rule
    val compose = createAndroidComposeRule<ComponentActivity>()

    private val quotes = mutableListOf<Triple<String, String, String?>>()
    private var chips by mutableStateOf(emptyList<ComposerAttachment>())

    @Test
    fun quotesAWholeReply() {
        show()
        compose.onNodeWithText(REPLY).performTouchInput { longClick() }
        compose.onNodeWithText("Fork from here").assertExists()
        shot("1-menu")
        compose.onNodeWithText("Quote in message").performClick()
        compose.waitForIdle()
        assertEquals(listOf<Triple<String, String, String?>>(Triple("Claude", REPLY, "r1")), quotes)
        compose.onNodeWithText("Quote in message").assertDoesNotExist()
        shot("3-chip")
    }

    @Test
    fun quotesOnlyTheSelectedText() {
        show()
        compose.onNodeWithText(REPLY).performTouchInput { longClick() }
        compose.onNodeWithText("Select text").performClick()
        compose.onNodeWithContentDescription("Quote selection").assertIsNotEnabled()
        val start = REPLY.indexOf(PART)
        compose.onNodeWithContentDescription("Message text")
            .performSemanticsAction(SemanticsActions.SetSelection) { it(start, start + PART.length, false) }
        compose.onNodeWithContentDescription("Quote selection").assertIsEnabled()
        shot("2-select")
        compose.onNodeWithContentDescription("Quote selection").performClick()
        compose.waitForIdle()
        assertEquals(listOf<Triple<String, String, String?>>(Triple("Claude", PART, "r1")), quotes)
    }

    @Test
    fun anOwnMessageIsQuotedAsYouAndOneWithNoStoredIdCannotFork() {
        show()
        compose.onNodeWithText(OWN).performTouchInput { longClick() }
        compose.onNodeWithText("Fork from here").assertDoesNotExist()
        compose.onNodeWithText("Quote in message").performClick()
        compose.waitForIdle()
        assertEquals(listOf<Triple<String, String, String?>>(Triple("you", OWN, null)), quotes)
    }

    /** Links stay tappable while the words around them pass the long press on. */
    @Test
    fun aLinkInAReplyStillOpens() {
        show("[notes.md](/tmp/notes.md)")
        // Unmerged: the merged node is the whole row, whose middle is beside the link.
        compose.onNodeWithText("notes.md", useUnmergedTree = true).performTouchInput { click() }
        compose.onNodeWithText("This file is on the computer").assertExists()
    }

    private fun show(reply: String = REPLY) = compose.setContent {
        SwitchboardTheme {
            ThreadScreen(
                threadId = "t",
                title = "Monthly recap",
                backendLabel = "Mac",
                loadState = ThreadLoadState.Ready(
                    ThreadState(
                        provider = "claude",
                        feed = listOf(
                            FeedItem.User("u-live", OWN, 1L),
                            FeedItem.Text("h-r1", "r1", reply, "assistant", true),
                        ),
                    ),
                ),
                onRetry = {},
                onAction = {},
                onBack = {},
                onQuote = { agent, text, id ->
                    quotes += Triple(agent, text, id)
                    chips = chips + ComposerFiles.attachment("q", ComposerFiles.quote("q", agent, text, "t", id))
                },
                composer = ThreadComposerPresentation(
                    draft = "",
                    runtimeMode = RuntimeMode.Sandbox,
                    submitting = false,
                    interrupting = false,
                    modeChanging = false,
                    error = null,
                    controlMessage = null,
                    focusRequest = 0,
                    showInterrupt = false,
                    attachments = chips,
                ),
            )
        }
    }

    /** Every window, so a sheet is in the picture too. */
    private fun shot(name: String) {
        Thread.sleep(300)
        compose.waitForIdle()
        val manager = Class.forName("android.view.WindowManagerGlobal")
        val instance = manager.getMethod("getInstance").invoke(null)
        @Suppress("UNCHECKED_CAST")
        val views = manager.getDeclaredField("mViews").apply { isAccessible = true }.get(instance) as List<View>
        val full = Bitmap.createBitmap(views.maxOf(View::getWidth), views.maxOf(View::getHeight), Bitmap.Config.ARGB_8888)
        val canvas = Canvas(full)
        views.forEach { view ->
            val at = IntArray(2).also(view::getLocationOnScreen)
            canvas.save()
            canvas.translate(at[0].toFloat(), at[1].toFloat())
            view.draw(canvas)
            canvas.restore()
        }
        val out = File("build/message-actions-shots").apply { mkdirs() }
        File(out, "$name.png").outputStream().use { full.compress(Bitmap.CompressFormat.PNG, 100, it) }
    }

    private companion object {
        const val OWN = "Can this be a monthly thing?"
        const val PART = "nothing runs until you open it"
        const val REPLY = "Yes, monthly and on demand fits better, and it is simpler: nothing runs until you open it. Should I build it?"
    }
}
