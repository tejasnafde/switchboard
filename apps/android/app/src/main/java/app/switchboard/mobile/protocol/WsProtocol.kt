package app.switchboard.mobile.protocol

/**
 * What this build reads, sent in the `hello` frame. The backend drops a
 * gated runtime event for a client that does not name its capability, so an
 * app shipped before the event existed is never sent it
 * (`src/shared/client-capabilities.ts`, and Client capabilities in
 * `src/main/backend/AGENTS.md`).
 *
 * `hub_children_events_v1`: this build consumes `hub.children-changed` and
 * does not draw it in the chat. 0.5.25 did draw it, one unbounded card per
 * event, which killed the app in a hub parent with open children.
 *
 * `live_tool_previews_v1`: a long tool output may arrive as its first 2,000
 * characters with `preview: true`, and the row reads the rest when it opens.
 */
val CLIENT_CAPABILITIES = listOf("hub_children_events_v1", LIVE_TOOL_PREVIEWS_CAPABILITY)

/** Also in `ready`, while the desktop has short tool outputs switched on. */
const val LIVE_TOOL_PREVIEWS_CAPABILITY = "live_tool_previews_v1"

data class ResumeCursor(
    val epoch: String?,
    val sequence: Long?,
)

sealed interface WsFrame {
    data class Request(
        val id: Long,
        val channel: String,
        val args: JsonArray,
    ) : WsFrame

    sealed interface Response : WsFrame {
        val id: Long

        data class Success(
            override val id: Long,
            val result: JsonValue?,
        ) : Response

        data class Failure(
            override val id: Long,
            val error: String,
        ) : Response
    }

    data class Send(
        val channel: String,
        val args: JsonArray,
    ) : WsFrame

    data class Event(
        val channel: String,
        val args: JsonArray,
        val sequence: Long?,
    ) : WsFrame

    data class Hello(
        val resume: ResumeCursor?,
        /** What this client reads; empty is what every build before it sent. */
        val capabilities: List<String> = emptyList(),
    ) : WsFrame

    data class Ready(
        val epoch: String,
        val sequence: Long,
        val replayed: Long,
        val gap: Boolean,
        val capabilities: Set<String> = emptySet(),
        val machine: MachineDescriptorPayload? = null,
    ) : WsFrame

    data class MachineDescriptorPayload(
        val installId: String,
        val label: String,
        val alwaysOn: Boolean,
        val kind: String,
    ) {
        fun toJson(): JsonObject = JsonObject(
            linkedMapOf(
                "installId" to JsonString(installId),
                "label" to JsonString(label),
                "alwaysOn" to JsonBoolean(alwaysOn),
                "kind" to JsonString(kind),
            ),
        )

        companion object {
            fun fromJson(obj: JsonObject): MachineDescriptorPayload? {
                val installId = (obj.values["installId"] as? JsonString)?.value?.takeIf(String::isNotBlank) ?: return null
                val label = (obj.values["label"] as? JsonString)?.value?.takeIf(String::isNotBlank) ?: return null
                val alwaysOn = (obj.values["alwaysOn"] as? JsonBoolean)?.value ?: return null
                val kind = (obj.values["kind"] as? JsonString)?.value?.takeIf { it == "desktop" || it == "server" } ?: return null
                return MachineDescriptorPayload(installId, label, alwaysOn, kind)
            }
        }
    }

    data class Ping(val timestamp: Long) : WsFrame

    data class Pong(val timestamp: Long) : WsFrame

    data class Auth(
        val session: String? = null,
        val pairing: String? = null,
        val label: String? = null,
        val device: DeviceIdentityPayload? = null,
    ) : WsFrame

    sealed interface Authed : WsFrame {
        data class Success(
            val session: String?,
            val scopes: List<String>,
        ) : Authed

        data class Failure(
            val error: String,
        ) : Authed
    }
}

fun WsFrame.toJson(): JsonObject {
    fun jsonObject(vararg values: Pair<String, JsonValue?>): JsonObject {
        val map = linkedMapOf<String, JsonValue>()
        values.forEach { (key, value) -> if (value != null) map[key] = value }
        return JsonObject(map)
    }

    fun number(value: Long) = JsonNumber(value.toString())

    return when (this) {
        is WsFrame.Request -> jsonObject(
            "k" to JsonString("req"),
            "id" to number(id),
            "ch" to JsonString(channel),
            "args" to args,
        )
        is WsFrame.Response.Success -> jsonObject(
            "k" to JsonString("res"),
            "id" to number(id),
            "ok" to JsonBoolean(true),
            "result" to result,
        )
        is WsFrame.Response.Failure -> jsonObject(
            "k" to JsonString("res"),
            "id" to number(id),
            "ok" to JsonBoolean(false),
            "error" to JsonString(error),
        )
        is WsFrame.Send -> jsonObject(
            "k" to JsonString("snd"),
            "ch" to JsonString(channel),
            "args" to args,
        )
        is WsFrame.Event -> jsonObject(
            "k" to JsonString("evt"),
            "ch" to JsonString(channel),
            "args" to args,
            "seq" to sequence?.let(::number),
        )
        is WsFrame.Hello -> jsonObject(
            "k" to JsonString("hello"),
            "since" to resume?.sequence?.let(::number),
            "epoch" to resume?.epoch?.let(::JsonString),
            "capabilities" to capabilities.takeIf { it.isNotEmpty() }?.let { names ->
                JsonArray(names.map(::JsonString))
            },
        )
        is WsFrame.Ready -> jsonObject(
            "k" to JsonString("ready"),
            "epoch" to JsonString(epoch),
            "seq" to number(sequence),
            "replayed" to number(replayed),
            "gap" to JsonBoolean(gap),
            "capabilities" to capabilities
                .takeIf(Set<String>::isNotEmpty)
                ?.sorted()
                ?.map(::JsonString)
                ?.let(::JsonArray),
            "machine" to machine?.toJson(),
        )
        is WsFrame.Ping -> jsonObject("k" to JsonString("ping"), "t" to number(timestamp))
        is WsFrame.Pong -> jsonObject("k" to JsonString("pong"), "t" to number(timestamp))
        is WsFrame.Auth -> jsonObject(
            "k" to JsonString("auth"),
            "session" to session?.let(::JsonString),
            "pairing" to pairing?.let(::JsonString),
            "label" to label?.let(::JsonString),
            "device" to device?.toJson(),
        )
        is WsFrame.Authed.Success -> jsonObject(
            "k" to JsonString("authed"),
            "ok" to JsonBoolean(true),
            "session" to session?.let(::JsonString),
            "scopes" to JsonArray(scopes.map(::JsonString)),
        )
        is WsFrame.Authed.Failure -> jsonObject(
            "k" to JsonString("authed"),
            "ok" to JsonBoolean(false),
            "error" to JsonString(error),
        )
    }
}

object WsProtocol {
    fun encode(frame: WsFrame): String = JsonCodec.encode(frame.toJson())

    fun decode(wire: String): WsFrame? {
        val frame = try {
            JsonCodec.parse(wire) as? JsonObject
        } catch (_: RuntimeException) {
            null
        } ?: return null

        return when (frame.stringOrNull("k")) {
            "req" -> {
                val id = frame.longOrNull("id") ?: return null
                val channel = frame.stringOrNull("ch") ?: return null
                val args = frame.values["args"] as? JsonArray ?: return null
                WsFrame.Request(id, channel, args)
            }
            "res" -> {
                val id = frame.longOrNull("id") ?: return null
                when (frame.booleanOrNull("ok")) {
                    true -> WsFrame.Response.Success(id, frame.values["result"])
                    false -> WsFrame.Response.Failure(
                        id,
                        frame.stringOrNull("error") ?: return null,
                    )
                    null -> null
                }
            }
            "snd" -> {
                val channel = frame.stringOrNull("ch") ?: return null
                val args = frame.values["args"] as? JsonArray ?: return null
                WsFrame.Send(channel, args)
            }
            "evt" -> {
                val channel = frame.stringOrNull("ch") ?: return null
                val args = frame.values["args"] as? JsonArray ?: return null
                WsFrame.Event(channel, args, frame.longOrNull("seq"))
            }
            "hello" -> {
                val since = frame.longOrNull("since")
                val epoch = frame.stringOrNull("epoch")
                WsFrame.Hello(
                    if (since == null && epoch == null) null else ResumeCursor(epoch, since),
                    // Anything that is not a list of names reads as none, never as a
                    // bad frame: the backend does the same, since a resume must not
                    // fail over a cosmetic field.
                    capabilities = (frame.values["capabilities"] as? JsonArray)
                        ?.values.orEmpty()
                        .mapNotNull { (it as? JsonString)?.value },
                )
            }
            "ready" -> WsFrame.Ready(
                epoch = frame.stringOrNull("epoch") ?: return null,
                sequence = frame.longOrNull("seq") ?: return null,
                replayed = frame.longOrNull("replayed") ?: return null,
                gap = frame.booleanOrNull("gap") ?: return null,
                capabilities = when (val rawCapabilities = frame.values["capabilities"]) {
                    null -> emptySet()
                    is JsonArray -> rawCapabilities.values.mapTo(linkedSetOf()) {
                        (it as? JsonString)?.value ?: return null
                    }
                    else -> return null
                },
                machine = (frame.values["machine"] as? JsonObject)?.let(WsFrame.MachineDescriptorPayload::fromJson),
            )
            "ping" -> WsFrame.Ping(frame.longOrNull("t") ?: return null)
            "pong" -> WsFrame.Pong(frame.longOrNull("t") ?: return null)
            "auth" -> {
                val session = frame.stringOrNull("session")
                val pairing = frame.stringOrNull("pairing")
                if (session == null && pairing == null) return null
                WsFrame.Auth(
                    session,
                    pairing,
                    frame.stringOrNull("label"),
                    (frame.values["device"] as? JsonObject)?.let(DeviceIdentityPayload::fromJson),
                )
            }
            "authed" -> when (frame.booleanOrNull("ok")) {
                true -> {
                    val scopes = (frame.values["scopes"] as? JsonArray)?.values
                        ?.map { (it as? JsonString)?.value ?: return null }
                        ?: return null
                    WsFrame.Authed.Success(frame.stringOrNull("session"), scopes)
                }
                false -> WsFrame.Authed.Failure(frame.stringOrNull("error") ?: return null)
                null -> null
            }
            else -> null
        }
    }
}

enum class RuntimeEventKind {
    Known,
    Extension,
}

data class RuntimeEventPayload(
    val type: String,
    val threadId: String,
    val kind: RuntimeEventKind,
    val raw: JsonObject,
    /** Transport sequence. Null on unsequenced transports, like the IAP TCP host. */
    val sequence: Long? = null,
) {
    companion object {
        private val knownTypes = setOf(
            "content",
            "user.message",
            "tool.started",
            "tool.completed",
            "tool.denied",
            "request.opened",
            "request.closed",
            "request.expired",
            "turn.completed",
            "turn.retrying",
            "error",
            "status",
            "session",
            "session.provider",
            "context_window",
            "model.variants",
            "model.unavailable",
            "plan.proposed",
            "question.asked",
            "question.answered",
            "file.edited",
            "worktree.drift",
            "spend.blocked",
            "thread.read",
            "peer.message",
            "todo.updated",
            "task.notification",
            "turn.queued",
            "turn.dequeued",
            "turn.queue-held",
            "prompt.suggestion",
        )

        fun parse(raw: JsonObject): RuntimeEventPayload? {
            val type = raw.stringOrNull("type") ?: return null
            val threadId = raw.stringOrNull("threadId") ?: return null
            return RuntimeEventPayload(
                type = type,
                threadId = threadId,
                kind = if (type in knownTypes) RuntimeEventKind.Known else RuntimeEventKind.Extension,
                raw = raw,
            )
        }
    }
}
