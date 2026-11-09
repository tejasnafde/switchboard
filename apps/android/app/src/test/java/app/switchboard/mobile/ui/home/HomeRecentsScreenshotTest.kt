package app.switchboard.mobile.ui.home

import android.graphics.Bitmap
import android.graphics.Canvas
import android.view.View
import androidx.activity.ComponentActivity
import androidx.compose.ui.test.junit4.createAndroidComposeRule
import app.switchboard.mobile.platform.google.GoogleAccountPresentation
import app.switchboard.mobile.ui.connections.ConnectionsLoadState
import app.switchboard.mobile.ui.connections.ConnectionsPresenter
import app.switchboard.mobile.ui.theme.SwitchboardTheme
import java.io.File
import org.junit.Assume.assumeTrue
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode

/**
 * Draws Home Recents with one row of every state, for review. Skipped unless
 * SB_UI_SHOTS_DIR names an output folder:
 *
 *   SB_UI_SHOTS_DIR=/tmp/ui-shots ./gradlew :app:testDebugUnitTest \
 *     --tests '*HomeRecentsScreenshotTest' --max-workers=2
 */
@RunWith(RobolectricTestRunner::class)
@GraphicsMode(GraphicsMode.Mode.NATIVE)
@Config(sdk = [34], qualifiers = "w360dp-h640dp-xxhdpi")
class HomeRecentsScreenshotTest {
    @get:Rule
    val compose = createAndroidComposeRule<ComponentActivity>()

    private val outDir = System.getenv("SB_UI_SHOTS_DIR")?.takeIf(String::isNotBlank)

    private val now = System.currentTimeMillis()

    private fun row(
        id: String,
        title: String,
        status: HomeRecentStatus?,
        minutesAgo: Long,
        unread: Int = 0,
        statusLine: String? = null,
        children: List<HomeRecentRow> = emptyList(),
    ) = HomeRecentRow(
        connectionId = "mac",
        connectionLabel = "Studio Mac",
        threadId = id,
        title = title,
        projectPath = "/repo",
        projectName = "switchboard",
        provider = "claude-code",
        worktreePath = null,
        worktreeBranch = null,
        startedAt = now - minutesAgo * 60_000,
        status = status,
        unread = unread,
        statusLine = statusLine,
        children = children,
    )

    @Test
    fun drawsOneRowOfEveryState() {
        assumeTrue("set SB_UI_SHOTS_DIR to render", outDir != null)
        File(outDir!!).mkdirs()
        // In the order HomePresenter ranks them: an open card, a failure, work, then idle.
        val rows = listOf(
            row(
                "approval",
                "Retry uploads when a signed URL expires",
                HomeRecentStatus.Approval,
                minutesAgo = 2,
                statusLine = "Waiting to run npm test -- src/billing",
            ),
            row(
                "failed",
                "Add pagination to the orders table",
                HomeRecentStatus.Failed,
                minutesAgo = 48,
                statusLine = "The build could not resolve react-query",
            ),
            row(
                "parent",
                "Ship the 0.9 release",
                HomeRecentStatus.Working,
                minutesAgo = 6,
                unread = 3,
                children = listOf(
                    row("child-1", "Update the changelog", HomeRecentStatus.Working, minutesAgo = 6),
                    row("child-2", "Re-render the store screenshots", HomeRecentStatus.Working, minutesAgo = 9),
                ),
            ),
            row(
                "unread",
                "Fix rounding in invoice totals, then check the ledger export",
                status = null,
                minutesAgo = 190,
                unread = 2,
                statusLine = "Rounded every total to two decimals and added a test",
            ),
            row("idle", "Draft the release notes", status = null, minutesAgo = 2_900),
        )
        compose.setContent {
            SwitchboardTheme {
                HomeScreen(
                    recents = HomeRecentsPage(rows, rows.size),
                    machines = ConnectionsPresenter.present(
                        ConnectionsLoadState.Ready(emptyList()),
                        requireEncryption = true,
                    ),
                    googleAccount = GoogleAccountPresentation.SignedOut,
                    onRecent = {},
                    onMachine = {},
                    onShowMore = {},
                    onManageMachines = {},
                    onAddMachine = {},
                    onGoogleAccount = {},
                    onSettings = {},
                    onRetryMachines = {},
                    onRescan = {},
                    onUseIap = {},
                    onRemoveMachine = {},
                )
            }
        }
        compose.waitForIdle()

        val view: View = compose.activity.window.decorView
        val bitmap = Bitmap.createBitmap(view.width, view.height, Bitmap.Config.ARGB_8888)
        view.draw(Canvas(bitmap))
        File(outDir, "home-recents.png").outputStream().use { bitmap.compress(Bitmap.CompressFormat.PNG, 100, it) }
    }
}
