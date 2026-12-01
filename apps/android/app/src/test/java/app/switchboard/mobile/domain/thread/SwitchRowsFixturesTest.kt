package app.switchboard.mobile.domain.thread

import app.switchboard.mobile.protocol.JsonArray
import app.switchboard.mobile.protocol.JsonBoolean
import app.switchboard.mobile.protocol.JsonCodec
import app.switchboard.mobile.protocol.JsonObject
import app.switchboard.mobile.protocol.JsonString
import app.switchboard.mobile.protocol.JsonValue
import java.nio.file.Files
import java.nio.file.Path
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

/** Runs tests/fixtures/switch-row-cases.json, the vectors tests/unit/switch-rows.test.ts checks. */
class SwitchRowsFixturesTest {
    @Test
    fun everyFixtureCaseMatchesTheSharedRule() {
        val cases = (loadFixture() as JsonArray).values.map { it as JsonObject }
        assertTrue(cases.isNotEmpty())
        cases.forEach { case ->
            val id = case.str("id")!!
            val accounts = (case.values.getValue("accounts") as JsonObject).values
                .mapValues { (it.value as JsonString).value }
            val entries = (case.values.getValue("entries") as JsonArray).values.map {
                val e = it as JsonObject
                SwitchEntry(e.str("role")!!, e.str("content")!!)
            }
            val plan = SwitchRows.plan(entries, { accounts[it] }, case.str("currentAgent"))
            val expected = case.values.getValue("expected") as JsonObject
            val decisions = (expected.values.getValue("decisions") as JsonArray).values.map(::decision)
            assertEquals("$id decisions", decisions, plan.decisions)
            assertEquals("$id pending", fold(expected.values.getValue("pending")), plan.pending)
        }
    }

    @Test
    fun applyReplacesTheFoldWithOneRow() {
        val entries = listOf(
            SwitchEntry("user", "hi"),
            SwitchEntry("system", "[[sb:agent-switched]] Codex → Claude Code"),
            SwitchEntry("system", "[[sb:context-handoff]] Codex → Claude Code"),
            SwitchEntry("user", "next"),
        )
        val shown = SwitchRows.apply(entries, { it }, { e, content -> e.copy(content = content) })
        val rows = shown.filter { it.role == "system" }
        assertEquals(1, rows.size)
        assertEquals(
            SystemRowView.Notice("⇄ Switched to Claude Code (from Codex) · earlier chat sent as context", ""),
            SystemMarkers.view(rows[0].content),
        )
    }

    @Test
    fun placeholderAccountNamesNeverShow() {
        listOf("previous instance", "its account", " ").forEach {
            assertEquals(SwitchRows.UNKNOWN_ACCOUNT, SwitchRows.resolveAccountName(it) { "X" })
        }
        assertEquals("Tejas", SwitchRows.resolveAccountName("claude-tejas") { if (it == "claude-tejas") "Tejas" else null })
        assertEquals("Work", SwitchRows.resolveAccountName("Work") { null })
    }

    private fun decision(value: JsonValue): SwitchRowDecision = when (value) {
        is JsonString -> if (value.value == "keep") SwitchRowDecision.Keep else SwitchRowDecision.Hide
        else -> SwitchRowDecision.Text((value as JsonObject).str("text")!!)
    }

    private fun fold(value: JsonValue): SwitchFold? {
        val o = value as? JsonObject ?: return null
        return SwitchFold(
            fromAgent = o.str("fromAgent"),
            toAgent = o.str("toAgent"),
            fromAccount = o.str("fromAccount"),
            toAccount = o.str("toAccount"),
            agent = o.str("agent"),
            contextSent = (o.values.getValue("contextSent") as JsonBoolean).value,
        )
    }

    private fun JsonObject.str(key: String) = (values[key] as? JsonString)?.value

    private fun loadFixture() = JsonCodec.parse(
        String(
            Files.readAllBytes(
                generateSequence(Path.of("").toAbsolutePath()) { it.parent }
                    .map { it.resolve("tests/fixtures/switch-row-cases.json") }
                    .firstOrNull(Files::exists)
                    ?: error("Missing tests/fixtures/switch-row-cases.json"),
            ),
            Charsets.UTF_8,
        ),
    )
}
