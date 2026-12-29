package app.switchboard.mobile.ui.thread

import android.graphics.Bitmap
import android.graphics.Canvas
import android.view.ActionMode
import android.view.Menu
import android.view.View
import android.view.Window
import android.widget.Magnifier
import androidx.activity.ComponentActivity
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.test.click
import androidx.compose.ui.test.junit4.createAndroidComposeRule
import androidx.compose.ui.test.longClick
import androidx.compose.ui.test.onAllNodesWithContentDescription
import androidx.compose.ui.test.onNodeWithContentDescription
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performTouchInput
import app.switchboard.mobile.data.thread.ThreadState
import app.switchboard.mobile.domain.composer.ComposerAttachment
import app.switchboard.mobile.domain.composer.ComposerFiles
import app.switchboard.mobile.domain.composer.ComposerImageSource
import app.switchboard.mobile.domain.remote.MessageImage
import app.switchboard.mobile.domain.remote.RuntimeMode
import app.switchboard.mobile.domain.thread.FeedItem
import app.switchboard.mobile.domain.thread.MessagePill
import app.switchboard.mobile.domain.thread.VisualKind
import app.switchboard.mobile.ui.theme.SwitchboardTheme
import java.io.ByteArrayOutputStream
import java.io.File
import java.util.Base64
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode
import org.robolectric.annotation.Implementation
import org.robolectric.annotation.Implements

/** A hold in a message: its words, a block, a picture, or all of it. Writes build/message-actions-shots. */
@RunWith(RobolectricTestRunner::class)
@GraphicsMode(GraphicsMode.Mode.NATIVE)
@Config(sdk = [34], qualifiers = "w411dp-h891dp-xxhdpi", shadows = [NoMagnifier::class])
class MessageActionsUiTest {
    @get:Rule
    val compose = createAndroidComposeRule<ComponentActivity>()

    private val quotes = mutableListOf<Triple<String, String, String?>>()
    private val attached = mutableListOf<ComposerImageSource>()
    private var textMenu: ActionMode? = null
    private var chips by mutableStateOf(emptyList<ComposerAttachment>())

    @Test
    fun quotesTheHeldWords() {
        show()
        words(PART).performTouchInput { longClick() }
        shot("1-words")
        assertEquals(listOf("Quote", "Copy", "Whole message", "Fork"), menuTitles())
        menu("Quote")
        assertEquals(1, quotes.size)
        assertEquals("Claude" to "r1", quotes[0].first to quotes[0].third)
        assertTrue("a word of the reply, not all of it: ${quotes[0].second}", quotes[0].second in PART.split(' '))
        shot("2-words-chip")
    }

    /** Dragging on from the hold takes the words in between, over the end of a paragraph. */
    @Test
    fun aSelectionRunsAcrossParagraphs() {
        show("First paragraph here.\n\nSecond paragraph here.")
        val second = words("Second").fetchSemanticsNode().boundsInRoot
        words("First").performTouchInput {
            down(Offset(5f, centerY))
            advanceEventTime(800)
            moveBy(Offset(20f, 0f))
            moveTo(Offset(second.width - 5f, second.center.y - words("First").fetchSemanticsNode().boundsInRoot.top))
            up()
        }
        shot("3-paragraphs")
        menu("Quote")
        assertEquals("First paragraph here.\nSecond paragraph here.", quotes.single().second)
    }

    @Test
    fun aHeldTableIsQuotedAsWritten() {
        show("Two plans:\n\n$TABLE\n\nPick one.")
        words("Plan").performTouchInput { longClick() }
        shot("4-table")
        compose.onNodeWithText("Quote").performClick()
        compose.waitForIdle()
        assertEquals("Table, 2 rows\n\n$TABLE", quotes.single().second)
        shot("5-table-chip")
    }

    @Test
    fun aHeldCodeBlockKeepsItsFence() {
        show("```kotlin\nval a = 1\nval b = 2\n```")
        words("val a").performTouchInput { longClick() }
        compose.onNodeWithText("Quote").performClick()
        compose.waitForIdle()
        assertEquals("Code, 2 lines\n\n```kotlin\nval a = 1\nval b = 2\n```", quotes.single().second)
    }

    @Test
    fun aHeldDiagramIsQuotedAsItsSource() {
        seedDrawnVisual(VisualKind.MERMAID, "graph TD\nA-->B", 160)
        show("```mermaid\ngraph TD\nA-->B\n```")
        words("Diagram").performTouchInput { longClick() }
        shot("6-diagram")
        compose.onNodeWithText("Quote").performClick()
        compose.waitForIdle()
        assertEquals("Diagram\n\n```mermaid\ngraph TD\nA-->B\n```", quotes.single().second)
    }

    @Test
    fun aHeldPictureIsAttached() {
        val png = ByteArrayOutputStream().also { out ->
            Bitmap.createBitmap(300, 200, Bitmap.Config.ARGB_8888).apply { eraseColor(0xFF3A7BD5.toInt()) }
                .compress(Bitmap.CompressFormat.PNG, 100, out)
        }.toByteArray()
        show(images = listOf(MessageImage("data:image/png;base64," + Base64.getEncoder().encodeToString(png), "image/png", "chart.png")))
        compose.waitUntil(5_000) { compose.onAllNodesWithContentDescription("chart.png").fetchSemanticsNodes().isNotEmpty() }
        compose.onNodeWithContentDescription("chart.png").performTouchInput { longClick() }
        shot("7-picture")
        compose.onNodeWithText("Quote").performClick()
        compose.waitUntil(5_000) { attached.isNotEmpty() }
        val source = attached.single()
        assertEquals("chart.png" to "image/png", source.displayName to source.mimeType)
        assertTrue(source.contentUri.startsWith("content://"))
        assertEquals(emptyList<Any>(), quotes)
    }

    /** Beside the words is the whole message. */
    @Test
    fun holdingBesideTheWordsPicksTheWholeMessage() {
        show()
        words("AGENT").performTouchInput { longClick() }
        compose.onNodeWithText("Fork from here").assertExists()
        shot("8-whole")
        compose.onNodeWithText("Quote in message").performClick()
        compose.waitForIdle()
        assertEquals(listOf<Triple<String, String, String?>>(Triple("Claude", REPLY, "r1")), quotes)
    }

    @Test
    fun anOwnMessageIsQuotedAsYouAndOneWithNoStoredIdCannotFork() {
        show()
        words(OWN).performTouchInput { longClick() }
        shot("9-own")
        assertTrue("Fork" !in menuTitles())
        menu("Whole message")
        compose.onNodeWithText("Fork from here").assertDoesNotExist()
        compose.onNodeWithText("Quote in message").performClick()
        compose.waitForIdle()
        assertEquals(listOf<Triple<String, String, String?>>(Triple("you", OWN, null)), quotes)
    }

    /** A chip in your own message is in a selection once, by its label. */
    @Test
    fun aSelectionOverAChipTakesItsLabelOnce() {
        show(own = "before [[pill:p]] after", pills = mapOf("p" to MessagePill("notes.md", "file")))
        words("before").performTouchInput {
            down(Offset(5f, centerY))
            advanceEventTime(800)
            moveBy(Offset(20f, 0f))
            moveTo(Offset(width - 5f, centerY))
            up()
        }
        menu("Quote")
        assertEquals("before notes.md after", quotes.single().second)
    }

    /** Links stay tappable while the words around them pass the long press on. */
    @Test
    fun aLinkInAReplyStillOpens() {
        show("[notes.md](/tmp/notes.md)")
        // Unmerged: the merged node is the whole row, whose middle is beside the link.
        compose.onNodeWithText("notes.md", useUnmergedTree = true).performTouchInput { click() }
        compose.onNodeWithText("This file is on the computer").assertExists()
    }

    private fun words(text: String) = compose.onNodeWithText(text, substring = true, useUnmergedTree = true)

    /** The phone's own text menu, which is a window action mode and not a Compose node. */
    private fun textMenu(): Menu {
        compose.waitForIdle()
        return checkNotNull(textMenu) { "no text menu" }.menu
    }

    private fun menuTitles() = textMenu().let { menu -> (0 until menu.size()).map { menu.getItem(it).title.toString() } }

    private fun menu(title: String) {
        val menu = textMenu()
        val item = (0 until menu.size()).map(menu::getItem).first { it.title.toString() == title }
        compose.runOnUiThread {
            menu.performIdentifierAction(item.itemId, 0)
            // Off the main looper, as the test runs it, Compose 1.11.0 opens the menu but keeps no hold of it to close it.
            textMenu?.finish()
        }
        compose.waitForIdle()
    }

    @Before
    fun watchTextMenu() {
        val window = compose.activity.window
        val callback = window.callback
        window.callback = object : Window.Callback by callback {
            override fun onActionModeStarted(mode: ActionMode?) {
                textMenu = mode
                callback.onActionModeStarted(mode)
            }
        }
    }

    private fun show(reply: String = REPLY, images: List<MessageImage> = emptyList(), own: String = OWN, pills: Map<String, MessagePill> = emptyMap()) = compose.setContent {
        SwitchboardTheme {
            ThreadScreen(
                threadId = "t",
                title = "Monthly recap",
                backendLabel = "Mac",
                loadState = ThreadLoadState.Ready(
                    ThreadState(
                        provider = "claude",
                        feed = listOf(
                            FeedItem.User("u-live", own, 1L, images = images, pillsMeta = pills),
                            FeedItem.Text("h-r1", "r1", reply, "assistant", true),
                        ),
                    ),
                ),
                onRetry = {},
                onAction = {},
                onBack = {},
                onImagesSelected = { attached += it },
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
        const val TABLE = "| Plan | Price |\n|---|---|\n| Free | 0 |\n| Pro | 8 |"
        const val REPLY = "Yes, monthly and on demand fits better, and it is simpler: nothing runs until you open it. Should I build it?"
    }
}

/** Robolectric has no surface for the selection magnifier, and closing one crashes. */
@Implements(Magnifier::class)
class NoMagnifier {
    @Implementation
    @Suppress("UNUSED_PARAMETER")
    fun show(sourceX: Float, sourceY: Float) = Unit

    @Implementation
    @Suppress("UNUSED_PARAMETER")
    fun show(sourceX: Float, sourceY: Float, magnifierX: Float, magnifierY: Float) = Unit

    @Implementation
    fun update() = Unit

    @Implementation
    fun dismiss() = Unit
}
