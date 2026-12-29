package app.switchboard.mobile.domain.remote

import app.switchboard.mobile.protocol.JsonCodec
import app.switchboard.mobile.protocol.JsonObject
import app.switchboard.mobile.protocol.JsonString
import org.junit.Assert.assertEquals
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Test

class TriageIssueTest {
    @Test
    fun onlyMachinesThatAdvertiseTheCapabilityAreTargets() {
        val capabilities = mapOf(
            "desktop" to setOf("chat_snooze_v1", "triage_issue_v1"),
            "headless" to setOf("chat_snooze_v1"),
        )

        val targets = TriageIssue.targets(
            listOf("desktop" to "Desk", "headless" to "demo-vm-1", "offline" to "Laptop"),
            capabilities::get,
        )

        assertEquals(listOf(TriageIssue.Target("desktop", "Desk")), targets)
    }

    @Test
    fun noMachineWithTheCapabilityHidesTheEntry() {
        assertTrue(TriageIssue.targets(listOf("a" to "A"), { emptySet() }).isEmpty())
    }

    @Test
    fun theRequestNamesTheAndroidClient() {
        assertEquals("app:prepare-triage", TriageIssue.CHANNEL)
        assertEquals(JsonObject(linkedMapOf("client" to JsonString("android"))), TriageIssue.request())
    }

    @Test
    fun parsesThePreparedSession() {
        val prepared = TriageIssue.parse(JsonCodec.parse(PREPARED))

        assertEquals("/data/triage", prepared.projectPath)
        assertEquals("/data/triage/s1", prepared.sessionDir)
        assertEquals("/data/triage/s1/context.md", prepared.contextPath)
        assertEquals("/data/triage/s1/triage-playbook.md", prepared.playbookPath)
        assertEquals("Read the playbook.", prepared.prompt)
        assertEquals("Triage an issue", prepared.title)
        assertEquals("sandbox", prepared.runtimeMode)
    }

    @Test
    fun aResponseWithoutAPromptIsAnError() {
        val raw = JsonCodec.parse(PREPARED) as JsonObject
        val missing = JsonObject(LinkedHashMap(raw.values).apply { remove("prompt") })

        val error = assertThrows(IllegalStateException::class.java) { TriageIssue.parse(missing) }
        assertEquals("Triage response is missing prompt", error.message)
        assertThrows(IllegalStateException::class.java) { TriageIssue.parse(JsonString("nope")) }
    }

    @Test
    fun theLaunchStartsASupervisedChatInTheTriageProjectWithThePrompt() {
        val launch = TriageIssue.launch(TriageIssue.parse(JsonCodec.parse(PREPARED)))

        assertEquals(
            TriageIssue.Launch(
                projectPath = "/data/triage",
                title = "Triage an issue",
                firstMessage = "Read the playbook.",
                runtimeMode = RuntimeMode.Sandbox,
            ),
            launch,
        )
    }

    @Test
    fun anUnknownRuntimeModeFallsBackToSupervised() {
        val prepared = TriageIssue.parse(JsonCodec.parse(PREPARED)).copy(runtimeMode = "something-new")

        assertEquals(RuntimeMode.Sandbox, TriageIssue.launch(prepared).runtimeMode)
    }

    @Test
    fun theLaunchStartsOnTheAgentTheDesktopRemembers() {
        val raw = JsonCodec.parse(PREPARED) as JsonObject
        val withAgent = JsonObject(
            LinkedHashMap(raw.values).apply {
                put(
                    "agent",
                    JsonObject(
                        linkedMapOf(
                            "agentType" to JsonString("codex"),
                            "instanceId" to JsonString("work-codex"),
                            "model" to JsonString("gpt-5"),
                        ),
                    ),
                )
            },
        )

        val launch = TriageIssue.launch(TriageIssue.parse(withAgent))

        assertEquals(ProviderKind.Codex, launch.provider)
        assertEquals("work-codex", launch.instanceId)
        assertEquals("gpt-5", launch.modelId)
    }

    @Test
    fun noAgentOrOneThePhoneCannotStartFallsBackToClaudeOnItsDefaults() {
        val prepared = TriageIssue.parse(JsonCodec.parse(PREPARED))
        assertEquals(ProviderKind.Claude, TriageIssue.launch(prepared).provider)

        val gemini = TriageIssue.launch(prepared.copy(agentType = "gemini", instanceId = "g", model = "m"))
        assertEquals(ProviderKind.Gemini, gemini.provider)
        assertEquals("g", gemini.instanceId)

        val unknown = TriageIssue.launch(prepared.copy(agentType = "acp-command", instanceId = "g", model = "m"))
        assertEquals(ProviderKind.Claude, unknown.provider)
        assertEquals(null, unknown.instanceId)
        assertEquals(null, unknown.modelId)
    }

    private companion object {
        const val PREPARED = """{
            "projectPath": "/data/triage",
            "sessionDir": "/data/triage/s1",
            "contextPath": "/data/triage/s1/context.md",
            "playbookPath": "/data/triage/s1/triage-playbook.md",
            "prompt": "Read the playbook.",
            "title": "Triage an issue",
            "runtimeMode": "sandbox"
        }"""
    }
}
