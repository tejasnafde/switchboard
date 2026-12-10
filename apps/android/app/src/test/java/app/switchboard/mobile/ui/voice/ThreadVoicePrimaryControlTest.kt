package app.switchboard.mobile.ui.voice

import androidx.activity.ComponentActivity
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.test.junit4.createAndroidComposeRule
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.performTouchInput
import app.switchboard.mobile.domain.voice.VoiceComposerControllerState
import app.switchboard.mobile.domain.voice.VoiceDraft
import app.switchboard.mobile.domain.voice.VoiceSessionState
import app.switchboard.mobile.ui.theme.SwitchboardTheme
import org.junit.Assert.assertEquals
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34], qualifiers = "w411dp-h891dp-xxhdpi")
class ThreadVoicePrimaryControlTest {
    @get:Rule
    val compose = createAndroidComposeRule<ComponentActivity>()

    /**
     * A send while the agent runs turns the button into Stop, typing turns it
     * back into Send, and the next tap must send (it crashed the app with
     * "LayoutCoordinate operations are only valid when isAttached is true").
     */
    @Test
    fun aSecondSendWhileTheAgentRunsSends() {
        var canSend by mutableStateOf(true)
        var running by mutableStateOf(false)
        var sends = 0
        val voice = VoiceComposerBinding(
            state = VoiceComposerControllerState(VoiceSessionState(VoiceDraft("", revision = 0)), available = true),
            start = {}, stop = {}, cancel = {}, lock = {}, userEdited = {}, openNoticeAction = { false },
        )
        compose.setContent {
            SwitchboardTheme {
                ThreadVoicePrimaryControl(
                    voice = voice,
                    canSend = canSend,
                    agentRunning = running,
                    enabled = true,
                    onSend = {
                        sends += 1
                        canSend = false
                        running = true
                    },
                    onStopAgent = {},
                    modifier = Modifier.testTag("primary"),
                )
            }
        }
        repeat(3) {
            compose.onNodeWithTag("primary").performTouchInput { down(center); up() }
            compose.waitForIdle()
            canSend = true
            compose.waitForIdle()
        }
        assertEquals(3, sends)
    }
}
