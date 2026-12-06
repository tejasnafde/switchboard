package app.switchboard.mobile.ui.settings

import androidx.activity.ComponentActivity
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.ui.platform.LocalUriHandler
import androidx.compose.ui.platform.UriHandler
import androidx.compose.ui.test.hasScrollAction
import androidx.compose.ui.test.hasTestTag
import androidx.compose.ui.test.junit4.createAndroidComposeRule
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performScrollToNode
import app.switchboard.mobile.ui.theme.SwitchboardTheme
import org.junit.Assert.assertEquals
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config

/** Settings links the same privacy policy as the desktop and iOS. */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34], qualifiers = "w411dp-h891dp-xxhdpi")
class SettingsPrivacyPolicyTest {
    @get:Rule
    val compose = createAndroidComposeRule<ComponentActivity>()

    @Test
    fun privacyPolicyRowOpensThePolicy() {
        val opened = mutableListOf<String>()
        val handler = object : UriHandler {
            override fun openUri(uri: String) {
                opened += uri
            }
        }
        compose.setContent {
            CompositionLocalProvider(LocalUriHandler provides handler) {
                SwitchboardTheme {
                    SettingsScreen(
                        presentation = SettingsPresentation("Not connected", "No machines paired", "Version 1.0.0"),
                        onBack = {},
                        onGoogleAccount = {},
                        onManageMachines = {},
                    )
                }
            }
        }
        compose.onNode(hasScrollAction()).performScrollToNode(hasTestTag(SettingsTestTags.PRIVACY_POLICY))
        compose.onNodeWithTag(SettingsTestTags.PRIVACY_POLICY).performClick()
        assertEquals(listOf("https://tn07.dev/privacy"), opened)
    }
}
