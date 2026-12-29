/**
 * Typed client over a WsTransport - the mobile equivalent of the desktop's
 * window.api subset. One instance per paired backend. Channel names and event
 * types come from src/shared, so this stays in lockstep with the server.
 */
import { BUILT_IN_ACP_AGENTS } from '../acp-agents'
import { parseSubagentTree, type SubagentTree } from '../subagent-tree'
import type {
  ConversationSnoozedEvent,
  SnoozePresetSpec,
  SnoozePresetsChangedEvent,
  SnoozeRequest,
  SnoozeResult,
} from '../chat-snooze'
import { LIVE_TOOL_PREVIEWS_CAPABILITY, PHONE_CLIENT_CAPABILITIES } from '../live-event-previews'
import { WsTransport, type TransportSocket, type WsAuth } from '../ws-transport'
import type { Transport } from '../transport'
import {
  AppChannels,
  GitChannels,
  HtmlLiveChannels,
  MachineChannels,
  ProjectLinkChannels,
  ProviderChannels,
  ProviderInstanceChannels,
  PullRequestChannels,
  PullRequestPhoneChannels,
  PushChannels,
  SttChannels,
  WorktreeCreationChannels,
} from '../ipc-channels'
import type { HtmlLiveOpenRequest, HtmlLiveState } from '../html-live'
import type { ReplyImageAnswer } from '../reply-images'
import { ATTACHMENT_UPLOAD_CAPABILITY } from '../attachments'
import type { LimitOutlook, LimitState } from '../limit-resume'
import type { CompactionPolicy } from '../compaction-offer'
import type { HubChatView } from '../hub'
import { ChatMoveChannels } from '../chat-move'
import type { SttTranscribeRequest, SttTranscribeResult } from '../stt'
import type {
  RuntimeEvent,
  RuntimeMode,
  ProviderKind,
  ProviderSessionStatus,
  ApprovalDecision,
  ProviderInstanceSwitchRequest,
  ProviderInstanceSwitchResult,
  UserTurnSubmissionV1,
  UserTurnSubmissionResult,
  UserTurnResolutionV1,
  UserTurnResolutionResult,
  InterruptResult,
} from '../provider-events'
import type { ModelOption, ReasoningEffort } from '../models'
import type { PendingBlockingEvent } from '../pending-requests'
import type { LiveSessionSummary } from '../live-sessions'
import type { QueuedTurnActionResult, QueuedTurnSummary } from '../turn-delivery'
import type {
  AgentType,
  Project,
  ConversationRow,
  CreateConversationParams,
  ChatMessage,
  ProviderInstance,
  ProviderSkill,
  Workspace,
  ToolCall,
} from '../types'
import type { SshIapTarget } from '../machines'
import type { MessageSearchResult } from '../message-search'
import type { HostWriteResponse } from '../agent-host-writes'
import type { PeerMessageInput } from '../peer-messaging'
import type { MergeBackActionResult, MergeBackPreview, MergeBackToken } from '../merge-back'
import type { PrLink, PrLinkChat, PrLinkResult } from '../pull-request-links'
import type { BranchRead, DiffRead } from '../chat-details'
import type { ProviderUsage } from '../provider-usage'
import type { PrConversation, PrDetail, PrListData, PrRef, PrResult, RepoRef } from '../pull-requests'
import type { PrWriteDone } from '../pull-request-writes'
import type { ConversationSettledEvent } from '../chat-settle'
import { parseConversationTitledEvent, type ConversationTitledEvent } from '../chat-titles'
import type { ForkConversationOutcome, ForkConversationRequest, ForkLineageMetadata } from '../conversation-fork'
import type { ProjectLinkRecord } from '../project-anchor'
import type {
  GetWorktreeCreationRequest,
  WorktreeCreationActionRequest,
  WorktreeCreationProgressEvent,
  WorktreeCreationRequest,
  WorktreeCreationSnapshot,
} from '../worktree-creation'
import {
  SETTING_DEFAULT_INSTANCE_ID,
  defaultInstanceSettingKey,
  defaultModelSettingKey,
  SETTING_DEFAULT_RUNTIME_MODE,
  type SessionDefaults,
} from '../session-defaults'
import { legacyInstanceBelongsToAgent } from './profiles'

export interface StartSessionOpts {
  threadId: string
  provider: ProviderKind
  cwd: string
  model?: string
  runtimeMode?: RuntimeMode
  resumeSessionId?: string
  instanceId?: string
}

/** Subset of the registry's ProviderSession the mobile client reads. */
export interface StartedSession {
  threadId: string
  provider: ProviderKind
  status: ProviderSessionStatus
  cwd: string
  sessionId?: string
}

/**
 * Return shape of AppChannels.LOAD_SESSION_BY_ID (src/main/ipc/app.ts).
 * The handler returns parsed messages plus the conversation row's metadata;
 * `meta` is null when the conversation id is unknown to the backend.
 */
export interface LoadedSession {
  messages: ChatMessage[]
  meta: {
    id: string
    title: string
    projectPath: string
    agentType: string
    worktreePath?: string | null
    worktreeBranch?: string | null
    worktreeId?: string | null
    providerInstanceId?: string | null
    runtimeMode?: RuntimeMode | null
    model?: string | null
    reasoningEffort?: ReasoningEffort | null
    forkMetadata?: ForkLineageMetadata | null
  } | null
  /** Full message count on the backend, which may exceed `messages.length`. */
  total?: number
  /** True when `messages` is only the newest window of the thread. */
  truncated?: boolean
  nextBeforeId?: string | null
  cursorReset?: boolean
}

export class SwitchboardClient {
  /**
   * Any Transport: WsTransport for a LAN/tunnelled backend, IapTransport for a
   * work VM reached through Google IAP. Everything below is framing-agnostic.
   */
  constructor(readonly transport: Transport) {}

  supportsCapability(capability: string): boolean | undefined {
    return this.transport.supportsCapability?.(capability)
  }

  /** Gate: `REPLY_IMAGES_CAPABILITY`. A picture file a reply points at. */
  loadReplyImage(conversationId: string, path: string, held?: string): Promise<ReplyImageAnswer> {
    return this.transport.invoke(AppChannels.LOAD_REPLY_IMAGE, conversationId, path, held)
  }

  /** Gate: `HTML_LIVE_CAPABILITY`. The still image a desktop stored for this key. */
  htmlLiveLoad(key: string): Promise<HtmlLiveState> {
    return this.transport.invoke(HtmlLiveChannels.LOAD, key)
  }

  /** Gate: `HTML_LIVE_CAPABILITY`. Asks a desktop window to open the page in its pane. */
  htmlLiveOpenOnDesktop(request: HtmlLiveOpenRequest): Promise<{ ok: boolean; error?: string }> {
    return this.transport.invoke(HtmlLiveChannels.OPEN_ON_DESKTOP, request)
  }

  /**
   * LAN / tunnelled backend over WebSocket.
   *
   * Two credential paths. `auth` is the current one: the token travels in a
   * frame after the socket opens, never in the URL, and identifies one device
   * that can be revoked on its own. `token` is the legacy shared secret in the
   * query string, kept so a phone paired before this change keeps working
   * until it re-pairs.
   */
  static overWs(
    url: string,
    token?: string,
    auth?: WsAuth | null,
    createSocket?: (url: string) => TransportSocket,
  ): SwitchboardClient {
    // `auth=frame` tells the backend to expect in-band credentials rather than
    // rejecting a tokenless connection outright. It carries no secret.
    const query = auth ? 'auth=frame' : token ? `token=${encodeURIComponent(token)}` : ''
    const dialUrl = query ? `${url}${url.includes('?') ? '&' : '?'}${query}` : url
    return new SwitchboardClient(
      new WsTransport(dialUrl, undefined, {}, auth ?? null, createSocket, PHONE_CLIENT_CAPABILITIES),
    )
  }

  // ── app ──
  getProjects(): Promise<Project[]> {
    return this.transport.invoke(AppChannels.GET_PROJECTS)
  }

  getConversations(projectPath: string): Promise<ConversationRow[]> {
    return this.transport.invoke(AppChannels.GET_CONVERSATIONS, projectPath)
  }

  /** Sidebar workspaces, so the phone groups projects the way the Mac does. */
  listWorkspaces(): Promise<Workspace[]> {
    return this.transport.invoke(AppChannels.WORKSPACE_LIST)
  }

  /** Shared backend settings used by theme and provider preferences. */
  /**
   * With `projectPath`, the backend answers with that project's override
   * when it has one. An older backend ignores the extra argument and answers
   * with the machine value.
   */
  getSetting(key: string, projectPath?: string): Promise<string | null> {
    return projectPath === undefined
      ? this.transport.invoke('settings:get', key)
      : this.transport.invoke('settings:get', key, projectPath)
  }

  setSetting(key: string, value: string): Promise<unknown> {
    return this.transport.invoke('settings:set', key, value)
  }

  /**
   * The machine's default mode / model / profile, so a session started here
   * opens the way the desktop has it rather than on the phone's own guesses.
   * Missing keys are normal on a backend nobody has configured; the caller
   * keeps its own fallbacks for those.
   *
   * `instanceId` is scoped per agent (see `defaultInstanceSettingKey`); the
   * pre-scoping global key is read only as a fallback, and only honored once
   * `listInstances` confirms it still names an instance of the requested
   * agent kind - otherwise a Codex pick made before scoping existed would
   * prefill a brand-new Claude/OpenCode session with it.
   *
   * The mode is read for `projectPath`, which may override it.
   */
  async getSessionDefaults(agentType: string, projectPath?: string): Promise<SessionDefaults> {
    const [runtimeMode, model, scopedInstanceId] = await Promise.all([
      this.getSetting(SETTING_DEFAULT_RUNTIME_MODE, projectPath),
      this.getSetting(defaultModelSettingKey(agentType)),
      this.getSetting(defaultInstanceSettingKey(agentType)),
    ])
    let instanceId = scopedInstanceId ?? undefined
    if (!instanceId) {
      const legacyInstanceId = await this.getSetting(SETTING_DEFAULT_INSTANCE_ID)
      if (legacyInstanceId) {
        const instances = await this.listInstances().catch(() => [] as ProviderInstance[])
        if (legacyInstanceBelongsToAgent(instances, legacyInstanceId, agentType as AgentType)) {
          instanceId = legacyInstanceId
        }
      }
    }
    return {
      runtimeMode: runtimeMode ?? undefined,
      model: model ?? undefined,
      instanceId,
    }
  }

  /** `limit` returns only the newest N; the result reports `total`/`truncated`. */
  loadSessionById(conversationId: string, limit?: number): Promise<LoadedSession> {
    return this.transport.invoke(AppChannels.LOAD_SESSION_BY_ID, conversationId, { limit })
  }

  async loadPhoneHistory(conversationId: string): Promise<LoadedSession> {
    if (this.supportsCapability('history_window_v1') === undefined) {
      // A legacy RPC round trip lets the preceding ready frame settle first.
      await this.getSetting(SETTING_DEFAULT_RUNTIME_MODE)
    }
    return this.supportsCapability('history_window_v1') === true
      ? this.loadSessionWindow(conversationId)
      : this.loadSessionById(conversationId, 200)
  }

  loadSessionWindow(conversationId: string, beforeId?: string): Promise<LoadedSession> {
    return this.transport.invoke(AppChannels.LOAD_SESSION_BY_ID, conversationId, {
      window: true,
      limit: 200,
      beforeId,
      ...(this.supportsCapability(LIVE_TOOL_PREVIEWS_CAPABILITY) ? { toolPreviews: true } : {}),
    })
  }

  /** The whole of a tool call shown as a preview. A live row has no message id yet: pass ''. */
  async loadToolCall(conversationId: string, messageId: string, toolCallId: string): Promise<ToolCall | null> {
    const loaded = await this.transport.invoke<{ toolCall: ToolCall | null }>(
      AppChannels.LOAD_TOOL_CALL,
      conversationId,
      messageId,
      toolCallId,
    )
    return loaded.toolCall
  }

  forkConversation(request: ForkConversationRequest): Promise<ForkConversationOutcome> {
    return this.transport.invoke(AppChannels.FORK_CONVERSATION, request)
  }

  getConversationFork(request: {
    requestId: string
    sourceConversationId: string
    machineId?: string
  }): Promise<ForkConversationOutcome | null> {
    return this.transport.invoke(AppChannels.GET_CONVERSATION_FORK, request)
  }

  /** Every chat's saved messages on this machine, best match first. */
  searchMessages(query: string): Promise<MessageSearchResult[]> {
    return this.transport.invoke(AppChannels.SEARCH_MESSAGES, query)
  }

  /** True when the backend saves uploaded files (`attachment_upload_v1`); without it the phone sends images only. */
  canUploadAttachments(): boolean {
    return this.supportsCapability(ATTACHMENT_UPLOAD_CAPABILITY) === true
  }

  /** Save a file's bytes on the backend; the answer's path goes in the turn (`attachmentTurn`). */
  uploadAttachment(input: { name: string; data: string }): Promise<{ path: string; size: number; pages?: number }> {
    return this.transport.invoke(AppChannels.UPLOAD_ATTACHMENT, input)
  }

  renameConversation(conversationId: string, title: string): Promise<unknown> {
    return this.transport.invoke(AppChannels.RENAME_CONVERSATION, conversationId, title)
  }

  /** Gate: `TRIAGE_CAPABILITY`. Prepares a triage session on the desktop; rejects while its Labs flag is off. */
  prepareTriage(): Promise<unknown> {
    return this.transport.invoke(AppChannels.PREPARE_TRIAGE, { client: 'ios' })
  }

  createConversation(params: CreateConversationParams): Promise<void> {
    return this.transport.invoke(AppChannels.CREATE_CONVERSATION, params)
  }

  createWorktreeCreation(request: WorktreeCreationRequest): Promise<WorktreeCreationSnapshot> {
    return this.transport.invoke(WorktreeCreationChannels.CREATE, request)
  }

  getWorktreeCreation(request: GetWorktreeCreationRequest): Promise<WorktreeCreationSnapshot> {
    return this.transport.invoke(WorktreeCreationChannels.GET, request)
  }

  actOnWorktreeCreation(request: WorktreeCreationActionRequest): Promise<WorktreeCreationSnapshot> {
    return this.transport.invoke(WorktreeCreationChannels.ACT, request)
  }

  onWorktreeCreationProgress(handler: (event: WorktreeCreationProgressEvent) => void): () => void {
    return this.transport.on(WorktreeCreationChannels.PROGRESS, handler)
  }

  /** Persist the read point and broadcast it, so the Mac's badge clears too. */
  markRead(threadId: string): Promise<{ ok: boolean; at: number }> {
    return this.transport.invoke(AppChannels.MARK_READ, threadId)
  }

  /** Gate: `CHAT_SNOOZE_CAPABILITY`. Out of Recents until a time or a PR event. */
  snoozeConversation(conversationId: string, request: SnoozeRequest): Promise<SnoozeResult> {
    return this.transport.invoke(AppChannels.SNOOZE_CONVERSATION, conversationId, request)
  }

  /** Gate: `CHAT_SNOOZE_CAPABILITY`. Wake: ends the snooze with no Woke marker. */
  unsnoozeConversation(conversationId: string): Promise<{ ok: boolean; rev?: number }> {
    return this.transport.invoke(AppChannels.UNSNOOZE_CONVERSATION, conversationId)
  }

  /** Gate: `CHAT_SNOOZE_CAPABILITY`. The user opened a woken chat. */
  markWokeSeen(conversationId: string): Promise<{ ok: boolean }> {
    return this.transport.invoke(AppChannels.MARK_WOKE_SEEN, conversationId)
  }

  onConversationSnoozed(handler: (event: ConversationSnoozedEvent) => void): () => void {
    return this.transport.on(AppChannels.CONVERSATION_SNOOZED, handler as (...args: unknown[]) => void)
  }

  /** Gate: `CHAT_SNOOZE_PRESETS_CAPABILITY`. The presets the desktop edits; the phone only reads them. */
  getSnoozePresets(): Promise<SnoozePresetSpec[]> {
    return this.transport.invoke(AppChannels.GET_SNOOZE_PRESETS)
  }

  /** A move of one of this machine's chats changed state (sent only to a client with `chat_move_events_v1`). */
  onChatMoveChanged(handler: () => void): () => void {
    return this.transport.on(ChatMoveChannels.CHANGED, handler)
  }

  onSnoozePresetsChanged(handler: (event: SnoozePresetsChangedEvent) => void): () => void {
    return this.transport.on(AppChannels.SNOOZE_PRESETS_CHANGED, handler as (...args: unknown[]) => void)
  }

  /** Gate: `CHAT_SETTLE_CAPABILITY`. Takes a finished chat out of Recents without archiving it. */
  settleConversation(conversationId: string): Promise<{ ok: boolean; settledAt: number }> {
    return this.transport.invoke(AppChannels.SETTLE_CONVERSATION, conversationId)
  }

  /** Gate: `CHAT_SETTLE_CAPABILITY`. The settle's Undo. */
  unsettleConversation(conversationId: string): Promise<{ ok: boolean }> {
    return this.transport.invoke(AppChannels.UNSETTLE_CONVERSATION, conversationId)
  }

  serverVersion(): Promise<string> {
    return this.transport.invoke('server:version')
  }

  /**
   * IAP VMs this backend can see in its ~/.ssh/config, so the user never types
   * project / zone / instance. Only the DESKTOP app registers the machine
   * handlers (the ssh config lives there), so a headless server answers with a
   * no-handler rejection - callers treat any failure as "none discovered".
   */
  listIapTargets(): Promise<SshIapTarget[]> {
    return this.transport.invoke(MachineChannels.LIST_IAP_TARGETS)
  }

  // ── speech-to-text ──
  /**
   * Backend whisper.cpp correction of a dictation recording. Never rejects on
   * a transcription problem - the handler answers { ok: false } so the caller
   * keeps the on-device text. The FIRST call on a fresh backend can take
   * minutes (model download + load), so callers bound their own wait.
   */
  transcribe(req: SttTranscribeRequest): Promise<SttTranscribeResult> {
    return this.transport.invoke(SttChannels.TRANSCRIBE, req)
  }

  // ── push ──
  /** Register this device so the backend can notify it while the app is closed. */
  registerPush(token: string, label: string, clientRef: string): Promise<{ ok: boolean; error?: string }> {
    return this.transport.invoke(PushChannels.REGISTER, token, label, clientRef)
  }

  unregisterPush(token: string): Promise<unknown> {
    return this.transport.invoke(PushChannels.UNREGISTER, token)
  }

  /** Which thread this device has open, so it is not notified about it. */
  reportViewing(token: string, threadId: string | null): Promise<unknown> {
    return this.transport.invoke(PushChannels.VIEWING, token, threadId)
  }

  // ── provider ──
  /**
   * Resolves to the live session descriptor; FAILURE IS A REJECTION (the
   * handler throws), never an { ok: false } return - mirror of the desktop
   * contract. Re-invoking for a live threadId re-attaches idempotently.
   */
  startSession(opts: StartSessionOpts): Promise<StartedSession> {
    return this.transport.invoke(ProviderChannels.START_SESSION, opts)
  }

  /** `images` are data URLs with a mimeType, as the desktop composer sends them. */
  sendTurn(
    threadId: string,
    message: string,
    runtimeMode?: RuntimeMode,
    images?: Array<{ url: string; mimeType?: string }>,
    /** Echoed back on the user.message broadcast so we skip our own turn. */
    origin?: string,
  ): Promise<UserTurnSubmissionResult | undefined> {
    return this.transport.invoke(ProviderChannels.SEND_TURN, threadId, message, runtimeMode, images, origin)
  }

  /**
   * Atomically submits the complete user turn on backends that expose the
   * envelope contract. A missing handler identifies an older paired backend,
   * where the positional call is the only compatible path. Transport errors
   * are never downgraded because the first invocation may have committed.
   */
  async submitTurn(envelope: UserTurnSubmissionV1): Promise<UserTurnSubmissionResult | undefined> {
    try {
      return await this.transport.invoke(ProviderChannels.SUBMIT_USER_TURN, envelope)
    } catch (error) {
      if (!(error instanceof Error) || !/^no handler: provider:submit-user-turn$/i.test(error.message)) {
        throw error
      }
      return this.sendTurn(
        envelope.threadId,
        envelope.providerText,
        envelope.runtimeMode,
        envelope.images,
        envelope.origin,
      )
    }
  }

  resolveTurn(resolution: UserTurnResolutionV1): Promise<UserTurnResolutionResult> {
    return this.transport.invoke(ProviderChannels.RESOLVE_USER_TURN, resolution)
  }

  /** Skills the live agent reports. Empty until its session is up. */
  listSkills(threadId: string): Promise<ProviderSkill[] | null> {
    return this.transport.invoke(ProviderChannels.LIST_SKILLS, threadId)
  }

  /**
   * A thread's still-open approval/question/plan cards, from the backend's
   * own bookkeeping rather than a live event a resume gap or a reload may
   * have dropped for good. Only call this when the backend advertises
   * `pending_requests_v1` (`supportsCapability`) - an older backend has no
   * handler for the channel.
   */
  getPendingRequests(threadId: string): Promise<PendingBlockingEvent[]> {
    return this.transport.invoke(ProviderChannels.GET_PENDING_REQUESTS, threadId)
  }

  /** Every session the backend runs now, with its current status. */
  listLiveSessions(): Promise<LiveSessionSummary[]> {
    return this.transport.invoke(ProviderChannels.LIST_SESSIONS)
  }

  /** Messages the backend holds until the running turn ends. Needs `turn_queue_controls_v1`. */
  listQueuedTurns(threadId: string): Promise<QueuedTurnSummary[]> {
    return this.transport.invoke(ProviderChannels.LIST_QUEUED_TURNS, threadId)
  }

  promoteQueuedTurn(threadId: string, messageId: string): Promise<QueuedTurnActionResult> {
    return this.transport.invoke(ProviderChannels.PROMOTE_QUEUED_TURN, threadId, messageId)
  }

  cancelQueuedTurn(threadId: string, messageId: string): Promise<QueuedTurnActionResult> {
    return this.transport.invoke(ProviderChannels.CANCEL_QUEUED_TURN, threadId, messageId)
  }

  /** Start a queue held after a failed or usage-limited turn. */
  resumeQueuedTurns(threadId: string): Promise<{ ok: boolean; message?: string }> {
    return this.transport.invoke(ProviderChannels.RESUME_QUEUED_TURNS, threadId)
  }

  /** The chat's Limited row (needs `LIMIT_AUTO_RESUME_CAPABILITY`). */
  limitResumeGet(threadId: string): Promise<LimitState> {
    return this.transport.invoke(ProviderChannels.LIMIT_RESUME_GET, threadId)
  }

  /** The line under the chat's limit row (needs `LIMIT_OUTLOOK_CAPABILITY`). */
  limitResumeOutlook(threadId: string): Promise<LimitOutlook | null> {
    return this.transport.invoke(ProviderChannels.LIMIT_RESUME_OUTLOOK, threadId)
  }

  /** Rejects on a backend from before idle compaction modes: treat as when you return. */
  compactionPolicy(threadId: string): Promise<CompactionPolicy | null> {
    return this.transport.invoke(ProviderChannels.COMPACTION_POLICY, threadId)
  }

  limitResumeCancel(threadId: string): Promise<void> {
    return this.transport.invoke(ProviderChannels.LIMIT_RESUME_CANCEL, threadId)
  }

  limitResumeNow(threadId: string): Promise<{ ok: true } | { ok: false; message: string }> {
    return this.transport.invoke(ProviderChannels.LIMIT_RESUME_NOW, threadId)
  }

  /** A chat's hub view: its parent while it is an open child, else its children (needs `HUB_CHILDREN_CAPABILITY`). */
  hubListChildren(threadId: string): Promise<HubChatView> {
    return this.transport.invoke(ProviderChannels.HUB_LIST_CHILDREN, threadId)
  }

  /** A chat's subagent tree, read-only (needs `SUBAGENT_TREE_CAPABILITY`). Null when the answer is not a tree. */
  async subagentTree(threadId: string): Promise<SubagentTree | null> {
    return parseSubagentTree(await this.transport.invoke(ProviderChannels.SUBAGENT_TREE, threadId))
  }

  /** Stop all of a parent's open children; the backend holds its updates until the next message. */
  hubStopChildren(parentId: string): Promise<void> {
    return this.transport.invoke(ProviderChannels.HUB_STOP_CHILDREN, parentId)
  }

  /** A user send to another session; with `undeliveredId` it sends a kept Not delivered row. */
  deliverPeerMessage(input: PeerMessageInput): Promise<{ id: string }> {
    return this.transport.invoke(ProviderChannels.DELIVER_PEER_MESSAGE, input)
  }

  /** Merge-back (`fork_merge_back_v1`): the summary a fork would send back to its parent. */
  mergeBackPreview(forkThreadId: string): Promise<MergeBackPreview> {
    return this.transport.invoke(ProviderChannels.MERGE_BACK_PREVIEW, forkThreadId)
  }

  mergeBackSend(forkThreadId: string, text: string, token: MergeBackToken): Promise<MergeBackActionResult> {
    return this.transport.invoke(ProviderChannels.MERGE_BACK_SEND, forkThreadId, text, token)
  }

  mergeBackEdit(parentThreadId: string, id: string, text: string): Promise<MergeBackActionResult> {
    return this.transport.invoke(ProviderChannels.MERGE_BACK_EDIT, parentThreadId, id, text)
  }

  mergeBackDiscard(parentThreadId: string, id: string): Promise<MergeBackActionResult> {
    return this.transport.invoke(ProviderChannels.MERGE_BACK_DISCARD, parentThreadId, id)
  }

  /** The pull requests linked to a chat; open to a phone (`device-auth.ts`). */
  pullRequestLinks(threadId: string): Promise<PrLink[]> {
    return this.transport.invoke(PullRequestChannels.LINKS, threadId)
  }

  unlinkPullRequest(threadId: string, ref: PrRef): Promise<PrLinkResult> {
    return this.transport.invoke(PullRequestChannels.UNLINK, threadId, ref)
  }

  /** Reviews reads; open to a phone. The only writes are `pullRequestWrite`, behind the `pr-write` scope. */
  listPullRequests(): Promise<PrResult<PrListData>> {
    return this.transport.invoke(PullRequestChannels.LIST)
  }

  pullRequestDetail(ref: PrRef): Promise<PrResult<PrDetail>> {
    return this.transport.invoke(PullRequestChannels.DETAIL, ref)
  }

  pullRequestChats(ref: PrRef): Promise<PrLinkChat[]> {
    return this.transport.invoke(PullRequestChannels.LINKED_CHATS, ref)
  }

  linkablePullRequestChats(ref: PrRef): Promise<PrLinkChat[]> {
    return this.transport.invoke(PullRequestChannels.LINKABLE_CHATS, ref)
  }

  /** Links as `manual`, like the desktop's Reviews. */
  linkPullRequest(threadId: string, ref: PrRef): Promise<PrLinkResult> {
    return this.transport.invoke(PullRequestChannels.LINK, threadId, ref)
  }

  /** The review threads of a pull request; open to a phone. */
  pullRequestConversations(ref: PrRef): Promise<PrResult<PrConversation[]>> {
    return this.transport.invoke(PullRequestChannels.CONVERSATIONS, ref)
  }

  /** Gate: `PR_WRITE_SCOPE_CAPABILITY`. This device's scopes now, so a grant shows without a reconnect. */
  deviceScopes(): Promise<string[]> {
    return this.transport.invoke(AppChannels.DEVICE_SCOPES)
  }

  /** Gate: `PR_WRITE_SCOPE_CAPABILITY` and the `pr-write` scope. Who a write on this pull request posts as. */
  pullRequestWriteAccount(ref: PrRef): Promise<PrResult<{ account: string }>> {
    return this.transport.invoke(PullRequestPhoneChannels.WRITE_ACCOUNT, ref)
  }

  /**
   * Gate: `PR_WRITE_SCOPE_CAPABILITY` and the `pr-write` scope. One write
   * (`lib/pr-write.ts` builds the channel and input, with its proof). Called
   * once per Post and never retried.
   */
  pullRequestWrite(channel: string, ref: PrRef, input: Record<string, unknown>): Promise<PrResult<PrWriteDone>> {
    return this.transport.invoke(channel, ref, input)
  }

  unhidePullRequestRepos(repos: RepoRef[]): Promise<{ ok: boolean }> {
    return this.transport.invoke(PullRequestChannels.UNHIDE_REPOS, repos)
  }

  /** Any chat's links changed; the payload names the root chat, so re-read rather than match ids. */
  onPullRequestLinksChanged(handler: () => void): () => void {
    return this.transport.on(PullRequestChannels.LINKS_CHANGED, () => handler())
  }

  /** A chat was settled (or unsettled) on any client; `conversationId` is the root id. */
  onConversationSettled(handler: (event: ConversationSettledEvent) => void): () => void {
    return this.transport.on<[ConversationSettledEvent]>(AppChannels.CONVERSATION_SETTLED, (event) => handler(event))
  }

  /** Ask a model to write this chat's title again, from the chat as it stands. */
  regenerateConversationTitle(conversationId: string): Promise<{ ok: boolean; reason?: string }> {
    return this.transport.invoke(AppChannels.REGENERATE_CONVERSATION_TITLE, conversationId) as Promise<{
      ok: boolean
      reason?: string
    }>
  }

  /** A chat's title changed, or a model started writing one. Says what the chat is called now. */
  onConversationTitled(handler: (event: ConversationTitledEvent) => void): () => void {
    return this.transport.on<[unknown]>(AppChannels.CONVERSATION_TITLED, (raw) => {
      const event = parseConversationTitledEvent(raw)
      if (event) handler(event)
    })
  }

  interrupt(threadId: string): Promise<InterruptResult | undefined> {
    return this.transport.invoke(ProviderChannels.INTERRUPT, threadId)
  }

  stopSession(threadId: string): Promise<void> {
    return this.transport.invoke(ProviderChannels.STOP_SESSION, threadId)
  }

  switchInstance(threadId: string, input: ProviderInstanceSwitchRequest): Promise<ProviderInstanceSwitchResult> {
    return this.transport.invoke(ProviderChannels.SWITCH_INSTANCE, threadId, input)
  }

  /** `backendBuilds`: the backend adds the handoff to the next turn and clears the flag itself. */
  getPendingHandoff(threadId: string): Promise<{ from: string | null; backendBuilds?: boolean }> {
    return this.transport.invoke(AppChannels.GET_CONVERSATION_PENDING_HANDOFF, threadId)
  }

  setPendingHandoff(threadId: string, from: string | null): Promise<{ ok: boolean }> {
    return this.transport.invoke(AppChannels.SET_CONVERSATION_PENDING_HANDOFF, threadId, from)
  }

  setRuntimeMode(threadId: string, mode: RuntimeMode): Promise<void> {
    return this.transport.invoke(ProviderChannels.SET_RUNTIME_MODE, threadId, mode)
  }

  /**
   * The live session adapter's model list. Thread-bound: the handler resolves
   * the adapter out of the registry's started-session map, so it returns null
   * for an unknown thread or an adapter without `listModels`, and [] while the
   * adapter has no live query yet (Claude only answers once a turn has begun).
   */
  listModels(threadId: string): Promise<ModelOption[] | null> {
    return this.transport.invoke(ProviderChannels.LIST_MODELS, threadId)
  }

  /** The generic ACP agents (Antigravity, Gemini CLI, ...) whose CLI is on this machine. A failed check counts as missing. */
  async installedAcpAgents(): Promise<ReadonlySet<string>> {
    const found = await Promise.all(
      BUILT_IN_ACP_AGENTS.map(async (agent) =>
        (await this.transport.invoke<boolean>(ProviderChannels.IS_AVAILABLE, agent).catch(() => false)) === true
          ? agent
          : null,
      ),
    )
    return new Set(found.filter((agent) => agent !== null))
  }

  /** An instance's live catalog before any session exists (New Session screen). */
  listCatalog(agentType: string, instanceId?: string | null): Promise<ModelOption[]> {
    return this.transport.invoke(ProviderChannels.LIST_CATALOG, { agentType, instanceId })
  }

  /** Switch the model on a live thread. No-op server-side if the thread is
   *  unknown or the adapter has no setModel. */
  setModel(threadId: string, model: string): Promise<void> {
    return this.transport.invoke(ProviderChannels.SET_MODEL, threadId, model)
  }

  /** `response` answers a pull request write card: the resolve choice, or a review's verdict. */
  respondToRequest(
    threadId: string,
    requestId: string,
    decision: ApprovalDecision,
    response?: HostWriteResponse,
  ): Promise<void> {
    return this.transport.invoke(
      ProviderChannels.RESPOND_TO_REQUEST,
      threadId,
      requestId,
      decision,
      ...(response ? [response] : []),
    )
  }

  answerQuestion(threadId: string, requestId: string, answers: string[][]): Promise<void> {
    return this.transport.invoke(ProviderChannels.ANSWER_QUESTION, threadId, requestId, answers)
  }

  // ── provider instances (OAuth profiles / named credential sets) ──
  /**
   * Every instance across all agent types, oldest-first within a type. Callers
   * filter by agentType themselves (mirrors the desktop picker). The wire shape
   * carries env KEY NAMES only - the handler strips values server-side, so no
   * credential ever reaches the phone. Never rejects: the handler logs and
   * returns [] on failure.
   */
  listInstances(): Promise<ProviderInstance[]> {
    return this.transport.invoke(ProviderInstanceChannels.LIST)
  }

  /**
   * The account's usage limits, read on the backend (cached there for 45 s;
   * `force` reads again). Never rejects on a failed read: see `status`.
   */
  instanceUsage(instanceId: string, opts?: { force?: boolean }): Promise<ProviderUsage> {
    return opts?.force
      ? this.transport.invoke(ProviderInstanceChannels.USAGE, instanceId, { force: true })
      : this.transport.invoke(ProviderInstanceChannels.USAGE, instanceId)
  }

  // ── git (the Details sheet, `details_sheet_v1`) ──
  currentBranch(cwd: string): Promise<BranchRead> {
    return this.transport.invoke(GitChannels.CURRENT_BRANCH, cwd)
  }

  diffStat(cwd: string): Promise<DiffRead> {
    return this.transport.invoke(GitChannels.DIFF_STAT, cwd)
  }

  /**
   * DB-only profile repoint for a conversation with no live backend session
   * yet - the same `context-unavailable` case the desktop's ChatPanel
   * handles by calling this instead of `switchInstance` (which requires a
   * live session to rotate). Never starts or stops anything.
   */
  setConversationProviderInstanceId(conversationId: string, instanceId: string): Promise<{ ok: boolean }> {
    return this.transport.invoke(AppChannels.SET_CONVERSATION_PROVIDER_INSTANCE_ID, conversationId, instanceId)
  }

  // ── project anchor links (`project_anchor_v1`) ──
  listProjectLinks(): Promise<ProjectLinkRecord[]> {
    return this.transport.invoke(ProjectLinkChannels.LIST_LINKS)
  }

  linkProjectFolders(input: {
    folders: Array<{ machineId: string; projectPath: string }>
    anchorId?: string
  }): Promise<{ ok: true; anchorId: string; links: ProjectLinkRecord[] }> {
    return this.transport.invoke(ProjectLinkChannels.LINK_FOLDER, input)
  }

  unlinkProjectFolder(machineId: string, projectPath: string): Promise<{ ok: true; links: ProjectLinkRecord[] }> {
    return this.transport.invoke(ProjectLinkChannels.UNLINK_FOLDER, machineId, projectPath)
  }

  setProjectGroupingOverride(
    machineId: string,
    projectPath: string,
    override: 'separate' | null,
  ): Promise<{ ok: true; links: ProjectLinkRecord[] }> {
    return this.transport.invoke(ProjectLinkChannels.SET_GROUPING_OVERRIDE, machineId, projectPath, override)
  }

  dismissProjectLinkSuggestion(
    folders: Array<{ machineId: string; projectPath: string }>,
    folderName: string,
  ): Promise<{ ok: true; links: ProjectLinkRecord[] }> {
    return this.transport.invoke(ProjectLinkChannels.DISMISS_LINK_SUGGESTION, folders, folderName)
  }

  onEvent(handler: (event: RuntimeEvent) => void): () => void {
    return this.transport.on(ProviderChannels.EVENT, handler as (...args: unknown[]) => void)
  }

  close(): void {
    // Transport itself has no close(); both concrete transports do.
    ;(this.transport as { close?: () => void }).close?.()
  }
}
