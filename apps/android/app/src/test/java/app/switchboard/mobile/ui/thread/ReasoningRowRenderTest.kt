package app.switchboard.mobile.ui.thread

import androidx.activity.ComponentActivity
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.junit4.createAndroidComposeRule
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import app.switchboard.mobile.domain.thread.FeedItem
import app.switchboard.mobile.ui.theme.SwitchboardTheme
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34], qualifiers = "w411dp-h891dp-xxhdpi")
class ReasoningRowRenderTest {
    @get:Rule
    val compose = createAndroidComposeRule<ComponentActivity>()

    private fun show(text: String) {
        val row = ThreadPresenter.feedRows(listOf(FeedItem.Text("r1", "m1", text, "reasoning", true)))
            .single() as ThreadRowPresentation.Text
        compose.setContent { SwitchboardTheme { TextRow(row) } }
    }

    @Test
    fun aShortThoughtWithTrailingBlankLinesHasNoShowMore() {
        show("I am reading the file.\n\n\n\n\n")
        compose.onNodeWithText("I am reading the file.").assertIsDisplayed()
        compose.onNodeWithText("Show more").assertDoesNotExist()
    }

    @Test
    fun aLongThoughtOpensAndCloses() {
        show((1..9).joinToString("\n") { "line $it" })
        compose.onNodeWithText("Show more").performClick()
        compose.onNodeWithText("Show less").performClick()
        compose.onNodeWithText("Show more").assertIsDisplayed()
    }
}
