package app.switchboard.mobile.domain.remote

import app.switchboard.mobile.domain.iap.IapDiscoveredTarget
import app.switchboard.mobile.domain.thread.DiffStat
import app.switchboard.mobile.domain.thread.FileDiffStorage
import app.switchboard.mobile.domain.thread.decodeMessagePills
import app.switchboard.mobile.domain.usage.ProviderUsage
import app.switchboard.mobile.domain.usage.UsageOverage
import app.switchboard.mobile.domain.usage.UsageStatus
import app.switchboard.mobile.domain.usage.UsageWindow
import app.switchboard.mobile.protocol.JsonArray
import app.switchboard.mobile.protocol.JsonBoolean
import app.switchboard.mobile.protocol.JsonNull
import app.switchboard.mobile.protocol.JsonNumber
import app.switchboard.mobile.protocol.JsonObject
import app.switchboard.mobile.protocol.JsonString
import app.switchboard.mobile.protocol.JsonValue

object RemoteDecoders {
    fun iapTargets(value: JsonValue?): List<IapDiscoveredTarget> =
        value.array().values.map {
            val raw = it.obj()
            IapDiscoveredTarget(
                alias = raw.stringRequired("alias"),
                instance = raw.stringRequired("instance"),
                project = raw.stringRequired("project"),
                zone = raw.stringRequired("zone"),
            )
        }

    fun projects(value: JsonValue?): List<Project> =
        value.array().values.map { project(it.obj()) }

    fun conversations(value: JsonValue?): List<Conversation> =
        value.array().values.map { conversation(it.obj()) }

    fun messageSearch(value: JsonValue?): List<MessageSearchResult> =
        value.array().values.map {
            val raw = it.obj()
            MessageSearchResult(
                messageId = raw.stringRequired("messageId"),
                conversationId = raw.stringRequired("conversationId"),
                role = raw.stringRequired("role"),
                content = raw.stringRequired("content"),
                snippet = raw.stringRequired("snippet"),
                conversationTitle = raw.stringRequired("conversationTitle"),
                projectPath = raw.stringRequired("projectPath"),
                agentType = raw.stringRequired("agentType"),
                worktreePath = raw.string("worktreePath"),
                worktreeBranch = raw.string("worktreeBranch"),
                raw = raw,
                archived = raw.boolean("archived") ?: false,
            )
        }

    fun workspaces(value: JsonValue?): List<Workspace> =
        value.array().values.map { workspace(it.obj()) }

    fun projectLinks(value: JsonValue?): List<ProjectLinkRecord> =
        value.array().values.mapNotNull { entry ->
            val obj = entry as? JsonObject ?: return@mapNotNull null
            val machineId = obj.string("machineId") ?: return@mapNotNull null
            val projectPath = obj.string("projectPath") ?: return@mapNotNull null
            val anchorId = obj.string("anchorId") ?: ""
            val kind = obj.string("linkKind")?.let { raw ->
                runCatching { ProjectLinkKind.valueOf(raw.uppercase()) }.getOrNull()
            } ?: return@mapNotNull null
            val updatedAt = obj.long("updatedAt") ?: 0L
            ProjectLinkRecord(
                machineId = machineId,
                projectPath = projectPath,
                anchorId = anchorId,
                linkKind = kind,
                updatedAt = updatedAt,
            )
        }

    fun projectLinkMutationLinks(value: JsonValue?): List<ProjectLinkRecord> {
        val obj = value.obj()
        return projectLinks(obj.values["links"] ?: JsonArray(emptyList()))
    }

    fun providerInstances(value: JsonValue?): List<ProviderInstance> =
        value.array().values.map {
            val raw = it.obj()
            ProviderInstance(
                id = raw.stringRequired("id"),
                agentType = raw.stringRequired("agentType"),
                displayName = raw.stringRequired("displayName"),
                accentColor = raw.string("accentColor"),
                authMode = raw.stringRequired("authMode"),
                envKeys = raw.required("envKeys").array().values.map { key ->
                    (key as? JsonString)?.value ?: error("Expected envKeys string")
                },
                oauthDir = raw.string("oauthDir"),
                enabled = raw.booleanRequired("enabled"),
                createdAt = raw.longRequired("createdAt"),
                updatedAt = raw.longRequired("updatedAt"),
                raw = raw,
                lastPlan = raw.string("lastPlan"),
            )
        }

    fun toolOutput(value: JsonValue?) = ToolOutput((value.obj().values["toolCall"] as? JsonObject)?.string("output"))

    fun loadedSession(value: JsonValue?): LoadedSession {
        val raw = value.obj()
        return LoadedSession(
            messages = raw.required("messages").array().values.map { message(it.obj()) },
            meta = when (val meta = raw.values["meta"]) {
                null, JsonNull -> null
                else -> sessionMeta(meta.obj())
            },
            total = raw.long("total"),
            truncated = raw.boolean("truncated"),
            raw = raw,
        )
    }

    fun startedSession(value: JsonValue?): StartedSession {
        val raw = value.obj()
        return StartedSession(
            threadId = raw.stringRequired("threadId"),
            provider = raw.stringRequired("provider"),
            status = raw.stringRequired("status"),
            cwd = raw.stringRequired("cwd"),
            sessionId = raw.string("sessionId"),
            raw = raw,
        )
    }

    fun markRead(value: JsonValue?): MarkReadResult {
        val raw = value.obj()
        return MarkReadResult(
            ok = raw.booleanRequired("ok"),
            at = raw.longRequired("at"),
            raw = raw,
        )
    }

    fun currentBranch(value: JsonValue?): CurrentBranchResult {
        val raw = value.obj()
        return if (raw.booleanRequired("ok")) {
            CurrentBranchResult.Available(raw.string("branch"))
        } else {
            CurrentBranchResult.Unavailable(
                message = raw.stringRequired("error"),
                missing = raw.boolean("missing") ?: false,
            )
        }
    }

    /** `git:diff-stat`; null when the folder is not a repository or the read failed. */
    fun diffStat(value: JsonValue?): DiffStat? {
        val raw = value.obj()
        if (!raw.booleanRequired("ok")) return null
        return DiffStat(added = raw.longRequired("added"), removed = raw.longRequired("removed"))
    }

    /**
     * `provider-instances:usage`: the whole reading. Lenient, since older
     * backends leave fields out: a window or overage without an id or label is
     * dropped, and an unknown status reads as an error.
     */
    fun providerUsage(value: JsonValue?): ProviderUsage {
        val raw = value.obj()
        fun JsonObject.text(key: String): String? = (values[key] as? JsonString)?.value
        fun JsonObject.number(key: String): Double? =
            (values[key] as? JsonNumber)?.source?.toDoubleOrNull()?.takeIf { it.isFinite() }
        fun JsonObject.whole(key: String): Long? = number(key)?.toLong()
        val windows = raw.lenientArray("windows").mapNotNull { item ->
            val w = item as? JsonObject ?: return@mapNotNull null
            UsageWindow(
                id = w.text("id") ?: return@mapNotNull null,
                label = w.text("label") ?: return@mapNotNull null,
                kind = w.text("kind") ?: "other",
                usedPercent = w.number("usedPercent"),
                resetsAtMs = w.whole("resetsAtMs"),
                windowMinutes = w.whole("windowMinutes"),
                severity = w.text("severity") ?: "ok",
                detail = w.text("detail"),
                reached = (w.values["reached"] as? JsonBoolean)?.value == true,
            )
        }
        val overage = raw.lenientArray("overage").mapNotNull { item ->
            val o = item as? JsonObject ?: return@mapNotNull null
            UsageOverage(
                id = o.text("id") ?: return@mapNotNull null,
                label = o.text("label") ?: return@mapNotNull null,
                enabled = (o.values["enabled"] as? JsonBoolean)?.value == true,
                usedPercent = o.number("usedPercent"),
                detail = o.text("detail"),
            )
        }
        return ProviderUsage(
            instanceId = raw.text("instanceId") ?: "",
            agentType = raw.text("agentType") ?: "",
            status = UsageStatus.fromWire(raw.text("status")),
            plan = raw.text("plan"),
            account = raw.text("account"),
            windows = windows,
            overage = overage,
            resetCreditsAvailable = (raw.values["resetCredits"] as? JsonObject)?.whole("availableCount")?.toInt() ?: 0,
            message = raw.text("message"),
            fetchedAtMs = raw.whole("fetchedAtMs"),
        )
    }

    fun skills(value: JsonValue?): List<ProviderSkill>? {
        if (value == null || value === JsonNull) return null
        return value.array().values.map {
            val raw = it.obj()
            ProviderSkill(
                name = raw.stringRequired("name"),
                description = raw.string("description"),
                argumentHint = raw.string("argumentHint"),
                path = raw.string("path"),
                source = raw.stringRequired("source"),
                raw = raw,
            )
        }
    }

    fun models(value: JsonValue?): List<ModelOption>? {
        if (value == null || value === JsonNull) return null
        return value.array().values.map {
            val raw = it.obj()
            ModelOption(
                id = raw.stringRequired("id"),
                label = raw.stringRequired("label"),
                tier = raw.stringRequired("tier"),
                resolvedModel = raw.string("resolvedModel"),
                raw = raw,
            )
        }
    }

    /**
     * A thread's still-open approval/question/plan cards. Each element is the
     * original wire-shape event object (`request.opened` / `question.asked` /
     * `plan.proposed`) - identical to what streams live, so
     * `ThreadEventDecoder.decode` can decode it unchanged and feed it through
     * the same reducer path a live event takes.
     */
    fun pendingRequests(value: JsonValue?): List<JsonObject> {
        if (value == null || value === JsonNull) return emptyList()
        return value.array().values.map { it.obj() }
    }

    /** `provider:list-sessions`: each live session's current status, by thread id. */
    fun liveSessionStatuses(value: JsonValue?): Map<String, String> {
        if (value == null || value === JsonNull) return emptyMap()
        return value.array().values.mapNotNull {
            val raw = it.obj()
            val threadId = raw.string("threadId")?.takeIf(String::isNotBlank) ?: return@mapNotNull null
            threadId to (raw.string("status") ?: return@mapNotNull null)
        }.toMap()
    }

    fun queuedTurns(value: JsonValue?): List<app.switchboard.mobile.domain.thread.QueuedTurnSummary> {
        if (value == null || value === JsonNull) return emptyList()
        return value.array().values.map {
            val raw = it.obj()
            app.switchboard.mobile.domain.thread.QueuedTurnSummary(
                raw.stringRequired("messageId"),
                raw.string("text").orEmpty(),
                held = raw.boolean("held") ?: false,
                failed = raw.string("failed"),
            )
        }
    }

    fun queuedTurnAction(value: JsonValue?): app.switchboard.mobile.domain.thread.QueuedTurnActionResult {
        val raw = value.obj()
        return if (raw.booleanRequired("ok")) {
            val turn = raw.required("turn").obj()
            app.switchboard.mobile.domain.thread.QueuedTurnActionResult.Done(turn.string("text").orEmpty())
        } else {
            app.switchboard.mobile.domain.thread.QueuedTurnActionResult.Refused(
                raw.string("message") ?: raw.string("reason") ?: "Refused",
            )
        }
    }

    /** `pull-requests:links`: the pull requests linked to a chat, open to a phone's scopes. */
    fun prLinks(value: JsonValue?): List<app.switchboard.mobile.domain.thread.PrLink> {
        if (value == null || value === JsonNull) return emptyList()
        return value.array().values.map {
            val raw = it.obj()
            val ref = raw.required("ref").obj()
            app.switchboard.mobile.domain.thread.PrLink(
                ref = app.switchboard.mobile.domain.thread.PrLinkRef(
                    host = ref.stringRequired("host"),
                    owner = ref.stringRequired("owner"),
                    name = ref.stringRequired("name"),
                    number = ref.longRequired("number"),
                ),
                source = raw.stringRequired("source"),
                linkedAt = raw.longRequired("linkedAt"),
                state = raw.string("state"),
                stateAt = raw.long("stateAt"),
            )
        }
    }

    /** `pull-requests:unlink`: `{ ok: true }` or `{ ok: false, message }`. */
    fun prLinkUnlinkResult(value: JsonValue?): app.switchboard.mobile.domain.thread.PrLinkUnlinkResult {
        val raw = value.obj()
        return if (raw.booleanRequired("ok")) {
            app.switchboard.mobile.domain.thread.PrLinkUnlinkResult.Ok
        } else {
            app.switchboard.mobile.domain.thread.PrLinkUnlinkResult.Refused(raw.string("message") ?: "Refused")
        }
    }

    /** `provider:merge-back-preview`: a discriminated union on `status`. */
    fun mergeBackPreview(value: JsonValue?): app.switchboard.mobile.domain.thread.MergeBackPreview {
        val raw = value.obj()
        return when (val status = raw.stringRequired("status")) {
            "ready" -> app.switchboard.mobile.domain.thread.MergeBackPreview.Ready(
                parentId = raw.stringRequired("parentId"),
                parentTitle = raw.stringRequired("parentTitle"),
                text = raw.stringRequired("text"),
                turns = raw.longRequired("turns"),
                omittedTurns = raw.longRequired("omittedTurns"),
                files = raw.required("files").array().values.map {
                    (it as? JsonString)?.value ?: error("Expected files string")
                },
                moreFiles = raw.longRequired("moreFiles"),
                replacesPending = raw.booleanRequired("replacesPending"),
                token = raw.required("token"),
            )
            "empty" -> app.switchboard.mobile.domain.thread.MergeBackPreview.Empty(
                parentTitle = raw.stringRequired("parentTitle"),
                message = raw.stringRequired("message"),
            )
            "refused" -> app.switchboard.mobile.domain.thread.MergeBackPreview.Refused(
                message = raw.stringRequired("message"),
            )
            else -> error("Unknown merge-back preview status: $status")
        }
    }

    /** `provider:merge-back-send` / `-edit` / `-discard`: `{ ok: true }` or `{ ok: false, message }`. */
    fun mergeBackActionResult(value: JsonValue?): app.switchboard.mobile.domain.thread.MergeBackActionResult {
        val raw = value.obj()
        return if (raw.booleanRequired("ok")) {
            app.switchboard.mobile.domain.thread.MergeBackActionResult.Ok
        } else {
            app.switchboard.mobile.domain.thread.MergeBackActionResult.Refused(raw.string("message") ?: "Refused")
        }
    }

    fun limitState(value: JsonValue?): app.switchboard.mobile.domain.thread.LimitState =
        app.switchboard.mobile.domain.thread.LimitResume.decode(value)

    /** `provider:compaction-policy`: null for an agent with no idle compaction, or a shape this build cannot read. */
    fun compactionPolicy(value: JsonValue?): app.switchboard.mobile.domain.thread.CompactionOfferPolicy.Policy? {
        val raw = value as? JsonObject ?: return null
        val mode = raw.string("mode") ?: return null
        val ttl = raw.long("cacheTtlMs") ?: return null
        return app.switchboard.mobile.domain.thread.CompactionOfferPolicy.Policy(mode, ttl)
    }

    fun limitOutlook(value: JsonValue?): app.switchboard.mobile.domain.thread.LimitOutlook? =
        app.switchboard.mobile.domain.thread.LimitResume.decodeOutlook(value)

    fun limitResumeNowResult(value: JsonValue?): app.switchboard.mobile.domain.thread.LimitResumeNowResult {
        val raw = value.obj()
        return if (raw.booleanRequired("ok")) {
            app.switchboard.mobile.domain.thread.LimitResumeNowResult.Ok
        } else {
            app.switchboard.mobile.domain.thread.LimitResumeNowResult.Refused(raw.string("message") ?: "Refused")
        }
    }

    fun setting(value: JsonValue?): String? =
        when (value) {
            null, JsonNull -> null
            is JsonString -> value.value
            else -> error("Expected setting string or null")
        }

    private fun project(raw: JsonObject) = Project(
        path = raw.stringRequired("path"),
        name = raw.stringRequired("name"),
        sessions = raw.required("sessions").array().values.map {
            val session = it.obj()
            val fork = session.values["forkMetadata"] as? JsonObject
            SessionSummary(
                id = session.stringRequired("id"),
                source = session.stringRequired("source"),
                title = session.stringRequired("title"),
                startedAt = session.longRequired("startedAt"),
                messageCount = session.longRequired("messageCount"),
                filePath = session.stringRequired("filePath"),
                raw = session,
                agentType = session.string("agentType"),
                worktreePath = session.string("worktreePath"),
                worktreeBranch = session.string("worktreeBranch"),
                settledAt = session.long("settledAt"),
                snooze = ChatSnooze.stateOf(session),
                bridgeOrigin = BridgeOrigin.of(session.values["bridgeOrigin"]),
                hub = sessionHub(session.values["hub"]),
                statusLine = session.string("statusLine"),
                forkParentId = fork?.string("parentConversationId"),
                forkParentTitle = fork?.string("parentTitle"),
                move = ChatMove.decode(session.values["move"]),
            )
        },
        workspaceId = raw.string("workspaceId"),
        raw = raw,
        identity = ProjectAnchor.decodeIdentity(raw.values["identity"]),
    )

    /** `{ parentId }` on an open child, `{ openChildren }` on its parent; null from an older backend or with the flag off. */
    private fun sessionHub(value: JsonValue?): SessionHub? {
        val hub = value as? JsonObject ?: return null
        hub.string("parentId")?.let { return SessionHub.Child(it) }
        return hub.long("openChildren")?.let { SessionHub.Parent(it.toInt()) }
    }

    private fun conversation(raw: JsonObject) = Conversation(
        id = raw.stringRequired("id"),
        projectPath = raw.stringRequired("project_path"),
        agentType = raw.stringRequired("agent_type"),
        sessionId = raw.string("session_id"),
        title = raw.stringRequired("title"),
        createdAt = raw.longRequired("created_at"),
        updatedAt = raw.longRequired("updated_at"),
        worktreePath = raw.string("worktree_path"),
        worktreeBranch = raw.string("worktree_branch"),
        raw = raw,
        originSource = raw.string("origin_source"),
        statusLine = raw.string("status_line"),
        hubParentId = (raw.values["hub"] as? JsonObject)?.string("parentId"),
    )

    private fun workspace(raw: JsonObject) = Workspace(
        id = raw.stringRequired("id"),
        name = raw.stringRequired("name"),
        color = raw.string("color"),
        sortOrder = raw.longRequired("sortOrder"),
        createdAt = raw.longRequired("createdAt"),
        raw = raw,
    )

    private fun message(raw: JsonObject) = ChatMessage(
        id = raw.stringRequired("id"),
        role = raw.stringRequired("role"),
        content = raw.stringRequired("content"),
        timestamp = raw.longRequired("timestamp"),
        raw = raw,
        toolCalls = raw.optionalArray("toolCalls").map { value ->
            val tool = value.obj()
            MessageToolCall(
                id = tool.stringRequired("id"),
                name = tool.stringRequired("name"),
                input = tool.stringRequired("input"),
                output = tool.string("output"),
                parentToolCallId = tool.string("parentToolCallId"),
                isError = (tool.values["isError"] as? JsonBoolean)?.value == true,
                preview = (tool.values["preview"] as? JsonBoolean)?.value == true,
            )
        },
        images = raw.optionalArray("images").map { value ->
            val image = value.obj()
            MessageImage(
                url = image.stringRequired("url"),
                mimeType = image.string("mimeType"),
                name = image.string("name"),
            )
        },
        displayBody = raw.string("displayBody"),
        pillsMeta = decodeMessagePills(raw.values["pillsMeta"]),
        fileDiff = (raw.values["fileDiff"] as? JsonObject)?.let { messageFileDiff(it) },
        parentToolCallId = raw.string("parentToolCallId"),
    )

    /** A malformed card is dropped rather than failing the whole thread load. */
    private fun messageFileDiff(raw: JsonObject): MessageFileDiff? {
        fun field(key: String) = (raw.values[key] as? JsonString)?.value
        if (FileDiffStorage.isQuiet(raw)) return null
        return MessageFileDiff(
            fileEditId = field("fileEditId") ?: return null,
            repoRoot = field("repoRoot") ?: return null,
            relPath = field("relPath") ?: return null,
            changeKind = field("changeKind") ?: return null,
            oldContent = field("oldContent") ?: return null,
            newContent = field("newContent") ?: return null,
            // Optional: a backend that keeps diffs never sends it.
            diffOmitted = FileDiffStorage.decode(raw.values["diffOmitted"]),
        )
    }

    private fun sessionMeta(raw: JsonObject) = SessionMeta(
        id = raw.stringRequired("id"),
        title = raw.stringRequired("title"),
        projectPath = raw.stringRequired("projectPath"),
        agentType = raw.stringRequired("agentType"),
        rootThreadId = raw.string("rootThreadId"),
        worktreePath = raw.string("worktreePath"),
        worktreeBranch = raw.string("worktreeBranch"),
        worktreeId = raw.string("worktreeId"),
        providerInstanceId = raw.string("providerInstanceId"),
        runtimeMode = raw.string("runtimeMode"),
        model = raw.string("model"),
        reasoningEffort = raw.string("reasoningEffort"),
        forkMetadata = (raw.values["forkMetadata"] as? JsonObject)?.let { fork ->
            val anchor = fork.required("anchor").obj()
            val git = fork.values["git"] as? JsonObject
            ForkLineageMetadata(
                parentConversationId = fork.stringRequired("parentConversationId"),
                parentTitle = fork.stringRequired("parentTitle"),
                anchorMessageId = anchor.stringRequired("messageId"),
                anchorPreview = anchor.stringRequired("preview"),
                resumeMode = fork.stringRequired("resumeMode"),
                branch = git?.string("branch"),
                baseSha = git?.string("baseSha"),
            )
        },
        raw = raw,
    )

    private fun JsonValue?.obj(): JsonObject =
        this as? JsonObject ?: error("Expected object response")

    private fun JsonValue?.array(): JsonArray =
        this as? JsonArray ?: error("Expected array response")

    private fun JsonObject.required(key: String): JsonValue =
        values[key] ?: error("Missing response field: $key")

    private fun JsonObject.stringRequired(key: String): String =
        (required(key) as? JsonString)?.value ?: error("Expected string field: $key")

    private fun JsonObject.string(key: String): String? =
        when (val value = values[key]) {
            null, JsonNull -> null
            is JsonString -> value.value
            else -> error("Expected nullable string field: $key")
        }

    private fun JsonObject.longRequired(key: String): Long =
        (required(key) as? JsonNumber)?.source?.toLongOrNull()
            ?: error("Expected integer field: $key")

    private fun JsonObject.long(key: String): Long? =
        (values[key] as? JsonNumber)?.source?.toLongOrNull()

    private fun JsonObject.booleanRequired(key: String): Boolean =
        (required(key) as? JsonBoolean)?.value ?: error("Expected boolean field: $key")

    private fun JsonObject.boolean(key: String): Boolean? =
        (values[key] as? JsonBoolean)?.value

    private fun JsonObject.lenientArray(key: String): List<JsonValue> =
        (values[key] as? JsonArray)?.values ?: emptyList()

    private fun JsonObject.optionalArray(key: String): List<JsonValue> =
        when (val value = values[key]) {
            null, JsonNull -> emptyList()
            is JsonArray -> value.values
            else -> error("Expected nullable array field: $key")
        }
}
