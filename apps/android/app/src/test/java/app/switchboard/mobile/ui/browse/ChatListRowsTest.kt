package app.switchboard.mobile.ui.browse

import android.graphics.Bitmap
import android.graphics.Canvas
import android.view.View
import androidx.activity.ComponentActivity
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.junit4.createAndroidComposeRule
import androidx.compose.ui.test.onNodeWithContentDescription
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import app.switchboard.mobile.data.local.OfflineSnapshot
import app.switchboard.mobile.domain.remote.Conversation
import app.switchboard.mobile.protocol.JsonObject
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.ui.Modifier
import app.switchboard.mobile.ui.theme.Background
import app.switchboard.mobile.ui.theme.SwitchboardTheme
import java.io.File
import org.junit.Assert.assertEquals
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode

/**
 * The project chat list: a parent is one row with its children under a caret,
 * times are relative, and no row carries a chevron. With SB_UI_SHOTS_DIR set it
 * also draws the screen for review, as `HomeRecentsScreenshotTest` does.
 */
@RunWith(RobolectricTestRunner::class)
@GraphicsMode(GraphicsMode.Mode.NATIVE)
@Config(sdk = [34], qualifiers = "w360dp-h640dp-xxhdpi")
class ChatListRowsTest {
    @get:Rule
    val compose = createAndroidComposeRule<ComponentActivity>()

    private val opened = mutableListOf<String>()

    private val now = System.currentTimeMillis()

    private fun conversation(id: String, title: String, minutesAgo: Long, parentId: String? = null) = Conversation(
        id = id,
        projectPath = "/repo",
        agentType = "claude-code",
        sessionId = null,
        title = title,
        createdAt = now - minutesAgo * 60_000,
        updatedAt = now - minutesAgo * 60_000,
        worktreePath = null,
        worktreeBranch = null,
        raw = JsonObject(linkedMapOf()),
        hubParentId = parentId,
    )

    private fun show(
        conversations: List<Conversation>,
        activity: Map<String, BrowseThreadActivity> = emptyMap(),
    ) {
        compose.setContent {
            SwitchboardTheme {
                Box(modifier = Modifier.fillMaxSize().background(Background)) {
                    BrowseScreen(
                        state = BrowseState(
                            connectionId = "mac",
                            connectionLabel = "Studio Mac",
                            offlineSnapshot = emptySnapshot(),
                            projects = BrowseLoadState.Ready(emptyList()),
                            conversationsByProject = mapOf(
                                "/repo" to BrowseLoadState.Ready(conversations.map { BrowseConversationRecord(it) }),
                            ),
                            threadActivity = activity,
                        ),
                        route = BrowseRoute.Conversations("/repo", "repo"),
                        onProjectTap = {},
                        onSessionTap = { opened += it.id },
                        onRetry = {},
                        onBack = {},
                    )
                }
            }
        }
        compose.waitForIdle()
    }

    @Test
    fun foldsChildrenUnderTheParentAndKeepsTheTimesShort() {
        show(
            listOf(
                conversation("parent", "Ship the 0.9 release", minutesAgo = 180),
                conversation("child-1", "Update the changelog", minutesAgo = 6, parentId = "parent"),
                conversation("other", "Draft the release notes", minutesAgo = 2_900),
            ),
            activity = mapOf("child-1" to BrowseThreadActivity(status = "running", unread = 0)),
        )

        compose.onNodeWithText("Ship the 0.9 release").assertIsDisplayed()
        compose.onNodeWithText("1 child · 1 working").assertIsDisplayed()
        // A card on a child is counted, not named twice.
        compose.onNodeWithText("Waiting on your approval", substring = true).assertDoesNotExist()
        compose.onNodeWithText("Update the changelog").assertDoesNotExist()
        // Relative, never "10/23/26, 9:04 AM".
        compose.onNodeWithText("6m", useUnmergedTree = true).assertIsDisplayed()
        compose.onNodeWithText("2d", useUnmergedTree = true).assertIsDisplayed()

        compose.onNodeWithContentDescription("Children of Ship the 0.9 release").performClick()
        compose.onNodeWithText("Update the changelog").assertIsDisplayed()
        compose.onNodeWithText("Update the changelog").performClick()
        assertEquals(listOf("child-1"), opened)
    }

    @Test
    fun drawsTheChatList() {
        val outDir = System.getenv("SB_UI_SHOTS_DIR")?.takeIf(String::isNotBlank) ?: return
        File(outDir).mkdirs()
        show(
            listOf(
                conversation("approval", "Retry uploads when a signed URL expires", minutesAgo = 2),
                conversation("parent", "Ship the 0.9 release", minutesAgo = 180),
                conversation("child-1", "Update the changelog", minutesAgo = 6, parentId = "parent"),
                conversation("child-2", "Re-render the store screenshots", minutesAgo = 9, parentId = "parent"),
                conversation("long", "Fix rounding in invoice totals, then check the ledger export", minutesAgo = 190),
                conversation("idle", "Draft the release notes", minutesAgo = 2_900),
            ),
            activity = mapOf(
                "approval" to BrowseThreadActivity(
                    status = "idle",
                    unread = 0,
                    attention = BrowseThreadAttention.Approval,
                ),
                "child-1" to BrowseThreadActivity(
                    status = "idle",
                    unread = 0,
                    attention = BrowseThreadAttention.Approval,
                ),
                "child-2" to BrowseThreadActivity(status = "running", unread = 0),
                "long" to BrowseThreadActivity(
                    status = "idle",
                    unread = 2,
                    preview = "Rounded every total to two decimals and added a test",
                ),
            ),
        )

        val view: View = compose.activity.window.decorView
        val bitmap = Bitmap.createBitmap(view.width, view.height, Bitmap.Config.ARGB_8888)
        view.draw(Canvas(bitmap))
        File(outDir, "chat-list.png").outputStream().use { bitmap.compress(Bitmap.CompressFormat.PNG, 100, it) }
    }

    private fun emptySnapshot() = OfflineSnapshot(
        connections = emptyList(),
        credentialRefs = emptyList(),
        nativeCredentialRefs = emptyList(),
        preferences = emptyList(),
        threadPreferences = emptyList(),
        collapsedWorkspaces = emptyList(),
        cachedThreads = emptyList(),
        feedRows = emptyList(),
        outbox = emptyList(),
        outboxAttachments = emptyList(),
        replayStates = emptyList(),
        pendingControlActions = emptyList(),
        quarantinedRecords = emptyList(),
    )
}
