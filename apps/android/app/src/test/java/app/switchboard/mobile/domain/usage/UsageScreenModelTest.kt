package app.switchboard.mobile.domain.usage

import app.switchboard.mobile.domain.remote.ProviderInstance
import app.switchboard.mobile.protocol.JsonObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.util.Locale
import java.util.TimeZone

/** Settings > Usage on Android; mirrors apps/mobile/src/lib/__tests__/usage-screen.test.ts. */
class UsageScreenModelTest {
    @Test
    fun `groups accounts with percent left, pace, reset and the age of the readings`() {
        val p = present(
            listOf(instance("claude-code-default", "Personal")),
            mapOf(
                "claude-code-default" to usage(
                    "claude-code-default",
                    win("5-hour session", 38.0, 134, 300),
                    win("Weekly", 59.0, 5 * 24 * 60, 10080),
                ),
            ),
        )
        assertEquals("Updated 2 min ago", p.updated)
        val account = p.groups.single().accounts.single()
        assertEquals("Max · dev@example.com", account.subtitle)
        val lines = account.lines
        assertEquals(listOf("5-hour", "Weekly"), lines.map { it.label })
        val session = lines[0].cell as UsageCell.Limit
        assertEquals(62, session.left)
        assertEquals(45, session.paceLeft)
        assertEquals("resets in 2h 14m", session.reset)
        assertEquals("resets Wed 16 Dec", (lines[1].cell as UsageCell.Limit).reset)
    }

    @Test
    fun `running low is a filter that narrows the list to the low rows`() {
        val instances = listOf(instance("a", "acme"), instance("b", "Spare"))
        val reads = mapOf(
            "a" to usage("a", win("5-hour session", 92.0, 47, 300), win("Weekly", 30.0, 3000, 10080)),
            "b" to usage("b", win("5-hour session", 10.0, 60, 300)),
        )
        val all = present(instances, reads)
        assertEquals("1 running low", all.runningLowTitle)
        assertEquals(LeftTone.Error, all.runningLowTone)
        assertFalse(all.lowOnly)
        assertEquals(listOf("acme", "Spare"), all.groups.single().accounts.map { it.name })

        val low = present(instances, reads, lowOnly = true)
        assertTrue(low.lowOnly)
        val account = low.groups.single().accounts.single()
        assertEquals("acme", account.name)
        assertEquals(listOf("5-hour"), account.lines.map { it.label })
    }

    @Test
    fun `the filter turns itself off once nothing runs low`() {
        val p = present(listOf(instance("a", "acme")), mapOf("a" to usage("a", win("Weekly", 10.0, 3000, 10080))), lowOnly = true)
        assertNull(p.runningLowTitle)
        assertFalse(p.lowOnly)
        assertEquals(1, p.groups.single().accounts.size)
    }

    @Test
    fun `Codex credits read Spend balance and a reset credit sits by the tightest limit`() {
        val p = present(
            listOf(instance("codex-default", "Codex", agentType = "codex")),
            mapOf(
                "codex-default" to usage(
                    "codex-default",
                    win("5-hour session", 40.0, 60, 300),
                    win("Weekly", 85.0, 3000, 10080),
                    agentType = "codex",
                    overage = listOf(UsageOverage("credits", "Credits", enabled = true, usedPercent = null, detail = "12 available")),
                    resetCredits = 2,
                ),
            ),
        )
        val lines = p.groups.single().accounts.single().lines
        assertEquals(
            listOf("5-hour" to null, "Weekly" to "2 resets available", "Spend balance" to null),
            lines.map { it.label to it.note },
        )
    }

    @Test
    fun `a grouped account is labelled with its group`() {
        val p = present(
            listOf(instance("ag", "Antigravity", agentType = "antigravity")),
            mapOf("ag" to usage("ag", win("Claude and GPT models · 5-hour session", 20.0, 60, 300), agentType = "antigravity")),
        )
        assertEquals(listOf("Claude and GPT · 5-hour"), p.groups.single().accounts.single().lines.map { it.label })
    }

    @Test
    fun `says why there is nothing to show`() {
        assertEquals(UsageScreenModel.NO_MACHINE, UsageScreenModel.present(emptyList(), null, null, NOW).empty)
        val signedOut = present(
            listOf(instance("a", "acme")),
            mapOf("a" to ProviderUsage("a", "claude-code", UsageStatus.Unauthenticated)),
        )
        assertEquals(UsageScreenModel.SIGNED_OUT, signedOut.groups.single().accounts.single().note)
        val none = present(listOf(instance("oc", "OpenCode", agentType = "opencode")), emptyMap())
        assertEquals(UsageScreenModel.NO_ACCOUNTS, none.empty)
    }

    @Test
    fun `the plan the backend kept shows before a reading and never for a signed-out account`() {
        val kept = listOf(instance("a", "acme").copy(lastPlan = "pro"))
        assertEquals("Pro", present(kept, emptyMap()).groups.single().accounts.single().subtitle)
        assertEquals("Max · dev@example.com", present(kept, mapOf("a" to usage("a"))).groups.single().accounts.single().subtitle)
        val signedOut = present(kept, mapOf("a" to ProviderUsage("a", "claude-code", UsageStatus.Unauthenticated)))
        assertNull(signedOut.groups.single().accounts.single().subtitle)
    }

    private fun present(
        instances: List<ProviderInstance>,
        reads: Map<String, ProviderUsage>,
        lowOnly: Boolean = false,
    ) = UsageScreenModel.present(
        machines = listOf(UsageMachine("m", "demo-vm-1")),
        chosenMachineId = null,
        load = UsageLoadState(UsageInstancesRead.Read(instances), reads),
        nowMs = NOW,
        lowOnly = lowOnly,
        locale = Locale.UK,
        zone = UTC,
    )

    private fun instance(id: String, name: String, agentType: String = "claude-code") = ProviderInstance(
        id = id,
        agentType = agentType,
        displayName = name,
        accentColor = null,
        authMode = "oauth_dir",
        envKeys = emptyList(),
        oauthDir = null,
        enabled = true,
        createdAt = 0,
        updatedAt = 0,
        raw = JsonObject(linkedMapOf()),
    )

    private fun win(label: String, used: Double, resetsInMin: Long, windowMinutes: Long) = UsageWindow(
        id = label,
        label = label,
        kind = if (windowMinutes == 300L) "session" else "weekly",
        usedPercent = used,
        resetsAtMs = NOW + resetsInMin * MIN,
        windowMinutes = windowMinutes,
    )

    private fun usage(
        id: String,
        vararg windows: UsageWindow,
        agentType: String = "claude-code",
        overage: List<UsageOverage> = emptyList(),
        resetCredits: Int = 0,
    ) = ProviderUsage(
        instanceId = id,
        agentType = agentType,
        status = UsageStatus.Ok,
        plan = "max",
        account = "dev@example.com",
        windows = windows.toList(),
        overage = overage,
        resetCreditsAvailable = resetCredits,
        fetchedAtMs = NOW - 2 * MIN,
    )

    private companion object {
        const val MIN = 60_000L

        /** 2026-12-11T16:26Z. */
        const val NOW = 1_797_006_360_000L
        val UTC: TimeZone = TimeZone.getTimeZone("UTC")
    }
}
