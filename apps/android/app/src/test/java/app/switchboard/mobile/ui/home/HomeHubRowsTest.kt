package app.switchboard.mobile.ui.home

import androidx.activity.ComponentActivity
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.junit4.createAndroidComposeRule
import androidx.compose.ui.test.onNodeWithContentDescription
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import app.switchboard.mobile.platform.google.GoogleAccountPresentation
import app.switchboard.mobile.ui.connections.ConnectionsLoadState
import app.switchboard.mobile.ui.connections.ConnectionsPresenter
import app.switchboard.mobile.ui.theme.SwitchboardTheme
import org.junit.Assert.assertEquals
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config

/** Home draws one row per parent, with its children under a caret. Rules in `HomePresenter`. */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34], qualifiers = "w411dp-h891dp-xxhdpi")
class HomeHubRowsTest {
    @get:Rule
    val compose = createAndroidComposeRule<ComponentActivity>()

    private val opened = mutableListOf<String>()

    private fun row(
        id: String,
        title: String,
        status: HomeRecentStatus?,
        children: List<HomeRecentRow> = emptyList(),
    ) = HomeRecentRow(
        connectionId = "mac",
        connectionLabel = "Studio Mac",
        threadId = id,
        title = title,
        projectPath = "/repo",
        projectName = "repo",
        provider = "claude-code",
        worktreePath = null,
        worktreeBranch = null,
        startedAt = 1_000,
        status = status,
        unread = 0,
        children = children,
    )

    private fun show(vararg items: HomeRecentRow) {
        compose.setContent {
            SwitchboardTheme {
                HomeScreen(
                    recents = HomeRecentsPage(items.toList(), items.size),
                    machines = ConnectionsPresenter.present(
                        ConnectionsLoadState.Ready(emptyList()),
                        requireEncryption = true,
                    ),
                    googleAccount = GoogleAccountPresentation.SignedOut,
                    onRecent = { opened += it.threadId },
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
    }

    @Test
    fun foldsWorkingChildrenUnderTheParentRow() {
        show(
            row(
                "parent",
                "Ship the release",
                HomeRecentStatus.Working,
                children = listOf(
                    row("child-1", "Update the changelog", HomeRecentStatus.Working),
                    row("child-2", "Re-render the screenshots", HomeRecentStatus.Working),
                ),
            ),
        )

        compose.onNodeWithText("Ship the release").assertIsDisplayed()
        compose.onNodeWithText("2 children · 2 working · repo", substring = true).assertIsDisplayed()
        compose.onNodeWithText("Update the changelog").assertDoesNotExist()

        compose.onNodeWithContentDescription("Children of Ship the release").performClick()
        compose.onNodeWithText("Update the changelog").assertIsDisplayed()
        compose.onNodeWithText("Re-render the screenshots").assertIsDisplayed()

        compose.onNodeWithText("Update the changelog").performClick()
        assertEquals(listOf("child-1"), opened)
    }

    @Test
    fun opensOnItsOwnWhenAChildWaitsForTheUser() {
        show(
            row(
                "parent",
                "Ship the release",
                HomeRecentStatus.Approval,
                children = listOf(
                    row("child-1", "Update the changelog", HomeRecentStatus.Approval),
                    row("child-2", "Re-render the screenshots", HomeRecentStatus.Working),
                ),
            ),
        )

        compose.onNodeWithText("2 children · 1 needs you · 1 working · repo", substring = true)
            .assertIsDisplayed()
        compose.onNodeWithText("Update the changelog").assertIsDisplayed()
    }
}
