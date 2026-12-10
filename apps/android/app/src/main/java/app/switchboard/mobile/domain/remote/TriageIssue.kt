package app.switchboard.mobile.domain.remote

import app.switchboard.mobile.protocol.JsonObject
import app.switchboard.mobile.protocol.JsonString
import app.switchboard.mobile.protocol.JsonValue
import app.switchboard.mobile.protocol.stringOrNull
import java.io.Serializable

/**
 * "Triage an issue" (src/shared/triage.ts): the desktop writes a session folder
 * with the context and the playbook, and answers the prompt that links them.
 * The phone then starts a new chat in that hidden project with the prompt as
 * its first message.
 */
object TriageIssue {
    /** Advertised only by a desktop with the Labs flag on; never by the headless server. */
    const val CAPABILITY = "triage_issue_v1"
    const val CHANNEL = "app:prepare-triage"
    const val CLIENT = "android"

    /** A machine the entry can start triage on. */
    data class Target(val connectionId: String, val connectionLabel: String)

    /** `app:prepare-triage`'s answer. */
    data class Prepared(
        val projectPath: String,
        val sessionDir: String,
        val contextPath: String,
        val playbookPath: String,
        val prompt: String,
        val title: String,
        val runtimeMode: String,
    )

    /** What the new-session screen needs; plain values so the navigation stack can save it. */
    data class Launch(
        val projectPath: String,
        val title: String,
        val firstMessage: String,
        val runtimeMode: RuntimeMode,
    ) : Serializable

    /** The machines that advertise [CAPABILITY], in the order given. A machine with no live lease is skipped. */
    fun targets(
        connections: List<Pair<String, String>>,
        capabilitiesOf: (String) -> Set<String>?,
    ): List<Target> = connections
        .filter { (id, _) -> capabilitiesOf(id)?.contains(CAPABILITY) == true }
        .map { (id, label) -> Target(id, label) }

    fun request(): JsonObject = JsonObject(linkedMapOf("client" to JsonString(CLIENT)))

    fun parse(value: JsonValue?): Prepared {
        val raw = value as? JsonObject ?: error("Expected triage response object")
        fun field(key: String): String =
            raw.stringOrNull(key)?.takeIf(String::isNotBlank) ?: error("Triage response is missing $key")
        return Prepared(
            projectPath = field("projectPath"),
            sessionDir = field("sessionDir"),
            contextPath = field("contextPath"),
            playbookPath = field("playbookPath"),
            prompt = field("prompt"),
            title = field("title"),
            runtimeMode = field("runtimeMode"),
        )
    }

    /** An unknown mode falls back to Supervised: triage never runs with fewer approvals than the desktop asked. */
    fun launch(prepared: Prepared): Launch = Launch(
        projectPath = prepared.projectPath,
        title = prepared.title,
        firstMessage = prepared.prompt,
        runtimeMode = RuntimeMode.entries.firstOrNull { it.wire == prepared.runtimeMode } ?: RuntimeMode.Sandbox,
    )
}
