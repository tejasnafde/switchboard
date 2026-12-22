package app.switchboard.mobile.domain.thread

import app.switchboard.mobile.protocol.JsonArray
import app.switchboard.mobile.protocol.JsonBoolean
import app.switchboard.mobile.protocol.JsonNull
import app.switchboard.mobile.protocol.JsonNumber
import app.switchboard.mobile.protocol.JsonObject
import app.switchboard.mobile.protocol.JsonString
import app.switchboard.mobile.protocol.JsonValue
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class ThreadEventDecoderTest {
    @Test
    fun `user message decodes display body images and validated pill metadata`() {
        val event = ThreadEventDecoder.decode(
            event(
                "user.message",
                "text" to s("context wrapper\n\nvisible"),
                "displayBody" to s("visible"),
                "pillsMeta" to obj(
                    // A desktop quote also names its source chat and message; the phone ignores both.
                    "selection-1" to obj(
                        "label" to s("Admin panel"),
                        "kind" to s("chat-message"),
                        "sourceConversationId" to s("conv-1"),
                        "sourceMessageId" to s("msg-1"),
                    ),
                    "review-1" to obj(
                        "label" to s("3 review conversations · #612 · worker.py:88"),
                        "kind" to s("review"),
                    ),
                    "invalid" to obj(
                        "label" to s("Ignored"),
                        "kind" to s("other"),
                    ),
                ),
                "images" to arr(
                    obj(
                        "url" to s("data:image/png;base64,AAA"),
                        "mimeType" to s("image/png"),
                    ),
                ),
                "origin" to s("phone-image"),
                "at" to n(1),
            ),
        ) as ThreadRuntimeEvent.Known

        val message = event.payload as ThreadEventPayload.UserMessage
        assertEquals("visible", message.displayBody)
        assertEquals("data:image/png;base64,AAA", message.images.single().url)
        assertEquals(MessagePill("Admin panel", "chat-message"), message.pillsMeta["selection-1"])
        assertEquals(MessagePill("3 review conversations · #612 · worker.py:88", "review"), message.pillsMeta["review-1"])
        assertEquals(setOf("selection-1", "review-1"), message.pillsMeta.keys)
    }
    @Test
    fun decodesEveryKnownRuntimeEventWithoutDroppingExtensionFields() {
        val fixtures = listOf(
            event("content", "messageId" to s("m1"), "text" to s("hello"), "append" to b(true), "streamKind" to s("assistant")) to ThreadEventKind.Content,
            event("user.message", "text" to s("hi"), "origin" to s("phone-1"), "at" to n(10)) to ThreadEventKind.UserMessage,
            event("tool.started", "toolId" to s("tool-1"), "toolName" to s("Read"), "input" to obj("path" to s("a.kt"))) to ThreadEventKind.ToolStarted,
            event("tool.completed", "toolId" to s("tool-1"), "output" to s("done")) to ThreadEventKind.ToolCompleted,
            event("tool.denied", "toolName" to s("Write"), "reason" to s("plan mode"), "mode" to s("plan")) to ThreadEventKind.ToolDenied,
            event("request.opened", "requestId" to s("r1"), "requestType" to s("tool"), "toolName" to s("Bash"), "detail" to s("npm test")) to ThreadEventKind.RequestOpened,
            event("request.closed", "requestId" to s("r1"), "decision" to s("approve")) to ThreadEventKind.RequestClosed,
            event("turn.completed", "turnId" to s("turn-1"), "costUsd" to n("0.12"), "usedTokens" to n(9), "maxTokens" to n(100), "numTurns" to n(2), "durationMs" to n(1200)) to ThreadEventKind.TurnCompleted,
            event("turn.retrying", "turnId" to s("turn-1"), "message" to s("retrying")) to ThreadEventKind.TurnRetrying,
            event("error", "message" to s("failed"), "turnId" to s("turn-1")) to ThreadEventKind.Error,
            event("status", "status" to s("running")) to ThreadEventKind.Status,
            event("session", "sessionId" to s("session-1")) to ThreadEventKind.Session,
            event("session.provider", "provider" to s("codex"), "instanceId" to JsonNull, "instanceName" to JsonNull) to ThreadEventKind.SessionProvider,
            event("context_window", "usedTokens" to n(44), "maxTokens" to JsonNull, "model" to s("gpt-5.6-luna"), "costUsd" to n("0.5")) to ThreadEventKind.ContextWindow,
            event("model.variants", "modelId" to s("m"), "availableVariants" to arr(s("low"), s("high")), "currentVariant" to s("high")) to ThreadEventKind.ModelVariants,
            event("model.unavailable", "model" to s("claude-opus-4-7")) to ThreadEventKind.ModelUnavailable,
            event("plan.proposed", "planId" to s("p1"), "planMarkdown" to s("# Plan")) to ThreadEventKind.PlanProposed,
            event("question.asked", "requestId" to s("q1"), "questions" to arr(question())) to ThreadEventKind.QuestionAsked,
            event("question.answered", "requestId" to s("q1"), "answers" to arr(arr(s("A"), s("B")))) to ThreadEventKind.QuestionAnswered,
            event("file.edited", "turnId" to s("turn-1"), "fileEditId" to s("edit-1"), "repoRoot" to s("/repo"), "relPath" to s("a.kt"), "changeKind" to s("modify"), "oldContent" to s("old"), "newContent" to s("new")) to ThreadEventKind.FileEdited,
            event("worktree.drift", "worktreePath" to s("/repo/.switchboard/w"), "branch" to s("sb/w")) to ThreadEventKind.WorktreeDrift,
            event("spend.blocked", "instanceId" to JsonNull, "model" to s("fable"), "reason" to s("disabled"), "scope" to s("not-provisioned"), "resetsAtMs" to n(50)) to ThreadEventKind.SpendBlocked,
            event("thread.read", "at" to n(80)) to ThreadEventKind.ThreadRead,
            event("peer.message", "direction" to s("received"), "initiator" to s("agent"), "messageId" to s("peer-1"), "peerThreadId" to s("other"), "peerLabel" to s("Other"), "text" to s("hello"), "at" to n(90)) to ThreadEventKind.PeerMessage,
            event("todo.updated", "todoId" to s("todo-1"), "items" to arr(obj("text" to s("Ship"), "status" to s("in_progress")))) to ThreadEventKind.TodoUpdated,
            event("turn.queued", "messageId" to s("remote_q"), "text" to s("later"), "queuedAt" to n(5)) to ThreadEventKind.TurnQueued,
            event("turn.dequeued", "messageId" to s("remote_q"), "reason" to s("cancelled")) to ThreadEventKind.TurnDequeued,
            event("prompt.suggestion", "text" to s("Run the tests")) to ThreadEventKind.PromptSuggestion,
        )

        fixtures.forEach { (raw, kind) ->
            val decoded = ThreadEventDecoder.decode(raw)
            assertEquals(kind, decoded.kind)
            assertEquals(s("kept"), decoded.raw.values["future"])
        }
    }

    @Test
    fun `turn completed reads input and output tokens and older backends send none`() {
        fun payload(vararg extra: Pair<String, JsonValue>) =
            (ThreadEventDecoder.decode(event("turn.completed", "costUsd" to n("1.25"), *extra)) as ThreadRuntimeEvent.Known)
                .payload as ThreadEventPayload.TurnCompleted

        val counted = payload("inputTokens" to n(12_300), "outputTokens" to n(1_200))
        assertEquals(12_300L, counted.inputTokens)
        assertEquals(1_200L, counted.outputTokens)
        assertEquals(1.25, counted.costUsd!!, 0.0)

        val old = payload()
        assertNull(old.inputTokens)
        assertNull(old.outputTokens)

        // A count of an unexpected shape reads as absent; the turn still completes.
        val odd = payload("inputTokens" to s("many"), "outputTokens" to n("7.0"))
        assertNull(odd.inputTokens)
        assertEquals(7L, odd.outputTokens)
    }

    @Test
    fun `prompt suggestion is trimmed and an empty or overlong one reads as none`() {
        fun text(value: JsonValue?) = ((ThreadEventDecoder.decode(
            if (value == null) event("prompt.suggestion") else event("prompt.suggestion", "text" to value),
        ) as ThreadRuntimeEvent.Known).payload as ThreadEventPayload.PromptSuggestion).text

        assertEquals("Run the tests", text(s("  Run the tests \n")))
        assertNull(text(s("   ")))
        assertNull(text(s("x".repeat(501))))
        assertEquals("x".repeat(500), text(s("x".repeat(500))))
        assertNull(text(n(3)))
        assertNull(text(null))
    }

    @Test
    fun modelUnavailableDecodesTheDroppedModelId() {
        val event = ThreadEventDecoder.decode(
            event("model.unavailable", "model" to s("claude-opus-4-7")),
        ) as ThreadRuntimeEvent.Known

        val payload = event.payload as ThreadEventPayload.ModelUnavailable
        assertEquals("claude-opus-4-7", payload.model)
    }

    @Test
    fun requestOpenedDecodesTheReasonAndOlderPayloadsHaveNone() {
        fun payload(raw: JsonObject) = (ThreadEventDecoder.decode(raw) as ThreadRuntimeEvent.Known).payload as ThreadEventPayload.RequestOpened
        val fields = arrayOf<Pair<String, JsonValue>>("requestId" to s("r1"), "requestType" to s("command"), "toolName" to s("Bash"), "detail" to s("git push"))

        assertEquals("Your ask rule Bash matched.", payload(event("request.opened", *fields, "reason" to s("Your ask rule Bash matched."))).reason)
        assertEquals(null, payload(event("request.opened", *fields)).reason)
    }

    @Test
    fun fileEditedDecodesTheOmittedCountsAndABackendThatKeepsDiffsSendsNone() {
        fun payload(vararg extra: Pair<String, JsonValue>) = (
            ThreadEventDecoder.decode(
                event(
                    "file.edited", "turnId" to s("turn-1"), "fileEditId" to s("edit-1"), "repoRoot" to s("/repo"),
                    "relPath" to s("a.kt"), "changeKind" to s("modify"), "oldContent" to s(""), "newContent" to s(""),
                    *extra,
                ),
            ) as ThreadRuntimeEvent.Known
            ).payload as ThreadEventPayload.FileEdited

        assertEquals(
            FileDiffOmission(addedLines = 12, removedLines = 3, countsExact = false),
            payload(
                "diffOmitted" to obj(
                    "reason" to s("setting"),
                    "addedLines" to n(12),
                    "removedLines" to n(3),
                    "countsExact" to b(false),
                ),
            ).diffOmitted,
        )
        assertEquals(null, payload().diffOmitted)
    }

    @Test
    fun subagentFieldsDecodeAndOlderPayloadsKeepTheirDefaults() {
        fun payload(raw: JsonObject) = (ThreadEventDecoder.decode(raw) as ThreadRuntimeEvent.Known).payload

        val started = payload(
            event("tool.started", "toolId" to s("B"), "toolName" to s("Bash"), "input" to obj(), "parentToolCallId" to s("A")),
        ) as ThreadEventPayload.ToolStarted
        val completed = payload(
            event("tool.completed", "toolId" to s("B"), "output" to s("x"), "isError" to b(true), "parentToolCallId" to s("A")),
        ) as ThreadEventPayload.ToolCompleted
        val content = payload(
            event("content", "messageId" to s("m"), "text" to s("t"), "streamKind" to s("assistant"), "parentToolCallId" to s("A")),
        ) as ThreadEventPayload.Content
        val notice = payload(
            event(
                "task.notification", "messageId" to s("n"), "taskId" to s("k"), "status" to s("completed"),
                "summary" to s("s"), "at" to n(1), "toolUseId" to s("A"),
            ),
        ) as ThreadEventPayload.TaskNotification
        assertEquals("A", started.parentToolCallId)
        assertEquals(ThreadEventPayload.ToolCompleted("B", "x", isError = true, parentToolCallId = "A"), completed)
        assertEquals("A", content.parentToolCallId)
        assertEquals("A", notice.toolUseId)

        val oldStarted = payload(event("tool.started", "toolId" to s("B"), "toolName" to s("Bash"), "input" to obj()))
        val oldCompleted = payload(event("tool.completed", "toolId" to s("B"), "output" to s("x")))
        val oldNotice = payload(
            event("task.notification", "messageId" to s("n"), "taskId" to s("k"), "status" to s("completed"), "summary" to s("s"), "at" to n(1)),
        ) as ThreadEventPayload.TaskNotification
        assertEquals(ThreadEventPayload.ToolStarted("B", "Bash", obj()), oldStarted)
        assertEquals(ThreadEventPayload.ToolCompleted("B", "x"), oldCompleted)
        assertEquals(null, oldNotice.toolUseId)
    }

    @Test
    fun malformedKnownAndUnknownEventsBecomeNonFatalVisibleExtensions() {
        val malformed = ThreadEventDecoder.decode(event("content", "text" to s("missing ids")))
        val extension = ThreadEventDecoder.decode(event("provider.future", "payload" to n(3)))

        assertTrue(malformed is ThreadRuntimeEvent.Malformed)
        assertTrue(extension is ThreadRuntimeEvent.Extension)
        assertEquals("provider.future", extension.type)
        assertEquals(n(3), extension.raw.values["payload"])
    }

    private fun question() = obj(
        "id" to s("choice"),
        "header" to s("Choose"),
        "question" to s("Which?"),
        "options" to arr(obj("label" to s("A"), "description" to s("First"))),
        "multiSelect" to b(false),
    )

    private fun event(type: String, vararg fields: Pair<String, JsonValue>): JsonObject =
        obj(
            "type" to s(type),
            "threadId" to s("thread-1"),
            *fields,
            "future" to s("kept"),
        )

    private fun obj(vararg fields: Pair<String, JsonValue>) = JsonObject(linkedMapOf(*fields))
    private fun arr(vararg values: JsonValue) = JsonArray(values.toList())
    private fun s(value: String) = JsonString(value)
    private fun b(value: Boolean) = JsonBoolean(value)
    private fun n(value: Long) = JsonNumber(value.toString())
    private fun n(value: String) = JsonNumber(value)
}
