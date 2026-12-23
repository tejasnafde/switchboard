package app.switchboard.mobile.ui.thread

import android.graphics.Bitmap
import android.graphics.Canvas
import android.graphics.LinearGradient
import android.graphics.Paint
import android.graphics.Shader
import android.view.ViewGroup
import androidx.activity.ComponentActivity
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.junit4.createAndroidComposeRule
import androidx.compose.ui.test.onNodeWithContentDescription
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import app.switchboard.mobile.domain.composer.ComposerAttachment
import app.switchboard.mobile.domain.thread.FeedItem
import app.switchboard.mobile.domain.remote.RuntimeMode
import app.switchboard.mobile.data.thread.ThreadState
import app.switchboard.mobile.ui.theme.SwitchboardTheme
import java.io.File
import org.junit.Assert.assertEquals
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode

/** The composer while a multi-photo pick is being added; writes build/composer-attachment-shots. */
@RunWith(RobolectricTestRunner::class)
@GraphicsMode(GraphicsMode.Mode.NATIVE)
@Config(sdk = [34], qualifiers = "w411dp-h891dp-xxhdpi")
class ComposerAttachmentTilesTest {
    @get:Rule
    val compose = createAndroidComposeRule<ComponentActivity>()

    @get:Rule
    val files = TemporaryFolder()

    @Test
    fun readyPhotosAndTheOnesStillComing() {
        val removed = mutableListOf<String>()
        show(attachments = listOf(photo("IMG_1.jpg", 400, 300), photo("IMG_2.jpg", 300, 400)), uploading = 2, onRemove = removed::add)
        compose.onNodeWithText("Adding 2 files. Send waits until they are ready.").assertIsDisplayed()
        compose.onNodeWithContentDescription("Remove IMG_2.jpg", useUnmergedTree = true).performClick()
        assertEquals(listOf("IMG_2.jpg"), removed)
        shot("adding")
    }

    @Test
    fun theFirstPhotoShowsATileBeforeAnyIsReady() {
        show(attachments = emptyList(), uploading = 1)
        compose.onNodeWithText("Adding 1 file. Send waits until it is ready.").assertIsDisplayed()
        shot("first")
    }

    private fun show(attachments: List<ComposerAttachment>, uploading: Int, onRemove: (String) -> Unit = {}) {
        compose.setContent {
            SwitchboardTheme {
                ThreadScreen(
                    threadId = "t",
                    title = "Kitchen photos",
                    backendLabel = "Mac",
                    loadState = ThreadLoadState.Ready(ThreadState(feed = listOf(FeedItem.User("u", "Compare these photos", 1L)))),
                    onRetry = {},
                    onAction = {},
                    onBack = {},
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
                        attachments = attachments,
                        uploading = uploading,
                    ),
                    onRemoveImage = onRemove,
                )
            }
        }
    }

    private fun photo(name: String, width: Int, height: Int): ComposerAttachment {
        val bitmap = Bitmap.createBitmap(width, height, Bitmap.Config.ARGB_8888)
        val paint = Paint().apply {
            shader = LinearGradient(0f, 0f, width.toFloat(), height.toFloat(), 0xFFE0A070.toInt(), 0xFF3060A0.toInt(), Shader.TileMode.CLAMP)
        }
        Canvas(bitmap).drawRect(0f, 0f, width.toFloat(), height.toFloat(), paint)
        val file = files.newFile(name)
        file.outputStream().use { bitmap.compress(Bitmap.CompressFormat.JPEG, 90, it) }
        return ComposerAttachment(name, file.absolutePath, "image/jpeg", name)
    }

    private fun shot(name: String) {
        // The thumbnails decode on another thread.
        Thread.sleep(300)
        compose.waitForIdle()
        val view = compose.activity.findViewById<ViewGroup>(android.R.id.content)
        val full = Bitmap.createBitmap(view.width, view.height, Bitmap.Config.ARGB_8888)
        view.draw(Canvas(full))
        val out = File("build/composer-attachment-shots").apply { mkdirs() }
        File(out, "$name.png").outputStream().use { full.compress(Bitmap.CompressFormat.PNG, 100, it) }
    }
}
