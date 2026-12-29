import { contextBridge, ipcRenderer, webUtils } from 'electron'
import { IpcTransport, type Transport } from './transport'
import { WsTransport } from '@shared/ws-transport'
import { HybridTransport } from './hybrid-transport'
import { TransportRouter, shouldReplaceTransport } from './transport-router'
import type { OpenLocalFileRequest, OpenLocalFileResult } from '@shared/local-file-link'
import type { HistoryLoadOptions } from '@shared/phone-history-window'
import type { ConversationSettledEvent } from '@shared/chat-settle'
import type { ConversationTitledEvent } from '@shared/chat-titles'
import type {
  ConversationSnoozedEvent,
  SnoozePresetSpec,
  SnoozePresetsChangedEvent,
  SnoozePresetsResult,
  SnoozeRequest,
  SnoozeResult,
} from '@shared/chat-snooze'
import { RoutingTable } from './routing-table'
import { legacyRemoteProfile, type InvokeOn } from './remote-profile'
import type { RemotePhoneConfig, RemotePhonePairing, RemotePhoneStatus } from '@shared/remote-phone'
import {
  TerminalChannels,
  AppChannels,
  ProviderChannels,
  FilesChannels,
  GitChannels,
  IdeChannels,
  PreviewChannels,
  LocalFileChannels,
  HtmlLiveChannels,
  VisualPreviewChannels,
  DeviceChannels,
  MachineChannels,
  PeerLinkChannels,
  PeerPairingChannels,
  ProviderInstanceChannels,
  BookmarkChannels,
  PushChannels,
  AnalyticsChannels,
  SettingsFileChannels,
  PullRequestChannels,
  PullRequestWriteChannels,
  SourceControlChannels,
  AgentSecretChannels,
  BridgeChannels,
  StorageChannels,
  DatabaseStorageChannels,
  ProjectLinkChannels,
  WebAccessChannels,
} from '@shared/ipc-channels'
import type {
  PendingBrowserApproval,
  TailscaleHttpsStatus,
  WebAccessStatus,
  WebEnrollStartResult,
} from '@shared/web-auth'
import type { MachineDescriptor, ProjectLinkRecord } from '@shared/project-anchor'
import type { AgentSecretAnswer, AgentSecretView } from '@shared/agent-secret-request'
import type { ClearableStorageId, RemovableStorageId, StorageActionResult, StorageUsage } from '@shared/storage-usage'
import { DESKTOP_VIEWER_REF } from '@shared/push-policy'
import type { PeerMessageInput } from '@shared/peer-messaging'
import type { PeerLinkView } from '@shared/peer-links'
import type { PreviewEvent, PreviewOpenRequest, PreviewOpenResult } from '@shared/html-preview'
import type { HtmlLiveState, HtmlLiveTheme } from '@shared/html-live'
import type { VisualPreviewRequest, VisualPreviewResult } from '@shared/visual-preview'
import type { ReasoningEffort } from '@shared/models'
import type { Machine, MachineInput, SshHost, MachineSnapshot } from '@shared/machines'
import type { MachineCpuHighEvent } from '@shared/machine-cpu-alert'
import type {
  JoinLaptopInput,
  JoinLaptopResult,
  LaptopPairingCard,
  MachineRoute,
  OneWayPair,
  PairingReadiness,
  PairRequestState,
  DiscoveredLaptop,
} from '@shared/machine-routes'
import type {
  BitbucketCredentialInput,
  PrChangedFile,
  PrCheck,
  PrConversation,
  PrDetail,
  PrHost,
  PrListData,
  PrRef,
  PrResult,
  PrReviewerCandidate,
  RepoRef,
  SourceControlStatus,
  SourceControlTestResult,
} from '@shared/pull-requests'
import type { PrHistoryScanResult, PrLink, PrLinkChat, PrLinkResult } from '@shared/pull-request-links'
import type {
  CommentInput,
  InlineCommentInput,
  MergeInput,
  PrWriteDone,
  ReplyInput,
  RerunInput,
  ResolveInput,
  ReviewerInput,
  SubmitReviewInput,
} from '@shared/pull-request-writes'
import type {
  TerminalCreateOptions,
  TerminalResizePayload,
  CreateConversationParams,
  SaveMessageParams,
  MobilePairingStatus,
  FileDiffAttachment,
} from '@shared/types'
import type {
  RuntimeEvent,
  RuntimeMode,
  ApprovalDecision,
  ProviderInstanceSwitchRequest,
  ProviderInstanceSwitchResult,
  ProviderKind,
  UserTurnSubmissionResult,
  UserTurnSubmissionV1,
} from '@shared/provider-events'
import type { DeviceScope, DeviceSessionView, PairingCode } from '@shared/device-auth'
import type { HostWriteResponse } from '@shared/agent-host-writes'
import type { PartialClientConfig } from '@shared/google-oauth'
import type { LiveSessionSummary } from '@shared/live-sessions'
import type { GoogleClientStatus } from '../main/google/client-config'
import type { UpdateStatus } from '@shared/update-status'
import type { DiagnosticsSnapshot } from '@shared/diagnostics-report'
import type {
  DeviceCapture,
  DeviceGrant,
  DeviceMemory,
  DeviceQuality,
  DeviceInput,
  DevicePairing,
  DevicePanelState,
  DeviceStreamMessage,
} from '@shared/device-panel'
import type { TriageAgentChoice, TriagePrepared } from '@shared/triage'
import { createRendererLogger } from '../renderer/logger'
import { createWorktreeCreationApi } from './worktree-creation-api'
import type { ReplyImageAnswer } from '@shared/reply-images'
import type { DatabaseStorageStatus, ReclaimActionResult } from '@shared/storage-reclaim'
import { createWorktreeManagerApi } from './worktree-manager-api'
import type { AgentProvider, SaveImageResult, ToolCall } from '@shared/types'

const log = createRendererLogger('preload:provider')

type AgentSecretResult = { ok: true } | { ok: false; message: string }

/**
 * Options passed to `provider.startSession`. Duplicated from main's
 * `SessionStartOpts` to avoid pulling main-only types into shared.
 */
export interface StartSessionOpts {
  threadId: string
  provider: ProviderKind
  cwd: string
  model?: string
  runtimeMode?: RuntimeMode
  resumeSessionId?: string
  reasoningEffort?: ReasoningEffort
  /** Provider instance id (named credential set). Falls back to default. */
  instanceId?: string
  /** Remote-only: oauth_dir basename attached by startSession below. */
  remoteConfigDir?: string
}

export interface ProviderInstanceUpsertInput {
  id?: string
  agentType: AgentProvider
  displayName: string
  accentColor?: string | null
  authMode?: 'env' | 'oauth_dir'
  /** Plaintext env map. Encrypted in main process before persisting. */
  env?: Record<string, string> | null
  oauthDir?: string | null
  /** Agent-specific settings: a local command's launch config, the start mode. Omit to keep. */
  configJson?: unknown
  enabled?: boolean
}

/** An account not saved yet, for the Test probe. */
export type ProviderInstanceDraft = Pick<
  ProviderInstanceUpsertInput,
  'agentType' | 'env' | 'oauthDir' | 'configJson'
> & {
  authMode: 'env' | 'oauth_dir'
}

/**
 * Expose a typed API to the renderer via contextBridge.
 * The renderer calls window.api.* - never touches ipcRenderer directly; every
 * method goes through `transport`, the swappable renderer↔backend seam.
 */
// SWITCHBOARD_BACKEND_URL (e.g. ws://vm-host:8765) points the app at a remote
// backend; desktop-only channels still resolve to local IPC via HybridTransport.
// Unset → fully local, as before.
const backendUrl = process.env.SWITCHBOARD_BACKEND_URL
// Kept as a WsTransport reference (not just `Transport`) so its onResumeGap
// can be wired below - HybridTransport wraps it and does not re-expose it.
const remoteBaseTransport = backendUrl ? new WsTransport(backendUrl) : null
const baseTransport: Transport = remoteBaseTransport
  ? new HybridTransport(new IpcTransport(), remoteBaseTransport)
  : new IpcTransport()
if (backendUrl) console.info(`[SB:preload] remote backend: ${backendUrl}`)
// Router holds 'local' (above) plus a WsTransport per connected remote; the
// routing table decides which one each call hits (keyed by threadId/terminal id
// the renderer binds at creation). Unbound calls stay local, so a fully-local
// app behaves exactly as before.
const routingTable = new RoutingTable()
const router = new TransportRouter(baseTransport, (channel, args) => routingTable.resolve(channel, args))
const remoteTransports = new Map<string, WsTransport>()
const transport: Transport = router
const invokeOnMachine: InvokeOn = (machineId, channel, ...args) => router.invokeOn(machineId, channel, ...args)

/** Builds the socket to a connected machine. The browser build dials with a
 *  broker ticket and its own key instead of the desktop's session token. */
type RemoteTransportFactory = (machineId: string, url: string) => WsTransport
let remoteTransportFactory: RemoteTransportFactory = (machineId, url) => {
  // ponytail: one synchronous IPC per connect; main answers from memory.
  const token = ipcRenderer.sendSync(MachineChannels.BACKEND_TOKEN, machineId) as string | null
  return new WsTransport(url, undefined, undefined, token ? { session: token } : null)
}
export function setRemoteTransportFactory(factory: RemoteTransportFactory): void {
  remoteTransportFactory = factory
}

/**
 * A WsTransport's resume gap (server restart, an evicted replay cursor) is
 * detected client-side, here in preload - but only the renderer knows which
 * threads are actually open, so it is forwarded through a small in-process
 * pub/sub rather than a wire channel. `machineId` is null for the base/hybrid
 * backend (no per-machine identity), so the renderer recovers every open
 * thread rather than trying to filter by one.
 */
const resumeGapListeners = new Set<(machineId: string | null) => void>()
function notifyResumeGap(machineId: string | null): void {
  for (const fn of resumeGapListeners) fn(machineId)
}
if (remoteBaseTransport) remoteBaseTransport.onResumeGap = () => notifyResumeGap(null)

const api = {
  worktreeCreation: createWorktreeCreationApi(transport),
  worktreeManager: createWorktreeManagerApi(transport),

  // ─── Terminal ────────────────────────────────────────────────────
  terminal: {
    create: (opts: TerminalCreateOptions) => transport.invoke(TerminalChannels.CREATE, opts),

    write: (id: string, data: string) => transport.send(TerminalChannels.DATA, { id, data }),

    resize: (payload: TerminalResizePayload) => transport.send(TerminalChannels.RESIZE, payload),

    kill: (id: string) => transport.send(TerminalChannels.KILL, id),

    onOutput: (callback: (id: string, data: string) => void) =>
      transport.on<[string, string]>(TerminalChannels.OUTPUT, (id, data) => callback(id, data)),

    onExit: (callback: (id: string, exitCode: number) => void) =>
      transport.on<[string, number]>(TerminalChannels.EXIT, (id, exitCode) => callback(id, exitCode)),
  },

  // ─── App ──────────────────────────────────────────────────────
  app: {
    openFolder: () => transport.invoke(AppChannels.OPEN_FOLDER),
    scanSessions: (projectPath: string) => transport.invoke(AppChannels.SCAN_SESSIONS, projectPath),
    importSession: (projectPath: string, sessionId: string, source: 'claude-code' | 'codex' | 'cursor') =>
      transport.invoke(AppChannels.IMPORT_SESSION, projectPath, sessionId, source),
    // Local projects bind their paths as 'local', so a remote with the same
    // absolute path does not take this machine's files and git calls.
    getProjects: (opts?: { includeHidden?: boolean }) =>
      (opts ? transport.invoke(AppChannels.GET_PROJECTS, opts) : transport.invoke(AppChannels.GET_PROJECTS)).then(
        (projects) => {
          if (Array.isArray(projects))
            for (const p of projects as Array<{ path?: unknown }>)
              if (typeof p?.path === 'string') routingTable.bindPath(p.path, 'local')
          return projects
        },
      ),
    removeProject: (projectPath: string): Promise<{ ok: true }> =>
      transport.invoke(AppChannels.REMOVE_PROJECT, projectPath),
    getMachineDescriptor: (): Promise<MachineDescriptor | null> => transport.invoke(AppChannels.GET_MACHINE_DESCRIPTOR),
    renameProject: (projectPath: string, name: string): Promise<{ ok: true }> =>
      transport.invoke(AppChannels.RENAME_PROJECT, projectPath, name),
    /** External IPv4 addresses of this machine (mobile pairing host picker). */
    lanAddresses: (): Promise<Array<{ iface: string; address: string }>> => transport.invoke(AppChannels.LAN_ADDRESSES),
    /** Persist + broadcast that this thread was read, clearing it on the phone too. */
    markRead: (threadId: string, at?: number): Promise<{ ok: boolean; at: number }> =>
      transport.invoke(AppChannels.MARK_READ, threadId, at),
    /** (Re)start the pairing endpoint from saved settings; resolves to its status. */
    mobilePairingApply: (): Promise<MobilePairingStatus> => transport.invoke(AppChannels.MOBILE_PAIRING_APPLY),
    /** One-time code for the QR. Short-lived and consumed on first use. */
    mobilePairingCode: (): Promise<PairingCode> => transport.invoke(AppChannels.MOBILE_PAIRING_CODE),
    /** Paired devices. Never includes the credential itself. */
    mobileDevices: (): Promise<DeviceSessionView[]> => transport.invoke(AppChannels.MOBILE_DEVICES),
    /** Cut off one device, leaving every other pairing intact. */
    mobileRevokeDevice: (id: string): Promise<boolean> => transport.invoke(AppChannels.MOBILE_DEVICE_REVOKE, id),
    /** Name a device on this computer; null or blank restores the reported name. */
    mobileRenameDevice: (id: string, name: string | null): Promise<boolean> =>
      transport.invoke(AppChannels.MOBILE_DEVICE_RENAME, id, name),
    /** Grant or remove a device's pull request writes (the pr-write scope). */
    mobileSetPrWrite: (id: string, allowed: boolean): Promise<boolean> =>
      transport.invoke(AppChannels.MOBILE_DEVICE_PR_WRITE, id, allowed),
    /** Granted scopes on a backend (`'local'` or a remote machine id). */
    deviceScopes: (machineId?: string): Promise<DeviceScope[]> =>
      router.invokeOn(machineId ?? 'local', AppChannels.DEVICE_SCOPES),
    /** Whether an OAuth client is configured for minting, and from where. */
    googleClientStatus: (): Promise<GoogleClientStatus> => transport.invoke(AppChannels.GOOGLE_CLIENT_STATUS),
    googleSetClient: (config: PartialClientConfig): Promise<GoogleClientStatus> =>
      transport.invoke(AppChannels.GOOGLE_CLIENT_SET, config),
    /**
     * Opens a browser for Google consent and resolves with the phone's QR
     * payload. Slow by nature - it waits for a human.
     */
    googleMint: (): Promise<{ blob: string }> => transport.invoke(AppChannels.GOOGLE_MINT),
    createConversation: (params: CreateConversationParams) => transport.invoke(AppChannels.CREATE_CONVERSATION, params),
    setConversationWorktree: (
      conversationId: string,
      worktreePath: string | null,
      worktreeBranch: string | null,
    ): Promise<{ ok: true }> =>
      transport.invoke(AppChannels.SET_CONVERSATION_WORKTREE, conversationId, worktreePath, worktreeBranch),
    loadSession: (filePath: string, conversationId?: string, source?: 'claude-code' | 'codex') =>
      transport.invoke(AppChannels.LOAD_SESSION, filePath, conversationId, source),
    loadSessionById: (conversationId: string, opts?: HistoryLoadOptions) =>
      transport.invoke(AppChannels.LOAD_SESSION_BY_ID, conversationId, opts),
    loadHistoryImage: (conversationId: string, messageId: string, index: number) =>
      transport.invoke(AppChannels.LOAD_HISTORY_IMAGE, conversationId, messageId, index) as Promise<{
        url: string | null
      }>,
    loadReplyImage: (conversationId: string, path: string, held?: string) =>
      transport.invoke(AppChannels.LOAD_REPLY_IMAGE, conversationId, path, held) as Promise<ReplyImageAnswer>,
    loadToolCall: (conversationId: string, messageId: string, toolCallId: string) =>
      transport.invoke(AppChannels.LOAD_TOOL_CALL, conversationId, messageId, toolCallId) as Promise<{
        toolCall: ToolCall | null
      }>,
    attachToThread: (fragmentId: string, rootThreadId: string) =>
      transport.invoke(AppChannels.ATTACH_TO_THREAD, fragmentId, rootThreadId),
    relaunch: () => transport.invoke(AppChannels.RELAUNCH),
    /** The path on disk of a dropped or picked file, or '' for one that has none (pasted bytes). */
    pathForFile: (file: File): string => webUtils.getPathForFile(file),
    /** Copy a composer attachment, by path or bytes, into the attachments folder on this Mac. */
    saveAttachment: (input: {
      name: string
      sourcePath?: string
      bytes?: Uint8Array
    }): Promise<{ path: string; size: number; pages?: number }> => transport.invoke(AppChannels.SAVE_ATTACHMENT, input),
    /** Upload a composer attachment (base64, capped at MAX_UPLOAD_ATTACHMENT_BYTES) to a specific machine. */
    uploadAttachment: (
      machineId: string,
      input: { name: string; data: string },
    ): Promise<{ path: string; size: number; pages?: number }> =>
      router.invokeOn(machineId, AppChannels.UPLOAD_ATTACHMENT, input),
    // An object, not a bare path: a bare string is read as a routing key and could
    // send the call to a remote machine bound to that project path.
    folderEntryCount: (folder: string): Promise<number | null> =>
      transport.invoke(AppChannels.FOLDER_ENTRY_COUNT, { folder }),
    saveMessage: (params: SaveMessageParams) => transport.invoke(AppChannels.SAVE_MESSAGE, params),
    setFileDiffStatus: (
      conversationId: string,
      messageId: string,
      status: FileDiffAttachment['status'],
    ): Promise<{ ok: boolean }> =>
      transport.invoke(AppChannels.SET_FILE_DIFF_STATUS, conversationId, messageId, status),
    renameConversation: (id: string, title: string) => transport.invoke(AppChannels.RENAME_CONVERSATION, id, title),
    getConversationRuntimeMode: (id: string): Promise<{ mode: RuntimeMode | null }> =>
      transport.invoke(AppChannels.GET_CONVERSATION_RUNTIME_MODE, id),
    setConversationRuntimeMode: (id: string, mode: RuntimeMode): Promise<{ ok: boolean }> =>
      transport.invoke(AppChannels.SET_CONVERSATION_RUNTIME_MODE, id, mode),
    setConversationFollowSuggestions: (
      id: string,
      mode: import('@shared/follow-suggestions').FollowSuggestionMode,
    ): Promise<{ ok: boolean }> => transport.invoke(AppChannels.SET_CONVERSATION_FOLLOW_SUGGESTIONS, id, mode),
    getConversationFollowSuggestions: (
      id: string,
    ): Promise<{
      mode: import('@shared/follow-suggestions').FollowSuggestionMode
      noticeDismissed: boolean
      workedWorktrees: number
    }> => transport.invoke(AppChannels.GET_CONVERSATION_FOLLOW_SUGGESTIONS, id),
    dismissConversationFollowNotice: (id: string): Promise<{ ok: boolean }> =>
      transport.invoke(AppChannels.DISMISS_CONVERSATION_FOLLOW_NOTICE, id),
    getConversationProviderInstanceId: (id: string): Promise<{ instanceId: string | null }> =>
      transport.invoke(AppChannels.GET_CONVERSATION_PROVIDER_INSTANCE_ID, id),
    setConversationProviderInstanceId: (id: string, instanceId: string): Promise<{ ok: boolean }> =>
      transport.invoke(AppChannels.SET_CONVERSATION_PROVIDER_INSTANCE_ID, id, instanceId),
    getConversationModel: (id: string): Promise<{ model: string | null }> =>
      transport.invoke(AppChannels.GET_CONVERSATION_MODEL, id),
    setConversationModel: (id: string, model: string): Promise<{ ok: boolean }> =>
      transport.invoke(AppChannels.SET_CONVERSATION_MODEL, id, model),
    setConversationReasoningEffort: (id: string, effort: ReasoningEffort): Promise<{ ok: boolean }> =>
      transport.invoke(AppChannels.SET_CONVERSATION_REASONING_EFFORT, id, effort),
    setConversationProviderSelection: (
      id: string,
      agentType: AgentProvider,
      instanceId: string,
      // With it, the backend commits the switch marker and pending handoff in
      // the same transaction; `pendingHandoffFrom` in the answer confirms it.
      agentSwitch?: { hasHistory: boolean; markerId: string },
      // `model` / `reasoningEffort` are what the chat last used on this
      // provider; absent from a backend older than per-provider memory.
    ): Promise<{
      ok: boolean
      model?: string | null
      reasoningEffort?: ReasoningEffort | null
      pendingHandoffFrom?: string | null
      marker?: { id: string; content: string; timestamp: number }
    }> =>
      transport.invoke(
        AppChannels.SET_CONVERSATION_PROVIDER_SELECTION,
        id,
        agentType,
        instanceId,
        ...(agentSwitch ? [agentSwitch] : []),
      ),
    // `backendBuilds`: the backend adds the handoff to the next turn itself.
    getConversationPendingHandoff: (id: string): Promise<{ from: string | null; backendBuilds?: boolean }> =>
      transport.invoke(AppChannels.GET_CONVERSATION_PENDING_HANDOFF, id),
    setConversationPendingHandoff: (id: string, from: string | null): Promise<{ ok: boolean }> =>
      transport.invoke(AppChannels.SET_CONVERSATION_PENDING_HANDOFF, id, from),
    getConversations: (projectPath: string) => transport.invoke(AppChannels.GET_CONVERSATIONS, projectPath),
    setVibrancy: (theme: 'dark' | 'light' | 'translucent') => transport.invoke(AppChannels.SET_VIBRANCY, theme),
    saveSessionLayout: (sessionId: string, layoutJson: string, launchConfigName?: string | null) =>
      transport.invoke(AppChannels.SAVE_SESSION_LAYOUT, sessionId, layoutJson, launchConfigName ?? null),
    getSessionLayout: (sessionId: string) =>
      transport.invoke(AppChannels.GET_SESSION_LAYOUT, sessionId) as Promise<{
        layoutJson: string
        launchConfigName: string | null
      } | null>,
    searchMessages: (query: string) => transport.invoke(AppChannels.SEARCH_MESSAGES, query),
    archiveConversation: (id: string, projectPath?: string, title?: string) =>
      transport.invoke(AppChannels.ARCHIVE_CONVERSATION, id, projectPath, title),
    unarchiveConversation: (id: string) => transport.invoke(AppChannels.UNARCHIVE_CONVERSATION, id),
    getArchivedConversations: () => transport.invoke(AppChannels.GET_ARCHIVED_CONVERSATIONS),
    settleConversation: (id: string): Promise<{ ok: boolean; settledAt: number }> =>
      transport.invoke(AppChannels.SETTLE_CONVERSATION, id),
    unsettleConversation: (id: string): Promise<{ ok: boolean }> =>
      transport.invoke(AppChannels.UNSETTLE_CONVERSATION, id),
    /** `machineId` is the backend that sent it, so Undo goes back to that machine. */
    onConversationSettled: (callback: (event: ConversationSettledEvent & { machineId: string }) => void) =>
      router.onWithSource<[ConversationSettledEvent]>(AppChannels.CONVERSATION_SETTLED, (machineId, event) =>
        callback({ ...event, machineId }),
      ),
    /** Ask a model to write this chat's title again, from the chat as it stands. */
    regenerateConversationTitle: (id: string): Promise<{ ok: boolean; reason?: string }> =>
      transport.invoke(AppChannels.REGENERATE_CONVERSATION_TITLE, id),
    /** A chat's title changed, or a model started writing one (`shared/chat-titles.ts`).
     *  `machineId` is the backend that sent it, so one machine cannot rename
     *  another machine's chat of the same id. */
    onConversationTitled: (callback: (event: ConversationTitledEvent & { machineId: string }) => void) =>
      router.onWithSource<[ConversationTitledEvent]>(AppChannels.CONVERSATION_TITLED, (machineId, event) =>
        callback({ ...event, machineId }),
      ),
    snoozeConversation: (id: string, request: SnoozeRequest): Promise<SnoozeResult> =>
      transport.invoke(AppChannels.SNOOZE_CONVERSATION, id, request),
    unsnoozeConversation: (id: string, expectRev?: number): Promise<{ ok: boolean; rev?: number }> =>
      transport.invoke(AppChannels.UNSNOOZE_CONVERSATION, id, expectRev),
    markWokeSeen: (id: string): Promise<{ ok: boolean }> => transport.invoke(AppChannels.MARK_WOKE_SEEN, id),
    onConversationSnoozed: (callback: (event: ConversationSnoozedEvent & { machineId: string }) => void) =>
      router.onWithSource<[ConversationSnoozedEvent]>(AppChannels.CONVERSATION_SNOOZED, (machineId, event) =>
        callback({ ...event, machineId }),
      ),
    /** A machine's presets: this desktop's by default, a remote's for its chats' menus. */
    getSnoozePresets: (machineId = 'local'): Promise<SnoozePresetSpec[]> =>
      router.invokeOn(machineId, AppChannels.GET_SNOOZE_PRESETS),
    setSnoozePresets: (specs: SnoozePresetSpec[]): Promise<SnoozePresetsResult> =>
      router.invokeOn('local', AppChannels.SET_SNOOZE_PRESETS, specs),
    /** Every connected machine's broadcast, tagged with the machine that sent it. */
    onSnoozePresetsChanged: (callback: (event: SnoozePresetsChangedEvent & { machineId: string }) => void) =>
      router.onWithSource<[SnoozePresetsChangedEvent]>(AppChannels.SNOOZE_PRESETS_CHANGED, (machineId, event) =>
        callback({ ...event, machineId }),
      ),
    exportMarkdown: (params: { suggestedFilename: string; content: string }) =>
      transport.invoke(AppChannels.EXPORT_MARKDOWN, params),
    /** Save dialog, then writes a PNG data URL. A chat visual's Save image. */
    saveImage: (params: { suggestedFilename: string; dataUrl: string }): Promise<SaveImageResult> =>
      transport.invoke(AppChannels.SAVE_IMAGE, params),
    getLaunchConfig: (projectPath: string) => transport.invoke(AppChannels.GET_LAUNCH_CONFIG, projectPath),
    saveLaunchConfig: (projectPath: string, yamlContent: string) =>
      transport.invoke(AppChannels.SAVE_LAUNCH_CONFIG, projectPath, yamlContent),
    onLaunchConfigChanged: (callback: (projectPath: string) => void) =>
      transport.on<[string]>('app:launch-config-changed', (projectPath) => callback(projectPath)),
    onConversationsChanged: (callback: () => void) =>
      transport.on<[]>(AppChannels.CONVERSATIONS_CHANGED, () => callback()),
    /**
     * Manual "check for updates" trigger. Returns the most recent
     * status the main process saw (or `unsupported` in dev). Live
     * progress flows through `onUpdateStatus` below.
     */
    checkForUpdates: (): Promise<UpdateStatus> => transport.invoke(AppChannels.CHECK_FOR_UPDATES),
    getUpdateStatus: (): Promise<UpdateStatus> => transport.invoke(AppChannels.GET_UPDATE_STATUS),
    /** True for a Developer ID signed and notarized release build. */
    isSignedBuild: (): Promise<boolean> => transport.invoke(AppChannels.IS_SIGNED_BUILD),
    /** The version to announce as "Updated to" once after an upgrade, else null. */
    takeUpdatedNotice: (): Promise<string | null> => transport.invoke(AppChannels.TAKE_UPDATED_NOTICE),
    /** HEIC/HEIF bytes to JPEG bytes with this Mac's own tool (never a remote machine); null on Windows and Linux. */
    convertHeic: (bytes: Uint8Array): Promise<Uint8Array<ArrayBuffer> | null> =>
      transport.invoke(AppChannels.CONVERT_HEIC, bytes),
    /**
     * Subscribe to update lifecycle events from the main-process
     * autoUpdater (checking → available → downloading → downloaded |
     * up-to-date | error). The Settings UI uses this to render a
     * status line that reflects what the updater is doing.
     */
    onUpdateStatus: (callback: (status: UpdateStatus) => void) =>
      transport.on<[UpdateStatus]>(AppChannels.UPDATE_STATUS, (status) => callback(status)),
    /**
     * Quit the app and relaunch into the downloaded update. Only valid
     * after `onUpdateStatus` reports `{ kind: 'downloaded' }`.
     */
    quitAndInstall: () => {
      transport.send('app:quit-and-install')
    },
    /** Settings > About > Diagnostics: host snapshot (no env, no home paths but the logs dir). */
    /** This Mac's snapshot, or a connected remote's (its headless server answers). */
    getDiagnostics: (machineId = 'local'): Promise<DiagnosticsSnapshot> =>
      router.invokeOn(machineId, AppChannels.GET_DIAGNOSTICS),
    openLogsFolder: (machineId = 'local'): Promise<{ ok: boolean; error?: string }> =>
      router.invokeOn(machineId, AppChannels.OPEN_LOGS_FOLDER),
    /** Triage an issue: writes the session folder and returns the prompt (Labs flag `triage_issue`). */
    /** `agent`: the user's pick, remembered by the backend; absent, the backend answers the last one. */
    prepareTriage: (agent?: TriageAgentChoice): Promise<TriagePrepared> =>
      transport.invoke(AppChannels.PREPARE_TRIAGE, { client: 'desktop', ...(agent ? { agent } : {}) }),

    // ─── Workspaces (sidebar grouping above projects) ──────────
    workspaces: {
      list: (): Promise<import('@shared/types').Workspace[]> => transport.invoke(AppChannels.WORKSPACE_LIST),
      create: (input: { name: string; color?: string | null }): Promise<import('@shared/types').Workspace> =>
        transport.invoke(AppChannels.WORKSPACE_CREATE, input),
      rename: (id: string, name: string) => transport.invoke(AppChannels.WORKSPACE_RENAME, id, name),
      recolor: (id: string, color: string | null) => transport.invoke(AppChannels.WORKSPACE_RECOLOR, id, color),
      delete: (id: string) => transport.invoke(AppChannels.WORKSPACE_DELETE, id),
      reorder: (ids: string[]) => transport.invoke(AppChannels.WORKSPACE_REORDER, ids),
    },
    organizeProjects: (items: import('@shared/types').ProjectOrganizationItem[]) =>
      transport.invoke(AppChannels.PROJECT_ORGANIZE, items),

    forkConversation: (
      request: import('@shared/conversation-fork').ForkConversationRequest,
    ): Promise<import('@shared/conversation-fork').ForkConversationOutcome> =>
      transport.invoke(AppChannels.FORK_CONVERSATION, request),
    getConversationFork: (input: {
      requestId: string
      machineId?: string
      sourceConversationId?: string
    }): Promise<import('@shared/conversation-fork').ForkConversationOutcome | null> =>
      transport.invoke(AppChannels.GET_CONVERSATION_FORK, input),
  },

  // ─── Files (chip resolver + @-mentions + diff-card writes) ─────
  files: {
    /** Lean listing (name/isDir) - remote add-project autocomplete + transport probes. */
    listDir: (
      repoRoot: string,
      subPath?: string,
    ): Promise<{ ok: boolean; error?: string; entries: Array<{ name: string; isDir: boolean }> }> =>
      transport.invoke(FilesChannels.LIST_DIR, repoRoot, subPath ?? ''),
    resolve: (
      repoRoot: string,
      subPath: string,
    ): Promise<{ ok: boolean; exists: boolean; absPath?: string; size?: number }> =>
      transport.invoke(FilesChannels.RESOLVE, repoRoot, subPath),
    listAll: (repoRoot: string): Promise<{ ok: boolean; error?: string; files: string[] }> =>
      transport.invoke(FilesChannels.LIST_ALL, repoRoot),
    writeFile: (
      repoRoot: string,
      subPath: string,
      content: string,
      expectedMtimeMs?: number,
      /** Refuse unless the file holds this now (null = absent). */
      expected?: { content: string | null },
    ): Promise<{ ok: true; mtimeMs: number } | { ok: false; error: string; conflict?: boolean }> =>
      transport.invoke(FilesChannels.WRITE_FILE, repoRoot, subPath, content, expectedMtimeMs, expected),
    deleteFile: (
      repoRoot: string,
      subPath: string,
      /** Refuse unless the file holds this now. */
      expected?: { content: string },
    ): Promise<{ ok: true } | { ok: false; error: string }> =>
      transport.invoke(FilesChannels.DELETE_FILE, repoRoot, subPath, expected),
  },

  // ─── Git (per-thread branch picker) ───────────────────────────
  git: {
    listRefs: (
      cwd: string,
    ): Promise<
      | {
          ok: true
          refs: Array<{
            name: string
            sha: string
            current: boolean
            isRemote: boolean
            worktreePath: string | null
          }>
        }
      | { ok: false; error: string }
    > => transport.invoke(GitChannels.LIST_REFS, cwd),
    switchRef: (cwd: string, refName: string): Promise<{ ok: true } | { ok: false; error: string }> =>
      transport.invoke(GitChannels.SWITCH_REF, cwd, refName),
    currentBranch: (cwd: string): Promise<{ ok: true; branch: string | null } | { ok: false; error: string }> =>
      transport.invoke(GitChannels.CURRENT_BRANCH, cwd),
    diffStat: (cwd: string): Promise<{ ok: true; added: number; removed: number } | { ok: false; error: string }> =>
      transport.invoke(GitChannels.DIFF_STAT, cwd),
    watchHead: (cwd: string): Promise<{ ok: boolean }> => transport.invoke(GitChannels.WATCH_HEAD, cwd),
    unwatchHead: (cwd: string): Promise<{ ok: boolean }> => transport.invoke(GitChannels.UNWATCH_HEAD, cwd),
    onHeadChanged: (callback: (cwd: string) => void) =>
      transport.on<[string]>(GitChannels.HEAD_CHANGED, (cwd) => callback(cwd)),
  },

  // ─── Machines (local + remote SSH hosts) ─────────────────────
  machines: {
    list: (): Promise<Machine[]> => transport.invoke(MachineChannels.LIST),
    create: (input: MachineInput): Promise<Machine> => transport.invoke(MachineChannels.CREATE, input),
    update: (id: string, patch: Partial<MachineInput>): Promise<Machine | null> =>
      transport.invoke(MachineChannels.UPDATE, id, patch),
    delete: (id: string): Promise<{ ok: true }> => transport.invoke(MachineChannels.DELETE, id),
    reorder: (ids: string[]): Promise<{ ok: true }> => transport.invoke(MachineChannels.REORDER, ids),
    listSshHosts: (): Promise<SshHost[]> => transport.invoke(MachineChannels.LIST_SSH_HOSTS),
    getSnapshots: (): Promise<Record<string, MachineSnapshot>> => transport.invoke(MachineChannels.GET_SNAPSHOTS),
    saveSnapshot: (id: string, snapshot: MachineSnapshot): Promise<{ ok: true }> =>
      transport.invoke(MachineChannels.SAVE_SNAPSHOT, id, snapshot),
    connect: (id: string): Promise<{ ok: boolean; error?: string }> => transport.invoke(MachineChannels.CONNECT, id),
    disconnect: (id: string): Promise<{ ok: true }> => transport.invoke(MachineChannels.DISCONNECT, id),
    getStatuses: (): Promise<Record<string, { status: string; url: string | null; idePort?: number | null }>> =>
      transport.invoke(MachineChannels.GET_STATUSES),
    hubRemoteEnabled: (): Promise<boolean> => transport.invoke(MachineChannels.HUB_REMOTE_ENABLED),
    listRoutes: (id: string): Promise<MachineRoute[]> => transport.invoke(MachineChannels.LIST_ROUTES, id),
    /** Laptop pairing on this computer (`labs.multi_device_routes`). */
    laptops: {
      createCard: (input: { scopes: string[]; mutual: boolean }): Promise<LaptopPairingCard> =>
        transport.invoke(PeerPairingChannels.CREATE_CARD, input),
      inspect: (address: string): Promise<{ url: string; fingerprint: string; fingerprintCheck: string }> =>
        transport.invoke(PeerPairingChannels.INSPECT, address),
      join: (input: JoinLaptopInput): Promise<JoinLaptopResult> => transport.invoke(PeerPairingChannels.JOIN, input),
      remove: (id: string): Promise<{ ok: true }> => transport.invoke(PeerPairingChannels.REMOVE, id),
      readiness: (): Promise<PairingReadiness> => transport.invoke(PeerPairingChannels.READINESS),
      enableConnections: (): Promise<PairingReadiness> => transport.invoke(PeerPairingChannels.ENABLE_CONNECTIONS),
      /** Laptops that reach this one while this one cannot reach them. */
      oneWay: (): Promise<OneWayPair[]> => transport.invoke(PeerPairingChannels.ONE_WAY),
      onOneWayChanged: (callback: () => void): (() => void) =>
        router.onWithSource(PeerPairingChannels.ONE_WAY_CHANGED, (machineId) => {
          if (machineId === 'local') callback()
        }),
      requestFinish: (installId: string): Promise<{ ok: true; connected?: boolean }> =>
        transport.invoke(PeerPairingChannels.REQUEST_FINISH, installId),
      finish: (machineId: string, scopes?: string[]): Promise<{ ok: true }> =>
        transport.invoke(PeerPairingChannels.FINISH, machineId, scopes),
      discover: (): Promise<DiscoveredLaptop[]> => transport.invoke(PeerPairingChannels.DISCOVER),
      /** Asked of a paired laptop: does it want this one to finish pairing both ways? */
      pairRequestOf: (machineId: string): Promise<PairRequestState> =>
        router.invokeOn(machineId, PeerLinkChannels.PAIR_REQUEST),
      /** Write a paired laptop's finish request to this computer's log. */
      noteRequest: (machineId: string, event: 'received' | 'declined'): Promise<{ ok: true }> =>
        transport.invoke(PeerPairingChannels.NOTE_REQUEST, machineId, event),
      /** Cancel on a paired laptop's finish request: it stops asking. */
      declinePairRequestOf: (machineId: string): Promise<{ ok: true }> =>
        router.invokeOn(machineId, PeerLinkChannels.PAIR_DECLINE),
      /** A paired laptop asked some laptop to finish pairing; ask it with `pairRequestOf`. */
      onPairRequested: (callback: (machineId: string) => void): (() => void) =>
        router.onWithSource(PeerLinkChannels.PAIR_REQUESTED, (machineId) => {
          if (machineId !== 'local') callback(machineId)
        }),
    },
    /** Phones on a remote machine: its own listener, codes and devices, asked of that machine's backend. */
    phones: {
      status: (machineId: string): Promise<RemotePhoneStatus> =>
        router.invokeOn(machineId, AppChannels.REMOTE_PHONE_STATUS),
      configure: (machineId: string, config: RemotePhoneConfig): Promise<RemotePhoneStatus> =>
        router.invokeOn(machineId, AppChannels.REMOTE_PHONE_CONFIGURE, config),
      pair: (machineId: string, label: string, address?: string): Promise<RemotePhonePairing> =>
        router.invokeOn(machineId, AppChannels.REMOTE_PHONE_PAIR, label, address),
      devices: (machineId: string): Promise<DeviceSessionView[]> =>
        router.invokeOn(machineId, AppChannels.MOBILE_DEVICES),
      revoke: (machineId: string, id: string): Promise<boolean> =>
        router.invokeOn(machineId, AppChannels.MOBILE_DEVICE_REVOKE, id),
    },
    onStatus: (
      callback: (
        machineId: string,
        status: string,
        url: string | null,
        reason?: string,
        willRetry?: boolean,
        idePort?: number | null,
      ) => void,
    ): (() => void) =>
      transport.on<[string, string, string | null, string | undefined, boolean | undefined, number | null | undefined]>(
        MachineChannels.STATUS,
        (machineId, status, url, reason, willRetry, idePort) =>
          callback(machineId, status, url ?? null, reason, willRetry, idePort),
      ),
    /** A machine's CPU stayed high: from this desktop ('local') or any connected machine. */
    onCpuHigh: (callback: (machineId: string, event: MachineCpuHighEvent) => void): (() => void) =>
      router.onWithSource<[MachineCpuHighEvent]>(MachineChannels.CPU_HIGH, callback),
  },

  // ─── Project anchor links ───────────────────────────────────────
  projectLinks: {
    list: (): Promise<ProjectLinkRecord[]> => transport.invoke(ProjectLinkChannels.LIST_LINKS),
    linkFolder: (input: {
      folders: Array<{ machineId: string; projectPath: string }>
      anchorId?: string
      writeAnchorFile?: boolean
    }): Promise<{ ok: true; anchorId: string; links: ProjectLinkRecord[] }> =>
      transport.invoke(ProjectLinkChannels.LINK_FOLDER, input),
    unlinkFolder: (machineId: string, projectPath: string): Promise<{ ok: true; links: ProjectLinkRecord[] }> =>
      transport.invoke(ProjectLinkChannels.UNLINK_FOLDER, machineId, projectPath),
    setGroupingOverride: (
      machineId: string,
      projectPath: string,
      override: 'separate' | null,
    ): Promise<{ ok: true; links: ProjectLinkRecord[] }> =>
      transport.invoke(ProjectLinkChannels.SET_GROUPING_OVERRIDE, machineId, projectPath, override),
    dismissLinkSuggestion: (
      folders: Array<{ machineId: string; projectPath: string }>,
      folderName: string,
    ): Promise<{ ok: true; links: ProjectLinkRecord[] }> =>
      transport.invoke(ProjectLinkChannels.DISMISS_LINK_SUGGESTION, folders, folderName),
    writeAnchorFile: (projectPath: string, anchorId?: string): Promise<{ ok: true; anchorId: string }> =>
      transport.invoke(ProjectLinkChannels.WRITE_ANCHOR_FILE, projectPath, anchorId),
  },

  // ─── Transport routing (per-session local/remote backend dispatch) ──
  // Renderer-local: these mutate the preload router/table directly, no IPC.
  routing: {
    /** Bind a threadId/terminal id to a machine so its calls route there. */
    bind: (resourceId: string, machineId: string): void => routingTable.bind(resourceId, machineId),
    unbind: (resourceId: string): void => routingTable.unbind(resourceId),
    /** Record that a machine has a project at this path. Several machines can. */
    bindPath: (path: string, machineId: string): void => routingTable.bindPath(path, machineId),
    /** Last ping round trip to a remote's backend in ms, null before the first. */
    rttMs: (machineId: string): number | null => remoteTransports.get(machineId)?.rttMs() ?? null,
    /** Machine descriptor announced by a connected remote backend in its `ready` frame. */
    machineDescriptor: (machineId: string): MachineDescriptor | null =>
      remoteTransports.get(machineId)?.machineDescriptor() ?? null,
    /** The active chat's machine, which wins a path several machines have. */
    setFocus: (machineId: string): void => routingTable.setFocus(machineId),
    /** Invoke a channel on a specific machine's backend, bypassing the resolver. */
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    invokeOn: <T = any>(machineId: string, channel: string, ...args: unknown[]): Promise<T> =>
      router.invokeOn<T>(machineId, channel, ...args),
    /** Whether a machine's backend announced a capability: false when it
     *  did not, undefined before its handshake. The local backend has all. */
    supportsCapability: (machineId: string, capability: string): boolean | undefined =>
      machineId === 'local' ? true : remoteTransports.get(machineId)?.supportsCapability(capability),
    /** Register a connected remote's WS backend. Idempotent: a reconnect keeps
     *  its tunnel port, so a same-URL event on a still-alive transport keeps it
     *  (subscriptions survive the blip). A moved URL or a terminally-closed
     *  transport is torn down and replaced. */
    connectMachine: (machineId: string, tunnelUrl: string): void => {
      // In-band auth, so the token never sits in a URL. A backend without a
      // token ignores the flag.
      const url = `${tunnelUrl}/?auth=frame`
      const existing = remoteTransports.get(machineId)
      if (!shouldReplaceTransport(existing, url)) return
      if (existing) {
        router.unregister(machineId)
        existing.close()
        remoteTransports.delete(machineId)
      }
      const ws = remoteTransportFactory(machineId, url)
      ws.onResumeGap = () => notifyResumeGap(machineId)
      remoteTransports.set(machineId, ws)
      router.register(machineId, ws)
    },
    disconnectMachine: (machineId: string): void => {
      router.unregister(machineId)
      routingTable.forgetMachine(machineId)
      remoteTransports.get(machineId)?.close()
      remoteTransports.delete(machineId)
    },
    /**
     * A remote (or the hybrid base) backend could not replay everything this
     * window missed - `machineId` is null for the base backend. The renderer
     * re-fetches whatever it cannot trust any more, e.g. pending
     * approval/question/plan cards (see `provider.getPendingRequests`).
     */
    onResumeGap: (callback: (machineId: string | null) => void): (() => void) => {
      resumeGapListeners.add(callback)
      return () => resumeGapListeners.delete(callback)
    },
  },

  // ─── Push ─────────────────────────────────────────────────────
  push: {
    /**
     * Tell the backend which thread this desktop has open, so it does not push
     * a phone about a chat the user is already reading here.
     *
     * The channel takes the viewer ref first, which is not a routable id, so the
     * machine is resolved from the threadId by hand - and on the clearing call
     * too, or the entry would be left behind on the backend that holds it.
     */
    reportViewing: (threadId: string, viewing: boolean): Promise<unknown> =>
      router.invokeOn(
        routingTable.resolve(PushChannels.VIEWING, [threadId]),
        PushChannels.VIEWING,
        DESKTOP_VIEWER_REF,
        viewing ? threadId : null,
      ),
  },

  // ─── Reviews (pull requests: reads, and the human writes) ─────
  pullRequests: {
    list: (): Promise<PrResult<PrListData>> => transport.invoke(PullRequestChannels.LIST),
    detail: (ref: PrRef): Promise<PrResult<PrDetail>> => transport.invoke(PullRequestChannels.DETAIL, ref),
    files: (ref: PrRef): Promise<PrResult<PrChangedFile[]>> => transport.invoke(PullRequestChannels.FILES, ref),
    conversations: (ref: PrRef): Promise<PrResult<PrConversation[]>> =>
      transport.invoke(PullRequestChannels.CONVERSATIONS, ref),
    checks: (ref: PrRef): Promise<PrResult<PrCheck[]>> => transport.invoke(PullRequestChannels.CHECKS, ref),
    /** PRs linked to a chat; `threadId` first so a remote chat routes to its machine. */
    links: (threadId: string): Promise<PrLink[]> => transport.invoke(PullRequestChannels.LINKS, threadId),
    linkedChats: (ref: PrRef): Promise<PrLinkChat[]> => transport.invoke(PullRequestChannels.LINKED_CHATS, ref),
    linkableChats: (ref: PrRef): Promise<PrLinkChat[]> => transport.invoke(PullRequestChannels.LINKABLE_CHATS, ref),
    link: (threadId: string, ref: PrRef): Promise<PrLinkResult> =>
      transport.invoke(PullRequestChannels.LINK, threadId, ref),
    unlink: (threadId: string, ref: PrRef): Promise<PrLinkResult> =>
      transport.invoke(PullRequestChannels.UNLINK, threadId, ref),
    scanHistory: (threadId: string): Promise<PrHistoryScanResult> =>
      transport.invoke(PullRequestChannels.HISTORY_SCAN, threadId),
    /** `created`: an agent just opened the PR, so a Reviews list on screen is out of date. */
    onLinksChanged: (callback: (change: { conversationId: string; created?: boolean }) => void) =>
      transport.on(PullRequestChannels.LINKS_CHANGED, (change) =>
        callback(change as { conversationId: string; created?: boolean }),
      ),
    reply: (ref: PrRef, input: ReplyInput): Promise<PrResult<PrWriteDone>> =>
      transport.invoke(PullRequestWriteChannels.REPLY, ref, input),
    resolve: (ref: PrRef, input: ResolveInput): Promise<PrResult<PrWriteDone>> =>
      transport.invoke(PullRequestWriteChannels.RESOLVE, ref, input),
    unresolve: (ref: PrRef, input: ResolveInput): Promise<PrResult<PrWriteDone>> =>
      transport.invoke(PullRequestWriteChannels.UNRESOLVE, ref, input),
    comment: (ref: PrRef, input: CommentInput): Promise<PrResult<PrWriteDone>> =>
      transport.invoke(PullRequestWriteChannels.COMMENT, ref, input),
    inlineComment: (ref: PrRef, input: InlineCommentInput): Promise<PrResult<PrWriteDone>> =>
      transport.invoke(PullRequestWriteChannels.INLINE_COMMENT, ref, input),
    submitReview: (ref: PrRef, input: SubmitReviewInput): Promise<PrResult<PrWriteDone>> =>
      transport.invoke(PullRequestWriteChannels.SUBMIT_REVIEW, ref, input),
    merge: (ref: PrRef, input: MergeInput): Promise<PrResult<PrWriteDone>> =>
      transport.invoke(PullRequestWriteChannels.MERGE, ref, input),
    rerunCheck: (ref: PrRef, input: RerunInput): Promise<PrResult<PrWriteDone>> =>
      transport.invoke(PullRequestWriteChannels.RERUN_CHECK, ref, input),
    reviewerCandidates: (ref: PrRef): Promise<PrResult<PrReviewerCandidate[]>> =>
      transport.invoke(PullRequestChannels.REVIEWER_CANDIDATES, ref),
    addReviewer: (ref: PrRef, input: ReviewerInput): Promise<PrResult<PrWriteDone>> =>
      transport.invoke(PullRequestWriteChannels.ADD_REVIEWER, ref, input),
    removeReviewer: (ref: PrRef, input: ReviewerInput): Promise<PrResult<PrWriteDone>> =>
      transport.invoke(PullRequestWriteChannels.REMOVE_REVIEWER, ref, input),
    decline: (ref: PrRef): Promise<PrResult<PrWriteDone>> => transport.invoke(PullRequestWriteChannels.DECLINE, ref),
    /** Local only: hides the PR from Reviews on this backend until it needs you again. */
    hide: (ref: PrRef): Promise<{ ok: boolean; message?: string }> => transport.invoke(PullRequestChannels.HIDE, ref),
    unhide: (ref: PrRef): Promise<{ ok: boolean; message?: string }> =>
      transport.invoke(PullRequestChannels.UNHIDE, ref),
    /** Local only: Reviews stops reading these repositories on this backend until they are shown again. */
    hideRepos: (repos: RepoRef[]): Promise<{ ok: boolean; message?: string }> =>
      transport.invoke(PullRequestChannels.HIDE_REPOS, repos),
    unhideRepos: (repos: RepoRef[]): Promise<{ ok: boolean; message?: string }> =>
      transport.invoke(PullRequestChannels.UNHIDE_REPOS, repos),
  },

  sourceControl: {
    status: (): Promise<SourceControlStatus> => transport.invoke(SourceControlChannels.STATUS),
    setBitbucket: (input: BitbucketCredentialInput): Promise<{ ok: boolean; message?: string }> =>
      transport.invoke(SourceControlChannels.SET_BITBUCKET, input),
    removeBitbucket: (): Promise<{ ok: boolean }> => transport.invoke(SourceControlChannels.REMOVE_BITBUCKET),
    /** `input` tests an unsaved email + token; without it the saved account is tested. */
    test: (host: PrHost, input?: BitbucketCredentialInput): Promise<SourceControlTestResult> =>
      transport.invoke(SourceControlChannels.TEST, host, input),
  },

  // ─── Storage (Settings > Storage) ──────────────────────────────
  storage: {
    // This Mac's data folder, or a connected remote's.
    usage: (machineId = 'local'): Promise<StorageUsage> => router.invokeOn(machineId, StorageChannels.USAGE),
    clearCache: (id: ClearableStorageId, machineId = 'local'): Promise<StorageActionResult> =>
      router.invokeOn(machineId, StorageChannels.CLEAR_CACHE, id),
    removeFeature: (id: RemovableStorageId, machineId = 'local'): Promise<StorageActionResult> =>
      router.invokeOn(machineId, StorageChannels.REMOVE_FEATURE, id),
    // This desktop's database only.
    database: {
      status: (): Promise<DatabaseStorageStatus> => transport.invoke(DatabaseStorageChannels.STATUS),
      freeable: (): Promise<number | null> => transport.invoke(DatabaseStorageChannels.FREEABLE),
      reclaim: (): Promise<ReclaimActionResult> => transport.invoke(DatabaseStorageChannels.RECLAIM),
      restore: (): Promise<ReclaimActionResult> => transport.invoke(DatabaseStorageChannels.RESTORE),
      deleteBackup: (): Promise<ReclaimActionResult> => transport.invoke(DatabaseStorageChannels.DELETE_BACKUP),
      dismissResult: (): Promise<void> => transport.invoke(DatabaseStorageChannels.DISMISS_RESULT),
    },
  },

  // ─── Anonymous usage counts ────────────────────────────────────
  analytics: {
    /**
     * Report a renderer-side event. Main whitelists the names
     * (`RENDERER_ANALYTICS_EVENTS`: tour outcomes, snooze undo, Run on pick) and
     * drops everything else; resolves false when it did.
     */
    track: (
      event: 'tour_completed' | 'tour_skipped' | 'snooze_undone' | 'run_on_chosen',
      properties: Record<string, string> = {},
    ): Promise<boolean> => transport.invoke(AnalyticsChannels.TRACK, event, properties),
  },

  settings: {
    get: (key: string) => transport.invoke('settings:get', key),
    set: (key: string, value: string) => transport.invoke('settings:set', key, value),
    remove: (key: string) => transport.invoke('settings:remove', key),
    labsState: (): Promise<import('@shared/labs').LabsFlagState[]> => transport.invoke(AppChannels.LABS_STATE),
    /** Each project's overrides, keyed by the path as given. */
    projectOverrides: (
      projectPaths: string[],
    ): Promise<Record<string, import('@shared/project-settings').ProjectOverrides>> =>
      transport.invoke(AppChannels.SETTINGS_PROJECT_OVERRIDES, projectPaths),
    setProjectOverride: (projectPath: string, key: string, value: string): Promise<void> =>
      transport.invoke(AppChannels.SETTINGS_PROJECT_OVERRIDE_SET, projectPath, key, value),
    removeProjectOverride: (projectPath: string, key: string): Promise<void> =>
      transport.invoke(AppChannels.SETTINGS_PROJECT_OVERRIDE_REMOVE, projectPath, key),
  },

  /** `settings.json` beside this desktop's settings DB. Not offered while the window drives a remote backend. */
  settingsFile: {
    available: !backendUrl,
    open: (): Promise<{ path: string }> => transport.invoke(SettingsFileChannels.OPEN),
    openExternal: (): Promise<{ ok: boolean; error?: string }> => transport.invoke(SettingsFileChannels.OPEN_EXTERNAL),
    status: (): Promise<import('@shared/settings-file').SettingsFileStatus> =>
      transport.invoke(SettingsFileChannels.STATUS),
    onStatus: (callback: (status: import('@shared/settings-file').SettingsFileStatus) => void) =>
      transport.on<[import('@shared/settings-file').SettingsFileStatus]>(
        SettingsFileChannels.STATUS_CHANGED,
        (status) => callback(status),
      ),
    /** A save changed these stored settings keys. */
    onApplied: (callback: (keys: string[]) => void) =>
      transport.on<[string[]]>(SettingsFileChannels.APPLIED, (keys) => callback(keys)),
  },

  // ─── Provider instances (named credential sets per agent kind) ───
  providerInstances: {
    list: (): Promise<import('@shared/types').ProviderInstance[]> => transport.invoke(ProviderInstanceChannels.LIST),
    upsert: (input: ProviderInstanceUpsertInput): Promise<import('@shared/types').ProviderInstance> =>
      transport.invoke(ProviderInstanceChannels.UPSERT, input),
    delete: (id: string): Promise<boolean> => transport.invoke(ProviderInstanceChannels.DELETE, id),
    test: (id: string): Promise<{ ok: boolean; message: string }> =>
      transport.invoke(ProviderInstanceChannels.TEST, id),
    testDraft: (draft: ProviderInstanceDraft): Promise<{ ok: boolean; message: string }> =>
      transport.invoke(ProviderInstanceChannels.TEST_DRAFT, draft),
    usage: (id: string, opts?: { force?: boolean }): Promise<import('@shared/provider-usage').ProviderUsage> =>
      transport.invoke(ProviderInstanceChannels.USAGE, id, opts),
    spend: (period: import('@shared/spend').SpendPeriod): Promise<import('@shared/spend').SpendReport> =>
      transport.invoke(ProviderInstanceChannels.SPEND, period),
    month: (month: string): Promise<import('@shared/month-stats').MonthStats> =>
      transport.invoke(ProviderInstanceChannels.MONTH, month),
    /** Spend one banked Codex reset; main owns the idempotency key. */
    consumeReset: (id: string, creditId: string | null): Promise<import('@shared/codex-reset').CodexResetResult> =>
      transport.invoke(ProviderInstanceChannels.CONSUME_RESET, id, creditId),
    createOauthDir: (dir: string): Promise<{ ok: boolean; path?: string; error?: string }> =>
      transport.invoke(ProviderInstanceChannels.CREATE_OAUTH_DIR, dir),
    cliInfo: (kind: import('@shared/types').AgentProvider): Promise<import('@shared/agent-cli').AgentCliInfo> =>
      transport.invoke(ProviderInstanceChannels.CLI_INFO, kind),
  },

  // ─── Provider (new agent bridge) ──────────────────────────────
  // Typed against the shared RuntimeEvent union so the renderer can switch
  // on event.type without casts. Methods mirror the main-process
  // ProviderAdapter interface.
  provider: {
    startSession: async (opts: StartSessionOpts) => {
      // An account the remote lists is resolved there; only a desktop profile
      // it does not know (an older chat) is forwarded as a config-dir name.
      const target = routingTable.resolve(ProviderChannels.START_SESSION, [opts])
      if (target !== 'local' && (opts.provider === 'claude' || opts.provider === 'codex')) {
        try {
          const agentType = opts.provider === 'claude' ? 'claude-code' : 'codex'
          const legacy = await legacyRemoteProfile(invokeOnMachine, target, agentType, opts.instanceId, log.warn)
          if (legacy?.configDir) opts = { ...opts, remoteConfigDir: legacy.configDir }
        } catch (err) {
          log.warn('resolveOauthDir failed; remote falls back to ~/.claude', err)
        }
      }
      return transport.invoke(ProviderChannels.START_SESSION, opts)
    },

    sendTurn: (
      threadId: string,
      message: string,
      runtimeMode?: RuntimeMode,
      images?: Array<{ url: string; mimeType?: string }>,
      origin?: string,
    ) => transport.invoke(ProviderChannels.SEND_TURN, threadId, message, runtimeMode, images, origin),

    submitUserTurn: (turn: UserTurnSubmissionV1): Promise<UserTurnSubmissionResult> =>
      transport.invoke(ProviderChannels.SUBMIT_USER_TURN, turn),
    resolveUserTurn: (
      resolution: import('@shared/provider-events').UserTurnResolutionV1,
    ): Promise<import('@shared/provider-events').UserTurnResolutionResult> =>
      transport.invoke(ProviderChannels.RESOLVE_USER_TURN, resolution),

    interrupt: (threadId: string): Promise<import('@shared/provider-events').InterruptResult | undefined> =>
      transport.invoke(ProviderChannels.INTERRUPT, threadId),
    /**
     * Stop a child chat from its parent's strip. A parent starts its children
     * on its own backend, so the call goes where the parent's calls go (by
     * whichever of its ids this window bound): the child's live id is bound
     * only once this window opened the child.
     */
    interruptHubChild: (
      parentFamilyIds: readonly string[],
      childThreadId: string,
    ): Promise<import('@shared/provider-events').InterruptResult | undefined> =>
      router.invokeOn(routingTable.resolveThread(parentFamilyIds), ProviderChannels.INTERRUPT, childThreadId),

    setRuntimeMode: (threadId: string, mode: RuntimeMode) =>
      transport.invoke(ProviderChannels.SET_RUNTIME_MODE, threadId, mode),

    setModel: (threadId: string, model: string) => transport.invoke(ProviderChannels.SET_MODEL, threadId, model),

    setReasoningEffort: (threadId: string, effort: ReasoningEffort) =>
      transport.invoke(ProviderChannels.SET_REASONING_EFFORT, threadId, effort),

    /** Dynamically fetch `opencode models` output. Returns provider/model IDs. */

    /**
     * Fetch the session adapter's live model list (Claude SDK's
     * `supportedModels()`). Returns `null` when the adapter doesn't support
     * it and `[]` before the session has fully initialized.
     */
    listModels: (
      threadId: string,
    ): Promise<Array<{ id: string; label: string; tier: 'fast' | 'balanced' | 'max' }> | null> =>
      transport.invoke(ProviderChannels.LIST_MODELS, threadId),

    /** An instance's live catalog before any session; `threadId` routes it to that chat's machine. */
    listCatalog: async (req: {
      threadId?: string
      /** The machine whose account this is, for a chat with no session yet. */
      machineId?: string
      agentType: string
      instanceId?: string | null
      /** Skip the cached answer and wait for the agent itself (the picker's Refresh). */
      force?: boolean
      /** Answer from what is already known; never start the agent. */
      cached?: boolean
    }): Promise<Array<{ id: string; label: string; tier: 'fast' | 'balanced' | 'max'; resolvedModel?: string }>> => {
      // The remote probes its own account; a desktop profile it does not know
      // goes as its config-dir name, exactly as startSession does.
      const target = routingTable.resolve(ProviderChannels.LIST_CATALOG, [req])
      if (target !== 'local' && (req.agentType === 'claude-code' || req.agentType === 'codex')) {
        const legacy = await legacyRemoteProfile(invokeOnMachine, target, req.agentType, req.instanceId, log.warn)
        if (legacy?.configDir)
          return transport.invoke(ProviderChannels.LIST_CATALOG, { ...req, remoteConfigDir: legacy.configDir })
      }
      return transport.invoke(ProviderChannels.LIST_CATALOG, req)
    },

    /**
     * Sessions running on the backend now, whoever started them. Lets this
     * window adopt a chat begun on the phone instead of showing it as idle.
     */
    listSessions: (): Promise<LiveSessionSummary[]> => transport.invoke(ProviderChannels.LIST_SESSIONS),

    /**
     * A thread's still-open approval/question/plan cards, from the backend's
     * own bookkeeping rather than a live event a resume gap or a reload may
     * have dropped for good. See `ProviderChannels.GET_PENDING_REQUESTS`.
     */
    getPendingRequests: (threadId: string): Promise<import('@shared/pending-requests').PendingBlockingEvent[]> =>
      transport.invoke(ProviderChannels.GET_PENDING_REQUESTS, threadId),

    /** Messages the backend holds until the running turn ends. See `ProviderChannels.LIST_QUEUED_TURNS`. */
    listQueuedTurns: (threadId: string): Promise<import('@shared/turn-delivery').QueuedTurnSummary[]> =>
      transport.invoke(ProviderChannels.LIST_QUEUED_TURNS, threadId),
    /** Steer a queued message into the running turn now. */
    promoteQueuedTurn: (
      threadId: string,
      messageId: string,
    ): Promise<import('@shared/turn-delivery').QueuedTurnActionResult> =>
      transport.invoke(ProviderChannels.PROMOTE_QUEUED_TURN, threadId, messageId),
    /** Take a queued message back before it runs. */
    cancelQueuedTurn: (
      threadId: string,
      messageId: string,
    ): Promise<import('@shared/turn-delivery').QueuedTurnActionResult> =>
      transport.invoke(ProviderChannels.CANCEL_QUEUED_TURN, threadId, messageId),
    /** Start a queue held after a failed or usage-limited turn. */
    resumeQueuedTurns: (threadId: string): Promise<{ ok: boolean; message?: string }> =>
      transport.invoke(ProviderChannels.RESUME_QUEUED_TURNS, threadId),
    /** Auto-resume after a usage limit: whether the flag is on, a chat's Limited row, Cancel, Resume now. */
    hubListChildren: (threadId: string): Promise<import('@shared/hub').HubChatView> =>
      transport.invoke(ProviderChannels.HUB_LIST_CHILDREN, threadId),
    /** A chat's subagent tree: hub children, start_chat chats and Claude tasks, read-only. */
    subagentTree: (threadId: string): Promise<import('@shared/subagent-tree').SubagentTree> =>
      transport.invoke(ProviderChannels.SUBAGENT_TREE, threadId),
    /** An open child's card has waited past the alert threshold: the desktop notifies the owner. */
    onHubChildWaiting: (callback: (alert: import('@shared/hub').HubChildWaitingAlert) => void) =>
      transport.on<[import('@shared/hub').HubChildWaitingAlert]>(ProviderChannels.HUB_CHILD_WAITING, (alert) =>
        callback(alert),
      ),
    /** Stop all of a parent's open children and hold its updates; routed like `interruptHubChild`. */
    hubStopChildren: (parentFamilyIds: readonly string[], parentId: string): Promise<void> =>
      router.invokeOn(routingTable.resolveThread(parentFamilyIds), ProviderChannels.HUB_STOP_CHILDREN, parentId),
    /** Resume one stopped child from its parent's list; routed like `interruptHubChild`. */
    hubResumeChild: (
      parentFamilyIds: readonly string[],
      parentId: string,
      childId: string,
    ): Promise<{ ok: boolean; message?: string }> =>
      router.invokeOn(
        routingTable.resolveThread(parentFamilyIds),
        ProviderChannels.HUB_RESUME_CHILD,
        parentId,
        childId,
      ),
    /** Settle one child from its parent's list; routed like `hubResumeChild`. */
    hubSettleChild: (
      parentFamilyIds: readonly string[],
      parentId: string,
      childId: string,
    ): Promise<{ ok: boolean; message: string }> =>
      router.invokeOn(
        routingTable.resolveThread(parentFamilyIds),
        ProviderChannels.HUB_SETTLE_CHILD,
        parentId,
        childId,
      ),
    /** Lift a parent's hold on its child updates and send them. */
    hubDeliverHeldWakes: (threadId: string): Promise<void> =>
      transport.invoke(ProviderChannels.HUB_DELIVER_HELD_WAKES, threadId),
    limitResumeEnabled: (): Promise<boolean> => transport.invoke(ProviderChannels.LIMIT_RESUME_ENABLED),
    limitResumeGet: (threadId: string): Promise<import('@shared/limit-resume').LimitState> =>
      transport.invoke(ProviderChannels.LIMIT_RESUME_GET, threadId),
    limitResumeOutlook: (threadId: string): Promise<import('@shared/limit-resume').LimitOutlook | null> =>
      transport.invoke(ProviderChannels.LIMIT_RESUME_OUTLOOK, threadId),
    compactionPolicy: (threadId: string): Promise<import('@shared/compaction-offer').CompactionPolicy | null> =>
      transport.invoke(ProviderChannels.COMPACTION_POLICY, threadId),
    limitResumeCancel: (threadId: string): Promise<void> =>
      transport.invoke(ProviderChannels.LIMIT_RESUME_CANCEL, threadId),
    limitResumeNow: (threadId: string): Promise<{ ok: true } | { ok: false; message: string }> =>
      transport.invoke(ProviderChannels.LIMIT_RESUME_NOW, threadId),

    /** What a fork would send back to its parent. See `ProviderChannels.MERGE_BACK_PREVIEW`. */
    mergeBackPreview: (forkThreadId: string): Promise<import('@shared/merge-back').MergeBackPreview> =>
      transport.invoke(ProviderChannels.MERGE_BACK_PREVIEW, forkThreadId),
    /** Store the (edited) summary as a pending card in the parent. */
    mergeBackSend: (
      forkThreadId: string,
      text: string,
      token: import('@shared/merge-back').MergeBackToken,
    ): Promise<import('@shared/merge-back').MergeBackActionResult> =>
      transport.invoke(ProviderChannels.MERGE_BACK_SEND, forkThreadId, text, token),
    /** Change the text of a pending card in the parent. */
    mergeBackEdit: (
      parentThreadId: string,
      mergeBackId: string,
      text: string,
    ): Promise<import('@shared/merge-back').MergeBackActionResult> =>
      transport.invoke(ProviderChannels.MERGE_BACK_EDIT, parentThreadId, mergeBackId, text),
    /** Remove a pending card without sending it. */
    mergeBackDiscard: (
      parentThreadId: string,
      mergeBackId: string,
    ): Promise<import('@shared/merge-back').MergeBackActionResult> =>
      transport.invoke(ProviderChannels.MERGE_BACK_DISCARD, parentThreadId, mergeBackId),

    /**
     * Fetch the agent-defined slash commands/skills for a session
     * (Claude SDK's `init.commands`, Codex's `skills/list`). Returns `[]`
     * for providers without a skill registry (OpenCode) or before the
     * session has fully initialized.
     */
    listSkills: (threadId: string): Promise<import('@shared/types').ProviderSkill[]> =>
      transport.invoke(ProviderChannels.LIST_SKILLS, threadId),
    /** A listed skill's SKILL.md body (front matter dropped), for the `:` composer picker. */
    readSkill: (threadId: string, name: string): Promise<string> =>
      transport.invoke(ProviderChannels.READ_SKILL, threadId, name),

    answerQuestion: (threadId: string, requestId: string, answers: string[][]) =>
      transport.invoke(ProviderChannels.ANSWER_QUESTION, threadId, requestId, answers),

    deliverPeerMessage: (input: PeerMessageInput) =>
      transport.invoke(ProviderChannels.DELIVER_PEER_MESSAGE, input) as Promise<{ id: string }>,

    /** Session links (`shared/peer-links.ts`). Each answers this chat's links after the change. */
    linkPeer: (input: { threadId: string; peerThreadId: string; messages?: number; windowMs?: number }) =>
      transport.invoke(ProviderChannels.LINK_PEER, input) as Promise<PeerLinkView[]>,
    extendPeerLink: (input: { threadId: string; peerThreadId: string }) =>
      transport.invoke(ProviderChannels.EXTEND_PEER_LINK, input) as Promise<PeerLinkView[]>,
    unlinkPeer: (input: { threadId: string; peerThreadId?: string }) =>
      transport.invoke(ProviderChannels.UNLINK_PEER, input) as Promise<PeerLinkView[]>,
    listPeerLinks: (input: { threadId: string }) =>
      transport.invoke(ProviderChannels.LIST_PEER_LINKS, input) as Promise<PeerLinkView[]>,
    onPeerLinksChanged: (callback: (change: { threadIds: string[] }) => void): (() => void) =>
      transport.on(ProviderChannels.PEER_LINKS_CHANGED, (change) => callback(change as { threadIds: string[] })),

    /** `response` carries a pull request write card's edited reply and its Post / Post and resolve choice. */
    respondToRequest: (threadId: string, requestId: string, decision: ApprovalDecision, response?: HostWriteResponse) =>
      transport.invoke(ProviderChannels.RESPOND_TO_REQUEST, threadId, requestId, decision, response),

    stopSession: (threadId: string) => transport.invoke(ProviderChannels.STOP_SESSION, threadId),

    switchInstance: async (
      threadId: string,
      request: ProviderInstanceSwitchRequest,
    ): Promise<ProviderInstanceSwitchResult> => {
      const target = routingTable.resolve(ProviderChannels.SWITCH_INSTANCE, [threadId, request])
      if (target !== 'local') {
        try {
          // An account the remote lists switches there as is; a desktop profile
          // it does not know carries its name and config-dir name.
          const instances = await router.invokeOn<import('@shared/types').ProviderInstance[]>(
            'local',
            ProviderInstanceChannels.LIST,
          )
          const instance = instances.find((candidate) => candidate.id === request.targetInstanceId)
          if (instance && (instance.agentType === 'claude-code' || instance.agentType === 'codex')) {
            const legacy = await legacyRemoteProfile(invokeOnMachine, target, instance.agentType, instance.id, log.warn)
            if (legacy) {
              request = {
                ...request,
                targetInstanceName: legacy.displayName ?? instance.displayName,
                ...(legacy.configDir ? { targetRemoteConfigDir: legacy.configDir } : {}),
              }
            }
          }
        } catch (err) {
          log.warn('profile switch enrichment failed; remote will reject an unknown profile safely', err)
        }
      }
      return transport.invoke(ProviderChannels.SWITCH_INSTANCE, threadId, request)
    },

    /**
     * Move the conversation's execution root. The BACKEND that owns the path
     * runs the transaction; the routing table sends this to the machine the
     * thread is bound to, so no absolute path is ever interpreted here.
     */
    relocateExecutionRoot: (
      request: import('@shared/execution-root-relocation').RelocateExecutionRootRequest,
    ): Promise<import('@shared/execution-root-relocation').RelocateExecutionRootResult> =>
      transport.invoke(ProviderChannels.RELOCATE_EXECUTION_ROOT, request),

    isAvailable: (provider: ProviderKind, machineId?: string) =>
      machineId
        ? router.invokeOn<boolean>(machineId, ProviderChannels.IS_AVAILABLE, provider)
        : transport.invoke<boolean>(ProviderChannels.IS_AVAILABLE, provider),

    /**
     * Proactive remote-auth preflight. `threadId` is passed purely so the
     * routing table dispatches the call to the machine the session is bound
     * to (RoutingTable keys on args[0]); a local backend always reports
     * `{ loggedIn: true }`. `remoteConfigDir` is the instance oauth_dir
     * basename, same derivation the startSession path forwards.
     */
    checkRemoteAuth: (
      threadId: string,
      agentType: 'claude-code' | 'codex',
      remoteConfigDir?: string,
      /** The chat's account: one the remote lists is checked at its own home. */
      instanceId?: string,
    ): Promise<{ loggedIn: boolean; loginCommand?: string; configDir?: string }> =>
      transport.invoke(ProviderChannels.CHECK_REMOTE_AUTH, threadId, agentType, remoteConfigDir, instanceId),

    // Stamp the emitting transport's machineId so two machines emitting the
    // same threadId don't merge into one chat downstream.
    onEvent: (callback: (event: RuntimeEvent) => void): (() => void) =>
      router.onWithSource<[RuntimeEvent]>(ProviderChannels.EVENT, (machineId, event) => {
        event.machineId = machineId
        callback(event)
      }),
  },

  // ─── Agent secret requests (request_secret) ───────────────────
  // Routed by the chat's thread id, so an SSH chat's answer goes through the
  // tunnel to the backend that keeps the file. The answer holds the value:
  // nothing here logs or keeps it.
  /** Settings > Labs, Instinct bridge projects. Desktop only: the channels are admin scoped. */
  bridge: {
    listProjects: (): Promise<import('@shared/bridge').BridgeProjectSetup> =>
      transport.invoke(BridgeChannels.LIST_PROJECTS),
    setProjectAllowed: (path: string, allowed: boolean): Promise<import('@shared/bridge').BridgeProjectSetup> =>
      transport.invoke(BridgeChannels.SET_PROJECT_ALLOWED, { path, allowed }),
    setProjectMode: (
      projectId: string,
      mode: import('@shared/provider-events').RuntimeMode,
    ): Promise<import('@shared/bridge').BridgeProjectSetup> =>
      transport.invoke(BridgeChannels.SET_PROJECT_MODE, { projectId, mode }),
    removeProject: (projectId: string): Promise<import('@shared/bridge').BridgeProjectSetup> =>
      transport.invoke(BridgeChannels.REMOVE_PROJECT, projectId),
    listChecks: (): Promise<import('@shared/bridge').BridgeChecksSetup> => transport.invoke(BridgeChannels.LIST_CHECKS),
    setChecks: (
      projectId: string,
      checks: import('@shared/bridge').BridgeCheckDefinition[],
    ): Promise<import('@shared/bridge').BridgeChecksSetup> =>
      transport.invoke(BridgeChannels.SET_CHECKS, { projectId, checks }),
    deviceStatus: (): Promise<import('@shared/bridge').BridgeDeviceStatus> =>
      transport.invoke(BridgeChannels.DEVICE_STATUS),
    enrollDevice: (label: string): Promise<import('@shared/bridge').BridgeDeviceStatus> =>
      transport.invoke(BridgeChannels.ENROLL_DEVICE, { label }),
    setDeviceLabel: (label: string): Promise<import('@shared/bridge').BridgeDeviceStatus> =>
      transport.invoke(BridgeChannels.SET_DEVICE_LABEL, { label }),
    removeDevice: (): Promise<import('@shared/bridge').BridgeDeviceStatus> =>
      transport.invoke(BridgeChannels.REMOVE_DEVICE),
    stopStatus: (): Promise<import('@shared/bridge').BridgeStopStatus> => transport.invoke(BridgeChannels.STOP_STATUS),
    stopAll: (): Promise<import('@shared/bridge').BridgeStopStatus> => transport.invoke(BridgeChannels.STOP_ALL),
    clearKill: (): Promise<import('@shared/bridge').BridgeStopStatus> => transport.invoke(BridgeChannels.CLEAR_KILL),
  },
  agentSecret: {
    answer: (threadId: string, cardId: string, answer: AgentSecretAnswer): Promise<AgentSecretResult> =>
      transport.invoke(AgentSecretChannels.ANSWER, threadId, cardId, answer),
    extend: (
      threadId: string,
      secretId: string,
    ): Promise<{ ok: true; expiresAt: number } | { ok: false; message: string }> =>
      transport.invoke(AgentSecretChannels.EXTEND, threadId, secretId),
    delete: (threadId: string, secretId: string): Promise<AgentSecretResult> =>
      transport.invoke(AgentSecretChannels.DELETE, threadId, secretId),
    list: (threadId: string): Promise<{ ok: true; secrets: AgentSecretView[] } | { ok: false; message: string }> =>
      transport.invoke(AgentSecretChannels.LIST, threadId),
  },

  // ─── Embedded IDE (code-server webview) ────────────────────────
  /** Opens a file a chat links to with the OS default app; runnable files are revealed instead. */
  localFile: {
    open: (request: OpenLocalFileRequest): Promise<OpenLocalFileResult> =>
      transport.invoke(LocalFileChannels.OPEN, request),
    find: (request: OpenLocalFileRequest): Promise<string[]> => transport.invoke(LocalFileChannels.FIND, request),
  },

  // ─── HTML preview (desktop only) ──────────────────────────────
  preview: {
    open: (request: PreviewOpenRequest): Promise<PreviewOpenResult> => transport.invoke(PreviewChannels.OPEN, request),
    close: (): Promise<{ ok: boolean }> => transport.invoke(PreviewChannels.CLOSE),
    setColorScheme: (webContentsId: number, scheme: 'light' | 'dark'): Promise<{ ok: boolean }> =>
      transport.invoke(PreviewChannels.SET_COLOR_SCHEME, webContentsId, scheme),
    /** Opens a local .html file in the system browser, outside the sandbox. */
    openExternal: (filePath: string): Promise<{ ok: boolean }> =>
      transport.invoke(PreviewChannels.OPEN_EXTERNAL, filePath),
    onEvent: (callback: (event: PreviewEvent) => void) =>
      transport.on<[PreviewEvent]>(PreviewChannels.EVENT, (event) => callback(event)),
    /** An inline ```html-live frame's document, apart from the pane's. */
    openInline: (request: { source: string; theme: HtmlLiveTheme }): Promise<PreviewOpenResult> =>
      transport.invoke(HtmlLiveChannels.INLINE_OPEN, request),
    closeInline: (token: string): Promise<{ ok: boolean }> => transport.invoke(HtmlLiveChannels.INLINE_CLOSE, token),
    captureInline: (webContentsId: number): Promise<string | null> =>
      transport.invoke(HtmlLiveChannels.INLINE_CAPTURE, webContentsId),
    /** The agent's `preview_visual`: main asks this window to draw a block hidden and answer the image. */
    onVisualPreviewRequest: (callback: (id: string, request: VisualPreviewRequest) => void) =>
      transport.on<[string, VisualPreviewRequest]>(VisualPreviewChannels.REQUEST, (id, request) =>
        callback(id, request),
      ),
    onVisualPreviewCancel: (callback: (id: string) => void) =>
      transport.on<[string]>(VisualPreviewChannels.CANCEL, (id) => callback(id)),
    answerVisualPreview: (id: string, result: VisualPreviewResult): Promise<void> =>
      transport.invoke(VisualPreviewChannels.RESULT, id, result),
  },

  // ─── Device panel (desktop only) ──────────────────────────────
  devices: {
    /** Counts as opening the Device tab: only the tab calls it first. */
    state: (chatId: string | null): Promise<DevicePanelState> => transport.invoke(DeviceChannels.STATE, chatId),
    installTools: (): Promise<void> => transport.invoke(DeviceChannels.INSTALL_TOOLS),
    cancelInstall: (): Promise<void> => transport.invoke(DeviceChannels.INSTALL_CANCEL),
    attach: (id: string, chatId: string): Promise<void> => transport.invoke(DeviceChannels.ATTACH, id, chatId),
    detach: (id: string, chatId: string): Promise<void> => transport.invoke(DeviceChannels.DETACH, id, chatId),
    /** Shows one device, or none (null: the tab is hidden). `viewId` comes back on every stream message. */
    view: (id: string | null, viewId: string, panelSide = 0): Promise<void> =>
      transport.invoke(DeviceChannels.VIEW, id, viewId, panelSide),
    /** False when it was refused: an agent has the device. */
    input: (input: DeviceInput): Promise<boolean> => transport.invoke(DeviceChannels.INPUT, input),
    rotate: (id: string): Promise<void> => transport.invoke(DeviceChannels.ROTATE, id),
    /** Puts a picture of the screen on the clipboard. */
    screenshot: (id: string): Promise<void> => transport.invoke(DeviceChannels.SCREENSHOT, id),
    capture: (id: string): Promise<DeviceCapture> => transport.invoke(DeviceChannels.CAPTURE, id),
    saveScreenshot: (id: string): Promise<void> => transport.invoke(DeviceChannels.SAVE_SCREENSHOT, id),
    setQuality: (id: string, quality: DeviceQuality): Promise<void> =>
      transport.invoke(DeviceChannels.QUALITY, id, quality),
    memory: (): Promise<DeviceMemory> => transport.invoke(DeviceChannels.MEMORY),
    /** Starts an emulator or simulator. Ask first when `memory()` says low. */
    start: (id: string): Promise<void> => transport.invoke(DeviceChannels.START, id),
    shutDown: (id: string): Promise<void> => transport.invoke(DeviceChannels.SHUT_DOWN, id),
    grants: (): Promise<DeviceGrant[]> => transport.invoke(DeviceChannels.GRANTS),
    revoke: (id: string): Promise<void> => transport.invoke(DeviceChannels.REVOKE, id),
    /** While the tab is open: finds adb and devices as they appear, and paired phones again. */
    watch: (on: boolean): Promise<void> => transport.invoke(DeviceChannels.WATCH, on),
    takeOver: (id: string): Promise<void> => transport.invoke(DeviceChannels.TAKE_OVER, id),
    handBack: (id: string): Promise<void> => transport.invoke(DeviceChannels.HAND_BACK, id),
    /** The text of the QR code; progress comes in `state().pairing`. */
    pairQr: (): Promise<{ payload: string; expiresAt: number }> => transport.invoke(DeviceChannels.PAIR_QR),
    pairCode: (address: string, code: string): Promise<DevicePairing> =>
      transport.invoke(DeviceChannels.PAIR_CODE, address, code),
    pairCancel: (): Promise<void> => transport.invoke(DeviceChannels.PAIR_CANCEL),
    /** A paired phone, by the address on its Wireless debugging screen. */
    connect: (address: string): Promise<DevicePairing> => transport.invoke(DeviceChannels.CONNECT, address),
    connectKnown: (key: string): Promise<boolean> => transport.invoke(DeviceChannels.CONNECT_KNOWN, key),
    pairingAddress: (): Promise<string | null> => transport.invoke(DeviceChannels.PAIRING_ADDRESS),
    forget: (key: string): Promise<void> => transport.invoke(DeviceChannels.FORGET, key),
    /** Cuts every agent off this device now. */
    stopAgents: (id: string): Promise<void> => transport.invoke(DeviceChannels.STOP_AGENTS, id),
    onStream: (callback: (viewId: string, message: DeviceStreamMessage) => void) =>
      transport.on<[string, DeviceStreamMessage]>(DeviceChannels.STREAM, (viewId, message) =>
        callback(viewId, message),
      ),
    onChanged: (callback: (opened: boolean) => void) =>
      transport.on<[boolean]>(DeviceChannels.CHANGED, (opened) => callback(opened)),
  },

  // ─── Inline live pages: still images and Save as file, on the chat's machine ──
  htmlLive: {
    load: (machineId: string | null, key: string): Promise<HtmlLiveState> =>
      router.invokeOn(machineId ?? 'local', HtmlLiveChannels.LOAD, key),
    update: (
      machineId: string | null,
      key: string,
      patch: { image?: string; savedPath?: string },
    ): Promise<{ ok: boolean }> => router.invokeOn(machineId ?? 'local', HtmlLiveChannels.UPDATE, key, patch),
    /** A phone asked a backend to open a page here; `machineId` is that backend's. */
    onOpenRequest: (callback: (machineId: string, request: unknown) => void) =>
      router.onWithSource<[unknown]>(HtmlLiveChannels.OPEN_REQUEST, (machineId, request) =>
        callback(machineId, request),
      ),
  },

  ide: {
    /** Boot the per-app server and serve `folder`. `theme` is seeded into the
     *  workbench settings before first paint; `skipDownload` is the prewarm
     *  path (never triggers the one-time binary download). */
    ensure: (
      folder: string,
      opts?: { theme?: string; skipDownload?: boolean },
    ): Promise<{ ok: true; port: number } | { ok: false; error: string }> =>
      transport.invoke(IdeChannels.ENSURE, folder, opts),
    /** Route an open-at-line to the workbench serving `folder`. `machineId` picks
     *  the backend: a remote session's workbench runs on that machine, and
     *  `folder` is not a routing key, so without it the call would go local. */
    open: (args: {
      folder: string
      path: string
      line?: number
      endLine?: number
      machineId?: string
    }): Promise<{ ok: boolean }> => transport.invoke(IdeChannels.OPEN, args),
    /** Idle shutdown - kill the server, renderer blanks the webview. */
    stop: (): Promise<{ ok: boolean }> => transport.invoke(IdeChannels.STOP),
    /** ctrl+` or cmd+j inside the workbench - open Switchboard's terminal pane instead. */
    onTerminalRequest: (callback: () => void): (() => void) =>
      transport.on(IdeChannels.TERMINAL_REQUEST, () => callback()),
    /** cmd+shift+J pressed inside the workbench webview. */
    onDsModeRequest: (callback: () => void): (() => void) =>
      transport.on(IdeChannels.DS_MODE_REQUEST, () => callback()),
    /** Follow the app theme - written into the workbench settings, applied live.
     *  Object-shaped so `machineId` can route it to a remote workbench (the
     *  router reads routing keys off args[0]). */
    setTheme: (theme: string, machineId?: string): Promise<{ ok: boolean }> =>
      transport.invoke(IdeChannels.SET_THEME, { theme, machineId }),
    onStatus: (
      callback: (payload: {
        status: 'stopped' | 'starting' | 'downloading' | 'ready' | 'error'
        port?: number
        pct?: number
      }) => void,
    ): (() => void) =>
      transport.on<
        [{ status: 'stopped' | 'starting' | 'downloading' | 'ready' | 'error'; port?: number; pct?: number }]
      >(IdeChannels.STATUS, (payload) => callback(payload)),
    onSelection: (
      callback: (msg: { path: string; startLine: number; endLine: number; text: string; intent?: 'edit' }) => void,
    ): (() => void) =>
      transport.on<[{ path: string; startLine: number; endLine: number; text: string; intent?: 'edit' }]>(
        IdeChannels.SELECTION,
        (msg) => callback(msg),
      ),
  },

  // ─── Bookmarks ─────────────────────────────────────────────────
  bookmarks: {
    save: (
      params: {
        id: string
        sessionId: string
        projectPath: string
        sessionTitle: string
        agentType: string
        messageRole: string
        contentExcerpt: string
        messageTimestamp: number
        // Each call names the machine whose database holds the bookmark: a remote chat's lives on it.
      },
      machineId = 'local',
    ) => router.invokeOn(machineId, BookmarkChannels.SAVE, params),
    remove: (id: string, machineId = 'local') => router.invokeOn(machineId, BookmarkChannels.REMOVE, id),
    list: (machineId = 'local'): Promise<import('@shared/types').Bookmark[]> =>
      router.invokeOn(machineId, BookmarkChannels.LIST),
  },

  // Menu events from main process
  onOpenSettings: (callback: () => void) => transport.on('app:open-settings', () => callback()),

  /** Settings is recording a shortcut: the app menu's items stand down meanwhile. */
  setShortcutCapture: (on: boolean) => transport.send('app:shortcut-capture', on),

  /** The stored shortcut rebinds changed (main has already rebuilt its menu). */
  onKeyboardOverridesChanged: (callback: () => void) =>
    transport.on('app:keyboard-overrides-changed', () => callback()),

  onClosePaneOrWindow: (callback: (opts: { shift?: boolean }) => void) =>
    transport.on<[{ shift?: boolean }]>('app:close-pane-or-window', (opts) => callback(opts ?? {})),

  /** Fired when the window enters/leaves macOS fullscreen while in translucent mode. */
  onFullscreenChanged: (callback: (isFullscreen: boolean) => void) =>
    transport.on<[boolean]>('app:fullscreen-changed', (isFullscreen) => callback(isFullscreen)),

  closeWindow: () => {
    transport.send('app:close-window')
  },

  // Browser-facing Web Access (behind Labs flag `labs.web_client`).
  // Routed through `router.invokeOn(machineId, ...)` and `router.onWithSource`
  // so both the local desktop and connected remote headless servers work.
  webAccess: {
    status: (machineId = 'local'): Promise<WebAccessStatus> => router.invokeOn(machineId, WebAccessChannels.STATUS),
    apply: (machineId = 'local'): Promise<WebAccessStatus> => router.invokeOn(machineId, WebAccessChannels.APPLY),
    setEnabled: (enabled: boolean, machineId = 'local'): Promise<WebAccessStatus> =>
      router.invokeOn(machineId, WebAccessChannels.SET_ENABLED, enabled),
    setRequireApproval: (required: boolean, machineId = 'local'): Promise<WebAccessStatus> =>
      router.invokeOn(machineId, WebAccessChannels.SET_REQUIRE_APPROVAL, required),
    setBrokerOrigin: (origin: string, machineId = 'local'): Promise<WebAccessStatus> =>
      router.invokeOn(machineId, WebAccessChannels.SET_BROKER_ORIGIN, origin),
    enrollStart: (machineId = 'local'): Promise<WebEnrollStartResult> =>
      router.invokeOn(machineId, WebAccessChannels.ENROLL_START),
    unlink: (machineId = 'local'): Promise<WebAccessStatus> => router.invokeOn(machineId, WebAccessChannels.UNLINK),
    tailscaleStatus: (machineId = 'local'): Promise<TailscaleHttpsStatus> =>
      router.invokeOn(machineId, WebAccessChannels.TAILSCALE_STATUS),
    tailscaleServe: (machineId = 'local'): Promise<TailscaleHttpsStatus> =>
      router.invokeOn(machineId, WebAccessChannels.TAILSCALE_SERVE),
    pendingApprovals: (machineId = 'local'): Promise<PendingBrowserApproval[]> =>
      router.invokeOn(machineId, WebAccessChannels.PENDING_APPROVALS),
    approveBrowser: (browserKeyId: string, machineId = 'local'): Promise<boolean> =>
      router.invokeOn(machineId, WebAccessChannels.APPROVE_BROWSER, browserKeyId),
    denyBrowser: (browserKeyId: string, machineId = 'local'): Promise<boolean> =>
      router.invokeOn(machineId, WebAccessChannels.DENY_BROWSER, browserKeyId),
    onPendingChanged: (callback: (pending: PendingBrowserApproval[], machineId: string) => void): (() => void) =>
      router.onWithSource<[PendingBrowserApproval[]]>(WebAccessChannels.PENDING_CHANGED, (machineId, list) =>
        callback(list, machineId),
      ),
  },
}

contextBridge.exposeInMainWorld('api', api)

export type SwitchboardAPI = typeof api
