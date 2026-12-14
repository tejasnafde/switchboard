package app.switchboard.mobile.domain.usage

import app.switchboard.mobile.domain.remote.ProviderInstance
import app.switchboard.mobile.domain.remote.RemoteDecoders
import app.switchboard.mobile.domain.thread.ChatDetails
import app.switchboard.mobile.protocol.JsonArray
import app.switchboard.mobile.protocol.JsonCodec
import app.switchboard.mobile.protocol.JsonNumber
import app.switchboard.mobile.protocol.JsonObject
import app.switchboard.mobile.protocol.JsonString
import java.nio.file.Files
import java.nio.file.Path
import java.util.Locale
import java.util.TimeZone
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * Runs tests/fixtures/usage-parity-cases.json, the readings
 * tests/unit/usage-numbers-parity.test.ts feeds through the desktop and Expo:
 * one reading per provider reads the same in the Details sheet and on Usage.
 */
class UsageParityFixtureTest {
    private data class Row(val label: String, val left: Int?, val leftText: String, val reset: String?, val paceLeft: Int?)

    @Test
    fun detailsSheetAndUsageScreenShowTheFixtureRows() {
        val fixture = loadFixture() as JsonObject
        assertEquals("en-GB", fixture.str("locale"))
        assertEquals("UTC", fixture.str("timeZone"))
        val nowMs = (fixture.values.getValue("nowMs") as JsonNumber).source.toLong()
        val zone = TimeZone.getTimeZone("UTC")
        val cases = (fixture.values.getValue("cases") as JsonArray).values.map { it as JsonObject }
        assertTrue(cases.isNotEmpty())
        cases.forEach { case ->
            val id = case.str("id")
            val usage = RemoteDecoders.providerUsage(case.values.getValue("usage"))
            val expected = (case.values.getValue("rows") as JsonArray).values.map { raw ->
                val row = raw as JsonObject
                Row(
                    label = row.str("label"),
                    left = (row.values["left"] as? JsonNumber)?.source?.toInt(),
                    leftText = row.str("leftText"),
                    reset = (row.values["reset"] as? JsonString)?.value,
                    paceLeft = (row.values["paceLeft"] as? JsonNumber)?.source?.toInt(),
                )
            }

            val details = ChatDetails.usageBars(usage, false, null, nowMs, Locale.UK, zone, usage.agentType)
                .filter { it.label != "Context" }
                .map { Row(it.label, it.left, it.left?.let(UsageMath::leftText) ?: "", it.reset, it.paceLeft) }
            assertEquals(id, expected, details)

            val group = UsageView.buildUsageGroups(
                listOf(UsageAccountInput(usage.instanceId, usage.agentType, "acme", true, usage)),
                nowMs,
                Locale.UK,
                zone,
            ).single()
            val account = group.accounts.single()
            val lines = group.columns.mapIndexed { i, column -> column to account.cells.getOrNull(i) } +
                account.buckets.flatMap { b -> group.columns.mapIndexed { i, column -> "${b.name} · $column" to b.cells.getOrNull(i) } }
            val screen = lines.mapNotNull { (label, cell) ->
                (cell as? UsageCell.Limit)?.let {
                    Row(label, it.left, it.left?.let(UsageMath::leftText) ?: "", it.reset, it.paceLeft)
                }
            }
            assertEquals(id, expected, screen)
        }
    }

    @Test
    fun theAccountIsNamedOnlyWhenTheAgentHasSeveral() {
        fun account(id: String, agentType: String, name: String, enabled: Boolean = true) =
            ProviderInstance(id, agentType, name, null, "oauth", emptyList(), null, enabled, 0L, 0L, JsonObject(LinkedHashMap()))
        val accounts = listOf(
            account("claude-code-default", "claude-code", "Personal"),
            account("claude-acme", "claude-code", "acme"),
            account("codex-default", "codex", "Codex"),
            account("claude-old", "claude-code", "old", enabled = false),
        )
        assertEquals("acme", ChatDetails.accountLabel(accounts, "claude-acme"))
        assertNull(ChatDetails.accountLabel(accounts, "codex-default"))
        assertNull(ChatDetails.accountLabel(accounts, "missing"))
    }

    private fun JsonObject.str(key: String) = (values.getValue(key) as JsonString).value

    private fun loadFixture() = JsonCodec.parse(
        String(
            Files.readAllBytes(
                generateSequence(Path.of("").toAbsolutePath()) { it.parent }
                    .map { it.resolve("tests/fixtures/usage-parity-cases.json") }
                    .firstOrNull(Files::exists)
                    ?: error("Missing tests/fixtures/usage-parity-cases.json"),
            ),
            Charsets.UTF_8,
        ),
    )
}
