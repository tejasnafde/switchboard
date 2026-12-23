package app.switchboard.mobile.domain.thread

import app.switchboard.mobile.domain.reviews.ChecksRollup
import app.switchboard.mobile.domain.reviews.PrApprovals
import app.switchboard.mobile.domain.reviews.PrListData
import app.switchboard.mobile.domain.reviews.PrPerson
import app.switchboard.mobile.domain.reviews.PrRef
import app.switchboard.mobile.domain.reviews.PrSummary
import app.switchboard.mobile.domain.reviews.PrViewer
import app.switchboard.mobile.ui.theme.TextError
import app.switchboard.mobile.ui.theme.TextSuccess
import app.switchboard.mobile.ui.theme.TextPrimary
import app.switchboard.mobile.ui.thread.DETAILS_SURFACE
import app.switchboard.mobile.ui.thread.LEFT_COLOUR
import androidx.compose.ui.graphics.Color
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import app.switchboard.mobile.domain.usage.LeftTone
import app.switchboard.mobile.domain.usage.ProviderUsage
import app.switchboard.mobile.domain.usage.UsageOverage
import app.switchboard.mobile.domain.usage.UsageStatus
import app.switchboard.mobile.domain.usage.UsageWindow
import java.util.Locale
import java.util.TimeZone
import kotlin.math.pow

/** `ChatDetails`: port of the desktop's chat-details-model.ts. */
class ChatDetailsTest {
    @Test
    fun `branch shows the name, a detached HEAD, None and an ellipsis`() {
        assertEquals(DetailsValue("feat/x"), ChatDetails.branch(DetailsRead.Read(BranchName("feat/x"))))
        assertEquals(DetailsValue("Detached HEAD"), ChatDetails.branch(DetailsRead.Read(BranchName(null))))
        assertEquals(DetailsValue("None", muted = true), ChatDetails.branch(DetailsRead.Failed))
        assertEquals(DetailsValue("…", muted = true), ChatDetails.branch(DetailsRead.Reading))
    }

    @Test
    fun `changes show lines added and removed, and No changes at zero`() {
        assertEquals(ChangesValue.Lines(12, 3), ChatDetails.changes(DetailsRead.Read(DiffStat(12, 3))))
        assertEquals(
            ChangesValue.Text(DetailsValue("No changes", muted = true)),
            ChatDetails.changes(DetailsRead.Read(DiffStat(0, 0))),
        )
        assertEquals(ChangesValue.Text(DetailsValue("None", muted = true)), ChatDetails.changes(DetailsRead.Failed))
    }

    @Test
    fun `the first open PR wins over a newer merged one, with failing checks marked bad`() {
        val pr = ChatDetails.pr(
            listOf(link(7, 50, "merged"), link(5, 10)),
            list(summary(5, ChecksRollup("failure", 3, 1, 2, 0))),
        )
        assertEquals(PrValue("PR 5", listOf(PrPart("#5"), PrPart("2 checks failed", bad = true))), pr)
    }

    @Test
    fun `without the Reviews list the newest link shows its stored state and repository`() {
        assertEquals(
            PrValue("acme/app", listOf(PrPart("#4"), PrPart("merged"))),
            ChatDetails.pr(listOf(link(3, 10, "closed"), link(4, 20, "merged")), null),
        )
        assertNull(ChatDetails.pr(emptyList(), null))
        assertEquals(
            PrPart("1 check failed", bad = true),
            ChatDetails.pr(listOf(link(5, 1)), list(summary(5, ChecksRollup("failure", 1, 0, 1, 0))))?.detail?.get(1),
        )
        assertEquals(
            PrPart("checks running"),
            ChatDetails.pr(listOf(link(5, 1)), list(summary(5, ChecksRollup("pending", 1, 0, 0, 1))))?.detail?.get(1),
        )
    }

    @Test
    fun `bars list every window of the account as percent left, then the context`() {
        val bars = ChatDetails.usageBars(
            ProviderUsage(
                instanceId = "claude-acme",
                agentType = "claude-code",
                status = UsageStatus.Ok,
                windows = listOf(
                    UsageWindow("seven_day", "Weekly", "weekly", 85.0, NOW + 3 * DAY, 10080),
                    UsageWindow("five_hour", "5-hour session", "session", 91.0, NOW + 47 * MIN, 300),
                    UsageWindow("opus", "Weekly (Opus)", "model", null, null, null),
                ),
                overage = listOf(UsageOverage("credits", "Credits", enabled = true, usedPercent = null, detail = "12 available")),
            ),
            reading = false,
            contextUsed = 40.0,
            nowMs = NOW,
            locale = Locale.UK,
            zone = UTC,
        )
        assertEquals(
            listOf(
                UsageBar("5-hour", 9, LeftTone.Error, paceLeft = 16, reset = "resets in 47m"),
                UsageBar("Weekly", 15, LeftTone.Warning, paceLeft = 43, reset = "resets Mon 14 Dec"),
                UsageBar("Weekly, Opus", null, LeftTone.Neutral),
                UsageBar("Credits", null, LeftTone.Neutral, text = "12 available"),
                UsageBar("Context", 60, LeftTone.Neutral),
            ),
            bars,
        )
        assertEquals("5-hour, 9 percent left, resets in 47m", ChatDetails.barDescription(bars[0]))
        assertEquals("Credits, 12 available", ChatDetails.barDescription(bars[3]))
    }

    @Test
    fun `an agent with no limits shows only the context, a failed read one Unavailable row`() {
        fun labels(usage: ProviderUsage?, reading: Boolean = false) =
            ChatDetails.usageBars(usage, reading, contextUsed = null, nowMs = NOW).map(ChatDetails::barDescription)
        val ok = ProviderUsage("claude-code-default", "claude-code", UsageStatus.Ok)
        assertEquals(listOf("Context, unavailable"), labels(ok.copy(status = UsageStatus.NotApplicable)))
        assertEquals(listOf("Context, unavailable"), labels(ok))
        assertEquals(listOf("Context, unavailable"), labels(ProviderUsage("opencode-default", "opencode", UsageStatus.Ok)))
        assertEquals(listOf("Limits, unavailable", "Context, unavailable"), labels(null))
        assertEquals(listOf("Limits, unavailable", "Context, unavailable"), labels(ok.copy(status = UsageStatus.Error)))
        assertEquals(listOf("Limits, reading", "Context, unavailable"), labels(null, reading = true))
    }

    @Test
    fun `an agent with no plan limits shows no Limits row while reading or after a failed read`() {
        fun labels(provider: String?, reading: Boolean) =
            ChatDetails.usageBars(null, reading, contextUsed = null, nowMs = NOW, provider = provider)
                .map(ChatDetails::barDescription)
        assertEquals(listOf("Context, unavailable"), labels("opencode", reading = true))
        assertEquals(listOf("Context, unavailable"), labels("opencode", reading = false))
        assertEquals(listOf("Limits, reading", "Context, unavailable"), labels("claude", reading = true))
        assertEquals(listOf("Limits, unavailable", "Context, unavailable"), labels("codex", reading = false))
    }

    @Test
    fun `an OpenCode chat shows its plan's limits once a reading has them`() {
        val window = UsageWindow("go_rolling", "5-hour session", "session", 40.0, NOW + 3_600_000, 300)
        val usage = ProviderUsage("opencode-default", "opencode", UsageStatus.Ok, windows = listOf(window))
        val bars = ChatDetails.usageBars(usage, reading = false, contextUsed = null, nowMs = NOW, provider = "opencode")
        assertEquals(listOf(60, null), bars.map { it.left })
    }

    @Test
    fun `a chat with no profile reads its agent's seed account`() {
        assertEquals("claude-code-default", ChatDetails.defaultInstanceId("claude"))
        assertEquals("claude-code-default", ChatDetails.defaultInstanceId(null))
        assertEquals("codex-default", ChatDetails.defaultInstanceId("codex"))
    }

    @Test
    fun `the sheet's text colours read at 4_5 to 1 or better on its surface`() {
        // The app has one dark theme.
        (listOf(TextPrimary, TextSuccess, TextError) + LEFT_COLOUR.values).forEach { colour ->
            assertTrue("$colour", contrast(colour, DETAILS_SURFACE) >= 4.5)
        }
    }

    private companion object {
        const val MIN = 60_000L
        const val DAY = 24 * 60 * MIN
        /** 2026-12-11T16:26Z, a Friday. */
        const val NOW = 1_797_006_360_000L
        val UTC: TimeZone = TimeZone.getTimeZone("UTC")
    }

    private fun luminance(colour: Color): Double {
        fun channel(c: Float): Double = if (c <= 0.04045f) c / 12.92 else ((c + 0.055) / 1.055).pow(2.4)
        return 0.2126 * channel(colour.red) + 0.7152 * channel(colour.green) + 0.0722 * channel(colour.blue)
    }

    private fun contrast(a: Color, b: Color): Double {
        val (light, dark) = listOf(luminance(a), luminance(b)).sortedDescending()
        return (light + 0.05) / (dark + 0.05)
    }

    private fun link(number: Long, linkedAt: Long, state: String? = null) =
        PrLink(PrLinkRef("github", "acme", "app", number), "auto", linkedAt, state)

    private fun list(vararg prs: PrSummary) =
        PrListData(prs = prs.toList(), sources = emptyList(), fetchedAt = 10, hidden = emptyList(), hiddenRepos = emptyList())

    private fun summary(number: Long, checks: ChecksRollup) = PrSummary(
        ref = PrRef("github", "acme", "app", number),
        title = "PR $number",
        url = "",
        author = PrPerson("tejas", "tejas", null),
        state = "open",
        draft = false,
        sourceBranch = "b$number",
        targetBranch = "main",
        headFromFork = false,
        createdAt = 0,
        updatedAt = 0,
        mergedAt = null,
        additions = null,
        deletions = null,
        changedFiles = null,
        unresolvedConversations = 0,
        mergeConflicts = false,
        conflictedFiles = emptyList(),
        checks = checks,
        reviewers = emptyList(),
        approvals = PrApprovals(0, null),
        viewer = PrViewer(isAuthor = true, isRequestedReviewer = false, hasReviewed = false, hasCommented = false),
        projectPaths = emptyList(),
    )
}
