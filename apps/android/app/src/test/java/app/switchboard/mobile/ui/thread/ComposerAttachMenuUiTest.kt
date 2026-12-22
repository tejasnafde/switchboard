package app.switchboard.mobile.ui.thread

import androidx.activity.ComponentActivity
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.junit4.createAndroidComposeRule
import androidx.compose.ui.test.onNodeWithContentDescription
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import app.switchboard.mobile.ui.theme.SwitchboardTheme
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34])
class ComposerAttachMenuUiTest {
    @get:Rule
    val compose = createAndroidComposeRule<ComponentActivity>()

    @Test
    fun attachOffersPhotosCameraAndFiles() {
        compose.setContent {
            SwitchboardTheme { ComposerAttachMenu(enabled = true, onUris = {}, onNotice = {}) }
        }
        compose.onNodeWithContentDescription("Attach file").performClick()
        listOf("Photos", "Camera", "Files").forEach { compose.onNodeWithText(it).assertIsDisplayed() }
    }
}
