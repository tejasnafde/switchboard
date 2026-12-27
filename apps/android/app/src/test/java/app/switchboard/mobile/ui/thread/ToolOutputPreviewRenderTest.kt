package app.switchboard.mobile.ui.thread

import androidx.activity.ComponentActivity
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.junit4.createAndroidComposeRule
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import app.switchboard.mobile.data.remote.ToolOutputRef
import app.switchboard.mobile.domain.thread.FeedItem
import app.switchboard.mobile.protocol.JsonObject
import app.switchboard.mobile.protocol.JsonString
import app.switchboard.mobile.ui.theme.SwitchboardTheme
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34], qualifiers = "w411dp-h891dp-xxhdpi")
class ToolOutputPreviewRenderTest {
    @get:Rule
    val compose = createAndroidComposeRule<ComponentActivity>()

    private val start = "x".repeat(2_000) + "\u2026"

    private fun row(id: String, output: String = start): ThreadRowPresentation.Tool {
        val input = JsonObject(linkedMapOf("command" to JsonString("npm test")))
        val tool = FeedItem.Tool(id, "B", "Bash", input, output, "done", preview = true)
        return ThreadPresenter.feedRows(listOf(tool)).single() as ThreadRowPresentation.Tool
    }

    @Test
    fun aRowKnowsWhereItsRestIsRead() {
        assertEquals(ToolOutputRef("", "B"), row("t-B").rest)
        assertEquals(ToolOutputRef("m-t-1", "B"), row("h-m-t-1-t-B").rest)
        // Only the input was cut.
        assertNull(row("t-B", output = "ok").rest)
    }

    @Test
    fun openingTheRowLoadsTheRestAndAFailureOffersItAgain() {
        val answers = ArrayDeque(listOf(null, "all of it"))
        val asked = mutableListOf<ToolOutputRef>()
        val load: suspend (ToolOutputRef) -> String? = { ref ->
            asked += ref
            answers.removeFirst()
        }
        compose.setContent {
            CompositionLocalProvider(LocalToolOutputs provides load) { SwitchboardTheme { ToolRow(row("t-B")) } }
        }
        compose.waitForIdle()
        assertEquals(0, asked.size)

        compose.onNodeWithTag(ThreadTestTags.toolRow("t-B")).performClick()
        compose.onNodeWithText("Only the start is shown").assertIsDisplayed()
        compose.onNodeWithText("Copy output").assertDoesNotExist()

        compose.onNodeWithText("Load the rest").performClick()
        compose.onNodeWithText("all of it").assertIsDisplayed()
        compose.onNodeWithText("Copy output").assertIsDisplayed()
        assertEquals(2, asked.size)
    }

    @Test
    fun withNoMachineConnectedTheRowOffersNoLoad() {
        compose.setContent { SwitchboardTheme { ToolRow(row("t-B"), initiallyExpanded = true) } }
        compose.onNodeWithText("Only the start is shown").assertIsDisplayed()
        compose.onNodeWithText("Load the rest").assertDoesNotExist()
    }
}
