package app.switchboard.mobile.data.remote

import app.switchboard.mobile.domain.remote.AnswerQuestion
import app.switchboard.mobile.domain.remote.ApprovalDecision
import app.switchboard.mobile.domain.remote.ArchiveConversationResult
import app.switchboard.mobile.domain.remote.ChatSettle
import app.switchboard.mobile.domain.remote.ChatTitles
import app.switchboard.mobile.domain.remote.ChatSnooze
import app.switchboard.mobile.domain.remote.CommandBody
import app.switchboard.mobile.domain.remote.Conversation
import app.switchboard.mobile.domain.remote.CurrentBranchResult
import app.switchboard.mobile.domain.remote.CreateConversation
import app.switchboard.mobile.domain.remote.ForkConversationOutcome
import app.switchboard.mobile.domain.remote.ForkConversationRequest
import app.switchboard.mobile.domain.remote.ImageInput
import app.switchboard.mobile.domain.iap.IapDiscoveredTarget
import app.switchboard.mobile.domain.remote.LoadedSession
import app.switchboard.mobile.domain.remote.MessageSearchResult
import app.switchboard.mobile.domain.remote.MarkReadResult
import app.switchboard.mobile.domain.remote.ModelOption
import app.switchboard.mobile.domain.remote.Project
import app.switchboard.mobile.domain.remote.ProjectLinkRecord
import app.switchboard.mobile.domain.remote.ProviderSkill
import app.switchboard.mobile.domain.remote.ProviderInstance
import app.switchboard.mobile.domain.remote.ProviderInstanceSwitchRequest
import app.switchboard.mobile.domain.remote.ProviderInstanceSwitchResult
import app.switchboard.mobile.domain.remote.ProviderKind
import app.switchboard.mobile.domain.remote.decodeProviderInstanceSwitch
import app.switchboard.mobile.domain.remote.RemoteDecoders
import app.switchboard.mobile.domain.remote.RemoteOutcome
import app.switchboard.mobile.domain.remote.RemoteRequestKey
import app.switchboard.mobile.domain.remote.RemoteResponse
import app.switchboard.mobile.domain.remote.RuntimeMode
import app.switchboard.mobile.domain.remote.StartSession
import app.switchboard.mobile.domain.remote.StartedSession
import app.switchboard.mobile.domain.remote.TriageIssue
import app.switchboard.mobile.domain.remote.Workspace
import app.switchboard.mobile.domain.remote.WorktreeCreationRecoveryAction
import app.switchboard.mobile.domain.remote.WorktreeCreationRequest
import app.switchboard.mobile.domain.remote.WorktreeCreationSnapshot
import app.switchboard.mobile.domain.push.PushBackendResult
import app.switchboard.mobile.domain.reviews.PrActionResult
import app.switchboard.mobile.domain.thread.DiffStat
import app.switchboard.mobile.domain.usage.ProviderUsage
import app.switchboard.mobile.domain.reviews.PrDetail
import app.switchboard.mobile.domain.reviews.PrLinkChat
import app.switchboard.mobile.domain.thread.HubChatView
import app.switchboard.mobile.domain.thread.HubChildren
import app.switchboard.mobile.domain.thread.MessagePill
import app.switchboard.mobile.domain.reviews.PrListData
import app.switchboard.mobile.domain.reviews.PrRef
import app.switchboard.mobile.domain.reviews.PrResult
import app.switchboard.mobile.domain.reviews.PullRequestDecoders
import app.switchboard.mobile.domain.reviews.PhonePrWriteAction
import app.switchboard.mobile.domain.reviews.PrConversation
import app.switchboard.mobile.domain.reviews.RepoRef
import app.switchboard.mobile.domain.thread.HostWriteResponse
import app.switchboard.mobile.domain.thread.HtmlLivePages
import app.switchboard.mobile.domain.thread.HtmlLiveState
import app.switchboard.mobile.domain.thread.LimitResumeNowResult
import app.switchboard.mobile.domain.thread.LimitOutlook
import app.switchboard.mobile.domain.thread.LimitState
import app.switchboard.mobile.domain.thread.MergeBackActionResult
import app.switchboard.mobile.domain.thread.MergeBackPreview
import app.switchboard.mobile.domain.thread.PrLink
import app.switchboard.mobile.domain.thread.PrLinkRef
import app.switchboard.mobile.domain.thread.PrLinkUnlinkResult
import app.switchboard.mobile.domain.thread.SubagentTree
import app.switchboard.mobile.domain.thread.SubagentTrees
import app.switchboard.mobile.platform.protocol.Cancelable
import app.switchboard.mobile.domain.remote.ToolOutput
import app.switchboard.mobile.platform.protocol.RequestSubmission
import app.switchboard.mobile.platform.protocol.RpcOutcome
import app.switchboard.mobile.platform.protocol.TransportScope
import app.switchboard.mobile.protocol.JsonArray
import app.switchboard.mobile.protocol.JsonBoolean
import app.switchboard.mobile.protocol.JsonNull
import app.switchboard.mobile.protocol.JsonNumber
import app.switchboard.mobile.protocol.JsonObject
import app.switchboard.mobile.protocol.JsonString
import app.switchboard.mobile.protocol.JsonValue
import app.switchboard.mobile.protocol.LIVE_TOOL_PREVIEWS_CAPABILITY
import app.switchboard.mobile.protocol.RuntimeEventPayload

object BackendChannels {
    const val ServerVersion = "server:version"
    const val GetProjects = "app:get-projects"
    const val GetConversations = "app:get-conversations"
    const val ListWorkspaces = "app:workspace-list"
    const val LoadSession = "app:load-session-by-id"
    const val LoadToolCall = "app:load-tool-call"
    const val SearchMessages = "app:search-messages"
    const val RenameConversation = "app:rename-conversation"
    const val ArchiveConversation = "app:archive-conversation"
    const val CreateConversation = "app:create-conversation"
    const val ForkConversation = "app:fork-conversation"
    const val GetConversationFork = "app:get-conversation-fork"
    const val MarkRead = "app:mark-read"
    const val GetSetting = "settings:get"
    const val SetSetting = "settings:set"
    const val CurrentBranch = "git:current-branch"
    /** The chat Details sheet; gated behind `details_sheet_v1`. */
    const val DiffStat = "git:diff-stat"
    const val ProviderInstanceUsage = "provider-instances:usage"
    const val StartSession = "provider:start-session"
    const val SendTurn = "provider:send-turn"
    /** The atomic envelope (`atomic_user_turn_v1`); carries `delivery` on `turn_queue_v1`. */
    const val SubmitUserTurn = "provider:submit-user-turn"
    const val ListQueuedTurns = "provider:list-queued-turns"
    const val PromoteQueuedTurn = "provider:promote-queued-turn"
    const val CancelQueuedTurn = "provider:cancel-queued-turn"
    const val ResumeQueuedTurns = "provider:resume-queued-turns"
    const val ResolveUserTurn = "provider:resolve-user-turn"
    const val Interrupt = "provider:interrupt"
    const val DeliverPeerMessage = "provider:deliver-peer-message"
    const val StopSession = "provider:stop-session"
    const val SwitchInstance = "provider:switch-instance"
    const val ListSkills = "provider:list-skills"
    const val ListModels = "provider:list-models"
    const val ListCatalog = "provider:list-catalog"
    const val IsAvailable = "provider:is-available"
    const val ListProviderInstances = "provider-instances:list"
    const val SetRuntimeMode = "provider:set-runtime-mode"
    const val SetModel = "provider:set-model"
    const val RespondToRequest = "provider:respond-to-request"
    const val AnswerQuestion = "provider:answer-question"
    /** A thread's still-open approval/question/plan cards - see
     *  `ProviderRegistry.getPendingRequests` and the `pending_requests_v1`
     *  backend capability. */
    const val GetPendingRequests = "provider:get-pending-requests"
    const val ListSessions = "provider:list-sessions"
    const val ProviderEvents = "provider:event"
    const val PushRegister = "push:register"
    const val PushUnregister = "push:unregister"
    const val PushViewing = "push:viewing"
    const val WorktreeCreationCreate = "worktree-creation:create"
    const val WorktreeCreationGet = "worktree-creation:get"
    const val WorktreeCreationAct = "worktree-creation:act"
    const val WorktreeCreationProgress = "worktree-creation:progress"
    const val ListIapTargets = "machines:list-iap-targets"
    /** The pull requests linked to a chat; open to a phone's scopes (`device-auth.ts`), no capability gate. */
    const val PullRequestLinks = "pull-requests:links"
    const val PullRequestUnlink = "pull-requests:unlink"
    /** The phone's read-only Reviews tab; open to a phone's scopes. No write channel is ever called. */
    const val PullRequestList = "pull-requests:list"
    const val PullRequestDetail = "pull-requests:detail"
    const val PullRequestLinkedChats = "pull-requests:linked-chats"
    const val PullRequestLinkableChats = "pull-requests:linkable-chats"
    const val PullRequestLink = "pull-requests:link"
    const val PullRequestUnhideRepos = "pull-requests:unhide-repos"
    /** The pull request threads; open to a phone's scopes. Read only behind `pr_write_scope_v1`. */
    const val PullRequestConversations = "pull-requests:conversations"
    /** Who a phone write posts as; open to `admin` or `pr-write`. */
    const val PullRequestWriteAccount = "pull-requests:write-account"
    /** The caller's current device scopes (open), so a grant reaches the phone without a reconnect. */
    const val DeviceScopes = "device-session:scopes"
    /** Payload `{ conversationId, created? }`; re-read the open thread's links rather than matching ids. */
    const val PullRequestLinksChanged = "pull-requests:links-changed"
    /** Payload `{ conversationId, settledAt, title?, prNumber?, byAgent?, endedSnooze? }` (`src/shared/chat-settle.ts`); a chat was settled or unsettled. */
    const val ConversationSettled = "app:conversation-settled"
    /** Payload `{ conversationId, title, source, pending }` (`src/shared/chat-titles.ts`); what a chat is called now. */
    const val ConversationTitled = "app:conversation-titled"
    /** `(id)` → `{ ok, reason? }`: ask a model to write a chat's title again. */
    const val RegenerateConversationTitle = "app:regenerate-conversation-title"
    /** Settle and its Undo; gated behind `chat_settle_v1`. */
    const val SettleConversation = "app:settle-conversation"
    const val UnsettleConversation = "app:unsettle-conversation"
    /** Merge-back (src/shared/merge-back.ts); gated behind `fork_merge_back_v1`. */
    const val MergeBackPreview = "provider:merge-back-preview"
    const val MergeBackSend = "provider:merge-back-send"
    const val MergeBackEdit = "provider:merge-back-edit"
    const val MergeBackDiscard = "provider:merge-back-discard"
    /** The Limited row (src/shared/limit-resume.ts); gated behind `limit_auto_resume_v1`. */
    const val LimitResumeGet = "provider:limit-resume-get"
    const val LimitResumeCancel = "provider:limit-resume-cancel"
    /** The line under the last usage limit row; gated behind `limit_outlook_v1`. */
    const val LimitResumeOutlook = "provider:limit-resume-outlook"
    const val CompactionPolicy = "provider:compaction-policy"
    const val LimitResumeNow = "provider:limit-resume-resume-now"
    /** Child chats (src/shared/hub.ts); gated behind `hub_children_v1`. */
    const val HubListChildren = "provider:hub-list-children"
    const val HubStopChildren = "provider:hub-stop-children"
    /** The chat's subagent tree (src/shared/subagent-tree.ts); gated behind `subagent_tree_v1`. */
    const val SubagentTree = "provider:subagent-tree"
    /** Gated behind `reply_images_v1` (src/shared/reply-images.ts). */
    const val LoadReplyImage = "app:load-reply-image"
    /** Inline live pages (src/shared/html-live.ts); gated behind `html_live_images_v1`. */
    const val HtmlLiveLoad = "html-live:load"
    const val HtmlLiveOpenOnDesktop = "html-live:open-on-desktop"
    /** Snooze (src/shared/chat-snooze.ts); gated behind `chat_snooze_v1`. */
    const val SnoozeConversation = "app:snooze-conversation"
    const val UnsnoozeConversation = "app:unsnooze-conversation"
    const val MarkWokeSeen = "app:mark-woke-seen"
    const val ConversationSnoozed = "app:conversation-snoozed"
    /** Gated behind `chat_snooze_presets_v1`; the phone only reads them. */
    const val GetSnoozePresets = "app:get-snooze-presets"
    const val SnoozePresetsChanged = "app:snooze-presets-changed"
    /** Gated behind `attachment_upload_v1` (src/shared/attachments.ts). */
    const val UploadAttachment = "app:upload-attachment"
    /** Project anchor links (`project_anchor_v1`, `ProjectLinkChannels` in src/shared/ipc-channels.ts). */
    const val ListProjectLinks = "projects:list-links"
    const val LinkProjectFolder = "projects:link-folder"
    const val UnlinkProjectFolder = "projects:unlink-folder"
    const val SetProjectGroupingOverride = "projects:set-grouping-override"
    const val DismissProjectLinkSuggestion = "projects:dismiss-link-suggestion"
}

/** A file the backend saved for a phone: its path there and, for a PDF, its page count. */
data class UploadedAttachment(val path: String, val pages: Int?)

class SwitchboardRemoteClient(
    val connectionId: String,
    private val rpc: RemoteRpc,
    /** What the backend advertises now; the registry updates it when a reconnect keeps this client. */
    @Volatile internal var capabilities: Set<String> = emptySet(),
) : MessageSearchRemote, GitContextRemote, HtmlLiveRemote, ReplyImageRemote, ChatDetailsRemote, ProjectLinksRemote {
    fun listIapTargets(callback: (RemoteResponse<List<IapDiscoveredTarget>>) -> Unit) =
        call(BackendChannels.ListIapTargets, decoder = RemoteDecoders::iapTargets, callback = callback)

    fun serverVersion(callback: (RemoteResponse<String>) -> Unit) =
        call(BackendChannels.ServerVersion, decoder = {
            (it as? JsonString)?.value ?: error("Expected server version string")
        }, callback = callback)

    fun getProjects(callback: (RemoteResponse<List<Project>>) -> Unit) =
        call(BackendChannels.GetProjects, decoder = RemoteDecoders::projects, callback = callback)

    fun getConversations(
        projectPath: String,
        callback: (RemoteResponse<List<Conversation>>) -> Unit,
    ) = call(
        BackendChannels.GetConversations,
        array(JsonString(projectPath)),
        RemoteDecoders::conversations,
        callback,
    )

    override fun searchMessages(
        query: String,
        callback: (RemoteResponse<List<MessageSearchResult>>) -> Unit,
    ): RequestSubmission = call(
        BackendChannels.SearchMessages,
        array(JsonString(query)),
        RemoteDecoders::messageSearch,
        callback,
    )

    fun listWorkspaces(callback: (RemoteResponse<List<Workspace>>) -> Unit) =
        call(BackendChannels.ListWorkspaces, decoder = RemoteDecoders::workspaces, callback = callback)

    override fun listProviderInstances(callback: (RemoteResponse<List<ProviderInstance>>) -> Unit): RequestSubmission =
        call(
            BackendChannels.ListProviderInstances,
            decoder = RemoteDecoders::providerInstances,
            callback = callback,
        )

    fun loadSession(
        conversationId: String,
        limit: Long? = null,
        callback: (RemoteResponse<LoadedSession>) -> Unit,
    ): RequestSubmission {
        val options = linkedMapOf<String, JsonValue>()
        if (limit != null) options["limit"] = JsonNumber(limit.toString())
        return call(
            BackendChannels.LoadSession,
            array(JsonString(conversationId), JsonObject(options)),
            RemoteDecoders::loadedSession,
            callback,
        )
    }

    fun loadSessionWindow(
        conversationId: String,
        beforeId: String?,
        callback: (RemoteResponse<LoadedSession>) -> Unit,
    ): RequestSubmission {
        val options = linkedMapOf<String, JsonValue>(
            "window" to JsonBoolean(true),
            "limit" to JsonNumber("200"),
        )
        beforeId?.let { options["beforeId"] = JsonString(it) }
        if (LIVE_TOOL_PREVIEWS_CAPABILITY in capabilities) options["toolPreviews"] = JsonBoolean(true)
        return call(BackendChannels.LoadSession, array(JsonString(conversationId), JsonObject(options)), RemoteDecoders::loadedSession, callback)
    }

    /** The whole output of a tool call shown as a preview. */
    fun loadToolOutput(
        conversationId: String,
        ref: ToolOutputRef,
        callback: (RemoteResponse<ToolOutput>) -> Unit,
    ): RequestSubmission = call(
        BackendChannels.LoadToolCall,
        array(JsonString(conversationId), JsonString(ref.messageId), JsonString(ref.toolId)),
        RemoteDecoders::toolOutput,
        callback,
    )

    fun renameConversation(
        conversationId: String,
        title: String,
        callback: (RemoteResponse<CommandBody>) -> Unit,
    ) = command(
        BackendChannels.RenameConversation,
        array(JsonString(conversationId), JsonString(title)),
        callback,
    )

    /** Ask a model to write a chat's title again. The title lands as `app:conversation-titled`. */
    fun regenerateConversationTitle(
        conversationId: String,
        callback: (RemoteResponse<CommandBody>) -> Unit,
    ) = command(
        BackendChannels.RegenerateConversationTitle,
        array(JsonString(conversationId)),
        callback,
    )

    fun archiveConversation(
        conversationId: String,
        callback: (RemoteResponse<ArchiveConversationResult>) -> Unit,
    ) = call(
        BackendChannels.ArchiveConversation,
        array(JsonString(conversationId)),
        ::decodeArchiveConversation,
        callback,
    )

    fun createConversation(
        input: CreateConversation,
        callback: (RemoteResponse<CommandBody>) -> Unit,
    ) = command(
        BackendChannels.CreateConversation,
        array(
            obj(
                "id" to JsonString(input.id),
                "projectPath" to JsonString(input.projectPath),
                "agentType" to JsonString(input.agentType),
                "title" to input.title.jsonStringOrNull(),
                "worktreePath" to input.worktreePath.jsonStringOrNull(),
                "worktreeBranch" to input.worktreeBranch.jsonStringOrNull(),
            ),
        ),
        callback,
    )

    fun forkConversation(
        input: ForkConversationRequest,
        callback: (RemoteResponse<ForkConversationOutcome>) -> Unit,
    ) = call(
        BackendChannels.ForkConversation,
        array(input.raw),
        ConversationForkWire::outcome,
        callback,
    )

    fun getConversationFork(
        input: ForkConversationRequest,
        callback: (RemoteResponse<ForkConversationOutcome?>) -> Unit,
    ) = call(
        BackendChannels.GetConversationFork,
        array(obj(
            "requestId" to JsonString(input.requestId),
            "sourceConversationId" to JsonString(input.sourceConversationId),
        )),
        { value -> if (value == null || value === JsonNull) null else ConversationForkWire.outcome(value) },
        callback,
    )

    fun markRead(
        threadId: String,
        callback: (RemoteResponse<MarkReadResult>) -> Unit,
    ) = call(
        BackendChannels.MarkRead,
        array(JsonString(threadId)),
        RemoteDecoders::markRead,
        callback,
    )

    fun registerPush(
        token: String,
        label: String,
        clientRef: String,
        callback: (PushBackendResult) -> Unit,
    ) = pushCommand(
        BackendChannels.PushRegister,
        array(JsonString(token), JsonString(label), JsonString(clientRef)),
        callback,
    )

    fun unregisterPush(
        token: String,
        callback: (PushBackendResult) -> Unit,
    ) = pushCommand(
        BackendChannels.PushUnregister,
        array(JsonString(token)),
        callback,
    )

    fun reportPushViewing(
        token: String,
        threadId: String?,
        callback: (PushBackendResult) -> Unit,
    ) = pushCommand(
        BackendChannels.PushViewing,
        array(JsonString(token), threadId?.let(::JsonString) ?: JsonNull),
        callback,
    )

    /**
     * With [projectPath] the backend answers with that project's override when
     * it has one. An older backend ignores the extra argument.
     */
    fun getSetting(
        key: String,
        projectPath: String? = null,
        callback: (RemoteResponse<String?>) -> Unit,
    ) = call(
        BackendChannels.GetSetting,
        projectPath?.let { array(JsonString(key), JsonString(it)) } ?: array(JsonString(key)),
        RemoteDecoders::setting,
        callback,
    )

    fun setSetting(
        key: String,
        value: String,
        callback: (RemoteResponse<CommandBody>) -> Unit,
    ) = command(
        BackendChannels.SetSetting,
        array(JsonString(key), JsonString(value)),
        callback,
    )

    override fun currentBranch(
        cwd: String,
        callback: (RemoteResponse<CurrentBranchResult>) -> Unit,
    ): RequestSubmission = call(
        BackendChannels.CurrentBranch,
        array(JsonString(cwd)),
        RemoteDecoders::currentBranch,
        callback,
    )

    override fun diffStat(
        cwd: String,
        callback: (RemoteResponse<DiffStat?>) -> Unit,
    ): RequestSubmission = call(
        BackendChannels.DiffStat,
        array(JsonString(cwd)),
        RemoteDecoders::diffStat,
        callback,
    )

    override fun instanceUsage(
        instanceId: String,
        callback: (RemoteResponse<ProviderUsage>) -> Unit,
    ): RequestSubmission = providerUsage(instanceId, force = false, callback = callback)

    /** With [force] the backend reads the provider again instead of answering from its cache. */
    fun providerUsage(
        instanceId: String,
        force: Boolean,
        callback: (RemoteResponse<ProviderUsage>) -> Unit,
    ): RequestSubmission = call(
        BackendChannels.ProviderInstanceUsage,
        if (force) {
            array(JsonString(instanceId), obj("force" to JsonBoolean(true)))
        } else {
            array(JsonString(instanceId))
        },
        RemoteDecoders::providerUsage,
        callback,
    )

    fun startSession(
        input: StartSession,
        callback: (RemoteResponse<StartedSession>) -> Unit,
    ): RequestSubmission {
        val values = linkedMapOf<String, JsonValue>(
            "threadId" to JsonString(input.threadId),
            "provider" to JsonString(input.provider.wire),
            "cwd" to JsonString(input.cwd),
        )
        input.model?.let { values["model"] = JsonString(it) }
        input.runtimeMode?.let { values["runtimeMode"] = JsonString(it.wire) }
        input.resumeSessionId?.let { values["resumeSessionId"] = JsonString(it) }
        input.instanceId?.let { values["instanceId"] = JsonString(it) }
        return call(
            BackendChannels.StartSession,
            array(JsonObject(values)),
            RemoteDecoders::startedSession,
            callback,
        )
    }

    fun createWorktreeCreation(
        request: WorktreeCreationRequest,
        callback: (RemoteResponse<WorktreeCreationSnapshot>) -> Unit,
    ): RequestSubmission = call(
        BackendChannels.WorktreeCreationCreate,
        array(WorktreeCreationWire.encodeRequest(request)),
        WorktreeCreationWire::decodeSnapshot,
        callback,
    )

    fun getWorktreeCreation(
        creationId: String,
        callback: (RemoteResponse<WorktreeCreationSnapshot?>) -> Unit,
    ): RequestSubmission = call(
        BackendChannels.WorktreeCreationGet,
        array(WorktreeCreationWire.encodeGet(creationId, connectionId)),
        { value -> if (value == null || value === JsonNull) null else WorktreeCreationWire.decodeSnapshot(value) },
        callback,
    )

    fun actOnWorktreeCreation(
        creationId: String,
        expectedRevision: Long,
        action: WorktreeCreationRecoveryAction,
        callback: (RemoteResponse<WorktreeCreationSnapshot>) -> Unit,
    ): RequestSubmission = call(
        BackendChannels.WorktreeCreationAct,
        array(WorktreeCreationWire.encodeAction(creationId, connectionId, expectedRevision, action)),
        WorktreeCreationWire::decodeSnapshot,
        callback,
    )

    fun onWorktreeCreationProgress(listener: (String) -> Unit): Cancelable =
        rpc.onChannelEvent(BackendChannels.WorktreeCreationProgress) { scope, args ->
            if (scope.connectionId == connectionId && rpc.scope == scope) {
                WorktreeCreationWire.progressCreationId(args)?.let(listener)
            }
        }

    fun sendTurn(
        threadId: String,
        message: String,
        runtimeMode: RuntimeMode?,
        images: List<ImageInput>?,
        origin: String?,
        callback: (RemoteResponse<CommandBody>) -> Unit,
    ) = command(
        BackendChannels.SendTurn,
        array(
            JsonString(threadId),
            JsonString(message),
            runtimeMode?.let { JsonString(it.wire) } ?: JsonNull,
            images?.let {
                JsonArray(
                    it.map { image ->
                        obj(
                            "url" to JsonString(image.url),
                            "mimeType" to image.mimeType.jsonStringOrNull(),
                        )
                    },
                )
            } ?: JsonNull,
            origin?.let(::JsonString) ?: JsonNull,
        ),
        callback,
    )

    /** `UserTurnSubmissionV1`; the response has the same shape as `sendTurn`'s. */
    fun submitUserTurn(
        threadId: String,
        origin: String,
        providerText: String,
        runtimeMode: RuntimeMode?,
        images: List<ImageInput>?,
        delivery: String?,
        callback: (RemoteResponse<CommandBody>) -> Unit,
        /** The stored body with `[[pill:id]]` chips, when it differs from [providerText]. */
        displayBody: String? = null,
        /** pill id to label, kind `review`. */
        reviewPillsMeta: Map<String, String>? = null,
        /** Uploaded files and quotes by pill id. */
        filePillsMeta: Map<String, MessagePill>? = null,
    ) = command(
        BackendChannels.SubmitUserTurn,
        array(
            JsonObject(
                linkedMapOf<String, JsonValue>(
                    "version" to JsonNumber("1"),
                    "threadId" to JsonString(threadId),
                    "origin" to JsonString(origin),
                    "providerText" to JsonString(providerText),
                    // What send-turn sets, so a row first tried there keeps its fingerprint.
                    "autoTitleText" to JsonString(providerText),
                ).apply {
                    runtimeMode?.let { put("runtimeMode", JsonString(it.wire)) }
                    images?.let { list ->
                        put(
                            "images",
                            JsonArray(
                                list.map { image ->
                                    JsonObject(
                                        linkedMapOf<String, JsonValue>("url" to JsonString(image.url)).apply {
                                            image.mimeType?.let { put("mimeType", JsonString(it)) }
                                        },
                                    )
                                },
                            ),
                        )
                    }
                    delivery?.let { put("delivery", JsonString(it)) }
                    displayBody?.let { put("displayBody", JsonString(it)) }
                    if (!reviewPillsMeta.isNullOrEmpty() || !filePillsMeta.isNullOrEmpty()) {
                        put(
                            "pillsMeta",
                            JsonObject(
                                LinkedHashMap<String, JsonValue>().apply {
                                    reviewPillsMeta?.forEach { (id, label) ->
                                        put(id, obj("label" to JsonString(label), "kind" to JsonString("review")))
                                    }
                                    filePillsMeta?.forEach { (id, pill) ->
                                        val source = listOfNotNull(
                                            pill.sourceConversationId?.let { "sourceConversationId" to JsonString(it) },
                                            pill.sourceMessageId?.let { "sourceMessageId" to JsonString(it) },
                                        )
                                        put(
                                            id,
                                            obj(
                                                "label" to JsonString(pill.label),
                                                "kind" to JsonString(pill.kind),
                                                *source.toTypedArray(),
                                            ),
                                        )
                                    }
                                },
                            ),
                        )
                    }
                },
            ),
        ),
        callback,
    )

    /** Saves a file's bytes on the backend (`attachment_upload_v1`); answers its saved path. */
    fun uploadAttachment(
        name: String,
        base64: String,
        callback: (RemoteResponse<UploadedAttachment>) -> Unit,
    ) = call(
        BackendChannels.UploadAttachment,
        array(obj("name" to JsonString(name), "data" to JsonString(base64))),
        ::decodeUploadedAttachment,
        callback,
    )

    private fun decodeUploadedAttachment(value: JsonValue?): UploadedAttachment {
        val body = value as? JsonObject ?: error("Expected upload response object")
        val path = (body.values["path"] as? JsonString)?.value?.takeIf(String::isNotEmpty)
            ?: error("Expected upload response path")
        val pages = (body.values["pages"] as? JsonNumber)?.source?.toDoubleOrNull()?.toInt()
        return UploadedAttachment(path, pages)
    }

    /** Needs `turn_queue_controls_v1`. */
    fun listQueuedTurns(
        threadId: String,
        callback: (RemoteResponse<List<app.switchboard.mobile.domain.thread.QueuedTurnSummary>>) -> Unit,
    ) = call(BackendChannels.ListQueuedTurns, array(JsonString(threadId)), RemoteDecoders::queuedTurns, callback)

    fun promoteQueuedTurn(
        threadId: String,
        messageId: String,
        callback: (RemoteResponse<app.switchboard.mobile.domain.thread.QueuedTurnActionResult>) -> Unit,
    ) = call(
        BackendChannels.PromoteQueuedTurn,
        array(JsonString(threadId), JsonString(messageId)),
        RemoteDecoders::queuedTurnAction,
        callback,
    )

    fun resumeQueuedTurns(threadId: String, callback: (RemoteResponse<CommandBody>) -> Unit) =
        command(BackendChannels.ResumeQueuedTurns, array(JsonString(threadId)), callback)

    fun cancelQueuedTurn(
        threadId: String,
        messageId: String,
        callback: (RemoteResponse<app.switchboard.mobile.domain.thread.QueuedTurnActionResult>) -> Unit,
    ) = call(
        BackendChannels.CancelQueuedTurn,
        array(JsonString(threadId), JsonString(messageId)),
        RemoteDecoders::queuedTurnAction,
        callback,
    )

    fun resolveUserTurn(
        threadId: String,
        origin: String,
        callback: (RemoteResponse<CommandBody>) -> Unit,
    ) = command(
        BackendChannels.ResolveUserTurn,
        array(
            obj(
                "version" to JsonNumber("1"),
                "threadId" to JsonString(threadId),
                "origin" to JsonString(origin),
                "action" to JsonString("abandon"),
            ),
        ),
        callback,
    )

    fun interrupt(threadId: String, callback: (RemoteResponse<CommandBody>) -> Unit) =
        command(BackendChannels.Interrupt, array(JsonString(threadId)), callback)

    /** Send a kept Not delivered row as the user's own message; the backend marks the row sent. */
    fun deliverPeerMessage(
        fromThreadId: String,
        targetThreadId: String,
        text: String,
        undeliveredId: String,
        callback: (RemoteResponse<CommandBody>) -> Unit,
    ) = command(
        BackendChannels.DeliverPeerMessage,
        array(
            obj(
                "fromThreadId" to JsonString(fromThreadId),
                "targetThreadId" to JsonString(targetThreadId),
                "text" to JsonString(text),
                "undeliveredId" to JsonString(undeliveredId),
            ),
        ),
        callback,
    )

    fun switchInstance(
        threadId: String,
        request: ProviderInstanceSwitchRequest,
        callback: (RemoteResponse<ProviderInstanceSwitchResult>) -> Unit,
    ) = call(
        BackendChannels.SwitchInstance,
        array(
            JsonString(threadId),
            obj(
                "targetInstanceId" to JsonString(request.targetInstanceId),
                "expectedCurrentInstanceId" to request.expectedCurrentInstanceId.jsonStringOrNull(),
            ),
        ),
        ::decodeProviderInstanceSwitch,
        callback,
    )

    fun listSkills(
        threadId: String,
        callback: (RemoteResponse<List<ProviderSkill>?>) -> Unit,
    ) = call(
        BackendChannels.ListSkills,
        array(JsonString(threadId)),
        RemoteDecoders::skills,
        callback,
    )

    fun listModels(
        threadId: String,
        callback: (RemoteResponse<List<ModelOption>?>) -> Unit,
    ) = call(
        BackendChannels.ListModels,
        array(JsonString(threadId)),
        RemoteDecoders::models,
        callback,
    )

    /** Only call this when the backend advertises `pending_requests_v1`
     *  (see `ReadyClientLease.capabilities`) - an older backend has no
     *  handler for the channel. */
    fun getPendingRequests(
        threadId: String,
        callback: (RemoteResponse<List<JsonObject>>) -> Unit,
    ) = call(
        BackendChannels.GetPendingRequests,
        array(JsonString(threadId)),
        RemoteDecoders::pendingRequests,
        callback,
    )

    /** The pull requests linked to a chat; open to a phone's scopes, no capability gate. */
    fun pullRequestLinks(
        threadId: String,
        callback: (RemoteResponse<List<PrLink>>) -> Unit,
    ) = call(BackendChannels.PullRequestLinks, array(JsonString(threadId)), RemoteDecoders::prLinks, callback)

    fun unlinkPullRequest(
        threadId: String,
        ref: PrLinkRef,
        callback: (RemoteResponse<PrLinkUnlinkResult>) -> Unit,
    ) = call(
        BackendChannels.PullRequestUnlink,
        array(
            JsonString(threadId),
            obj(
                "host" to JsonString(ref.host),
                "owner" to JsonString(ref.owner),
                "name" to JsonString(ref.name),
                "number" to JsonNumber(ref.number.toString()),
            ),
        ),
        RemoteDecoders::prLinkUnlinkResult,
        callback,
    )

    fun listPullRequests(callback: (RemoteResponse<PrResult<PrListData>>) -> Unit) =
        call(BackendChannels.PullRequestList, decoder = PullRequestDecoders::listResult, callback = callback)

    fun pullRequestDetail(ref: PrRef, callback: (RemoteResponse<PrResult<PrDetail>>) -> Unit) =
        call(BackendChannels.PullRequestDetail, array(encodePrRef(ref)), PullRequestDecoders::detailResult, callback)

    fun pullRequestLinkedChats(ref: PrRef, callback: (RemoteResponse<List<PrLinkChat>>) -> Unit) =
        call(BackendChannels.PullRequestLinkedChats, array(encodePrRef(ref)), PullRequestDecoders::linkChats, callback)

    fun pullRequestLinkableChats(ref: PrRef, callback: (RemoteResponse<List<PrLinkChat>>) -> Unit) =
        call(BackendChannels.PullRequestLinkableChats, array(encodePrRef(ref)), PullRequestDecoders::linkChats, callback)

    /** Records a manual link from [threadId]'s chat to [ref]. */
    fun linkPullRequest(threadId: String, ref: PrRef, callback: (RemoteResponse<PrActionResult>) -> Unit) =
        call(
            BackendChannels.PullRequestLink,
            array(JsonString(threadId), encodePrRef(ref)),
            PullRequestDecoders::actionResult,
            callback,
        )

    fun unhidePullRequestRepos(repos: List<RepoRef>, callback: (RemoteResponse<PrActionResult>) -> Unit) =
        call(
            BackendChannels.PullRequestUnhideRepos,
            array(
                JsonArray(
                    repos.map {
                        obj("host" to JsonString(it.host), "owner" to JsonString(it.owner), "name" to JsonString(it.name))
                    },
                ),
            ),
            PullRequestDecoders::actionResult,
            callback,
        )

    fun deviceScopes(callback: (RemoteResponse<List<String>>) -> Unit) =
        call(BackendChannels.DeviceScopes, decoder = PullRequestDecoders::scopes, callback = callback)

    fun pullRequestConversations(ref: PrRef, callback: (RemoteResponse<PrResult<List<PrConversation>>>) -> Unit) =
        call(BackendChannels.PullRequestConversations, array(encodePrRef(ref)), PullRequestDecoders::conversationsResult, callback)

    fun pullRequestWriteAccount(ref: PrRef, callback: (RemoteResponse<PrResult<String>>) -> Unit) =
        call(BackendChannels.PullRequestWriteAccount, array(encodePrRef(ref)), PullRequestDecoders::writeAccountResult, callback)

    /**
     * One phone write, sent once. The outcome keeps the transport failure
     * apart from the answer, because a write that may have reached the host
     * must never be sent again ([PrWriteOutcomes.classify]).
     */
    fun pullRequestWrite(
        action: PhonePrWriteAction,
        ref: PrRef,
        input: JsonObject,
        callback: (PrWriteOutcome) -> Unit,
    ) {
        val scope = rpc.scope
        if (scope == null || scope.connectionId != connectionId) {
            callback(PrWriteOutcome.NotSent("Not connected"))
            return
        }
        rpc.invoke(scope, action.channel, array(encodePrRef(ref), input)) { outcome ->
            callback(PrWriteOutcomes.classify(outcome))
        }
    }

    private fun encodePrRef(ref: PrRef): JsonObject = obj(
        "host" to JsonString(ref.host),
        "owner" to JsonString(ref.owner),
        "name" to JsonString(ref.name),
        "number" to JsonNumber(ref.number.toString()),
    )

    /** Any chat's links changed; the payload names the root chat, so re-read rather than match ids. */
    fun onPullRequestLinksChanged(listener: () -> Unit): Cancelable =
        rpc.onChannelEvent(BackendChannels.PullRequestLinksChanged) { scope, _ ->
            if (scope.connectionId == connectionId && rpc.scope == scope) listener()
        }

    /** Only call when the backend advertises `triage_issue_v1`; it fails while the desktop's Labs flag is off. */
    fun prepareTriage(callback: (RemoteResponse<TriageIssue.Prepared>) -> Unit) =
        call(TriageIssue.CHANNEL, array(TriageIssue.request()), TriageIssue::parse, callback)

    /** Only call the snooze channels when the backend advertises `chat_snooze_v1`. */
    fun snoozeConversation(
        threadId: String,
        until: Long?,
        pr: String?,
        preset: String,
        callback: (RemoteResponse<ChatSnooze.SnoozeAnswer>) -> Unit,
    ) = call(
        BackendChannels.SnoozeConversation,
        array(JsonString(threadId), ChatSnooze.request(until, pr, preset)),
        ChatSnooze::snoozeAnswer,
        callback,
    )

    fun unsnoozeConversation(threadId: String, callback: (RemoteResponse<ChatSnooze.WakeAnswer>) -> Unit) =
        call(BackendChannels.UnsnoozeConversation, array(JsonString(threadId)), ChatSnooze::wakeAnswer, callback)

    fun markWokeSeen(threadId: String, callback: (RemoteResponse<CommandBody>) -> Unit) =
        command(BackendChannels.MarkWokeSeen, array(JsonString(threadId)), callback)

    fun onConversationSnoozed(listener: (ChatSnooze.Event) -> Unit): Cancelable =
        rpc.onChannelEvent(BackendChannels.ConversationSnoozed) { scope, args ->
            if (scope.connectionId == connectionId && rpc.scope == scope) ChatSnooze.eventOf(args)?.let(listener)
        }

    /** Only call when the backend advertises `chat_snooze_presets_v1`. */
    fun getSnoozePresets(callback: (RemoteResponse<List<ChatSnooze.PresetSpec>>) -> Unit) =
        call(BackendChannels.GetSnoozePresets, decoder = ChatSnooze::parsePresetList, callback = callback)

    fun onSnoozePresetsChanged(listener: (List<ChatSnooze.PresetSpec>) -> Unit): Cancelable =
        rpc.onChannelEvent(BackendChannels.SnoozePresetsChanged) { scope, args ->
            if (scope.connectionId == connectionId && rpc.scope == scope) ChatSnooze.presetsEventOf(args)?.let(listener)
        }

    /** A chat was settled or unsettled on any client; the payload names the root chat, so re-read the list. */
    fun onConversationSettled(listener: () -> Unit): Cancelable =
        rpc.onChannelEvent(BackendChannels.ConversationSettled) { scope, _ ->
            if (scope.connectionId == connectionId && rpc.scope == scope) listener()
        }

    /** The same broadcast, decoded: Home patches the row at once and offers Undo for a merged PR's settle. */
    fun onConversationSettledEvent(listener: (ChatSettle.Event) -> Unit): Cancelable =
        rpc.onChannelEvent(BackendChannels.ConversationSettled) { scope, args ->
            if (scope.connectionId == connectionId && rpc.scope == scope) ChatSettle.eventOf(args)?.let(listener)
        }

    /** A chat's title changed, or a model started writing one. The last one is the current title. */
    fun onConversationTitled(listener: (ChatTitles.Event) -> Unit): Cancelable =
        rpc.onChannelEvent(BackendChannels.ConversationTitled) { scope, args ->
            if (scope.connectionId == connectionId && rpc.scope == scope) ChatTitles.eventOf(args)?.let(listener)
        }

    /** Only call the settle channels when the backend advertises `chat_settle_v1`. Answers `ok`. */
    fun settleConversation(threadId: String, callback: (RemoteResponse<Boolean>) -> Unit) =
        call(BackendChannels.SettleConversation, array(JsonString(threadId)), ChatSettle::okAnswer, callback)

    fun unsettleConversation(threadId: String, callback: (RemoteResponse<Boolean>) -> Unit) =
        call(BackendChannels.UnsettleConversation, array(JsonString(threadId)), ChatSettle::okAnswer, callback)

    /** A settle's Undo puts back the snooze it ended; refused once the chat moved past [ChatSettle.EndedSnooze.rev]. */
    fun restoreSnooze(
        threadId: String,
        ended: ChatSettle.EndedSnooze,
        callback: (RemoteResponse<ChatSnooze.SnoozeAnswer>) -> Unit,
    ) = call(
        BackendChannels.SnoozeConversation,
        array(JsonString(threadId), ChatSettle.restoreRequest(ended)),
        ChatSnooze::snoozeAnswer,
        callback,
    )

    /** What a fork would send back to its parent. */
    fun mergeBackPreview(
        forkThreadId: String,
        callback: (RemoteResponse<MergeBackPreview>) -> Unit,
    ) = call(
        BackendChannels.MergeBackPreview,
        array(JsonString(forkThreadId)),
        RemoteDecoders::mergeBackPreview,
        callback,
    )

    /** [token] is the opaque value a preview answered; it is echoed back unchanged. */
    fun mergeBackSend(
        forkThreadId: String,
        text: String,
        token: JsonValue,
        callback: (RemoteResponse<MergeBackActionResult>) -> Unit,
    ) = call(
        BackendChannels.MergeBackSend,
        array(JsonString(forkThreadId), JsonString(text), token),
        RemoteDecoders::mergeBackActionResult,
        callback,
    )

    fun mergeBackEdit(
        parentThreadId: String,
        mergeBackId: String,
        text: String,
        callback: (RemoteResponse<MergeBackActionResult>) -> Unit,
    ) = call(
        BackendChannels.MergeBackEdit,
        array(JsonString(parentThreadId), JsonString(mergeBackId), JsonString(text)),
        RemoteDecoders::mergeBackActionResult,
        callback,
    )

    fun mergeBackDiscard(
        parentThreadId: String,
        mergeBackId: String,
        callback: (RemoteResponse<MergeBackActionResult>) -> Unit,
    ) = call(
        BackendChannels.MergeBackDiscard,
        array(JsonString(parentThreadId), JsonString(mergeBackId)),
        RemoteDecoders::mergeBackActionResult,
        callback,
    )

    fun limitResumeGet(threadId: String, callback: (RemoteResponse<LimitState>) -> Unit) =
        call(BackendChannels.LimitResumeGet, array(JsonString(threadId)), RemoteDecoders::limitState, callback)

    fun limitResumeOutlook(threadId: String, callback: (RemoteResponse<LimitOutlook?>) -> Unit) =
        call(BackendChannels.LimitResumeOutlook, array(JsonString(threadId)), RemoteDecoders::limitOutlook, callback)

    fun compactionPolicy(
        threadId: String,
        callback: (RemoteResponse<app.switchboard.mobile.domain.thread.CompactionOfferPolicy.Policy?>) -> Unit,
    ) = call(BackendChannels.CompactionPolicy, array(JsonString(threadId)), RemoteDecoders::compactionPolicy, callback)

    fun limitResumeCancel(threadId: String, callback: (RemoteResponse<CommandBody>) -> Unit) =
        command(BackendChannels.LimitResumeCancel, array(JsonString(threadId)), callback)

    fun limitResumeNow(threadId: String, callback: (RemoteResponse<LimitResumeNowResult>) -> Unit) =
        call(BackendChannels.LimitResumeNow, array(JsonString(threadId)), RemoteDecoders::limitResumeNowResult, callback)

    /** A chat's parent and children. */
    fun hubListChildren(threadId: String, callback: (RemoteResponse<HubChatView>) -> Unit) =
        call(BackendChannels.HubListChildren, array(JsonString(threadId)), HubChildren::decode, callback)

    /** The chat's subagent tree. Only call this when the backend advertises `subagent_tree_v1`. */
    fun subagentTree(threadId: String, callback: (RemoteResponse<SubagentTree>) -> Unit) =
        call(
            BackendChannels.SubagentTree,
            array(JsonString(threadId)),
            { SubagentTrees.parse(it) ?: throw IllegalStateException("Malformed subagent tree") },
            callback,
        )

    /** Stop all: stops every open child of [parentId]. */
    fun hubStopChildren(parentId: String, callback: (RemoteResponse<CommandBody>) -> Unit) =
        command(BackendChannels.HubStopChildren, array(JsonString(parentId)), callback)

    /** The backend's live sessions with their current status, which the desktop also adopts on launch. */
    fun listSessionStatuses(callback: (RemoteResponse<Map<String, String>>) -> Unit) =
        call(BackendChannels.ListSessions, decoder = RemoteDecoders::liveSessionStatuses, callback = callback)

    /** An instance's live catalog before any session exists (New Session screen).
     *  No thread is bound yet, so the backend starts the provider's own
     *  process with the instance's credentials and asks for its models. */
    /** Whether an agent's CLI is installed on this computer. */
    fun isAvailable(provider: ProviderKind, callback: (RemoteResponse<Boolean>) -> Unit) = call(
        BackendChannels.IsAvailable,
        array(JsonString(provider.wire)),
        { (it as? JsonBoolean)?.value == true },
        callback,
    )

    fun listCatalog(
        agentType: String,
        instanceId: String?,
        callback: (RemoteResponse<List<ModelOption>?>) -> Unit,
    ) = call(
        BackendChannels.ListCatalog,
        array(obj("agentType" to JsonString(agentType), "instanceId" to instanceId.jsonStringOrNull())),
        RemoteDecoders::models,
        callback,
    )

    fun setRuntimeMode(
        threadId: String,
        mode: RuntimeMode,
        callback: (RemoteResponse<CommandBody>) -> Unit,
    ) = command(
        BackendChannels.SetRuntimeMode,
        array(JsonString(threadId), JsonString(mode.wire)),
        callback,
    )

    fun setModel(
        threadId: String,
        model: String,
        callback: (RemoteResponse<CommandBody>) -> Unit,
    ) = command(
        BackendChannels.SetModel,
        array(JsonString(threadId), JsonString(model)),
        callback,
    )

    /** `response` answers an agent's pull request write card: the resolve choice, or a review's verdict. */
    fun respondToRequest(
        threadId: String,
        requestId: String,
        decision: ApprovalDecision,
        response: HostWriteResponse? = null,
        callback: (RemoteResponse<CommandBody>) -> Unit,
    ) = command(
        BackendChannels.RespondToRequest,
        JsonArray(listOfNotNull(JsonString(threadId), JsonString(requestId), JsonString(decision.wire), response?.toJson())),
        callback,
    )

    fun answerQuestion(
        input: AnswerQuestion,
        callback: (RemoteResponse<CommandBody>) -> Unit,
    ) = command(
        BackendChannels.AnswerQuestion,
        array(
            JsonString(input.threadId),
            JsonString(input.requestId),
            JsonArray(input.answers.map { row -> JsonArray(row.map(::JsonString)) }),
        ),
        callback,
    )

    fun onProviderEvent(
        listener: (TransportScope, RuntimeEventPayload) -> Unit,
    ): Cancelable = rpc.onRuntimeEvent { scope, event ->
        if (scope.connectionId == connectionId && rpc.scope == scope) listener(scope, event)
    }

    private fun command(
        channel: String,
        args: JsonArray,
        callback: (RemoteResponse<CommandBody>) -> Unit,
    ): RequestSubmission = call(channel, args, ::CommandBody, callback)

    private fun pushCommand(
        channel: String,
        args: JsonArray,
        callback: (PushBackendResult) -> Unit,
    ): RequestSubmission = call(channel, args, ::decodePushResult) { response ->
        callback(
            when (val outcome = response.outcome) {
                is RemoteOutcome.Success -> outcome.value
                is RemoteOutcome.Failure -> PushBackendResult.TransportFailure(outcome.message)
            },
        )
    }

    private fun decodePushResult(value: JsonValue?): PushBackendResult {
        val body = value as? JsonObject ?: error("Expected push response object")
        val ok = (body.values["ok"] as? JsonBoolean)?.value
            ?: error("Expected push response ok field")
        if (ok) return PushBackendResult.Accepted
        val error = (body.values["error"] as? JsonString)?.value
            ?.takeIf(String::isNotBlank)
            ?: "Backend rejected push request"
        return PushBackendResult.Rejected(error)
    }

    private fun decodeArchiveConversation(value: JsonValue?): ArchiveConversationResult {
        val body = value as? JsonObject ?: error("Expected archive response object")
        val ok = (body.values["ok"] as? JsonBoolean)?.value
            ?: error("Expected archive response ok field")
        val archived = (body.values["archived"] as? JsonBoolean)?.value
            ?: error("Expected archive response archived field")
        if (ok && archived) return ArchiveConversationResult.Archived
        val reason = (body.values["error"] as? JsonString)?.value
            ?.takeIf(String::isNotBlank)
            ?: "Backend did not confirm the archive"
        error(reason)
    }

    override fun loadReplyImage(
        threadId: String,
        path: String,
        version: String?,
        callback: (RemoteResponse<ReplyImageAnswer>) -> Unit,
    ) = call(
        BackendChannels.LoadReplyImage,
        array(*listOfNotNull(threadId, path, version).map(::JsonString).toTypedArray()),
        ReplyImageAnswer::decode,
        callback,
    )

    override fun htmlLiveLoad(key: String, callback: (RemoteResponse<HtmlLiveState>) -> Unit) =
        call(BackendChannels.HtmlLiveLoad, array(JsonString(key)), HtmlLivePages::decodeState, callback)

    override fun htmlLiveOpenOnDesktop(request: JsonObject, callback: (RemoteResponse<String>) -> Unit) =
        call(BackendChannels.HtmlLiveOpenOnDesktop, array(request), HtmlLivePages::decodeOpened, callback)

    override fun listProjectLinks(callback: (RemoteResponse<List<ProjectLinkRecord>>) -> Unit): RequestSubmission =
        call(BackendChannels.ListProjectLinks, decoder = RemoteDecoders::projectLinks, callback = callback)

    override fun linkProjectFolders(
        folders: List<Pair<String, String>>,
        anchorId: String?,
        callback: (RemoteResponse<List<ProjectLinkRecord>>) -> Unit,
    ): RequestSubmission {
        val folderArray = JsonArray(
            folders.map { (machineId, projectPath) ->
                obj("machineId" to JsonString(machineId), "projectPath" to JsonString(projectPath))
            },
        )
        val payload = linkedMapOf<String, JsonValue>("folders" to folderArray)
        if (!anchorId.isNullOrBlank()) payload["anchorId"] = JsonString(anchorId)
        return call(
            BackendChannels.LinkProjectFolder,
            array(JsonObject(payload)),
            RemoteDecoders::projectLinkMutationLinks,
            callback,
        )
    }

    override fun unlinkProjectFolder(
        machineId: String,
        projectPath: String,
        callback: (RemoteResponse<List<ProjectLinkRecord>>) -> Unit,
    ): RequestSubmission = call(
        BackendChannels.UnlinkProjectFolder,
        array(JsonString(machineId), JsonString(projectPath)),
        RemoteDecoders::projectLinkMutationLinks,
        callback,
    )

    override fun setProjectGroupingOverride(
        machineId: String,
        projectPath: String,
        override: String?,
        callback: (RemoteResponse<List<ProjectLinkRecord>>) -> Unit,
    ): RequestSubmission = call(
        BackendChannels.SetProjectGroupingOverride,
        array(JsonString(machineId), JsonString(projectPath), override.jsonStringOrNull()),
        RemoteDecoders::projectLinkMutationLinks,
        callback,
    )

    override fun dismissProjectLinkSuggestion(
        folders: List<Pair<String, String>>,
        folderName: String,
        callback: (RemoteResponse<List<ProjectLinkRecord>>) -> Unit,
    ): RequestSubmission {
        val folderArray = JsonArray(
            folders.map { (machineId, projectPath) ->
                obj("machineId" to JsonString(machineId), "projectPath" to JsonString(projectPath))
            },
        )
        return call(
            BackendChannels.DismissProjectLinkSuggestion,
            array(folderArray, JsonString(folderName)),
            RemoteDecoders::projectLinkMutationLinks,
            callback,
        )
    }

    private fun <T> call(
        channel: String,
        args: JsonArray = JsonArray(emptyList()),
        decoder: (JsonValue?) -> T,
        callback: (RemoteResponse<T>) -> Unit,
    ): RequestSubmission {
        val scope = rpc.scope
        if (scope == null || scope.connectionId != connectionId) {
            val key = RemoteRequestKey(connectionId, scope?.generation ?: -1, channel)
            callback(RemoteResponse(key, RemoteOutcome.Failure("Connection scope changed")))
            return RequestSubmission.Rejected(
                app.switchboard.mobile.platform.protocol.RpcFailure.ConnectionReplaced,
            )
        }
        val key = RemoteRequestKey(
            connectionId = connectionId,
            generation = scope.generation,
            operation = channel,
        )
        return rpc.invoke(scope, channel, args) { outcome ->
            val decoded = when (outcome) {
                is RpcOutcome.Failure -> RemoteOutcome.Failure(outcome.reason.toString())
                is RpcOutcome.Success -> try {
                    RemoteOutcome.Success(decoder(outcome.result))
                } catch (error: RuntimeException) {
                    RemoteOutcome.Failure(error.message ?: "Malformed response")
                }
            }
            callback(RemoteResponse(key, decoded))
        }
    }

    private fun array(vararg values: JsonValue): JsonArray = JsonArray(values.toList())

    private fun obj(vararg fields: Pair<String, JsonValue>): JsonObject =
        JsonObject(linkedMapOf(*fields))

    private fun String?.jsonStringOrNull(): JsonValue =
        this?.let(::JsonString) ?: JsonNull
}
