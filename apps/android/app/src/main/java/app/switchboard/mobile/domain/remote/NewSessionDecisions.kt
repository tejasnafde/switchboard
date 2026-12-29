package app.switchboard.mobile.domain.remote

data class ProviderOption(
    val kind: ProviderKind,
    val label: String,
    val agentType: String,
)

data class NewSessionModelOption(
    val id: String,
    val label: String,
    val tier: String,
    val authoritativeDefault: Boolean = false,
)

data class NewSessionSelection(
    val runtimeMode: RuntimeMode,
    val modelId: String?,
    val instanceId: String?,
    val modelOptions: List<NewSessionModelOption>,
)

object NewSessionDecisions {
    /** The agents every computer offers. */
    val builtIn = listOf(
        ProviderOption(ProviderKind.Claude, "Claude Code", "claude-code"),
        ProviderOption(ProviderKind.Codex, "Codex", "codex"),
        ProviderOption(ProviderKind.OpenCode, "OpenCode", "opencode"),
    )

    /** Offered only where their CLI is installed. A local command starts from an account made on the desktop. */
    val generic = ProviderKind.entries
        .filter { AcpAgents.isGeneric(it.wire) && it != ProviderKind.AcpCommand }
        .map { ProviderOption(it, AcpAgents.label(it.wire) ?: it.wire, it.wire) }

    /** Every agent a new chat can start with. */
    val providers = builtIn + generic

    /** What this computer offers, plus the agent already picked. */
    fun offered(installed: Set<ProviderKind>, current: ProviderKind): List<ProviderOption> =
        builtIn + generic.filter { it.kind in installed || it.kind == current }

    // A copy of src/shared/models.ts; NewSessionDecisionsCatalogFixtureTest checks it
    // against tests/fixtures/model-catalog.json.
    private val catalogs = mapOf(
        ProviderKind.Claude to listOf(
            model("claude-fable-5-1", "Claude Fable 5.1", "max"),
            model("claude-fable-5", "Claude Fable 5", "max"),
            model("claude-opus-5-5", "Claude Opus 5.5", "max"),
            model("claude-opus-5", "Claude Opus 5", "max"),
            model("claude-opus-4-8", "Claude Opus 4.8", "max"),
            model("claude-opus-4-7", "Claude Opus 4.7", "max"),
            model("claude-sonnet-5-5", "Claude Sonnet 5.5", "balanced"),
            model("claude-sonnet-5", "Claude Sonnet 5", "balanced"),
            model("claude-sonnet-4-6", "Claude Sonnet 4.6", "balanced"),
            model("claude-haiku-5-5", "Claude Haiku 5.5", "fast"),
            model("claude-haiku-4-5", "Claude Haiku 4.5", "fast"),
        ),
        ProviderKind.Codex to listOf(
            model("gpt-6.1-sol", "GPT-6.1-Sol", "max"),
            model("gpt-6-astra", "GPT-6-Astra", "max"),
            model("gpt-6.1-terra", "GPT-6.1 Terra", "balanced"),
            model("gpt-6-sol", "GPT-6-Sol", "max"),
            model("gpt-6-luna", "GPT-6-Luna", "fast"),
            model("gpt-5.6-sol", "GPT-5.6-Sol", "max"),
            model("gpt-5.6-terra", "GPT-5.6-Terra", "balanced"),
            model("gpt-5.6-luna", "GPT-5.6-Luna", "fast"),
        ),
        ProviderKind.OpenCode to listOf(
            model("google/gemini-4-argon", "Gemini 4 Argon", "balanced"),
            model("google/gemini-3.1-pro-preview", "Gemini 3.1 Pro (preview)", "max"),
            model("google/gemini-3.8-flash", "Gemini 3.8 Flash", "fast"),
            model("google/gemini-3.5-flash", "Gemini 3.5 Flash", "fast"),
            model("google/gemini-pro-latest", "Gemini Pro (latest)", "max"),
            model("google/gemini-flash-latest", "Gemini Flash (latest)", "fast"),
        ),
    )

    /** Generic ACP agents have no built-in catalog; their models come from the backend. */
    fun models(provider: ProviderKind): List<NewSessionModelOption> = catalogs[provider].orEmpty()

    fun profiles(
        instances: List<ProviderInstance>,
        provider: ProviderKind,
    ): List<ProviderInstance> {
        // An open chat can run an agent the new-chat list leaves out (a local command);
        // its wire name is its agent type.
        val agentType = providers.firstOrNull { it.kind == provider }?.agentType ?: provider.wire
        val conventionalDefault = "$agentType-default"
        return instances.withIndex()
            .filter { it.value.enabled && it.value.agentType == agentType }
            .sortedWith(
                compareBy<IndexedValue<ProviderInstance>> { it.value.id != conventionalDefault }
                    .thenBy(String.CASE_INSENSITIVE_ORDER) { it.value.displayName }
                    .thenBy { it.value.createdAt }
                    .thenBy { it.index },
            )
            .map { it.value }
    }

    fun resolveDefaults(
        provider: ProviderKind,
        defaults: SessionDefaults,
        profiles: List<ProviderInstance>,
    ): NewSessionSelection {
        val options = models(provider)
        val defaultModel = defaults.modelId?.takeIf(String::isNotBlank)
        val resolvedOptions = if (defaultModel != null && options.none { it.id == defaultModel }) {
            listOf(
                NewSessionModelOption(
                    id = defaultModel,
                    label = defaultModel,
                    tier = "default",
                    authoritativeDefault = true,
                ),
            ) + options
        } else {
            options.map { it.copy(authoritativeDefault = it.id == defaultModel) }
        }
        val requestedInstance = defaults.instanceId?.takeIf { requested ->
            profiles.any { it.id == requested }
        }
        return NewSessionSelection(
            runtimeMode = RuntimeMode.entries.firstOrNull { it.wire == defaults.runtimeMode }
                ?: RuntimeMode.Sandbox,
            modelId = defaultModel,
            instanceId = requestedInstance ?: profiles.firstOrNull()?.id,
            modelOptions = resolvedOptions,
        )
    }

    private fun model(id: String, label: String, tier: String) =
        NewSessionModelOption(id, label, tier)
}
