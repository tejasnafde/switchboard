package app.switchboard.mobile.ui.thread

import android.graphics.Bitmap
import android.graphics.Canvas
import android.view.ViewGroup
import androidx.activity.ComponentActivity
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.width
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.junit4.createAndroidComposeRule
import androidx.compose.ui.test.onAllNodesWithText
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.unit.dp
import app.switchboard.mobile.domain.thread.FeedItem
import app.switchboard.mobile.domain.thread.SystemMarkers
import app.switchboard.mobile.data.thread.ThreadPendingActions
import app.switchboard.mobile.protocol.JsonObject
import app.switchboard.mobile.ui.theme.SwitchboardTheme
import java.io.File
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode

/**
 * A hub parent's turn: the two child updates the backend stored as one system
 * row, then the bubble with what the user typed. The PNG lands in
 * build/hub-update-shots/ for a person to look at; the asserts hold the rule
 * that broke, which is that no wrapper tag or transcript path reaches a row.
 */
@RunWith(RobolectricTestRunner::class)
@GraphicsMode(GraphicsMode.Mode.NATIVE)
@Config(sdk = [34], qualifiers = "w411dp-h891dp-xxhdpi")
class HubUpdateTurnRenderTest {
    @get:Rule
    val compose = createAndroidComposeRule<ComponentActivity>()

    private val marker = "[[sb:hub-update]] {\"entries\":[" +
        "{\"childId\":\"agent_1\",\"title\":\"Parser fix\",\"kind\":\"report\"," +
        "\"summary\":\"Split the blocks out; tests green.\"}," +
        "{\"childId\":\"agent_2\",\"title\":\"Event handling\",\"kind\":\"question\"," +
        "\"summary\":\"Which header should the event refresh?\"}]}"

    private val turn = listOf(
        "<switchboard-hub-update>",
        "Parser fix (settled): Split the blocks out; tests green.",
        """read_child { childId: "agent_1", at: "call_7" }""",
        "transcript: /Users/me/.claude/projects/a.jsonl",
        "",
        "Event handling (working): Which header should the event refresh?",
        """read_child { childId: "agent_2", at: "call_9" }""",
        "</switchboard-hub-update>",
        "",
        "the header one, thanks",
    ).joinToString("\n")

    @Test
    fun theUpdatesBecomeOneCardAndTheBubbleKeepsOnlyWhatTheUserTyped() {
        val rows = ThreadPresenter.feedRows(
            listOf(
                FeedItem.RawNotice("h-hubupdate_1", SystemMarkers.ROW_EVENT_TYPE, marker, JsonObject(linkedMapOf())),
                FeedItem.User("h-m2", turn, at = 2, fromTranscript = true),
            ),
        )
        val notice = rows[0] as ThreadRowPresentation.Notice
        assertEquals("Updates from child chats (2)", notice.title)
        assertEquals(
            listOf(
                "Parser fix · Reported: Split the blocks out; tests green.",
                "Event handling · Asked a question: Which header should the event refresh?",
            ),
            notice.body.split("\n"),
        )
        assertEquals("the header one, thanks", (rows[1] as ThreadRowPresentation.User).source.text)
        assertEquals(2, rows.size)

        compose.setContent {
            SwitchboardTheme {
                Column(Modifier.width(411.dp).testTag("turn")) {
                    for (row in rows) {
                        ThreadRow(
                            row = row,
                            backendLabel = "Mac",
                            selections = QuestionSelections.empty(),
                            onSelectionsChange = {},
                            pendingActions = ThreadPendingActions(),
                            onAction = {},
                            onImageOpen = {},
                            onFork = {},
                        )
                    }
                }
            }
        }
        compose.onNodeWithText("Updates from child chats (2)").assertIsDisplayed()
        compose.onNodeWithText("the header one, thanks").assertIsDisplayed()
        for (hidden in listOf("switchboard-hub-update", "read_child", ".jsonl")) {
            assertFalse(hidden, compose.onAllNodesWithText(hidden, substring = true).fetchSemanticsNodes().isNotEmpty())
        }
        val out = File("build/hub-update-shots").apply { mkdirs() }
        File(out, "parent-turn.png").outputStream().use { snapshot().compress(Bitmap.CompressFormat.PNG, 100, it) }
    }

    // captureToImage() times out under Robolectric, so draw the content view and crop to the turn.
    private fun snapshot(): Bitmap {
        val view = compose.activity.findViewById<ViewGroup>(android.R.id.content)
        val full = Bitmap.createBitmap(view.width, view.height, Bitmap.Config.ARGB_8888)
        view.draw(Canvas(full))
        val bounds = compose.onNodeWithTag("turn").fetchSemanticsNode().boundsInRoot
        return Bitmap.createBitmap(full, 0, 0, bounds.width.toInt(), bounds.height.toInt())
    }
}
