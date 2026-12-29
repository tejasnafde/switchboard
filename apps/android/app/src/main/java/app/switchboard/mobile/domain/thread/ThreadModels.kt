package app.switchboard.mobile.domain.thread

import app.switchboard.mobile.domain.remote.MessageImage
import app.switchboard.mobile.protocol.JsonObject
import app.switchboard.mobile.protocol.JsonString
import app.switchboard.mobile.protocol.JsonValue

enum class ThreadEventKind {
    Content,
    UserMessage,
    ToolStarted,
    ToolCompleted,
    ToolDenied,
    RequestOpened,
    RequestClosed,
    RequestExpired,
    TurnCompleted,
    TurnRetrying,
    Error,
    Status,
    Session,
    SessionProvider,
    ContextWindow,
    ModelVariants,
    ModelUnavailable,
    PlanProposed,
    QuestionAsked,
    QuestionAnswered,
    FileEdited,
    WorktreeDrift,
    SpendBlocked,
    ThreadRead,
    PeerMessage,
    TodoUpdated,
    TaskNotification,
    TurnQueued,
    TurnDequeued,
    TurnQueueHeld,
    PromptSuggestion,
    Extension,
    Malformed,
}

data class ThreadEventScope(
    val connectionId: String,
    val generation: Long,
)

data class QuestionOption(
    val label: String,
    val description: String?,
)

data class ThreadQuestion(
    val id: String,
    val header: String,
    val question: String,
    val options: List<QuestionOption>,
    val multiSelect: Boolean,
)

data class TodoEntry(
    val text: String,
    val status: String,
)

data class MessagePill(
    val label: String,
    val kind: String,
    /** Where a quote came from; only a quote made on this phone sets them. */
    val sourceConversationId: String? = null,
    val sourceMessageId: String? = null,
)

private const val MAX_MESSAGE_PILLS = 32
private const val MAX_MESSAGE_PILL_ID_LENGTH = 128
private const val MAX_MESSAGE_PILL_LABEL_LENGTH = 120
private val MESSAGE_PILL_ID = Regex("[A-Za-z0-9_-]+")
private val MESSAGE_PILL_KINDS = setOf("file", "terminal", "chat-message", "review")

internal fun decodeMessagePills(value: JsonValue?): Map<String, MessagePill> {
    val entries = (value as? JsonObject)?.values ?: return emptyMap()
    return entries.entries
        .asSequence()
        .mapNotNull { (id, rawPill) ->
            if (id.length > MAX_MESSAGE_PILL_ID_LENGTH || !MESSAGE_PILL_ID.matches(id)) return@mapNotNull null
            val pill = rawPill as? JsonObject ?: return@mapNotNull null
            val label = (pill.values["label"] as? JsonString)?.value
                ?: return@mapNotNull null
            val kind = (pill.values["kind"] as? JsonString)?.value
                ?: return@mapNotNull null
            if (label.isBlank() || label.length > MAX_MESSAGE_PILL_LABEL_LENGTH || kind !in MESSAGE_PILL_KINDS) {
                return@mapNotNull null
            }
            id to MessagePill(label, kind)
        }
        .take(MAX_MESSAGE_PILLS)
        .toMap(linkedMapOf())
}

sealed interface ThreadEventPayload {
    data class Content(
        val messageId: String,
        val text: String,
        val append: Boolean,
        val streamKind: String,
        /** A subagent's own text: the Agent/Task call it ran inside. */
        val parentToolCallId: String? = null,
    ) : ThreadEventPayload
    data class UserMessage(
        val text: String,
        val displayBody: String?,
        val images: List<MessageImage>,
        val origin: String?,
        val at: Long,
        val pillsMeta: Map<String, MessagePill> = emptyMap(),
        /** The backend's context handoff marker row, stored just before this turn. */
        val handoffMarker: HandoffMarker? = null,
    ) : ThreadEventPayload
    data class HandoffMarker(val id: String, val text: String)
    data class ToolStarted(
        val toolId: String,
        val toolName: String,
        val input: JsonValue,
        /** Set when a subagent made this call: the Agent/Task call it ran inside. */
        val parentToolCallId: String? = null,
    ) : ThreadEventPayload
    data class ToolCompleted(
        val toolId: String,
        val output: String?,
        /** The provider reported the result as an error. */
        val isError: Boolean = false,
        val parentToolCallId: String? = null,
        /** [output] is only the start of the result. */
        val preview: Boolean = false,
    ) : ThreadEventPayload
    data class ToolDenied(val toolName: String, val reason: String, val mode: String) : ThreadEventPayload
    data class RequestOpened(
        val requestId: String,
        val requestType: String,
        val toolName: String,
        val detail: String,
        val hostWrite: HostWriteCard? = null,
        /** Why the provider asked. */
        val reason: String? = null,
        /** An agent asks for a secret; the phone can only decline it. */
        val secretRequest: SecretRequestCard? = null,
    ) : ThreadEventPayload
    data class RequestClosed(val requestId: String, val decision: String) : ThreadEventPayload
    /** The provider can no longer take an answer for this approval or question. */
    data class RequestExpired(val requestId: String, val reason: String) : ThreadEventPayload
    data class TurnCompleted(
        val turnId: String?,
        val costUsd: Double?,
        val usedTokens: Long?,
        val maxTokens: Long?,
        val numTurns: Long?,
        val durationMs: Long?,
        /** This turn's input tokens (cached input included) and output tokens; absent from older backends. */
        val inputTokens: Long? = null,
        val outputTokens: Long? = null,
    ) : ThreadEventPayload
    data class TurnRetrying(val turnId: String, val message: String) : ThreadEventPayload
    /** [usageLimitRow] is set when the backend parsed a usage limit's reset from [message]. */
    data class Error(
        val message: String,
        val turnId: String?,
        val usageLimitRow: UsageLimitRow? = null,
    ) : ThreadEventPayload
    data class Status(val status: String) : ThreadEventPayload
    data class Session(val sessionId: String) : ThreadEventPayload
    /** [runtimeMode] is set when the backend announces a mode change (from any client). */
    data class SessionProvider(
        val provider: String,
        val instanceId: String?,
        val instanceName: String?,
        val runtimeMode: String? = null,
        val canSteer: Boolean? = null,
    ) : ThreadEventPayload
    data class ContextWindow(
        val usedTokens: Long,
        val maxTokens: Long?,
        val model: String?,
        val costUsd: Double?,
    ) : ThreadEventPayload
    data class ModelVariants(val modelId: String, val availableVariants: List<String>, val currentVariant: String) : ThreadEventPayload
    /** The chat's picked model dropped out of the provider's live catalog; the backend already
     *  fell back to the default and this says so - mirrors RuntimeModelUnavailableEvent. */
    data class ModelUnavailable(val model: String) : ThreadEventPayload
    data class PlanProposed(val planId: String, val markdown: String) : ThreadEventPayload
    data class QuestionAsked(val requestId: String, val questions: List<ThreadQuestion>) : ThreadEventPayload
    data class QuestionAnswered(val requestId: String, val answers: List<List<String>>) : ThreadEventPayload
    data class FileEdited(
        val turnId: String,
        val fileEditId: String,
        val repoRoot: String,
        val relPath: String,
        val changeKind: String,
        val oldContent: String,
        val newContent: String,
        /** Set when "Keep file diffs" was off: the contents are empty and these are the counts. */
        val diffOmitted: FileDiffOmission? = null,
    ) : ThreadEventPayload
    data class WorktreeDrift(val worktreePath: String, val branch: String) : ThreadEventPayload
    data class SpendBlocked(
        val instanceId: String?,
        val model: String?,
        val reason: String?,
        val scope: String,
        val resetsAtMs: Long?,
    ) : ThreadEventPayload
    data class ThreadRead(val at: Long) : ThreadEventPayload
    data class PeerMessage(
        val direction: String,
        val initiator: String,
        val messageId: String,
        val peerThreadId: String,
        val peerLabel: String,
        val text: String,
        val at: Long,
    ) : ThreadEventPayload
    data class TodoUpdated(val todoId: String, val items: List<TodoEntry>) : ThreadEventPayload
    data class TaskNotification(
        val messageId: String,
        val taskId: String,
        val status: String,
        val summary: String,
        val outputFile: String?,
        val at: Long,
        /** The tool call that started the task (a background command or a background subagent's Agent call). */
        val toolUseId: String? = null,
    ) : ThreadEventPayload
    /** A message the backend holds until the running turn ends; `messageId` is its user row id. */
    data class TurnQueued(val messageId: String, val held: Boolean = false) : ThreadEventPayload
    /** The queue waits for Resume (`held`) or started again. */
    data class TurnQueueHeld(val held: Boolean) : ThreadEventPayload
    /** The agent's guess at the next message, already cleaned; null when it was empty or too long. */
    data class PromptSuggestion(val text: String?) : ThreadEventPayload
    /** It left the queue: started, promoted, cancelled or dropped. */
    data class TurnDequeued(val messageId: String, val reason: String, val error: String? = null) : ThreadEventPayload
}

object UserMessageVisibility {
    /** Null only for a message made entirely of generated context blocks. */
    fun visibleText(text: String, displayBody: String?): String? {
        if (displayBody != null) return displayBody
        val split = SyntheticUserMessage.split(text) ?: return text
        return if (split.parts.isEmpty() && split.userText.isEmpty()) null else text
    }
}

sealed interface ThreadRuntimeEvent {
    val kind: ThreadEventKind
    val type: String
    val threadId: String
    val raw: JsonObject

    data class Known(
        override val kind: ThreadEventKind,
        override val type: String,
        override val threadId: String,
        val payload: ThreadEventPayload,
        override val raw: JsonObject,
    ) : ThreadRuntimeEvent

    data class Extension(
        override val type: String,
        override val threadId: String,
        override val raw: JsonObject,
    ) : ThreadRuntimeEvent {
        override val kind = ThreadEventKind.Extension
    }

    data class Malformed(
        override val type: String,
        override val threadId: String,
        val error: String,
        override val raw: JsonObject,
    ) : ThreadRuntimeEvent {
        override val kind = ThreadEventKind.Malformed
    }
}

sealed interface FeedItem {
    val id: String

    data class User(
        override val id: String,
        val text: String,
        val at: Long,
        val images: List<MessageImage> = emptyList(),
        val pillsMeta: Map<String, MessagePill> = emptyMap(),
        /**
         * Raw provider transcript text (history content with no typed displayBody).
         * Only this is split into synthetic rows, so a typed message that starts
         * with a marker such as "[Request interrupted by user]" stays a bubble.
         */
        val fromTranscript: Boolean = false,
    ) : FeedItem
    data class Text(
        override val id: String,
        val messageId: String,
        val text: String,
        val stream: String,
        val done: Boolean = false,
        val durationMs: Long? = null,
        /** A subagent's own text: the Agent/Task call it belongs to. */
        val parentToolCallId: String? = null,
    ) : FeedItem
    data class Tool(
        override val id: String,
        val toolId: String,
        val toolName: String,
        val input: JsonValue?,
        val output: String? = null,
        val state: String,
        /** The Agent/Task call this one ran inside, for a subagent's own steps. */
        val parentToolCallId: String? = null,
        /** The provider reported the result as an error. */
        val isError: Boolean = false,
        /** When the call started, for a background agent's duration. */
        val startedAt: Long? = null,
        /** Part of the call was left out; `app:load-tool-call` serves the whole. */
        val preview: Boolean = false,
    ) : FeedItem
    data class Denial(override val id: String, val toolName: String, val reason: String, val mode: String) : FeedItem
    data class Approval(
        override val id: String,
        val requestId: String,
        val toolName: String,
        val detail: String,
        val requestType: String,
        val state: String,
        /** A pull request write an agent asked for. */
        val hostWrite: HostWriteCard? = null,
        /** Why the provider asked. */
        val reason: String? = null,
        /** An agent asks for a secret; the phone can only decline it. */
        val secretRequest: SecretRequestCard? = null,
    ) : FeedItem
    data class Retry(override val id: String, val turnId: String, val message: String, val active: Boolean) : FeedItem
    data class Error(override val id: String, val message: String, val turnId: String?) : FeedItem
    data class Plan(override val id: String, val planId: String, val markdown: String) : FeedItem
    data class Question(
        override val id: String,
        val requestId: String,
        val questions: List<ThreadQuestion>,
        val answers: List<List<String>>? = null,
    ) : FeedItem
    data class FileEdit(
        override val id: String,
        val fileEditId: String,
        val repoRoot: String,
        val relPath: String,
        val changeKind: String,
        val oldContent: String,
        val newContent: String,
        /** Set when "Keep file diffs" was off: the contents are empty and these are the counts. */
        val diffOmitted: FileDiffOmission? = null,
    ) : FeedItem
    data class Drift(override val id: String, val worktreePath: String, val branch: String) : FeedItem
    data class SpendBlocked(
        override val id: String,
        val instanceId: String?,
        val model: String?,
        val reason: String?,
        val scope: String,
        val resetsAtMs: Long?,
    ) : FeedItem
    data class Peer(
        override val id: String,
        val direction: String,
        val initiator: String,
        val messageId: String,
        val peerThreadId: String,
        val peerLabel: String,
        val text: String,
        val at: Long,
    ) : FeedItem
    data class Todo(override val id: String, val todoId: String, val items: List<TodoEntry>) : FeedItem
    data class RawNotice(
        override val id: String,
        val eventType: String,
        val text: String,
        val raw: JsonObject,
    ) : FeedItem
}

data class ThreadSnapshot(
    val threadId: String,
    val feed: List<FeedItem>,
)

data class DriftSuggestion(val worktreePath: String, val branch: String)

data class SpendBlock(
    val instanceId: String?,
    val model: String?,
    val reason: String?,
    val scope: String,
    val resetsAtMs: Long?,
)
