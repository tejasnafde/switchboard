package app.switchboard.mobile.data.remote

import app.switchboard.mobile.domain.outbox.EnqueueResult
import app.switchboard.mobile.domain.outbox.OutgoingTurnDraft
import app.switchboard.mobile.domain.outbox.OutboxDeliveryState
import app.switchboard.mobile.domain.outbox.QueuedTurn
import app.switchboard.mobile.domain.outbox.StagedAttachment
import app.switchboard.mobile.domain.remote.CommandBody
import app.switchboard.mobile.domain.remote.CreateConversation
import app.switchboard.mobile.domain.remote.ModelOption
import app.switchboard.mobile.domain.remote.NewSessionDecisions
import app.switchboard.mobile.domain.remote.ProviderInstance
import app.switchboard.mobile.domain.remote.ProviderKind
import app.switchboard.mobile.domain.remote.RemoteOutcome
import app.switchboard.mobile.domain.remote.RemoteRequestKey
import app.switchboard.mobile.domain.remote.RemoteResponse
import app.switchboard.mobile.domain.remote.RuntimeMode
import app.switchboard.mobile.domain.remote.StartSession
import app.switchboard.mobile.domain.remote.StartedSession
import app.switchboard.mobile.domain.remote.TriageIssue
import app.switchboard.mobile.protocol.JsonNull
import app.switchboard.mobile.protocol.JsonObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class NewSessionCoordinatorTest {
    @Test
    fun loadUsesExactBackendSettingsAndAppliesAuthoritativeDefaults() {
        val remote = FakeNewSessionRemote()
        val coordinator = coordinator(remote)

        coordinator.load()

        assertEquals(
            listOf(
                "chat.defaultRuntimeMode",
                "chat.defaultModel.claude-code",
                "chat.defaultProviderInstanceId",
            ),
            remote.settings.map { it.first },
        )
        remote.instances.single()(success("instances", listOf(instance("claude-work"))))
        remote.answerSetting("chat.defaultRuntimeMode", "accept-edits")
        remote.answerSetting("chat.defaultModel.claude-code", "future-claude")
        remote.answerSetting("chat.defaultProviderInstanceId", "claude-work")

        val state = coordinator.state.value
        assertEquals("accept-edits", state.runtimeMode.wire)
        assertEquals("future-claude", state.selectedModelId)
        assertTrue(state.modelOptions.first().authoritativeDefault)
        assertEquals("claude-work", state.selectedInstanceId)
        assertFalse(state.loadingDefaults)
    }

    @Test
    fun liveCatalogReplacesTheStaticListAndReconcilesTheSelectedModel() {
        val remote = FakeNewSessionRemote()
        val coordinator = coordinator(remote)

        coordinator.load()
        remote.instances.single()(success("instances", emptyList()))
        remote.answerSetting("chat.defaultRuntimeMode", null)
        remote.answerSetting("chat.defaultModel.claude-code", "claude-opus-4-7")
        remote.answerSetting("chat.defaultProviderInstanceId", null)

        assertEquals("claude-code" to null, remote.catalogRequests.single().first)
        remote.answerCatalog(
            listOf(
                modelOption("claude-fable-5", "Claude Fable 5"),
                modelOption("claude-opus-4-7[1m]", "Claude Opus 4.7 (1M)"),
            ),
        )

        val state = coordinator.state.value
        // Rule 3 (suffix stripping): the live row covers the selection verbatim, but
        // no catalog row has that exact id - the prior selected option is preserved
        // so the picker still has something to mark selected.
        assertEquals(
            listOf("claude-opus-4-7", "claude-fable-5", "claude-opus-4-7[1m]"),
            state.modelOptions.map { it.id },
        )
        assertEquals("claude-opus-4-7", state.selectedModelId)
        assertTrue(state.modelOptions.any { it.id == state.selectedModelId })
        assertTrue(state.modelOptions.first { it.id == "claude-opus-4-7" }.authoritativeDefault)
    }

    @Test
    fun aModelTheLiveCatalogDoesNotCoverIsDropped() {
        val remote = FakeNewSessionRemote()
        val coordinator = coordinator(remote)

        coordinator.load()
        remote.instances.single()(success("instances", emptyList()))
        remote.answerSetting("chat.defaultRuntimeMode", null)
        remote.answerSetting("chat.defaultModel.claude-code", "claude-retired-model")
        remote.answerSetting("chat.defaultProviderInstanceId", null)
        remote.answerCatalog(listOf(modelOption("claude-sonnet-5", "Claude Sonnet 5")))

        assertNull(coordinator.state.value.selectedModelId)
    }

    @Test
    fun anInstalledAgentIsOfferedAndStartsUnderItsOwnType() {
        val remote = FakeNewSessionRemote()
        val coordinator = coordinator(remote)

        coordinator.load()
        remote.availability.getValue(ProviderKind.Antigravity)(success("available", true))
        remote.availability.getValue(ProviderKind.Gemini)(success("available", false))
        assertEquals(setOf(ProviderKind.Antigravity), coordinator.state.value.installedAgents)

        coordinator.selectProvider(ProviderKind.Antigravity)
        assertTrue(remote.settings.any { it.first == "chat.defaultModel.antigravity" })
    }

    @Test
    fun catalogRejectionKeepsTheStaticListAndReportsWhy() {
        val remote = FakeNewSessionRemote()
        val failures = mutableListOf<String>()
        val coordinator = coordinator(remote, onCatalogProbeFailed = failures::add)

        coordinator.load()
        remote.instances.single()(success("instances", emptyList()))
        val staticOptions = coordinator.state.value.modelOptions
        remote.answerSetting("chat.defaultRuntimeMode", null)
        remote.answerSetting("chat.defaultModel.claude-code", null)
        remote.answerSetting("chat.defaultProviderInstanceId", null)
        remote.answerCatalog(null)

        assertEquals(staticOptions, coordinator.state.value.modelOptions)
        assertEquals(listOf("no handler"), failures)
    }

    @Test
    fun selectingAnInstanceReprobesTheCatalogForThatInstance() {
        val remote = FakeNewSessionRemote()
        val coordinator = coordinator(remote)

        coordinator.load()
        remote.instances.single()(success("instances", listOf(instance("claude-work"))))
        remote.answerSetting("chat.defaultRuntimeMode", null)
        remote.answerSetting("chat.defaultModel.claude-code", null)
        remote.answerSetting("chat.defaultProviderInstanceId", null)
        assertEquals("claude-code" to "claude-work", remote.catalogRequests.last().first)

        coordinator.selectInstance("claude-work")

        assertEquals(2, remote.catalogRequests.size)
        assertEquals("claude-code" to "claude-work", remote.catalogRequests.last().first)
    }

    @Test
    fun settingsAnsweringBeforeInstancesStillReprobesTheCatalogOnceTheInstanceResolves() {
        val remote = FakeNewSessionRemote()
        val coordinator = coordinator(remote)

        coordinator.load()
        // Defaults resolve before listProviderInstances does: applyDefaults runs
        // against an empty allInstances, so the first catalog probe has no instance.
        remote.answerSetting("chat.defaultRuntimeMode", null)
        remote.answerSetting("chat.defaultModel.claude-code", null)
        remote.answerSetting("chat.defaultProviderInstanceId", "claude-work")
        assertEquals(1, remote.catalogRequests.size)
        assertEquals("claude-code" to null, remote.catalogRequests.single().first)

        remote.instances.single()(success("instances", listOf(instance("claude-work"))))

        assertEquals("claude-work", coordinator.state.value.selectedInstanceId)
        assertEquals(2, remote.catalogRequests.size)
        assertEquals("claude-code" to "claude-work", remote.catalogRequests.last().first)
    }

    @Test
    fun switchingInstanceAfterALiveCatalogNeverLeavesThePriorInstancesModelsSubmittable() {
        val remote = FakeNewSessionRemote()
        val coordinator = coordinator(remote)

        coordinator.load()
        remote.instances.single()(
            success("instances", listOf(instance("claude-a"), instance("claude-b"))),
        )
        remote.answerSetting("chat.defaultRuntimeMode", null)
        remote.answerSetting("chat.defaultModel.claude-code", null)
        remote.answerSetting("chat.defaultProviderInstanceId", null)
        assertEquals("claude-code" to "claude-a", remote.catalogRequests.single().first)
        remote.answerCatalog(listOf(modelOption("a-model-1", "A Model 1")))
        coordinator.selectModel("a-model-1")
        assertEquals(listOf("a-model-1"), coordinator.state.value.modelOptions.map { it.id })

        coordinator.selectInstance("claude-b")

        // Before B's probe answers at all, A's catalog must already be gone -
        // otherwise submit() could still send an A-only model against B.
        val staticIds = NewSessionDecisions.models(ProviderKind.Claude).map { it.id }
        assertEquals(staticIds, coordinator.state.value.modelOptions.map { it.id })
        assertNull(coordinator.state.value.selectedModelId)

        // B's probe now fails - A's models must stay gone, not reappear.
        remote.answerCatalog(null)
        assertEquals(staticIds, coordinator.state.value.modelOptions.map { it.id })
        assertNull(coordinator.state.value.selectedModelId)
    }

    @Test
    fun aSavedModelAbsentFromTheStaticCatalogSurvivesInstanceResolutionRacingAheadOfIt() {
        val remote = FakeNewSessionRemote()
        val coordinator = coordinator(remote)

        coordinator.load()
        // Settings resolve before listProviderInstances does, so the first catalog
        // probe goes out for no specific instance (instanceId=null).
        remote.answerSetting("chat.defaultRuntimeMode", null)
        remote.answerSetting("chat.defaultModel.claude-code", "team-custom-model")
        remote.answerSetting("chat.defaultProviderInstanceId", null)
        assertEquals("claude-code" to null, remote.catalogRequests.single().first)
        assertEquals("team-custom-model", coordinator.state.value.selectedModelId)

        // That null-instance probe answers and covers the saved model exactly, so
        // it marks a live catalog as applied (catalogApplied=true) before any real
        // instance has resolved.
        remote.answerCatalog(listOf(modelOption("team-custom-model", "Team Custom Model")))
        assertEquals("team-custom-model", coordinator.state.value.selectedModelId)

        // Now the real instance resolves - a different owner than the null-instance
        // probe above, so refreshCatalog() restores a fallback before its own probe.
        // That fallback must still carry the saved model, not just the bare static
        // catalog, or the selection is lost here with nothing left to reapply it.
        remote.instances.single()(success("instances", listOf(instance("claude-work"))))

        assertEquals(2, remote.catalogRequests.size)
        assertEquals("claude-code" to "claude-work", remote.catalogRequests.last().first)
        assertEquals("team-custom-model", coordinator.state.value.selectedModelId)
        assertTrue(coordinator.state.value.modelOptions.any { it.id == "team-custom-model" })
    }

    @Test
    fun startOrdersCreateThenSessionThenDurableFirstMessageAndRetriesOnlyTheWrite() {
        val remote = FakeNewSessionRemote()
        val enqueueResults = ArrayDeque<EnqueueResult>().apply {
            add(EnqueueResult.StorageFailure("disk full"))
            add(durable("mob-id"))
        }
        val started = mutableListOf<NewSessionStarted>()
        val coordinator = coordinator(
            remote = remote,
            enqueue = NewSessionEnqueue { enqueueResults.removeFirst() },
            onStarted = started::add,
        )
        coordinator.updateFirstMessage("  Ship it  ")

        coordinator.submit()
        assertEquals("mob-id", remote.creates.single().first.id)
        assertNull(remote.creates.single().first.title)
        assertTrue(remote.starts.isEmpty())
        remote.creates.single().second(success("create", CommandBody(JsonNull)))
        assertEquals("mob-id", remote.starts.single().first.threadId)
        remote.starts.single().second(success("start", startedSession("mob-id")))

        assertEquals("disk full", coordinator.state.value.error)
        assertEquals("  Ship it  ", coordinator.state.value.firstMessage)
        assertTrue(started.isEmpty())

        coordinator.submit()

        assertEquals(1, remote.creates.size)
        assertEquals(1, remote.starts.size)
        assertEquals("mob-id", started.single().threadId)
        assertEquals("Repo", started.single().title)
    }

    @Test
    fun aTriageLaunchKeepsSupervisedAndStartsWithThePromptOnceLoaded() {
        val remote = FakeNewSessionRemote()
        val started = mutableListOf<NewSessionStarted>()
        val drafts = mutableListOf<OutgoingTurnDraft>()
        val coordinator = coordinator(
            remote = remote,
            enqueue = NewSessionEnqueue { draft -> drafts += draft; durable("mob-id") },
            onStarted = started::add,
            triage = TriageIssue.Launch("/repo", "Triage an issue", "Read the playbook.", RuntimeMode.Sandbox),
        )
        assertEquals("Read the playbook.", coordinator.state.value.firstMessage)

        coordinator.load()
        coordinator.selectRuntimeMode(RuntimeMode.FullAccess)
        remote.answerSetting("chat.defaultRuntimeMode", "full-access")
        remote.answerSetting("chat.defaultModel.claude-code", null)
        remote.answerSetting("chat.defaultProviderInstanceId", null)
        assertEquals(RuntimeMode.Sandbox, coordinator.state.value.runtimeMode)
        assertTrue(remote.creates.isEmpty())

        remote.instances.single()(success("instances", emptyList()))
        assertEquals("/repo", remote.creates.single().first.projectPath)
        remote.creates.single().second(success("create", CommandBody(JsonNull)))
        assertEquals(RuntimeMode.Sandbox, remote.starts.single().first.runtimeMode)
        remote.starts.single().second(success("start", startedSession("mob-id")))

        assertEquals("Read the playbook.", drafts.single().text)
        assertEquals("sandbox", drafts.single().runtimeMode)
        assertEquals("mob-id", started.single().threadId)
    }

    @Test
    fun aTriageLaunchStartsOnTheRememberedAgentAccountAndModel() {
        val remote = FakeNewSessionRemote()
        val coordinator = coordinator(
            remote = remote,
            triage = TriageIssue.Launch(
                "/repo",
                "Triage an issue",
                "Read the playbook.",
                RuntimeMode.Sandbox,
                provider = ProviderKind.Codex,
                instanceId = "work-codex",
                modelId = "gpt-5",
            ),
        )
        assertEquals(ProviderKind.Codex, coordinator.state.value.provider)

        coordinator.load()
        remote.answerSetting("chat.defaultRuntimeMode", null)
        remote.answerSetting("chat.defaultModel.codex", "other-model")
        remote.answerSetting("chat.defaultProviderInstanceId", null)
        remote.instances.single()(
            success("instances", listOf(instance("work-codex").copy(agentType = "codex"))),
        )
        remote.creates.single().second(success("create", CommandBody(JsonNull)))

        val start = remote.starts.single().first
        assertEquals(ProviderKind.Codex, start.provider)
        assertEquals("work-codex", start.instanceId)
        assertEquals("gpt-5", start.model)
        assertEquals(RuntimeMode.Sandbox, start.runtimeMode)
    }

    @Test
    fun aTriageLaunchThatFailsStaysOnTheScreenWithTheError() {
        val remote = FakeNewSessionRemote()
        val coordinator = coordinator(
            remote = remote,
            triage = TriageIssue.Launch("/repo", "Triage an issue", "Read the playbook.", RuntimeMode.Sandbox),
        )

        coordinator.load()
        remote.instances.single()(success("instances", emptyList()))
        remote.answerSetting("chat.defaultRuntimeMode", null)
        remote.answerSetting("chat.defaultModel.claude-code", null)
        remote.answerSetting("chat.defaultProviderInstanceId", null)
        remote.creates.single().second(
            RemoteResponse(RemoteRequestKey("machine", 7, "create"), RemoteOutcome.Failure("disk full")),
        )

        assertEquals("disk full", coordinator.state.value.error)
        assertFalse(coordinator.state.value.submitting)
        assertEquals(1, remote.creates.size)
    }

    private fun coordinator(
        remote: FakeNewSessionRemote,
        enqueue: NewSessionEnqueue = NewSessionEnqueue { durable("mob-id") },
        onStarted: (NewSessionStarted) -> Unit = {},
        onCatalogProbeFailed: (String) -> Unit = {},
        triage: TriageIssue.Launch? = null,
    ) = NewSessionCoordinator(
        connectionId = "machine",
        generation = 7,
        projectPath = "/repo",
        projectName = "Repo",
        remote = remote,
        enqueue = enqueue,
        ids = NewSessionIdSource { "mob-id" },
        clock = NewSessionClock { 10 },
        onStarted = onStarted,
        onCatalogProbeFailed = onCatalogProbeFailed,
        triage = triage,
    )

    private fun modelOption(id: String, label: String) = ModelOption(
        id = id,
        label = label,
        tier = "max",
        raw = JsonObject(linkedMapOf()),
    )

    private fun instance(id: String) = ProviderInstance(
        id = id,
        agentType = "claude-code",
        displayName = "Work",
        accentColor = null,
        authMode = "oauth_dir",
        envKeys = emptyList(),
        oauthDir = null,
        enabled = true,
        createdAt = 1,
        updatedAt = 1,
        raw = JsonObject(linkedMapOf()),
    )

    private fun startedSession(id: String) = StartedSession(
        threadId = id,
        provider = ProviderKind.Claude.wire,
        status = "idle",
        cwd = "/repo",
        sessionId = null,
        raw = JsonObject(linkedMapOf()),
    )

    private fun durable(id: String) = EnqueueResult.Durable(
        QueuedTurn(
            connectionId = "machine",
            threadId = id,
            origin = "origin",
            bubbleId = "remote_origin",
            text = "Ship it",
            attachments = emptyList<StagedAttachment>(),
            runtimeMode = "sandbox",
            createdAtMs = 10,
            attempts = 0,
            nextAttemptAtMs = 0,
            deliveryState = OutboxDeliveryState.Pending,
        ),
    )

    private fun <T> success(operation: String, value: T) = RemoteResponse(
        RemoteRequestKey("machine", 7, operation),
        RemoteOutcome.Success(value),
    )
}

private class FakeNewSessionRemote : NewSessionRemote {
    val availability = mutableMapOf<ProviderKind, (RemoteResponse<Boolean>) -> Unit>()

    override fun isAvailable(provider: ProviderKind, callback: (RemoteResponse<Boolean>) -> Unit) {
        availability[provider] = callback
    }

    val instances = mutableListOf<(RemoteResponse<List<ProviderInstance>>) -> Unit>()
    val settings = mutableListOf<Pair<String, (RemoteResponse<String?>) -> Unit>>()
    val creates = mutableListOf<Pair<CreateConversation, (RemoteResponse<CommandBody>) -> Unit>>()
    val starts = mutableListOf<Pair<StartSession, (RemoteResponse<StartedSession>) -> Unit>>()

    override fun listProviderInstances(callback: (RemoteResponse<List<ProviderInstance>>) -> Unit) {
        instances += callback
    }

    override fun getSetting(key: String, callback: (RemoteResponse<String?>) -> Unit) {
        settings += key to callback
    }

    override fun createConversation(
        input: CreateConversation,
        callback: (RemoteResponse<CommandBody>) -> Unit,
    ) {
        creates += input to callback
    }

    override fun startSession(
        input: StartSession,
        callback: (RemoteResponse<StartedSession>) -> Unit,
    ) {
        starts += input to callback
    }

    val catalogRequests = mutableListOf<Pair<Pair<String, String?>, (RemoteResponse<List<ModelOption>?>) -> Unit>>()

    override fun listCatalog(
        agentType: String,
        instanceId: String?,
        callback: (RemoteResponse<List<ModelOption>?>) -> Unit,
    ) {
        catalogRequests += (agentType to instanceId) to callback
    }

    fun answerCatalog(catalog: List<ModelOption>?) {
        val (_, callback) = catalogRequests.last()
        callback(
            if (catalog == null) {
                RemoteResponse(RemoteRequestKey("machine", 7, "provider:list-catalog"), RemoteOutcome.Failure("no handler"))
            } else {
                RemoteResponse(RemoteRequestKey("machine", 7, "provider:list-catalog"), RemoteOutcome.Success(catalog))
            },
        )
    }

    fun answerSetting(key: String, value: String?) {
        settings.first { it.first == key }.second(
            RemoteResponse(
                RemoteRequestKey("machine", 7, key),
                RemoteOutcome.Success(value),
            ),
        )
    }
}
