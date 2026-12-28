/**
 * Provider registry - manages adapter instances and routes operations.
 */

import { randomUUID } from 'node:crypto'
import { homedir, networkInterfaces } from 'node:os'
import type { PerfSpan } from '@shared/perf-timing'
import { perfSpan } from '../perf'
import type { BackendHost } from '../backend/host'
import { AgentSecretChannels, AppChannels, HubRemoteChannels, ProviderChannels } from '@shared/ipc-channels'
import {
  HUB_OUTBOX_MESSAGES_FULL_TEXT,
  HUB_OUTBOX_MESSAGES_PER_CHILD_MAX,
  HUB_REMOTE_STOP_LATER_TEXT,
  type HubMachineEntry,
  type HubRemoteStartRequest,
} from '@shared/hub-remote'
import { applyContentText } from '@shared/content-stream'
import { fitImagesToProviderLimit } from './image-limits'
import { createMainLogger as createLogger } from '../logger'
import { trackAnalyticsEvent } from '../analytics'
import { analyticsModel, analyticsProvider, turnOutcome, turnTokensBucket } from '@shared/analytics-envelope'
import { ClaudeAdapter } from './adapters/claude-adapter'
import { CodexAdapter } from './adapters/codex-adapter'
import { demoAdapters, demoCatalog } from './adapters/demo-adapter'
import { OpencodeAdapter } from './adapters/opencode/adapter'
import { AcpAdapter } from './adapters/acp/acp-adapter'
import { genericAcpLaunchConfig } from './adapters/acp/agents'
import { assertCwdReadable } from '../path-access'
import { resolvedCredentialHome } from './credential-home'
import { waitForCliUpdate } from './cli-update-gate'
import { RuntimeEventBus } from './event-bus'
import { DriftWatcher, parseWorktreeList, type WorktreeRef } from './worktree-drift'
import {
  ExecutionRootCoordinator,
  type ExecutionRootHost,
  type ProviderHandle,
  type TargetResolution,
} from './execution-root-coordinator'
import { resolveExecutionRoot, samePath, type ExecutionRoot, LOCAL_MACHINE_ID } from '@shared/execution-root'
import type { RelocateExecutionRootRequest } from '@shared/execution-root-relocation'
import { ExecFileGitWorktreeAdapter } from '../worktree-creation/git-adapter'
import { getCurrentBranch } from '../git/refs'
import { access } from 'node:fs/promises'
import { realpathSync } from 'node:fs'
import { realpathOrAncestor } from '../ipc/files'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { CheckpointTracker, type TurnCheckpointStore } from './checkpoint-tracker'
import { sqliteTurnCheckpointStore } from '../db/turn-checkpoints'
import { sqliteQueuedTurnRowStore, type QueuedTurnRowStore } from '../db/queued-turn-rows'
import { notebookManager } from '../notebooks/manager'
import { filterNotebookFileEdits } from '../notebooks/file-edit-filter'
import {
  getProviderInstanceFull,
  listProviderInstances,
  resolveProviderInstance,
  resolveEffectiveOauthDir,
  listOauthDirsForAgent,
} from '../db/provider-instances'
import { MergeBackService } from '../conversations/merge-back'
import { SqliteMergeBackStore } from '../db/merge-backs'
import {
  commitConversationProviderSwitch,
  getConversationRuntimeMode,
  getSetting,
  deleteUserMessage,
  recordConversationWorkedWorktrees,
  type ConversationFollowSuggestions,
  recordConversationSegment,
  recordThreadSession,
  updateConversationSessionId,
  saveMessageIfAbsent,
  archiveConversation,
  markHubWakesDelivered,
  isConversationArchived,
  saveActivityMessageIfAbsent,
  saveReasoningMessageIfAbsent,
  setConversationStatusLine,
  threadFamilyIds,
  getConversationById,
  getConversationTitle,
  listHubChildrenInPhase,
  listHubChildren,
  listOpenRemoteHubChildren,
  listPendingHubWakes,
  lastHubWakes,
  markHubChildWakesStale,
  lastHubWakeOf,
  awaitsReportSettle,
  getHubParent,
  countUnackedHubOutboxMessages,
  hubInstallId,
  insertHubOutboxMessage,
  setHubParentHeld,
  getHubChild,
  updateHubChild,
  getMessagesForConversation,
  resolveRootThreadId,
  updateConversationTitle,
  rewriteSystemMarker,
  getDb,
  getConversationExecutionRoot,
  commitConversationExecutionRoot,
  setConversationRuntimeMode,
  getConversationAgentType,
  getConversationModel,
  getConversationProviderInstanceId,
  getConversationSnooze,
  getConversationRemoteConfigDir,
  setConversationRemoteConfigDir,
  getConversationPendingHandoff,
  clearConversationPendingHandoff,
  bridgeAutoResumeBlocked,
  claimBridgeCallerWake,
  type BridgeOriginSource,
} from '../db/database'
import { recordTurnSpend } from '../db/turn-spend'
import { getMachineSnapshotSyncedAt } from '../db/machines'
import { SqliteTurnAcceptanceStore } from '../db/turn-acceptance'
import {
  autoResumeAfterLimitOn,
  limitAutoResumeEnabled,
  changesModelProvider,
  limitResumeMarker,
  limitResumeTurn,
  limitStateText,
  type FireChildContext,
  type LimitOutlook,
  type LimitState,
} from '@shared/limit-resume'
import { LimitResumer, usageProbe, type LimitResumeHost } from './limit-resume'
import { IdleCompactor, compactionPolicyFor, compactsEarlyFor } from './idle-compactor'
import { promptSuggestionsEnabled } from './prompt-suggestions'
import { isSnoozed } from '../../shared/chat-snooze'
import type { ProviderUsage } from '@shared/provider-usage'
import { ROTATION_MARKER_PREFIX } from '@shared/rotation-marker'
import { COMPACT_COMMAND, isCompactingNotice } from './claude-prompt-too-long'
import { stripSenderLine, withSenderLine } from '@shared/sender-line'
import { senderLineForTurn } from './sender-context'
import {
  currentBackendRequestContext,
  hashClientScope,
  describeRequestClient,
  remoteDeviceHasScope,
} from '../backend/request-context'
import {
  AtomicUserTurnSubmission,
  DurableTurnAcceptance,
  TurnNotAcceptedError,
  type DispatchedUserTurn,
  type TurnAcceptanceResult,
} from './durable-turn-acceptance'
import { sessionDefaultsFor } from './session-defaults'
import { QueuedTurnLedger } from './queued-turn-ledger'
import { queuedTurnComposerText } from '@shared/queued-turns'
import {
  echoMessageId,
  isRuntimeMode,
  isSwitchboardNotice,
  REQUEST_EXPIRED,
  SESSION_START_STOPPED,
  type RuntimePromptSuggestionEvent,
} from '@shared/provider-events'
import { isReasoningEffort } from '@shared/provider-option-memory'
import {
  canSteer,
  promoteUnavailableReason,
  peerDelivery,
  startsOwnProviderTurn,
  userTurnDelivery,
  type QueuedTurnActionResult,
  type QueuedTurnSummary,
  type TurnDelivery,
} from '@shared/turn-delivery'
import {
  errorMessage,
  isDefiniteAdapterPreconditionFailure,
  legacyAcceptanceResult,
  rejectedAtomicTurn,
} from './turn-submission-results'
import {
  PeerAgentSendGuard,
  PeerMessageGuard,
  nextHopDepth,
  peerMessageTooLarge,
  peerSentMarkerPrefix,
  wrapPeerMessage,
  type PeerMessageInput,
} from '@shared/peer-messaging'
import {
  formatUndeliveredMarker,
  parseUndeliveredMarker,
  PeerLinkBook,
  PEER_LINK_DURATION_SETTING,
  peerLinkDefaultWindow,
  PEER_LINK_NOT_DELIVERED,
  PEER_UNDELIVERED_MARKER_PREFIX,
  peerUndeliveredId,
  type PeerLinkRefusal,
  type PeerLinkView,
} from '@shared/peer-links'
import { peerLinkTimeFields, type PeerSessionSummary, type PeerToolHost } from './peer-tools'
import { AgentApprovalBroker, type AgentApprovalCard, type AgentWritePlan } from '../mcp/agent-approvals'
import { AgentWriteBudget, createPullRequestBudget } from '../mcp/agent-write-budget'
import {
  agentPullRequestAccess,
  buildPrTools,
  isPrWritePlan,
  prWritePlanSummary,
  runPrWritePlan,
} from '../mcp/pr-tools'
import { buildPrLinkTools } from '../mcp/pr-link-tools'
import { buildRenameChatTool, RENAME_CHAT_TOOL, type RenameOutcome } from '../mcp/rename-chat-tool'
import { buildSettleChatTool, type SettleBlock } from '../mcp/settle-chat-tool'
import { addProjectClosedText, buildAddProjectTool, isAddProjectPlan, runAddProjectPlan } from '../mcp/add-project-tool'
import { storeConversationSettled } from '../conversations/chat-settle'
import { buildPeerMcpTools, runPeerSendPlan } from '../mcp/peer-mcp-tools'
import { buildApprovalMcpTools } from '../mcp/approval-mcp-tools'
import { toolText, type McpToolResult } from '../mcp/mcp-session'
import {
  buildChildHubMcpTools,
  buildHubMcpTools,
  childGitStats,
  buildListMachinesTool,
  HUB_INSTRUCTIONS,
  LIST_MACHINES_INSTRUCTIONS,
  SETTLE_CHILDREN_TOOL,
  START_CHILDREN_TOOL,
} from '../mcp/hub-tools'
import { chatSnoozer } from '../conversations/chat-snooze'
import { ChatTitler } from '../conversations/chat-titler'
import { broadcastConversationTitle } from '../conversations/chat-title-broadcast'
import { firstTurnFromRows, titleRowsFromMessages } from '../conversations/first-turn'
import { titleRunners } from '../conversations/title-runners'
import {
  generateTitlesChoice,
  GENERATE_TITLES_SETTING,
  TITLE_MODEL_AUTO,
  TITLE_MODEL_SETTING,
} from '@shared/chat-titles'
import { HubSettler, isHubSettlePlan, remoteSettleRefusal, type HubSettleHost } from '../hub/hub-settle'
import {
  DEVICE_INSTRUCTIONS,
  buildDeviceTools,
  devicePlanSummary,
  deviceService,
  runDevicePlan,
} from '../mcp/device-tools'
import { SAME_PHONE_REFUSAL, appCardText, consentCardText, isDevicePlan } from '../devices/agent-access'
import type { Requester } from '../devices/same-phone'
import { listSessions } from '../backend/device-sessions'
import { deviceRow } from '@shared/device-panel'
import { deviceAgentsEnabled } from '@shared/device-panel'
import { buildVisualPreviewTool, VisualPreviewTurnCounter, visualPreviewRenderer } from '../mcp/visual-preview-tool'
import { agentVisualPreviewEnabled, VISUAL_PREVIEW_INSTRUCTIONS } from '@shared/visual-preview'
import { HubStarter, hubWorktreeCreator, isHubBatchPlan, type HubBatchPlan } from '../hub/hub-start'
import { HubRemoteOutbox, type HubRemoteOutboxHost } from '../hub/hub-remote-outbox'
import { pruneAckedHubOutbox } from '../hub/hub-outbox'
import { appMetrics, appVersion, secretsRootDir } from '../runtime'
import {
  accountHasLogin,
  describeThisMachine,
  registerHubRemoteHandlers,
  type HubDescribeDeps,
} from '../hub/hub-remote-describe'
import type { RemoteHubClients } from '../hub/remote-hub-clients'
import { HubChangeCoalescer } from '../hub/hub-change-coalescer'
import { HubRemoteControl } from '../hub/hub-remote-control'
import {
  HubRemoteChangeNotifier,
  registerHubRemoteControlHandlers,
  type HubRemoteServeDeps,
} from '../hub/hub-remote-serve'
import {
  HUB_REMOTE_MOVE_OTHER_MACHINE_TEXT,
  homeRelative,
  hubMoveTargetPlace,
  type HubRemoteChildState,
} from '@shared/hub-remote-control'
import { onConversationArchived } from '../db/archive-events'
import { SecretStore, errCode, type SavedSecret } from '../secrets/secret-store'
import { secretRedactor } from '../secrets/secret-redactor'
import { maskStoredText, maskStoredValue, secretScope } from '../db/secret-mask'
import { RuntimeEventRedaction, type RedactedEvents } from '../secrets/runtime-event-redaction'
import { SecretRequestLimiter, SECRET_INSTRUCTIONS, buildSecretMcpTools } from '../mcp/secret-tools'
import { buildBridgeTools } from '../mcp/bridge-tools'
import { BridgeReadService } from '../bridge/read-service'
import { BridgeCheckService, setBridgeCheckService } from '../bridge/check-service'
import { bridgeEvidenceReader } from '../bridge/evidence'
import { readPullRequestForBridge } from '../ipc/pull-requests'
import { BridgeDeliveryService, type BridgeDeliveryHost } from '../bridge/delivery-service'
import { instinctBridgeEnabled } from '@shared/bridge'
import { listBridgeChildren } from '../db/bridge'
import {
  capSubagentTree,
  hubChildNodeStatus,
  startedChatNodeStatus,
  taskNodes,
  type SubagentTask,
  type SubagentTree,
  type SubagentTreeNode,
} from '@shared/subagent-tree'
import {
  trackSecretAnswered,
  trackSecretClosed,
  trackSecretExtended,
  trackSecretMasked,
} from '../secrets/secret-analytics'
import {
  SECRET_EXTEND_MS,
  SECRET_TTL_MS,
  SECRET_MASKED_TEXT,
  SECRET_VALUE_MAX_BYTES,
  SECRETS_DIR_ENV,
  agentSecretRequestEnabled,
  agentSecretStatus,
  isAgentSecretAnswer,
  isSecretCardId,
  type AgentSecretView,
  isSecretRequestPlan,
  secretClosedText,
  secretDeclinedText,
  secretSavedText,
} from '@shared/agent-secret-request'
import { HubResourceSampler } from '../hub/hub-measure'
import { HubWakeScheduler, type HubWakeHost } from '../hub/hub-wakes'
import { readChild } from '../hub/hub-read'
import { ChildTaskNotes, NativeSubagents, killLeft } from '../hub/hub-stop'
import { IDLE_AGENT_STOP_SETTING, idleAgentStopMinutes } from '@shared/idle-agents'
import { IdleAgentReaper, type IdleAgentHost } from './idle-agents'
import type { ProviderSkill } from '@shared/types'
import { HubCardAlerts } from '../hub/hub-card-alerts'
import {
  CHILD_READ_ONLY_TEXT,
  childState,
  childStateLabel,
  hubCardAlert,
  EMPTY_HUB_VIEW,
  formatHubUpdateMarker,
  hubChildrenEnabled,
  hubRemoteChildrenEnabled,
  hubResumeTurn,
  grantedMode,
  autoMoveTarget,
  readHubAutoMovePercent,
  type HubAccountRoom,
  moveChildProblem,
  runSlotFree,
  type HubRunningChild,
  reportWakeKind,
  type HubReportStatus,
  parentState,
  type HubChatRef,
  type HubChatView,
  type HubChildView,
  type HubWakeKind,
  isOpenChildPhase,
  readHubSettings,
  hubNeedsCard,
  hubSettleDetail,
  type HubSettleView,
} from '@shared/hub'
import type { HubChildRow } from '../db/hubs'
import { sqliteApprovalCardStore } from '../db/agent-approval-cards'
import { sqliteHeldPeerMessageStore } from '../db/peer-held-messages'
import {
  memoryHeldPeerMessageStore,
  type HeldPeerMessage,
  type HeldPeerMessageStore,
  PEER_HELD_PER_EDGE_MAX,
} from '@shared/peer-held-messages'
import {
  agentResultUserCopy,
  approvalResultDelivery,
  approvalResultTurn,
  closeWakesAgent,
  declinedResultText,
  formatApprovalResultMarker,
  HUB_START_RESULT_TITLE,
  memoryApprovalCardStore,
  type ApprovalCardClose,
  type ApprovalCardStore,
  type ApprovalResultDelivery,
  type ApprovalResultOutcome,
} from '@shared/agent-approval-cards'
import {
  switchboardMcpServer,
  type SwitchboardMcpLaunch,
  type SwitchboardMcpServer,
} from '../mcp/switchboard-mcp-server'
import { hostWriteTitle, parseHostWriteResponse, type HostWriteResponse } from '@shared/agent-host-writes'
import { approvalChoiceOnly } from '@shared/host-write-phone'
import { defaultClaudeDir, prepareClaudeProfileSwitch } from './claude-session-migrate'
import { writeClaudeTranscript } from './claude-transcript-rebuild'
import { prepareCodexProfileSwitch } from './codex-session-migrate'
import {
  remoteProviderLoginPrompt,
  remoteProviderConfigDir,
  remoteCredentialFor,
  type RemoteCredential,
  type RemoteOwnAccount,
  checkRemoteProviderAuth,
} from './remote-gate'
import type { AgentType, FileDiffAttachment, ToolCall } from '@shared/types'
import { TOOL_OUTPUT_PREVIEW_CHARS } from '@shared/history-tool-previews'
import { fileDiffRowId, storedToolText, toolInputText, toolRowId } from '@shared/turn-activity'
import { isReasoningNoticeId } from '@shared/reasoning'
import {
  isQuietFileDiff,
  keepFileDiffsFromSetting,
  omitFileEditContent,
  SETTING_KEEP_FILE_DIFFS,
} from '@shared/file-diff-storage'
import { storedTaskNoticeId, taskNotificationText } from '@shared/synthetic-message'
import type {
  ProviderAdapter,
  ProviderKind,
  ProviderSession,
  RuntimeEvent,
  SessionStartOpts,
  ApprovalDecision,
  RuntimeMode,
} from './types'
import {
  validateUserMessageImages,
  type ProviderInstanceSwitchRequest,
  type UserTurnSubmissionResult,
  type UserTurnSubmissionV1,
  type UserTurnResolutionV1,
  type RuntimeFileEditedEvent,
} from '@shared/provider-events'
import { agentLabel, isAgentProvider, providerKindFor, toAgentProvider, type AgentProvider } from '@shared/types'
import { GENERIC_ACP_AGENTS, speaksAcp } from '@shared/acp-agents'
import {
  answeredHistory,
  buildHandoffPreamble,
  handoffBudgetChars,
  isHandoffSource,
  planTurnHandoff,
  stripHandoffPreamble,
} from '@shared/handoff'
import { saveHandoffTranscript } from './handoff-transcripts'
import { loadConversationHistory, storedConversationMessages, transcriptPathOf } from '../conversations/history'
import { catalogInstanceId, knownModels, peekCatalog, probeCatalog } from './catalog-probe'
import { pendingRequestKey, type PendingBlockingEvent } from '@shared/pending-requests'
import { turnPreviewLine } from '@shared/turn-preview'
import { formatUsageLimitMarker } from '@shared/usage-limit-row'
import { reapOrphanedClaudeChildrenOnce } from './claude-orphans'
import { readSkillFile, skillBody } from './skill-file'
import { withSavedImages } from '../attachments'

const log = createLogger('provider:registry')

/** What the agent is told when the user answers an approval card by sending a message. */
export const SEND_DECLINES_APPROVAL_REASON = 'The user sent a new message instead of answering this request.'

/** A child's session end this long after its usage-limited turn end is that limit, not a failure of its own. */
const LIMIT_EXIT_GRACE_MS = 2 * 60_000

/** How long the auto-move leaves an account's usage alone after it looked, per child. */
const AUTO_MOVE_CHECK_MS = 5 * 60_000

/** A child's events that can change its shown state, so its parent's view is read again. */
const HUB_VIEW_EVENTS: ReadonlySet<RuntimeEvent['type']> = new Set([
  'status',
  'turn.completed',
  'request.opened',
  'request.closed',
  'request.expired',
  'limit-resume.changed',
])

/** One dispatch result from several riders (fork summaries, child updates) on one user turn. */
/** One of this machine's own account rows, as `remoteCredentialFor` reads it. */
function remoteOwnAccount(instanceId: string | undefined): RemoteOwnAccount | null {
  if (!instanceId) return null
  const row = getProviderInstanceFull(instanceId)
  if (!row) return null
  return {
    agentType: row.agentType,
    enabled: row.enabled,
    authMode: row.authMode,
    envKeyCount: Object.keys(row.env).length,
    effectiveOauthDir: resolveEffectiveOauthDir(instanceId)?.effectiveOauthDir ?? null,
  }
}

function joinDispatched(
  providerText: string,
  parts: ReadonlyArray<Omit<DispatchedUserTurn, 'providerText'> | undefined>,
): DispatchedUserTurn | undefined {
  const present = parts.filter((p): p is Omit<DispatchedUserTurn, 'providerText'> => p !== undefined)
  if (present.length === 0) return undefined
  return {
    providerText,
    commitInTransaction: (db, acceptedAt) => {
      for (const p of present) p.commitInTransaction?.(db, acceptedAt)
    },
    afterCommit: (committed) => {
      for (const p of present) {
        try {
          p.afterCommit?.(committed)
        } catch (err) {
          log.error('a turn rider afterCommit hook failed', err)
        }
      }
    },
  }
}

/** "15:40" in the backend's own time zone, for wake summaries and refusals. */
const clockTime = (ms: number): string =>
  new Date(ms).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hour12: false })

function hubChatRef(id: string, fallbackTitle = 'Untitled'): HubChatRef {
  const conv = getConversationById(id)
  return {
    id,
    familyIds: threadFamilyIds(id),
    title: conv?.title ?? fallbackTitle,
    agentType: conv?.agent_type ?? 'claude-code',
    projectPath: conv?.project_path ?? '',
    worktreePath: conv?.worktree_path ?? null,
    updatedAt: conv?.updated_at ?? 0,
  }
}

/** An error's first line, short enough for a wake summary. */
function oneLine(text: string): string {
  const line = text.trim().split('\n')[0] ?? ''
  return line.length > 200 ? `${line.slice(0, 199)}…` : line
}

/** Old plus new content. A bigger card still streams live, but is not stored. */
const MIRRORED_FILE_DIFF_MAX_CHARS = 2 * 1024 * 1024

/** Realpath, or the input when the path does not exist (a deleted worktree). */
function realpathSyncOr(p: string): string {
  try {
    return realpathSync(p)
  } catch {
    return p
  }
}

type ProviderEventGate = {
  state: 'staging' | 'flushing' | 'committed' | 'discarded'
  events: RuntimeEvent[]
}

type ProviderCredentialSnapshot = {
  instanceId?: string
  instanceName?: string
  resolvedEnv: Record<string, string>
  resolvedOauthDir: string | null
  remoteConfigDir?: string
}

type StoppedSessionSnapshot = {
  descriptor: ProviderSession
  credentials: ProviderCredentialSnapshot
}

type AdapterModels = Awaited<ReturnType<NonNullable<ProviderAdapter['listModels']>>>

interface ParkedSession {
  /** Resolves once the old process is gone. Never rejects. */
  stopping: Promise<void>
  /** The options of the start under way, which tell it from a client's. */
  restart: SessionStartOpts | null
  waking: Promise<void> | null
}

export class ProviderRegistry implements PeerToolHost {
  private adapters: Map<ProviderKind, ProviderAdapter>
  private host: BackendHost
  /**
   * Per-session resolved adapter, so existing sessions stay pinned to the
   * adapter instance they started on even if we swap adapters at runtime.
   */
  private sessionAdapters = new Map<string, ProviderAdapter>()
  /** Working-tree root per session, captured at startSession for checkpointing. */
  private sessionCwd = new Map<string, string>()
  /** Last status published per live thread. Cleared with the session. */
  private sessionStatus = new Map<string, ProviderSession['status']>()
  /**
   * Threads whose running turn is compacting or being stopped: a peer steer
   * there is lost or lands in the wrong turn, so it queues (`peerDelivery`).
   * Cleared when the turn ends.
   */
  private readonly steerBlocked = new Set<string>()
  /** Threads compacting now (status `compacting`, or a `/compact` turn just sent): the user's steers queue. */
  private readonly compactingThreads = new Set<string>()
  /** The last `session.provider` published per thread, re-sent with a mode change. */
  private sessionIdentity = new Map<string, Extract<RuntimeEvent, { type: 'session.provider' }>>()
  /** Mode a held message was sent with, by its chat row id: it applies only when that message starts. */
  private heldTurnModes = new Map<string, { threadId: string; mode: RuntimeMode }>()
  /** Descriptor per live thread, so a late-connecting client can adopt it. */
  private sessionDescriptors = new Map<string, ProviderSession>()
  /**
   * Approval/question/plan cards still open per thread, keyed by
   * `pendingRequestKey` (requestId, or planId for a plan). Filled from the
   * same event path that updates `sessionStatus` below, so a client that
   * reconnected after a resume gap or reloaded the window can ask what it is
   * missing instead of waiting on a card that will never arrive as a live
   * event again. See `getPendingRequests` and `ProviderChannels.GET_PENDING_REQUESTS`.
   */
  private pendingRequests = new Map<string, Map<string, PendingBlockingEvent>>()
  /** Exact credentials/config location used by the live adapter. Kept private
   * so a failed rotation can restore the same identity even if DB rows change. */
  private sessionCredentials = new Map<string, ProviderCredentialSnapshot>()
  /** Fences callbacks by provider-process execution, not conversation id. A
   * stopped source and its replacement intentionally share a thread id. */
  private sessionEpochs = new Map<string, number>()
  private nextSessionEpoch = 0
  /** Worktree list cache per repo folder (10s TTL, failures negatively
   *  cached, refs realpath-normalized once at fill). Drift state lives in
   *  the watcher, turn-scoped. */
  private worktreeCache = new Map<string, { at: number; refs: WorktreeRef[]; inflight?: Promise<WorktreeRef[]> }>()
  /**
   * Relocation transaction. Constructed in `registerHandlers`, because it
   * needs the same local `startSession`/`stopSession` closures the profile
   * switch uses - those ARE the drain and rollback boundary, and a second
   * implementation of them would be a second set of bugs.
   */
  private executionRoot: ExecutionRootCoordinator | null = null

  /** Provider events staged while a relocation is mid-flight, per thread. */
  private relocationGates = new Map<string, ProviderEventGate>()

  private driftWatcher = new DriftWatcher(
    (folder, fresh) => this.listWorktrees(folder, fresh),
    (p) => realpathOrAncestor(p),
  )

  /**
   * Derives per-file diff cards from git checkpoints around each turn -
   * provider-agnostic, so Claude / Codex / OpenCode all surface edits the
   * same way in chat.
   */
  private readonly checkpoints: CheckpointTracker
  private readonly atomicTurnSubmission: Pick<AtomicUserTurnSubmission, 'submit'> &
    Partial<Pick<AtomicUserTurnSubmission, 'resolve'>>
  /** Provider startup shared by every client that reaches a thread before its adapter exists. */
  private startingSessions = new Map<string, Promise<ProviderSession>>()
  /** Threads whose user pressed Stop while their session was still starting. */
  private stopRequestedDuringStart = new Set<string>()
  private managedSessionStarter: ((opts: SessionStartOpts) => Promise<ProviderSession>) | null = null
  /**
   * Moves waiting for a child's running turn to end (`move_child` mid-turn,
   * and the auto-move), by child root id. Dropped when the child stops.
   */
  private readonly pendingMoves = new Map<string, { parentId: string; targetId: string }>()
  /** When the auto-move last read a child's account, by child root id. */
  private readonly autoMoveChecks = new Map<string, number>()
  /** Children `move_child` is moving, with the slot they take on the target account. */
  private readonly movingChildren = new Map<string, HubRunningChild>()
  /** Account switches per child id, so a Limited update stored across one is not kept. */
  private readonly childAccountSwitches = new Map<string, number>()
  /** The SWITCH_INSTANCE handler, for `move_child`. Set with the handlers. */
  private instanceSwitcher:
    | ((
        threadId: string,
        input: ProviderInstanceSwitchRequest,
        options?: { allowHeldQueue?: boolean },
      ) => Promise<{ ok: boolean; message?: string }>)
    | null = null
  private switchingSessions = new Set<string>()
  /** Turns that have claimed a thread but have not crossed the provider
   * boundary yet. Counted because Claude/Codex may accept more than one queued
   * turn; a Set would release the switch guard when only the first prepared. */
  private preparingTurns = new Map<string, number>()

  private beginPreparingTurn(threadId: string): void {
    this.preparingTurns.set(threadId, (this.preparingTurns.get(threadId) ?? 0) + 1)
  }

  private finishPreparingTurn(threadId: string): void {
    const remaining = (this.preparingTurns.get(threadId) ?? 0) - 1
    if (remaining > 0) this.preparingTurns.set(threadId, remaining)
    else this.preparingTurns.delete(threadId)
  }

  /**
   * Event bus that decouples adapter event emission from the consumer.
   * Other consumers subscribe without touching adapters.
   */
  readonly bus: RuntimeEventBus
  /** Unsubscribe fn for the renderer bridge subscription. */
  private rendererUnsub: (() => void) | null = null

  // `adapters` is injectable for tests (e.g. a mock echo provider exercising
  // the full path over a WsHost); production passes none and gets the real set.
  constructor(
    host: BackendHost,
    adapters?: Map<ProviderKind, ProviderAdapter>,
    _turnAcceptance?: DurableTurnAcceptance,
    atomicTurnSubmission?: Pick<AtomicUserTurnSubmission, 'submit'> &
      Partial<Pick<AtomicUserTurnSubmission, 'resolve'>>,
    // Tests that inject adapters get no MCP server unless they pass one, so
    // they neither listen on a port nor write the bridge into the data dir.
    switchboardMcp: SwitchboardMcpServer | null = adapters ? null : switchboardMcpServer(),
    // Same rule for the card store: injected adapters mean a test, which gets
    // an in-memory store unless it passes one.
    approvalStore: ApprovalCardStore<AgentWritePlan> = adapters ? memoryApprovalCardStore() : sqliteApprovalCardStore(),
    // Tests get none unless they pass one.
    queuedRows: QueuedTurnRowStore | null = adapters ? null : sqliteQueuedTurnRowStore(() => getDb()),
    turnCheckpoints: TurnCheckpointStore | null = adapters ? null : sqliteTurnCheckpointStore(() => getDb()),
    heldPeerStore: HeldPeerMessageStore = adapters ? memoryHeldPeerMessageStore() : sqliteHeldPeerMessageStore(),
    limitResume = !adapters,
    secretStore: SecretStore | null = adapters ? null : new SecretStore({ root: secretsRootDir() }),
  ) {
    this.secretStore = secretStore
    this.secretStore?.setOnExpired((row) => this.secretFileExpired(row.id))
    this.secretStore?.start()
    this.heldPeerStore = heldPeerStore
    try {
      for (const m of heldPeerStore.all()) this.heldPeerMessages.set(m.id, m)
    } catch (err) {
      log.error('could not read held peer messages; they stay in the store until it can be read', err)
    }
    this.switchboardMcp = switchboardMcp
    this.approvalStore = approvalStore
    this.queuedRows = queuedRows
    this.mirrorTransaction = adapters ? (write) => write() : (write) => getDb().transaction(write)()
    this.checkpoints = new CheckpointTracker({ store: turnCheckpoints })
    this.sweepQueuedRowsFromEarlierLaunch()
    this.agentApprovals = new AgentApprovalBroker({
      publish: (event) => this.publish(event),
      sameChat: (a, b) => a === b || resolveRootThreadId(a) === resolveRootThreadId(b),
      store: approvalStore,
      secrets: { redactor: secretRedactor, scope: secretScope },
      onClosed: (card, close, response) => {
        this.reportAgentCard(card, close, response).catch((err) =>
          log.error(`reporting approval card ${card.requestId} failed`, err),
        )
      },
    })
    activeRegistry = this
    this.host = host
    // Every session start waits for it: a CLI left by a crashed or restarted
    // backend would otherwise run beside the one a resumed chat starts.
    this.orphanReap = adapters ? Promise.resolve(0) : reapOrphanedClaudeChildrenOnce()
    // SB_DEMO_ADAPTER=1 swaps in the scripted adapter so the tour recorder
    // (videos/capture-tour.mjs) can capture agent-driven scenes without
    // credentials. Never set by a normal launch.
    this.adapters =
      adapters ??
      (process.env.SB_DEMO_ADAPTER === '1'
        ? demoAdapters()
        : new Map<ProviderKind, ProviderAdapter>([
            ['claude', new ClaudeAdapter()],
            ['codex', new CodexAdapter()],
            ['opencode', new OpencodeAdapter()],
            ...GENERIC_ACP_AGENTS.map((agent) => [agent, new AcpAdapter(genericAcpLaunchConfig(agent))] as const),
          ]))
    const turnStore = new SqliteTurnAcceptanceStore(() => getDb())
    // Names a new chat from its first turn. It hears about that turn twice:
    // here, when the turn writes the chat's seed title, and at the turn's end.
    this.chatTitler = new ChatTitler({
      rootId: (id) => resolveRootThreadId(id),
      firstTurn: (chatId) => firstTurnFromRows(getMessagesForConversation(chatId)),
      chatRows: (chatId) => titleRowsFromMessages(getMessagesForConversation(chatId)),
      currentTitle: (chatId) => getConversationTitle(chatId),
      runners: (choice) => titleRunners(choice),
      settings: () => ({
        enabled: generateTitlesChoice(getSetting(GENERATE_TITLES_SETTING)),
        model: getSetting(TITLE_MODEL_SETTING) ?? TITLE_MODEL_AUTO,
      }),
      broadcast: (chatId) => {
        broadcastConversationTitle(this.host, chatId)
        this.host.emit(AppChannels.CONVERSATIONS_CHANGED)
      },
    })
    this.atomicTurnSubmission =
      atomicTurnSubmission ??
      new AtomicUserTurnSubmission({
        store: turnStore,
        publish: (event) => this.publish(event),
        onChatSeeded: (chatId) => {
          this.chatTitler.onChatSeeded(chatId)
          // The chat has a name for the first time: every client shows it now
          // rather than at its next list read.
          broadcastConversationTitle(this.host, chatId)
        },
      })
    this.bus = new RuntimeEventBus()
    this.rendererUnsub = this.bus.subscribe((event) => this.forwardToRenderer(event))
    this.bridgeReads = new BridgeReadService({
      machineId: () => hubInstallId(),
      live: {
        status: (chatId) => this.liveChatStatus(chatId),
        busy: (chatId) => this.isBusy(chatId),
        pending: (chatId) => this.getPendingRequests(chatId),
      },
      agentAvailable: (agent) => this.agentRunsHere(agent),
      // One reader for the process: its held git and pull request reads only
      // work while the same deps serve every poll.
      evidence: bridgeEvidenceReader(readPullRequestForBridge),
    })
    this.bus.subscribe((event) => this.bridgeReads.noteEvent(event))
    this.bridgeChecks = new BridgeCheckService({
      enabled: () => this.instinctBridgeOn(),
      allowed: () => this.bridgeReads.allowed(hubInstallId()),
      now: () => Date.now(),
    })
    setBridgeCheckService(this.bridgeChecks)
    this.bus.subscribe((event) => this.bridgeChecks.noteEvent(event))
    this.bridgeDelivery = new BridgeDeliveryService(this.bridgeDeliveryHost(), this.bridgeReads)
    // Invalid mirror edits are fs-watch findings with no tool result to ride
    // on - surface them in chat as error events through this registry's bus.
    notebookManager.setPublisher((event) => this.publish(event))
    this.limitResumer = limitResume ? new LimitResumer(this.limitResumeHost()) : null
    this.limitResumer?.start()
    this.idleCompactor = limitResume ? new IdleCompactor(this.idleCompactorHost()) : null
    this.hubStarter = new HubStarter(this.hubStartHost(), (key) => getSetting(key))
    this.hubSettler = new HubSettler(this.hubSettleHost())
    this.hubWakes = new HubWakeScheduler(this.hubWakeHost())
    this.hubSampler = adapters
      ? null
      : new HubResourceSampler({
          targets: () =>
            this.hubChildrenOn()
              ? listHubChildrenInPhase('open').map((c) => ({ childId: c.childId, parentId: c.parentId }))
              : [],
          agentPid: (threadId) => this.switchboardMcp?.agentPid(this.liveSessionId(threadId) ?? threadId) ?? null,
          appMetrics,
        })
    if (!adapters) {
      try {
        this.hubStarter.recoverInterrupted()
      } catch (err) {
        log.error('could not recover child chats cut off mid-start', err)
      }
    }
    this.idleReaper = new IdleAgentReaper(this.idleAgentHost())
    this.syncLineageLinks()
    this.hubSampler?.start()
    this.hubWakes.start()
    if (!adapters) pruneAckedHubOutbox()
    if (!adapters) this.idleReaper.start()
    // Last: an expired card publishes request.closed, which reads the bus and the hub fields.
    this.agentApprovals.expireOld()
  }

  /**
   * One lineage edge per open child and its parent (`PeerLinkBook.syncLineage`),
   * none with the flag off. Run at startup and whenever a child row changes.
   */
  private syncLineageLinks(): void {
    let pairs: Array<[string, string]> = []
    try {
      if (this.hubChildrenOn())
        // A child on another machine too: its messages are charged to this edge when they are imported.
        pairs = [
          ...listHubChildrenInPhase('starting', { includeRemote: true }),
          ...listHubChildrenInPhase('open', { includeRemote: true }),
        ].map((c) => [c.parentId, c.childId])
    } catch (err) {
      log.warn('could not read open child chats; keeping the lineage links as they are', err)
      return
    }
    const changed = this.peerLinks.syncLineage(pairs, Date.now())
    if (changed.length > 0) log.info('lineage links synced', { open: pairs.length, changed: changed.length })
  }

  private secretRequestOn(): boolean {
    if (!this.secretStore) return false
    try {
      return agentSecretRequestEnabled(process.env, getSetting)
    } catch (err) {
      log.warn('could not read the agent_secret_request flag; it counts as off', err)
      return false
    }
  }

  /** The Device panel's service while agents may use it (flag `device_agents`), on a desktop backend. */
  private agentDevices() {
    try {
      return deviceAgentsEnabled(process.env, getSetting) ? deviceService() : null
    } catch (err) {
      log.warn('could not read the device_agents flag; it counts as off', err)
      return null
    }
  }

  /** The renderer `preview_visual` draws with: flag `agent_visual_preview` on, on a desktop backend. */
  private visualPreviewRender() {
    try {
      return agentVisualPreviewEnabled(process.env, getSetting) ? visualPreviewRenderer() : null
    } catch (err) {
      log.warn('could not read the agent_visual_preview flag; it counts as off', err)
      return null
    }
  }

  /**
   * A bridge steer would be lost or land wrong: the turn is compacting or
   * stopping, or the provider has not sent its first event or reply yet (an
   * adapter whose provider has not taken the first turn runs a steer as a
   * turn of its own).
   */
  private sessionCanSteer(adapter: ProviderAdapter, threadId: string): boolean {
    return adapter.canSteerSession ? adapter.canSteerSession(threadId) : canSteer(adapter.provider)
  }

  private hasOpenApprovalOrQuestion(threadId: string, adapter?: ProviderAdapter): boolean {
    if (adapter?.hasPendingRequest?.(threadId)) return true
    return this.getPendingRequests(threadId).some((e) => e.type === 'request.opened' || e.type === 'question.asked')
  }

  private bridgeSteerBlocked(threadId: string): boolean {
    const adapter = this.sessionAdapters.get(threadId)
    if (adapter && !this.sessionCanSteer(adapter, threadId)) return true
    if (adapter && speaksAcp(adapter.provider) && this.hasOpenApprovalOrQuestion(threadId, adapter)) return true
    return this.steerBlocked.has(threadId) || this.firstEventSpans.has(threadId) || this.firstContentSpans.has(threadId)
  }

  /** The agent's adapter is installed on this machine. */
  private async agentRunsHere(agent: AgentType): Promise<boolean> {
    const provider = providerKindFor(agent)
    return (await this.getAdapter(provider)?.isAvailable()) === true
  }

  /** Owner delivery through the registry's own start, atomic acceptance, queue and Stop paths. */
  private bridgeDeliveryHost(): BridgeDeliveryHost {
    return {
      enabled: () => this.instinctBridgeOn(),
      machineId: () => hubInstallId(),
      liveThread: (chatId) => this.liveSessionId(chatId),
      starting: (threadId) => this.startingSessions.has(threadId),
      startSession: (opts) => this.startManagedSession(opts),
      submitTurn: (input) => this.submitManagedUserTurn(input, { steerFallback: true }),
      provider: (threadId) => this.sessionAdapters.get(threadId)?.provider ?? null,
      midTurn: (threadId) => this.hasOutstandingTurn(threadId),
      steerBlocked: (threadId) => this.bridgeSteerBlocked(threadId),
      busy: (chatId) => this.isBusy(chatId),
      running: (chatId) => threadFamilyIds(chatId).some((id) => this.runningOrPreparing(id)),
      chatMode: (chatId) => this.chatRuntimeMode(chatId),
      isOpenChild: (chatId) => this.hubStarter.isOpenChild(chatId),
      agentAvailable: (agent) => this.agentRunsHere(agent),
      interrupt: (threadId) => this.interruptChat(threadId),
      queuedTurns: (threadId) => this.listQueuedTurns(threadId),
      cancelQueuedTurn: (threadId, messageId) => this.actOnQueuedTurn('cancel', threadId, messageId),
      renameChat: (chatId, title) => this.renameChatForAgent(chatId, title),
    }
  }

  /**
   * A title an agent was asked for: stored as the user's, and told to every
   * client. A chat that already carries that name is `unchanged`, which is not
   * a failure: the owner asking twice, or a retry under a fresh key, must not
   * read as "that chat is gone".
   */
  private renameChatForAgent(chatId: string, title: string): RenameOutcome {
    if (getConversationTitle(chatId) === null) return 'missing'
    if (!updateConversationTitle(chatId, title)) return 'unchanged'
    this.host.emit(AppChannels.CONVERSATIONS_CHANGED)
    broadcastConversationTitle(this.host, chatId)
    return 'renamed'
  }

  /** Root chats whose agent called `settle_chat` in the turn that runs now. */
  private readonly settleAfterTurn = new Set<string>()

  private settleBlockedBy(chatId: string): SettleBlock {
    if (listHubChildren(chatId).length > 0) return 'children'
    return this.needsUser(chatId) ? 'needs_user' : null
  }

  /**
   * Keeps or drops the agent's `settle_chat` request, and settles the chat at
   * the end of its turn. A new user message means there is more to do; a turn
   * that failed or hit a limit is news the user must see.
   */
  private settleOnRequest(event: RuntimeEvent): void {
    if (this.settleAfterTurn.size === 0) return
    const ended = event.type === 'turn.completed' || (event.type === 'status' && event.status === 'idle')
    const dropped =
      event.type === 'user.message' ||
      event.type === 'error' ||
      (event.type === 'turn.completed' && !!event.limit) ||
      (event.type === 'status' && (event.status === 'stopped' || event.status === 'error'))
    if (!ended && !dropped) return
    const chatId = resolveRootThreadId(event.threadId)
    if (!this.settleAfterTurn.has(chatId)) return
    // A background subagent works on after the turn; its report starts another one, whose end settles.
    if (!dropped && (this.isBusy(chatId) || this.hubSubagents.runningOf(event.threadId) > 0)) return
    this.settleAfterTurn.delete(chatId)
    if (dropped) return
    try {
      const blocked = this.settleBlockedBy(chatId)
      if (blocked) log.info(`the agent's settle of ${chatId} was dropped at its turn end: ${blocked}`)
      else storeConversationSettled(this.host, chatId, Date.now(), { byAgent: true })
    } catch (err) {
      log.warn(`settling ${chatId} for its agent failed`, err)
    }
  }

  /** The bridge's typed services, for the relay's command dispatcher (the same ones the local tools call). */
  bridgeServices(): { reads: BridgeReadService; delivery: BridgeDeliveryService } {
    return { reads: this.bridgeReads, delivery: this.bridgeDelivery }
  }

  /** Active bridge groups, for the stop service. Works with the flag off: stops cover existing origins. */
  bridgeActiveGroups(sources?: readonly BridgeOriginSource[]): string[] {
    return this.bridgeDelivery.activeGroups(sources)
  }

  bridgeStopGroups(sources?: readonly BridgeOriginSource[]): Promise<{ stopped: string[]; unconfirmed: string[] }> {
    return this.bridgeDelivery.stopGroups(sources)
  }

  private instinctBridgeOn(): boolean {
    try {
      return instinctBridgeEnabled(process.env, getSetting)
    } catch (err) {
      log.warn('could not read the instinct_bridge flag; it counts as off', err)
      return false
    }
  }

  /** The live session's current status for any id of the chat, or null when none runs. */
  private liveChatStatus(threadId: string): ProviderSession['status'] | null {
    const id = this.liveSessionId(threadId)
    return id === null ? null : (this.sessionStatus.get(id) ?? this.sessionDescriptors.get(id)?.status ?? null)
  }

  /**
   * A chat an agent started with start_chat tells that agent's chat, once, when
   * its first turn settles (nothing queued, no open card): a short hub update
   * through the wake path, which waits for the caller to be idle. The claim is
   * stored, so a restart or a later turn never sends a second one.
   */
  private wakeStartChatCaller(threadId: string, limited: boolean): void {
    if (this.hasOutstandingTurn(threadId) || this.hasOpenApprovalOrQuestion(threadId) || !this.hubChildrenOn()) return
    const chatId = resolveRootThreadId(threadId)
    let callerId: string | null
    try {
      callerId = claimBridgeCallerWake(chatId)
    } catch (err) {
      log.warn(`could not read the start_chat caller of ${chatId}`, err)
      return
    }
    if (!callerId) return
    const ended = limited ? 'Its first turn stopped on a usage limit.' : 'Its first turn ended.'
    try {
      this.hubWakes.record({
        parentId: callerId,
        childId: chatId,
        kind: 'report',
        summary: `A chat you started with start_chat. ${ended} Read it with read_chat, chat "${chatId}".`,
        pointer: null,
      })
      log.info('start_chat caller woken', { chatId, callerId, limited })
    } catch (err) {
      log.error(`could not store the wake for the start_chat caller of ${chatId}`, err)
    }
  }

  private hubChildrenOn(): boolean {
    try {
      return hubChildrenEnabled(process.env, getSetting)
    } catch (err) {
      log.warn('could not read the hub_children flag; it counts as off', err)
      return false
    }
  }

  /**
   * `list_machines` is offered only on the desktop's own backend (a VM's
   * parent starts children on its own machine), once the desktop has handed
   * over its hub client, and while `hub_remote_children` is on.
   */
  private listMachinesOffered(): boolean {
    if (process.env.SWITCHBOARD_REMOTE || !this.remoteHubClients) return false
    return this.hubRemoteChildrenOn()
  }

  private hubRemoteChildrenOn(): boolean {
    try {
      return hubRemoteChildrenEnabled(process.env, getSetting)
    } catch (err) {
      log.warn('could not read the hub_remote_children flag; it counts as off', err)
      return false
    }
  }

  private hubStartHost() {
    return {
      createWorktree: hubWorktreeCreator,
      startSession: (opts: SessionStartOpts) => this.startManagedSession(opts),
      submitTurn: (input: UserTurnSubmissionV1) => {
        this.hubNotes.task(resolveRootThreadId(input.threadId))
        return this.submitManagedUserTurn(input)
      },
      openCard: (input: { threadId: string; parentId: string; detail: string; plan: HubBatchPlan }) =>
        this.agentApprovals.open({
          threadId: input.threadId,
          chatId: input.parentId,
          toolName: START_CHILDREN_TOOL,
          detail: input.detail,
          plan: input.plan,
        }),
      // Its blocked wake is written: the stop adds no wake of its own.
      stopChild: async (childId: string) => {
        this.hubNotes.tell(childId)
        await this.stopChildSession?.(this.liveSessionId(childId) ?? childId)
      },
      changed: (parentId: string) => {
        this.publishHubChange(parentId, true)
        // A failed or blocked wake may have been written.
        this.hubWakes.poke(parentId)
      },
      // Only children that count toward the cap: a failed start is not one of them.
      finishedChildren: (parentId: string) =>
        this.hubSettler.settleable(parentId).ready.filter((c) => isOpenChildPhase(c.phase)).length,
      remoteChildren: () => ({ flagOn: this.hubRemoteChildrenOn(), onVm: !!process.env.SWITCHBOARD_REMOTE }),
      machineEntries: () => this.remoteHubClients?.entries() ?? Promise.resolve([]),
      startRemoteChild: (machineId: string, request: HubRemoteStartRequest) => {
        if (!this.remoteHubClients) return Promise.reject(new Error('This backend has no hub client.'))
        return this.remoteHubClients.invoke(machineId, HubRemoteChannels.START_CHILD, request)
      },
      remoteMachineState: (machineId: string) => this.remoteHubClients?.machineState(machineId) ?? 'offline',
      remoteStopping: (childId: string) => {
        const row = getHubChild(childId)
        return !!row && this.hubRemote?.isStopping(row) === true
      },
      outboxAdded: () => this.notifyHubOutbox(),
      modelCatalog: (agent: AgentProvider, instanceId: string | null) => knownModels(agent, instanceId),
      accountsOf: (agent: AgentProvider) =>
        listProviderInstances()
          .filter((i) => i.enabled && i.agentType === agent)
          .map((i) => i.id),
    }
  }

  /** The model a hub parent runs now: the live session's, else the stored one while it belongs to this agent. */
  private parentModelForHub(threadId: string, chatId: string, agent: AgentProvider): string | null {
    const live = this.sessionDescriptors.get(threadId)?.model
    if (live) return live
    return getConversationAgentType(chatId) === agent ? getConversationModel(chatId) : null
  }

  /** A child here wrote an outbox item for its parent on another machine: hub clients pull it. */
  private notifyHubOutbox(): void {
    this.host.emit(HubRemoteChannels.OUTBOX)
  }

  private hubSettleHost(): HubSettleHost {
    return {
      sessionFacts: (childId) => {
        const live = this.liveSessionId(childId)
        return {
          running: !!live && (this.hasOutstandingTurn(live) || this.sessionStatus.get(live) === 'running'),
          cards: this.getPendingRequests(live ?? childId).length,
          queued: live ? this.queuedTurns.list(live).length : 0,
        }
      },
      agentPid: (childId) => {
        const live = this.liveSessionId(childId)
        return live ? (this.switchboardMcp?.agentPid(live) ?? null) : null
      },
      stop: async (childId) => {
        await this.stopHubChild(childId, 'parent')
        const live = this.liveSessionId(childId)
        if (live) await this.stopChildSession?.(live)
      },
      changed: (parentId) => this.publishHubChange(parentId, true),
      forget: (childId) => this.hubStarter.forget(childId),
      remote: {
        available: (child) => this.remoteControlOf(child) !== null,
        machineName: (child) => this.hubRemote?.machineName(child) ?? child.machineId ?? 'another machine',
        settle: (child, parentHead) => {
          const control = this.remoteControlOf(child)
          if (!control) return Promise.reject(new Error(HUB_REMOTE_STOP_LATER_TEXT))
          return control.settle(child, parentHead)
        },
      },
    }
  }

  /**
   * An archive of a parent: each machine with any of its children, settled
   * ones too (the settle before an archive settles them all), stops all of
   * them there (`hub-remote:stop-all`, idempotent, kept pending while that
   * machine is not connected). A failure is logged; the archive goes on.
   */
  private async stopRemoteChildrenForArchive(parentId: string): Promise<void> {
    const machines = new Set(
      listHubChildren(parentId, { includeSettled: true }).flatMap((c) =>
        c.machineId && this.remoteControlOf(c) ? [c.machineId] : [],
      ),
    )
    await Promise.all(
      [...machines].map(async (machineId) => {
        try {
          const r = await this.hubRemote!.stopAll(machineId, parentId)
          log.info('children on another machine stopped with their archived parent', { parentId, machineId, ...r })
        } catch (err) {
          log.warn(`could not stop the children of ${parentId} on machine ${machineId}`, err)
        }
      }),
    )
  }

  /** Unsettled children of a parent, less those whose machine has a settle or stop-all waiting for them. */
  private unsettledChildren(parentId: string): HubChildRow[] {
    return listHubChildren(parentId).filter((c) => !c.machineId || !this.remoteControlOf(c)?.isSettling(c))
  }

  /** The control of a child on another machine, while the flag is on and its backend takes the control channels. */
  private remoteControlOf(child: Pick<HubChildRow, 'machineId'>): HubRemoteControl | null {
    const control = this.hubRemote
    return control && this.hubRemoteChildrenOn() && control.available(child) ? control : null
  }

  /** The folder a parent's git runs in: its live session's, else its worktree or project. */
  private parentCwd(parentId: string): string {
    const live = this.liveSessionId(parentId)
    const conv = getConversationById(parentId)
    return (live && this.sessionCwd.get(live)) || conv?.worktree_path || conv?.project_path || ''
  }

  /**
   * `settle_children` and an archive of a parent: in ask and plan modes one
   * card (approving it runs the settle, and for an archive then archives the
   * parent); in the modes above, the settle runs now with a result row.
   */
  private async settleChildren(
    parentId: string,
    archiveParent: boolean,
    childIds?: readonly string[],
  ): Promise<{ status: 'card' | 'done' | 'refused'; text: string }> {
    const root = resolveRootThreadId(parentId)
    const live = this.liveSessionId(root)
    const cwd = this.parentCwd(root)
    // An archive needs every child gone; a settle of its own takes the ids it
    // was given, or the finished children only.
    const chosen = archiveParent ? { only: undefined, note: '' } : this.settleSelection(root, childIds)
    if ('refused' in chosen) return { status: 'refused', text: chosen.refused }
    const { only, note } = chosen
    const withNote = (text: string) => (note ? `${text}\n${note}` : text)
    if (hubNeedsCard(this.chatRuntimeMode(live ?? root))) {
      // The plan awaits git: a second call meanwhile must not open a second card.
      if (this.settleCardsOpening.has(root))
        return { status: 'refused', text: 'A settle card for these children is being opened. Do not send it again.' }
      const open = this.agentApprovals.pendingEvents(root).find((e) => e.toolName === SETTLE_CHILDREN_TOOL)
      // That card does not archive: an archive asks for it to be approved first.
      if (open && archiveParent && !open.hubSettle?.archiveParent)
        return {
          status: 'refused',
          text: 'This chat has child chats and a settle card waits in it. Approve it, then archive the chat again.',
        }
      if (open)
        return {
          status: 'card',
          text: `A settle card already waits for the user (card ${open.requestId}). Do not send it again.`,
        }
      this.settleCardsOpening.add(root)
      let view: HubSettleView
      try {
        view = await this.hubSettler.plan(root, cwd, archiveParent, only)
      } finally {
        this.settleCardsOpening.delete(root)
      }
      // Only children on machines that cannot settle them: a card with no rows would settle nothing.
      const remote = view.rows.length === 0 ? remoteSettleRefusal(root, (c) => this.remoteControlOf(c) !== null) : null
      if (remote) return { status: 'refused', text: remote }
      const opened = this.agentApprovals.open({
        threadId: live ?? root,
        chatId: root,
        toolName: SETTLE_CHILDREN_TOOL,
        detail: hubSettleDetail(view),
        plan: { kind: 'hub-settle', parentId: root, view },
      })
      if (!opened.ok) return { status: 'refused', text: opened.message }
      return {
        status: 'card',
        text: withNote(
          `Queued for the user's approval (card ${opened.requestId}). The children are settled when the user ` +
            'approves; you get a message in this chat with the result. Do not send it again.',
        ),
      }
    }
    const result = await this.hubSettler.run(root, cwd, 'auto', only)
    if (!result.ok) return { status: 'refused', text: withNote(result.text) }
    // A settle_children call's own tool row says what it did (`hubToolResultLine`); only an archive leaves a row.
    if (!archiveParent) return { status: 'done', text: withNote(result.text) }
    const at = Date.now()
    const messageId = `hubsettle_${at}_${++this.savedMessageSeq}`
    const content = formatApprovalResultMarker({
      requestId: messageId,
      title: 'Settle child chats',
      outcome: 'done',
      text: result.text,
      delivery: 'none',
    })
    try {
      saveMessageIfAbsent(messageId, root, 'system', content, undefined, undefined, at)
      this.publish({ type: 'approval.result', threadId: live ?? root, messageId, requestId: messageId, content, at })
    } catch (err) {
      log.warn(`could not store the settle row of ${root}`, err)
    }
    return { status: 'done', text: withNote(result.text) }
  }

  /**
   * Which children a `settle_children` call takes: the ids it names, else the
   * finished ones. `note` names what it leaves open and why; a call that would
   * settle nothing is refused with the same list, so the agent can name an id.
   */
  private settleSelection(
    root: string,
    childIds?: readonly string[],
  ): { only: ReadonlySet<string>; note: string } | { refused: string } {
    const listed = (rows: Array<{ title: string; why: string }>) => rows.map((r) => `${r.title} (${r.why})`).join('; ')
    if (childIds?.length === 0)
      return { refused: 'Give the childId of a child to settle, or leave childIds out to settle the finished ones.' }
    if (childIds) {
      const unsettled = new Set(listHubChildren(root).map((c) => c.childId))
      const unknown = childIds.filter((id) => !unsettled.has(resolveRootThreadId(id)))
      if (unknown.length > 0)
        return {
          refused: `Not a child of this chat, or already settled: ${unknown.join(', ')}. list_children shows the ids.`,
        }
      return { only: new Set(childIds.map((id) => resolveRootThreadId(id))), note: '' }
    }
    const { ready, skipped } = this.hubSettler.settleable(root)
    if (ready.length === 0)
      return {
        refused:
          skipped.length === 0
            ? 'This chat has no children to settle.'
            : `No child is finished, so none was settled: ${listed(skipped)}. Give settle_children the childId of one to end it anyway.`,
      }
    return {
      only: new Set(ready.map((c) => c.childId)),
      note: skipped.length > 0 ? `Left open: ${listed(skipped)}.` : '',
    }
  }

  /**
   * An archive of a chat with unsettled children (flag on) settles them first.
   * Null: archive it now. Otherwise why not yet (a settle card opened, or the settle was refused).
   */
  /** The user asked for this chat's title again. Null when it started. */
  regenerateTitle(conversationId: string): Promise<string | null> {
    return this.chatTitler.regenerate(conversationId)
  }

  async settleBeforeArchive(conversationId: string): Promise<string | null> {
    if (!this.hubChildrenOn()) return null
    const root = resolveRootThreadId(conversationId)
    if (this.unsettledChildren(root).length === 0) return null
    const r = await this.settleChildren(root, true)
    if (r.status === 'done') {
      await this.stopRemoteChildrenForArchive(root)
      return null
    }
    return r.status === 'card'
      ? 'This chat has child chats. Approve the settle card in the chat: it settles them, then archives the chat.'
      : r.text
  }

  private hubWakeHost(): HubWakeHost {
    return {
      enabled: () => this.hubChildrenOn(),
      liveThread: (parentId) => this.liveSessionId(parentId),
      // "Starting" and "between turns" count as busy: only a settled idle session takes a wake turn.
      idle: (threadId) =>
        this.sessionStatus.get(threadId) === 'idle' &&
        !this.preparingTurns.has(threadId) &&
        !this.hasOutstandingTurn(threadId) &&
        !this.switchingSessions.has(threadId) &&
        !this.executionRoot?.isRelocating(threadId),
      send: (threadId, body, requestId) => this.sendApprovalResultTurn(threadId, body, requestId, false),
      interrupt: async (threadId) => {
        await this.sessionAdapters.get(threadId)?.interruptTurn(threadId)
      },
      commitUpdate: (parentId, ids, revision, content, db = getDb()) => {
        const at = Date.now()
        const messageId = `hubupdate_${at}_${++this.savedMessageSeq}`
        db.transaction(() => {
          markHubWakesDelivered(ids, revision, db)
          if (!saveMessageIfAbsent(messageId, parentId, 'system', content, undefined, undefined, at))
            throw new Error(`the update row of ${parentId} was not stored`)
        })()
        return { messageId, at }
      },
      announce: (parentId, { messageId, at }, content) => {
        this.publish({
          type: 'approval.result',
          threadId: this.liveSessionId(parentId) ?? parentId,
          messageId,
          requestId: messageId,
          content,
          at,
        })
      },
      changed: (parentId) => this.publishHubChange(parentId),
      outboxAdded: () => this.notifyHubOutbox(),
    }
  }

  private idleAgentHost(): IdleAgentHost {
    return {
      chats: () => {
        const minutes = idleAgentStopMinutes(getSetting(IDLE_AGENT_STOP_SETTING))
        const children = this.reportedChildren()
        const childMinutes = children.size > 0 ? readHubSettings(getSetting).idleReapMinutes : null
        return [...this.sessionAdapters.keys()]
          .filter((threadId) => !this.parkedSessions.has(threadId))
          .map((threadId) => ({
            threadId,
            minutes: children.has(resolveRootThreadId(threadId)) ? childMinutes : minutes,
          }))
      },
      hold: (threadId) => this.idleHold(threadId),
      agentHolds: async (threadId) => {
        const adapter = this.sessionAdapters.get(threadId)
        const holds = (await adapter?.idleHolds?.(threadId)) ?? null
        // Read while the agent still runs: a stopped one cannot list them.
        if (adapter && holds?.length === 0) await this.keepAgentLists(adapter, threadId)
        return holds
      },
      agentPid: (threadId) => this.switchboardMcp?.agentPid(threadId) ?? null,
      toolTimes: (threadId) => this.agentToolTimes.get(threadId) ?? [],
      activity: (threadId) => this.agentEvents.get(threadId) ?? 0,
      park: (threadId, pids) => this.parkSession(threadId, pids),
    }
  }

  /** Open children whose last wake is a report: they keep their own idle time (`hub.idleReapMinutes`). */
  private reportedChildren(): Set<string> {
    const reported = new Set<string>()
    if (!this.hubChildrenOn()) return reported
    const open = listHubChildrenInPhase('open')
    // Stale ones too: a child that reported and then ran again is still a child that reported.
    const wakes = new Map(
      [...new Set(open.map((c) => c.parentId))].map((id) => [id, lastHubWakes(id, { includeStale: true })]),
    )
    for (const c of open) if (wakes.get(c.parentId)?.get(c.childId)?.kind === 'report') reported.add(c.childId)
    return reported
  }

  /** Why the registry says this chat is not idle, or null. What the agent itself runs is the adapter's to say. */
  private idleHold(threadId: string): string | null {
    const root = resolveRootThreadId(threadId)
    const descriptor = this.sessionDescriptors.get(threadId)
    if (!descriptor || this.parkedSessions.has(threadId)) return 'no_session'
    if (this.sessionStatus.get(threadId) !== 'idle') return 'not_idle'
    if (this.preparingTurns.has(threadId) || this.startingSessions.has(threadId)) return 'preparing'
    if (this.hasOutstandingTurn(threadId)) return 'turn'
    if (this.queuedTurns.list(threadId).length > 0) return 'queued'
    if ([...this.heldPeerMessages.values()].some((m) => m.targetRoot === root)) return 'held_message'
    if (this.getPendingRequests(threadId).length > 0) return 'card'
    if (this.compactingThreads.has(threadId)) return 'compacting'
    if (
      this.switchingSessions.has(threadId) ||
      this.executionRoot?.isRelocating(threadId) ||
      this.executionRoot?.hasQueued(threadId) ||
      this.pendingMoves.has(root) ||
      this.movingChildren.has(root) ||
      this.moveGate?.blocked(threadId)
    )
      return 'moving'
    if (this.limitResumer?.isResuming(root)) return 'limit_resume'
    if (this.hubSubagents.runningOf(threadId) > 0) return 'subagent'
    // An agent stores its session with its first turn, so before one there is nothing to resume.
    const ran = this.agentRanTurn.has(threadId) || this.sessionAdapters.get(threadId)?.resumedNativeSession?.(threadId)
    return descriptor.sessionId && ran ? null : 'no_resume'
  }

  /** What the idle check needs to know about each thread's agent. */
  private noteAgentWork(event: RuntimeEvent): void {
    const { threadId } = event
    if (!this.sessionAdapters.has(threadId)) return
    this.agentEvents.set(threadId, (this.agentEvents.get(threadId) ?? 0) + 1)
    if (event.type === 'turn.completed') {
      this.agentRanTurn.add(threadId)
      this.agentToolSeen.delete(threadId)
    }
    if (event.type !== 'tool.started' || this.agentToolSeen.has(threadId)) return
    this.agentToolSeen.add(threadId)
    this.agentToolTimes.set(threadId, [...(this.agentToolTimes.get(threadId) ?? []), Date.now()])
  }

  private forgetAgentWork(threadId: string): void {
    this.agentEvents.delete(threadId)
    this.agentToolSeen.delete(threadId)
    this.agentToolTimes.delete(threadId)
  }

  private async keepAgentLists(adapter: ProviderAdapter, threadId: string): Promise<void> {
    const read = async <T>(list?: Promise<T[]>): Promise<T[]> => {
      try {
        return (await list) ?? []
      } catch (err) {
        log.debug(`could not read a list of ${threadId} before its agent stops`, err)
        return []
      }
    }
    this.agentLists.set(threadId, {
      skills: await read(adapter.listSkills?.(threadId)),
      models: await read(adapter.listModels?.(threadId)),
    })
  }

  /**
   * Stops the agent process of an idle chat and keeps everything else: the
   * chat stays a live, idle session with its links, cards and status, and no
   * client is told. `wakeParked` starts the agent again.
   *
   * Everything up to the first await runs in the same step as the caller's
   * last check, so a message either was seen by that check or finds the
   * parked session and waits for the stop to end.
   */
  private parkSession(threadId: string, pids: number[]): Promise<{ killed: number }> {
    const adapter = this.sessionAdapters.get(threadId)
    const descriptor = this.sessionDescriptors.get(threadId)
    if (!adapter || !descriptor) return Promise.reject(new Error(`No session: ${threadId}`))
    descriptor.runtimeMode = adapter.runtimeModeOf?.(threadId) ?? descriptor.runtimeMode
    // The process's last events are its exit, not the chat's news.
    this.sessionEpochs.set(threadId, ++this.nextSessionEpoch)
    const stop = async (): Promise<{ killed: number }> => {
      try {
        await adapter.stopSession(threadId)
      } finally {
        this.switchboardMcp?.close(threadId)
        this.forgetAgentWork(threadId)
      }
      // The old process is gone before a new one may resume its session.
      return { killed: await killLeft(pids) }
    }
    const stopping = stop()
    this.parkedSessions.set(threadId, {
      stopping: stopping.then(
        () => undefined,
        (err) => log.warn(`the idle agent of ${threadId} did not stop cleanly`, err),
      ),
      restart: null,
      waking: null,
    })
    return stopping
  }

  /** The session of a parked chat, where a change waits for its next start. Null once an agent runs. */
  private async parkedDescriptor(threadId: string): Promise<ProviderSession | null> {
    const waking = this.parkedSessions.get(threadId)?.waking
    if (waking) await waking.catch((err) => log.debug(`a change of ${threadId} waited for a failed start`, err))
    return this.parkedSessions.has(threadId) ? (this.sessionDescriptors.get(threadId) ?? null) : null
  }

  /**
   * Starts the agent of a parked chat again, under the same account, model,
   * mode, effort and session. Every send awaits it before the message reaches
   * the adapter, so a message sent during the stop or the start waits, and
   * goes out once. Rejects when the agent cannot start: the chat stays parked
   * and the next message tries again.
   */
  private async wakeParked(threadId: string): Promise<void> {
    const parked = this.parkedSessions.get(threadId)
    if (!parked) return
    parked.waking ??= this.restartParked(threadId, parked).finally(() => {
      parked.waking = null
      parked.restart = null
    })
    await parked.waking
  }

  private async restartParked(threadId: string, parked: ParkedSession): Promise<void> {
    await parked.stopping
    const descriptor = this.sessionDescriptors.get(threadId)
    if (this.parkedSessions.get(threadId) !== parked || !descriptor) return
    const credentials = this.sessionCredentials.get(threadId)
    parked.restart = {
      threadId,
      provider: descriptor.provider,
      cwd: this.sessionCwd.get(threadId) ?? descriptor.cwd,
      model: descriptor.model,
      runtimeMode: descriptor.runtimeMode,
      reasoningEffort: descriptor.reasoningEffort,
      resumeSessionId: descriptor.sessionId,
      instanceId: credentials?.instanceId,
      remoteConfigDir: credentials?.remoteConfigDir,
    }
    const span = perfSpan('agent.idle-wake', { thread: threadId })
    try {
      await this.startManagedSession(parked.restart)
      this.parkedSessions.delete(threadId)
      span.end({ outcome: 'started' })
    } catch (err) {
      span.end({ outcome: 'failed' })
      this.switchboardMcp?.close(threadId)
      log.warn(`could not start the agent of ${threadId} again`, err)
      throw err
    }
  }

  /**
   * The start options of an open child whose session this process never ran:
   * after a restart its stored row is the only source. Null when the row cannot name a folder, when the child is
   * still starting (its launch owns the start) or when it runs elsewhere.
   */
  private storedChildStartOpts(childId: string): SessionStartOpts | null {
    if (!this.hubChildrenOn()) return null
    const child = getHubChild(childId)
    if (!child || child.phase !== 'open' || child.machineId) return null
    // An archived chat is out of the user's list; the auto-resume refuses one too.
    if (isConversationArchived(childId)) return null
    const row = getConversationById(childId)
    const root = getConversationExecutionRoot(childId)
    const cwd = root?.worktreePath ?? root?.projectPath ?? row?.project_path
    if (!row || !cwd) return null
    const stored = getConversationRuntimeMode(childId)
    // Never above its grant: the mode row is written even with no session
    // (`SET_RUNTIME_MODE`), and a restart must not widen what the child may do.
    const mode = grantedMode(isRuntimeMode(stored) ? stored : undefined, child.grantedMode)
    const model = getConversationModel(childId) ?? child.requestedModel
    const instanceId = getConversationProviderInstanceId(childId) ?? child.providerInstanceId
    return {
      threadId: childId,
      provider: providerKindFor(row.agent_type),
      cwd,
      runtimeMode: mode,
      ...(model ? { model } : {}),
      ...(row.session_id ? { resumeSessionId: row.session_id } : {}),
      ...(instanceId ? { instanceId } : {}),
    }
  }

  /**
   * A child this process never ran starts from its stored row for its parent's
   * message, so a restart does not leave an idle child nobody can wake. One
   * whose idle agent was stopped is still live here: the send wakes it
   * (`wakeParked`). Returns the id it runs under.
   */
  private async startStoredChild(childId: string, threadId: string): Promise<string> {
    // Before the stored row is read, so an ordinary message to a live child reads nothing.
    const live = this.liveSessionId(childId)
    if (live) return live
    const opts = this.storedChildStartOpts(childId)
    if (!opts) return threadId
    const span = perfSpan('hub.resume-reaped', { childId })
    try {
      await this.startManagedSession(opts)
      span.end({ outcome: 'started' })
    } catch (err) {
      span.end({ outcome: 'failed' })
      log.warn(`could not start child ${childId} from its stored row`, err)
      throw err
    }
    return this.liveSessionId(childId) ?? opts.threadId
  }

  /**
   * Stops one open child: its turn, its auto-resume, its cards and provider
   * requests, its held messages and its subagents. True when a turn ran.
   * A user's Stop and a parent's Stop tell the parent with a `stopped` wake;
   * `interrupt_child` does not, since the parent did it.
   */
  async stopHubChild(childId: string, by: 'user' | 'parent' | 'cascade'): Promise<boolean> {
    const root = resolveRootThreadId(childId)
    // A child on another machine: nothing of it runs here; its machine stops it.
    const remoteRow = getHubChild(root)
    if (remoteRow?.machineId) return this.stopRemoteChild(remoteRow, by)
    this.limitResumer?.disarm(root, by === 'user' ? 'stop' : by === 'parent' ? 'interrupt_child' : 'parent_stop')
    this.pendingMoves.delete(root)
    this.closeAgentCards(root)
    const live = this.liveSessionId(root)
    const adapter = live ? this.sessionAdapters.get(live) : undefined
    const running =
      !!live &&
      (this.hasOutstandingTurn(live) ||
        this.sessionStatus.get(live) === 'running' ||
        this.hubSubagents.runningOf(live) > 0)
    if (running || by === 'parent') this.hubNotes.tell(root)
    if (live && adapter) {
      if (running) {
        this.steerBlocked.add(live)
        await adapter.interruptTurn(live)
      }
      this.expirePendingRequests(live, 'The child chat was stopped before it was answered.')
      for (const q of this.queuedTurns.list(live)) {
        const dropped = await this.actOnQueuedTurn('cancel', live, q.messageId)
        if (!dropped.ok) log.warn(`could not drop a held message of stopped child ${root}: ${dropped.message}`)
      }
      this.hubSubagents.stopped(live)
    } else this.hubStarter.cancelStart(root)
    const parentId = this.hubStarter.parentOfOpenChild(root)
    if (running && by !== 'parent' && parentId) {
      this.childWake(parentId, root, 'stopped', by === 'user' ? 'Stopped by the user.' : 'Stopped with this chat.')
    }
    log.info('child stopped', { childId: root, by, running })
    return running
  }

  /**
   * Stop on a parent: every open child stops in parallel, the parent's
   * updates are held until the user's next message or Deliver, and the
   * auto-resume rows of the parent and its children are disarmed.
   */
  async stopHubChildren(parentId: string): Promise<void> {
    const root = resolveRootThreadId(parentId)
    // Children on other machines are interrupted there, where their machine can.
    const open = listHubChildren(root).filter(
      (c) => isOpenChildPhase(c.phase) && (!c.machineId || this.remoteControlOf(c) !== null),
    )
    if (open.length === 0) return
    const span = perfSpan('hub.stop', { parentId: root, children: open.length })
    setHubParentHeld(root, true, 'stop')
    this.limitResumer?.disarm(root, 'stop')
    const results = await Promise.allSettled(open.map((c) => this.stopHubChild(c.childId, 'cascade')))
    const failed = results.filter((r) => r.status === 'rejected')
    for (const r of failed) log.warn(`a child of ${root} did not stop`, (r as PromiseRejectedResult).reason)
    span.end({
      stopped: results.filter((r) => r.status === 'fulfilled' && r.value).length,
      failed: failed.length,
    })
    this.publishHubChange(root)
  }

  /**
   * A Stop of a child on another machine: the user's or the parent's Stop
   * runs there as it runs here (kept pending while that machine is not
   * connected), and `interrupt_child` interrupts it there. A machine without
   * the control channels keeps the old text.
   */
  private async stopRemoteChild(child: HubChildRow, by: 'user' | 'parent' | 'cascade'): Promise<boolean> {
    const control = this.remoteControlOf(child)
    if (!control) {
      if (by === 'user') throw new Error(HUB_REMOTE_STOP_LATER_TEXT)
      return false
    }
    if (by === 'parent') return control.interrupt(child)
    const r = await control.stop(child, by)
    log.info('child on another machine stopped', { childId: child.childId, by, pending: r.pending, ran: r.ran })
    this.publishHubChange(child.parentId)
    return r.ran
  }

  /** A wake Switchboard writes for a child (stopped, failed, blocked), with a pointer by time and transcript. */
  private childWake(parentId: string, childId: string, kind: HubWakeKind, summary: string): void {
    const at = Date.now()
    const accountSwitches = this.childAccountSwitches.get(childId) ?? 0
    void transcriptPathOf(childId)
      .catch((err) => {
        log.warn(`could not find the transcript file of child ${childId}`, err)
        return null
      })
      .then((transcriptPath) => {
        // The child moved while the transcript was looked up: the limit is the old account's.
        if (kind === 'limited' && (this.childAccountSwitches.get(childId) ?? 0) !== accountSwitches) return
        this.hubWakes.record({
          parentId,
          childId,
          kind,
          summary,
          pointer: { childId, at, ...(transcriptPath ? { transcriptPath } : {}) },
        })
        log.info('child wake', { childId, parentId, kind })
        this.publishHubChange(parentId)
      })
      .catch((err) => log.error(`could not store the ${kind} wake of child ${childId}`, err))
  }

  /**
   * A chat switched account (`move_child`, or a profile switch) or OpenCode provider. For a child,
   * a Limited update its parent has not read yet names the old account's
   * reset, so it is dropped instead of sent after the move.
   */
  private childAccountChanged(threadId: string): void {
    if (!this.hubChildrenOn()) return
    const childId = resolveRootThreadId(threadId)
    if (!getHubChild(childId)) return
    this.childAccountSwitches.set(childId, (this.childAccountSwitches.get(childId) ?? 0) + 1)
    this.hubWakes.dropLimited(childId)
  }

  /**
   * Switchboard's own wakes for a child, once per task, decided where its turn
   * or session ends: an error on that turn is `failed`, a full context window
   * `blocked`, and an end with no report and no subagent running `stopped`.
   * A usage limit gives none here. Adapters send the `error` before the end
   * that carries the limit, so an error only marks the turn. An agent that
   * exits on the limit ends its session too; with the auto-resume armed that
   * end is the limit again, not news of its own.
   */
  private onChildEvent(event: RuntimeEvent, statusChanged = true): void {
    if (event.type === 'error') {
      this.turnErrors.set(event.threadId, event.message)
      return
    }
    if (event.type === 'status' && event.status === 'running' && (statusChanged || event.newTurn)) {
      // A limit's error arrives after its turn's end, and is not the next turn's.
      this.turnErrors.delete(event.threadId)
      this.clearChildUpdate(event.threadId)
      return
    }
    const sessionEnded = event.type === 'status' && (event.status === 'stopped' || event.status === 'error')
    if (event.type !== 'turn.completed' && !sessionEnded) return
    const error = this.turnErrors.get(event.threadId)
    this.turnErrors.delete(event.threadId)
    // Switchboard's own stop, a profile switch or a quit, not the agent's.
    if (sessionEnded && (this.stoppingThreads.has(event.threadId) || !this.sessionAdapters.has(event.threadId))) return
    if (this.switchingSessions.has(event.threadId) || this.stoppingAll || !this.hubChildrenOn()) return
    const childId = resolveRootThreadId(event.threadId)
    const parentId = this.hubStarter.parentOfOpenChild(childId)
    if (!parentId) return
    let wake: { kind: HubWakeKind; summary: string } | null = null
    if (event.type === 'turn.completed' && event.limit) {
      if (event.limit.limitClass === 'usage_limit') this.limitedChildEnds.set(childId, Date.now())
      wake =
        event.limit.limitClass === 'context_full'
          ? { kind: 'blocked', summary: 'Blocked: its context window is full.' }
          : null
    } else if (error) wake = { kind: 'failed', summary: `Failed: ${oneLine(error)}` }
    else if (event.type === 'status')
      wake =
        event.status === 'error'
          ? { kind: 'failed', summary: 'Failed: its agent process ended with an error.' }
          : { kind: 'stopped', summary: 'Its session ended without a report.' }
    else if (!this.hasOutstandingTurn(event.threadId) && this.hubSubagents.runningOf(event.threadId) === 0)
      wake = { kind: 'stopped', summary: 'Ended its turn without a report.' }
    // The agent exits on the usage limit it just hit: the `limited` wake told
    // the parent already, and the child goes on at the reset. Only that exit,
    // not any later crash of a waiting child, and before the claim, so the
    // child's next real failure still gets one.
    if (sessionEnded && this.exitBelongsToLimit(childId)) wake = null
    if (wake && this.hubNotes.claim(childId)) this.childWake(parentId, childId, wake.kind, wake.summary)
  }

  /**
   * Whether a child's session end is the usage limit it just hit: its turn
   * ended on the limit moments ago and its auto-resume is armed, so the end
   * is the agent leaving, not news of its own.
   */
  private exitBelongsToLimit(childId: string): boolean {
    const endedAt = this.limitedChildEnds.get(childId)
    if (endedAt === undefined || Date.now() - endedAt > LIMIT_EXIT_GRACE_MS) return false
    return this.limitResumer?.view(childId).kind === 'armed'
  }

  /**
   * A child started a turn (its brief, a message from its parent, a move to
   * another account, the resume at a reset): what it said before is old news,
   * so the parent's children list and `list_children` show its state alone
   * until its next update. The updates stay stored and are still delivered.
   */
  private clearChildUpdate(threadId: string): void {
    if (!this.hubChildrenOn()) return
    const childId = resolveRootThreadId(threadId)
    const parentId = this.hubStarter.parentOfOpenChild(childId)
    if (!parentId) return
    try {
      if (markHubChildWakesStale(childId) > 0) this.publishHubChange(parentId)
    } catch (err) {
      log.warn(`could not clear the last update of child ${childId}`, err)
    }
  }

  /** `report_to_hub`: the child's summary and a pointer to the call in its transcript become a wake for its parent. */
  private async reportToHub(threadId: string, input: { status: HubReportStatus; summary: string }) {
    const childId = resolveRootThreadId(threadId)
    this.hubNotes.tell(childId)
    // Oldest first: two calls in one message start in order and run in order.
    const toolCallId = this.reportCalls.get(threadId)?.shift()
    const parentId = this.hubStarter.parentOfOpenChild(childId)
    if (!parentId) return toolText('This chat is not an open child chat, so it has no parent to report to.', true)
    let transcriptPath: string | null = null
    try {
      transcriptPath = await transcriptPathOf(childId)
    } catch (err) {
      log.warn(`could not find the transcript file of child ${childId}`, err)
    }
    try {
      this.hubWakes.record({
        parentId,
        childId,
        kind: reportWakeKind(input.status),
        summary: input.summary,
        pointer: {
          childId,
          ...(toolCallId ? { toolCallId } : {}),
          at: Date.now(),
          ...(transcriptPath ? { transcriptPath } : {}),
        },
      })
    } catch (err) {
      log.error(`could not store the report of child ${childId}`, err)
      return toolText('Switchboard could not store your report. Try again in a moment.', true)
    }
    log.info('child reported', {
      childId,
      parentId,
      status: input.status,
      summaryBytes: Buffer.byteLength(input.summary),
      pointer: toolCallId ? 'tool_call' : 'time',
    })
    this.publishHubChange(parentId)
    return toolText(
      input.status === 'done'
        ? 'Sent to your parent chat. It gets your summary as an update when it is idle.'
        : 'Sent to your parent chat. Its answer comes as a message from it; stop here until then.',
    )
  }

  /**
   * Clients re-read the parent's view; `rows` also re-reads session lists, whose
   * `hub` field moved. The event itself is coalesced per parent
   * (`HubChangeCoalescer`), since a working parent fires it many times a second
   * and each one costs every client a read. The rest runs now: lineage edges
   * decide whether a child may message its parent at all, so they must not lag
   * behind the child they describe.
   */
  private publishHubChange(parentId: string, rows = false): void {
    if (rows) this.syncLineageLinks()
    this.hubChanges.changed(parentId)
    // A stub of another machine's hub: that desktop reads its view again.
    this.hubRemoteChanges.changed(parentId)
    if (rows) this.host.emit(AppChannels.CONVERSATIONS_CHANGED)
  }

  /** A chat's hub view: its parent while it is an open child, else its unsettled children. Empty with the flag off. */
  hubView(threadId: string): HubChatView {
    if (!this.hubChildrenOn()) return EMPTY_HUB_VIEW
    const span = perfSpan('hub.view')
    const root = resolveRootThreadId(threadId)
    const parentId = this.hubStarter.parentOfOpenChild(root)
    const children = parentId ? [] : this.hubChildViewsOf(root).map(({ view }) => view)
    // Held updates outlive the children: settled ones still leave them for Deliver.
    const heldUpdates = !parentId && getHubParent(root)?.held ? listPendingHubWakes(root).length : 0
    const state =
      children.length > 0
        ? parentState({
            ownTurnRunning: this.liveTurnRunning(root),
            ownLimit: this.limitResumer?.view(root).kind ?? 'none',
            heldWakes: heldUpdates,
            children: children.map((c) => ({ state: c.state, limit: c.limit })),
          })
        : null
    span.end({ children: children.length, child: parentId !== null })
    if (!parentId && children.length === 0 && heldUpdates === 0) return EMPTY_HUB_VIEW
    return {
      self: hubChatRef(root),
      parent: parentId ? hubChatRef(parentId) : null,
      children,
      state,
      ...(heldUpdates > 0 ? { heldUpdates } : {}),
    }
  }

  /**
   * One chat's subagent tree: its own Claude tasks, its hub children and the
   * chats its agent started with start_chat, each child with its own tasks.
   * Read-only; every client gets the same nodes (`shared/subagent-tree.ts`).
   */
  subagentTree(threadId: string): SubagentTree {
    const span = perfSpan('subagent.tree')
    const root = resolveRootThreadId(threadId)
    const seen = new Set<string>([root])
    const nodes = this.subagentNodesOf(root, seen, 0)
    const tree = { chatId: root, nodes: capSubagentTree(nodes) }
    span.end({ nodes: seen.size - 1 })
    return tree
  }

  private tasksOf(chat: HubChatRef): SubagentTreeNode[] {
    const tasks = this.subagentTasks.get(this.liveSessionId(chat.id) ?? chat.id)
    return tasks ? taskNodes(chat, tasks) : []
  }

  private subagentNodesOf(root: string, seen: Set<string>, depth: number): SubagentTreeNode[] {
    const nodes = this.tasksOf(hubChatRef(root))
    if (depth > 3) return nodes
    // The same views as the Hub tab and the sidebar rows (`hubView`), so the words never disagree.
    const hubChildren =
      this.hubChildrenOn() && !this.hubStarter.parentOfOpenChild(root) ? this.hubChildViewsOf(root) : []
    for (const { row, view } of hubChildren) {
      if (seen.has(row.childId)) continue
      seen.add(row.childId)
      nodes.push({
        id: `hub:${row.childId}`,
        kind: 'hub_child',
        title: view.chat.title,
        label: childStateLabel(view),
        status: hubChildNodeStatus(view.state),
        startedAt: row.createdAt,
        endedAt: row.settledAt,
        chat: view.chat,
        children: this.tasksOf(view.chat),
      })
    }
    for (const started of listBridgeChildren(root)) {
      const id = started.conversationId
      if (seen.has(id)) continue
      seen.add(id)
      const chat = hubChatRef(id)
      const status = startedChatNodeStatus({
        running: this.liveTurnRunning(id),
        blockingRequest: this.getPendingRequests(id).length > 0,
      })
      nodes.push({
        id: `chat:${id}`,
        kind: 'started_chat',
        title: chat.title,
        label: status === 'waiting' ? 'Needs you' : status === 'running' ? 'Working' : 'Idle',
        status,
        startedAt: started.createdAt,
        endedAt: null,
        chat,
        children: this.subagentNodesOf(id, seen, depth + 1),
      })
    }
    return nodes
  }

  private liveTurnRunning(conversationId: string): boolean {
    const live = this.liveSessionId(conversationId)
    return live !== null && (this.sessionStatus.get(live) === 'running' || this.hasOutstandingTurn(live))
  }

  /** Every unsettled child of `root` with the view the Hub tab and the sidebar show, its last wake included. */
  private hubChildViewsOf(root: string): Array<{ row: HubChildRow; view: HubChildView }> {
    const rows = listHubChildren(root)
    const wakes = rows.length > 0 ? lastHubWakes(root) : null
    return rows.map((row) => ({ row, view: this.hubChildView(row, wakes?.get(row.childId) ?? null) }))
  }

  private hubChildView(c: HubChildRow, wake: { kind: HubWakeKind; summary: string } | null): HubChildView {
    const waitingForSlot =
      this.hubStarter.waitingForSlot(c.childId) || this.limitResumer?.waitingForSlot(c.childId) === true
    const turn = this.hubStarter.lastTurnOf(c.childId)
    const limit = this.limitResumer?.view(c.childId).kind ?? 'none'
    const shown = childState({
      phase: c.phase,
      depsReady: true,
      waitingForSlot,
      sessionKnown: true,
      blockingRequest: this.getPendingRequests(c.childId).length > 0,
      running: this.liveTurnRunning(c.childId),
      nativeSubagentsRunning: this.hubSubagents.runningOf(this.liveSessionId(c.childId) ?? c.childId) > 0,
      limit,
      lastWake: wake?.kind ?? null,
      parentRepliedSinceWake: false,
    })
    const view: HubChildView = {
      chat: hubChatRef(c.childId, c.title),
      liveId: this.liveSessionId(c.childId),
      phase: c.phase,
      ...shown,
      limit,
      waitingForSlot,
      account: c.providerInstanceId,
      branch: c.branch,
      lastWake: wake ? { kind: wake.kind, summary: wake.summary } : null,
      lastTurn: turn ? { usedTokens: turn.usedTokens ?? null, costUsd: turn.costUsd ?? null } : null,
    }
    return c.machineId ? this.withRemoteFacts(c, view) : view
  }

  /** A child on another machine shows what its machine's last view said, and where it runs. */
  private withRemoteFacts(c: HubChildRow, view: HubChildView): HubChildView {
    const facts = this.hubRemoteChildrenOn() ? (this.hubRemote?.factsOf(c) ?? null) : null
    if (!facts) return view
    const { state: s, ...remote } = facts
    const { reported: _reported, ...rest } = view
    const merged: HubChildView = s
      ? {
          ...rest,
          ...(s.reported ? { reported: true as const } : {}),
          state: s.state,
          limit: s.limit,
          waitingForSlot: s.waitingForSlot,
          account: s.account,
          branch: s.branch,
          lastWake: view.lastWake ?? s.lastWake,
          lastTurn: s.lastTurn,
        }
      : view
    // The desktop row decides the phase: a settle here is final.
    return { ...merged, phase: c.phase, remote }
  }

  /** The chat's agent and account: its live session's, else the stored ones. */
  private chatAccount(threadId: string): { agentType: string; instanceId: string | null } | null {
    const descriptor = this.sessionDescriptors.get(this.liveSessionId(threadId) ?? threadId)
    const agentType = descriptor ? toAgentProvider(descriptor.provider) : getConversationAgentType(threadId)
    if (!agentType) return null
    return { agentType, instanceId: descriptor?.instanceId ?? getConversationProviderInstanceId(threadId) }
  }

  /** The chat's idle compaction policy (`provider:compaction-policy`). */
  compactionPolicy(threadId: string) {
    const account = this.chatAccount(threadId)
    return account ? compactionPolicyFor(account.agentType, account.instanceId) : null
  }

  private idleCompactorHost(): ConstructorParameters<typeof IdleCompactor>[0] {
    return {
      policy: (threadId) => this.compactionPolicy(threadId),
      compactsEarly: (threadId) => {
        const account = this.chatAccount(threadId)
        return !!account && compactsEarlyFor(account.agentType, account.instanceId)
      },
      busy: (threadId) =>
        this.runningOrPreparing(threadId) ||
        this.hasOutstandingTurn(threadId) ||
        this.queuedTurns.list(threadId).length > 0 ||
        this.getPendingRequests(threadId).length > 0,
      archived: (threadId) => isConversationArchived(threadId),
      snoozed: (threadId) => {
        const snooze = getConversationSnooze(threadId)
        return !!snooze && isSnoozed(snooze)
      },
      sendCompact: (threadId) =>
        this.sendApprovalResultTurn(threadId, '/compact', `idle-compact-${randomUUID()}`, false),
    }
  }

  private limitResumeHost(): LimitResumeHost {
    return {
      enabled: () => {
        try {
          return limitAutoResumeEnabled(process.env, getSetting)
        } catch (err) {
          log.warn('could not read the auto-resume flag; it counts as off', err)
          return false
        }
      },
      settingOn: () => autoResumeAfterLimitOn(getSetting),
      liveThread: (conversationId) => this.liveSessionId(conversationId),
      // Not hasOutstandingTurn: messages held behind the limited turn still count there.
      busy: (threadId) => this.runningOrPreparing(threadId),
      needsYou: (threadId) => this.getPendingRequests(threadId).length > 0,
      instanceOf: (threadId) => this.sessionDescriptors.get(threadId)?.instanceId ?? null,
      archived: (conversationId) => isConversationArchived(conversationId),
      usage: async (instanceId) => (await import('./usage')).fetchInstanceUsage(instanceId),
      start: async (conversationId) => {
        // Only an open child of this machine: a chat the user closed stays
        // closed, and a child elsewhere is its own machine's to start.
        if (!this.hubChildrenOn()) return null
        const child = getHubChild(conversationId)
        if (!child || child.phase !== 'open' || child.machineId) return null
        await this.startStoredChild(conversationId, conversationId)
        return this.liveSessionId(conversationId)
      },
      sendResume: (threadId) => this.sendLimitResume(threadId),
      changed: (conversationId, state, resumed, gaveUp) => {
        this.publishLimitResume(conversationId, state, resumed, gaveUp)
        const parentId = resumed && this.hubChildrenOn() ? this.hubStarter.parentOfOpenChild(conversationId) : null
        if (parentId)
          this.childWake(parentId, conversationId, 'resumed', 'Usage limit reset. It goes on with its task.')
      },
      child: (conversationId) => this.childFireContext(conversationId),
      bridgeStopped: (conversationId) => bridgeAutoResumeBlocked(conversationId),
      limited: (conversationId, state) => {
        const parentId = this.hubChildrenOn() ? this.hubStarter.parentOfOpenChild(conversationId) : null
        if (!parentId) return
        // With the setting off nothing arms: the child waits for a message.
        const text = limitStateText(state.kind === 'none' ? { kind: 'disarmed' } : state, clockTime)
        this.childWake(parentId, conversationId, 'limited', text ?? 'Usage limit.')
      },
    }
  }

  /** For an open or settled child: what the fire checks read about it. Null for any other chat, or with the flag off. */
  private childFireContext(conversationId: string): FireChildContext | null {
    if (!this.hubChildrenOn()) return null
    const child = getHubChild(conversationId)
    if (!child || (child.phase !== 'settled' && !isOpenChildPhase(child.phase))) return null
    const settings = readHubSettings(getSetting)
    const running = listHubChildrenInPhase('open')
      .filter(
        (c) =>
          c.childId !== child.childId &&
          (this.turnInFlight(c.childId) || this.limitResumer?.isResuming(c.childId) === true),
      )
      .map((c) => this.childSlot(c))
    for (const [id, slot] of this.movingChildren) if (id !== child.childId) running.push(slot)
    running.push(...this.hubStarter.remoteSlots())
    return {
      settled: child.phase === 'settled',
      parentHeld: getHubParent(child.parentId)?.held === true,
      slot: this.childSlot(child),
      running,
      perInstance: settings.runningPerInstance,
      perParent: settings.runningPerParent,
    }
  }

  /** A turn runs or is being prepared. Not hasOutstandingTurn: messages held behind a limited turn count there. */
  private turnInFlight(conversationId: string): boolean {
    const live = this.liveSessionId(conversationId)
    return live !== null && (this.sessionStatus.get(live) === 'running' || this.preparingTurns.has(live))
  }

  /** The run slot a child takes: the account its session runs on now. */
  private childSlot(c: HubChildRow): HubRunningChild {
    const live = this.liveSessionId(c.childId)
    const instanceId = (live && this.sessionDescriptors.get(live)?.instanceId) || c.providerInstanceId || c.childId
    return { providerInstanceId: instanceId, parentId: c.parentId }
  }

  /** Who a device card names: the agent, and the company that gets the screenshots. */
  private deviceAgent(threadId: string): { label: string; provider: string } {
    const session = this.sessionDescriptors.get(threadId)
    const kind = session?.provider ?? 'claude'
    const label = agentLabel(toAgentProvider(kind))
    // OpenCode names a model "provider/model".
    const slash = session?.model?.indexOf('/') ?? -1
    const provider =
      kind === 'claude'
        ? 'Anthropic'
        : kind === 'codex'
          ? 'OpenAI'
          : slash > 0
            ? session!.model!.slice(0, slash)
            : `${label}'s model provider`
    return { label, provider }
  }

  /** For the Device panel (`devices/ipc.ts`): who a chat is, and a row in its timeline. */
  deviceChat(chatId: string): { title: string | null; agent: string } {
    return {
      title: getConversationTitle(chatId),
      agent: this.deviceAgent(this.liveSessionId(chatId) ?? chatId).label,
    }
  }

  postDeviceRow(chatId: string, content: string): void {
    this.postSystemRow(chatId, 'device', content)
  }

  /** The paired phone behind this request, to compare it with a device an agent asks for. Null for this computer. */
  private deviceRequester(): Requester | null {
    const context = currentBackendRequestContext()
    if (context?.transport !== 'remote') return null
    const session = listSessions().find((s) => s.id === context.deviceSessionId)
    const address = session?.lastAddress
    const fromHere =
      address === '::1' ||
      address?.startsWith('127.') === true ||
      Object.values(networkInterfaces()).some((list) => list?.some((i) => i.address === address))
    return {
      platform: session?.identity?.platform,
      model: session?.identity?.model,
      ...(fromHere ? { fromHere } : { address }),
    }
  }

  /** A phone an agent holds may be tapped by that agent, so it approves nothing. */
  private async refuseAgentsPhone(decision: ApprovalDecision): Promise<void> {
    if (decision === 'deny') return
    const requester = this.deviceRequester()
    if (requester && (await deviceService()?.isAgentsPhone(requester)))
      throw new Error(`An agent is using this phone. ${SAME_PHONE_REFUSAL}`)
  }

  /** A paired phone gets its own words on a device card: whether the device is the phone itself. */
  private async pendingForClient(threadId: string): Promise<PendingBlockingEvent[]> {
    const events = this.getPendingRequests(threadId)
    const requester = this.deviceRequester()
    const devices = deviceService()
    if (!requester || !devices) return events
    const worded = await Promise.all(
      events.map(async (event) => {
        if (event.type !== 'request.opened') return event
        const plan = this.agentApprovals.devicePlan(event.requestId)
        if (!plan) return event
        const same = await devices.sameAs(plan.deviceId, requester)
        if (plan.kind === 'device-app') return { ...event, detail: appCardText(plan, same) }
        return {
          ...event,
          detail: consentCardText(plan.access, same),
          deviceAccess: { ...plan.access, sameAsRequester: same },
        }
      }),
    )
    // Masked again: the words are rebuilt from the plan, which keeps the real values.
    return maskStoredValue(resolveRootThreadId(threadId), worded)
  }

  /** A system row stored in a chat and shown live by every client. */
  private postSystemRow(conversationId: string, idPrefix: string, content: string): void {
    const at = Date.now()
    const messageId = `${idPrefix}_${at}_${++this.savedMessageSeq}`
    try {
      saveMessageIfAbsent(messageId, conversationId, 'system', content, undefined, undefined, at)
    } catch (err) {
      log.warn(`could not store a ${idPrefix} row in ${conversationId}`, err)
    }
    this.publish({
      type: 'approval.result',
      threadId: this.liveSessionId(conversationId) ?? conversationId,
      messageId,
      requestId: messageId,
      content,
      at,
    })
  }

  /**
   * `move_child`: a limited child goes on under another account of its own
   * agent. Its resume is disarmed (`moved`), the instance switch moves its
   * session (the child shows the rotation row), the resume turn goes out at
   * once, and the parent's chat gets a "Moved" row. One move per limit.
   */
  private async moveHubChild(
    parentId: string,
    parentMode: RuntimeMode,
    childId: string,
    targetId: string,
  ): Promise<McpToolResult> {
    const span = perfSpan('hub.move', { childId, parentId, targetId })
    const refuse = (outcome: string, text: string) => {
      span.end({ outcome })
      log.info('child not moved', { childId, parentId, outcome })
      return toolText(text, true)
    }
    const child = getHubChild(resolveRootThreadId(childId))
    if (!child || child.parentId !== parentId || !isOpenChildPhase(child.phase))
      return refuse('not_own', 'That is not an open child of this chat.')
    if (child.machineId) {
      const problem = await this.remoteMoveProblem(child, targetId)
      if (problem) return refuse(problem.outcome, problem.text)
      try {
        const result = await this.remoteControlOf(child)!.move(child, targetId, parentMode)
        span.end({ outcome: result.isError ? 'remote_refused' : 'remote_moved' })
        if (!result.isError) this.publishHubChange(parentId)
        return result
      } catch (err) {
        return refuse(
          'remote_error',
          `Could not move ${child.title}: ${err instanceof Error ? err.message : String(err)}`,
        )
      }
    }
    const live = this.liveSessionId(child.childId)
    const descriptor = live ? this.sessionDescriptors.get(live) : undefined
    const resumer = this.limitResumer
    if (!live || !descriptor || !resumer || !this.instanceSwitcher)
      return refuse('not_running', `${child.title} is not running, so it cannot move now. Send it a message first.`)
    const target = getProviderInstanceFull(targetId, { withEnv: false })
    const limitedTurnId = resumer.limitedTurnOf(child.childId)
    const fromId = descriptor.instanceId ?? null
    const problem = moveChildProblem({
      parentMode,
      limitedTurnId,
      movedAfterLimitTurnId: child.movedAfterLimitTurnId,
      agent: agentLabel(toAgentProvider(descriptor.provider)),
      currentInstanceId: fromId,
      targetId,
      target: target
        ? { agent: agentLabel(target.agentType), enabled: target.enabled, name: target.displayName }
        : null,
    })
    if (problem) return refuse('refused', problem)
    // The switch refuses both; checked here so the refusal leaves the auto-resume armed.
    if (speaksAcp(descriptor.provider))
      return refuse(
        'refused',
        `${agentLabel(toAgentProvider(descriptor.provider))} cannot keep its thread across accounts. ` +
          'Interrupt the child and start a new one with a brief that points to its transcript.',
      )
    // Mid-turn: the move waits for the turn to end, rather than interrupting
    // it. An interrupt would throw away the work of the running turn and make
    // the agent repeat its tool calls on the new account. Not
    // hasOutstandingTurn: a limit ends the turn but keeps the messages held
    // behind it counted there, and those move with the child, so a child the
    // limit stopped mid-turn would otherwise wait for an end that never comes.
    const busy = () => this.runningOrPreparing(live) || this.switchingSessions.has(live)
    const queueForTurnEnd = () => {
      this.pendingMoves.set(child.childId, { parentId, targetId })
      span.end({ outcome: 'queued' })
      log.info('child move queued for the end of its turn', { childId: child.childId, parentId, targetId })
      this.publishHubChange(parentId)
      return toolText(
        `${child.title} runs a turn, so it moves to ${target!.displayName} when that turn ends. ` +
          'Nothing of the running turn is lost. Its chat shows the move.',
      )
    }
    if (busy()) return queueForTurnEnd()
    const toName = target!.displayName
    // Not forced: a forced reading starts the agent's CLI again. The cache is 45 s old at most.
    let usage: ProviderUsage
    try {
      usage = await (await import('./usage')).fetchInstanceUsage(targetId)
    } catch (err) {
      log.warn(`could not read the usage of ${targetId}`, err)
      return refuse('probe_failed', `Could not read the usage of ${toName}. Try again later.`)
    }
    if (usage.status === 'unauthenticated') return refuse('signed_out', `${toName} is not signed in.`)
    const probe = usageProbe(usage, Date.now())
    if (!probe.open)
      return refuse(
        'target_limited',
        `${toName} is at its usage limit too${probe.resetAt ? ` until ${clockTime(probe.resetAt)}` : ''}.`,
      )
    const slots = this.childFireContext(child.childId)
    if (
      slots &&
      !runSlotFree({ ...slots.slot, providerInstanceId: targetId }, slots.running, slots.perInstance, slots.perParent)
    )
      return refuse('no_slot', `${toName} has no free slot: other children run on it or under this chat.`)

    // The usage reading and the slot check awaited: a message may have started
    // a turn meanwhile, and the switch's stop would throw that turn away. A
    // Stop all in that window takes the child out of the open set, and a
    // stopped child is not moved and not started again.
    if (busy()) return queueForTurnEnd()
    if (this.hubStarter.parentOfOpenChild(child.childId) !== parentId || !this.liveSessionId(child.childId))
      return refuse('stopped', `${child.title} stopped while ${toName} was being read, so it did not move.`)
    // The switch stops the session, which drops the messages held behind the
    // turn the limit ended. They are sent again on the new account, behind
    // the resume turn, in the order the child would have read them.
    const held = this.heldTurnBodies(live)
    // Holds the target's slot until the resume turn is out: the switch's own stop frees slots for waiters.
    this.movingChildren.set(child.childId, { parentId, providerInstanceId: targetId })
    try {
      // First, so a timer cannot send the resume turn to the session the switch stops.
      resumer.disarm(child.childId, 'moved')
      const fromName =
        (fromId && getProviderInstanceFull(fromId, { withEnv: false })?.displayName) || fromId || 'its account'
      const switched = await this.instanceSwitcher(
        live,
        { targetInstanceId: targetId, expectedCurrentInstanceId: fromId },
        { allowHeldQueue: true },
      )
      if (!switched.ok) {
        // The rollback started the old session again, so the messages the
        // stop dropped go back on it. A switch that refused before it stopped
        // anything still holds them, and sending them again would double them.
        const back = this.liveSessionId(child.childId)
        if (back && this.queuedTurns.list(back).length === 0) await this.resendHeldTurns(back, held)
        return refuse(
          'switch_failed',
          `Could not move ${child.title}: ${switched.message ?? 'the switch failed'}. Its auto-resume is off now; ` +
            'try the move again, or send it a message after the reset.',
        )
      }
      updateHubChild(child.childId, { providerInstanceId: targetId, movedAfterLimitTurnId: limitedTurnId ?? undefined })
      this.postSystemRow(child.childId, 'rotation', `${ROTATION_MARKER_PREFIX} ${fromName} → ${toName}`)
      resumer.clearLimited(child.childId)
      // The resume turn is a new task: Switchboard may write one wake of its own for it again.
      this.hubNotes.task(child.childId)
      const moved = this.liveSessionId(child.childId) ?? live
      const sent = await this.sendChildResume(moved, limitedTurnId !== null)
      const carried = await this.resendHeldTurns(moved, held)
      const lost = held.length - carried
      const lostText =
        lost > 0
          ? ` ${lost} message${lost === 1 ? '' : 's'} it held did not go out on the new account: send ${lost === 1 ? 'it' : 'them'} again.`
          : ''
      // In the row too, not only in the answer: a queued or automatic move
      // has no answer for the parent to read.
      const summary = `Moved from ${fromName} to ${toName}.` + lostText
      this.postSystemRow(
        parentId,
        'hubmoved',
        formatHubUpdateMarker([{ childId: child.childId, title: child.title, kind: 'resumed', summary }]),
      )
      log.info('child moved', { childId: child.childId, parentId, from: fromId, to: targetId, resumed: sent })
      span.end({ outcome: sent ? 'moved' : 'moved_not_resumed' })
      this.publishHubChange(parentId)
      return toolText(
        `Moved ${child.title} from ${fromName} to ${toName}.` +
          (sent ? ' It goes on with its task there.' : ' The resume turn did not go out: send it a message.') +
          (carried > 0 ? ` The ${carried} message${carried === 1 ? '' : 's'} it held came with it.` : '') +
          lostText +
          ' Tell the user what you moved and why.',
      )
    } finally {
      this.movingChildren.delete(child.childId)
    }
  }

  /**
   * Resume on a child row (`provider:hub-resume-child`): a child that stopped
   * with work left goes on. An open child never hears from the user, so this
   * is Switchboard's own turn, not a message. A limited child takes the
   * auto-resume path instead, with its checks and its Limited row.
   */
  async resumeHubChild(childId: string): Promise<{ ok: boolean; message?: string }> {
    if (!this.hubChildrenOn()) return { ok: false, message: 'Child chats are off.' }
    const root = resolveRootThreadId(childId)
    const child = getHubChild(root)
    const parentId = this.hubStarter.parentOfOpenChild(root)
    if (!child || !parentId) return { ok: false, message: 'That chat is not an open child chat.' }
    if (child.machineId) return { ok: false, message: `${child.title} runs on another machine. Resume it there.` }
    const span = perfSpan('hub.resume', { childId: root, parentId })
    try {
      // After a restart a child has no session until its next message: start it again.
      if (!this.liveSessionId(root)) await this.startStoredChild(root, root)
      const live = this.liveSessionId(root)
      if (!live || !this.sessionAdapters.has(live)) {
        span.end({ outcome: 'no_session' })
        return { ok: false, message: `${child.title} has no running session. Open it to start one.` }
      }
      if (this.runningOrPreparing(live)) {
        span.end({ outcome: 'busy' })
        return { ok: false, message: `${child.title} is already working.` }
      }
      if (this.limitResumer?.limitedTurnOf(root) != null) {
        const result = await this.limitResumer.resumeNow(live)
        span.end({ outcome: result.ok ? 'limit_resume' : 'limit_refused' })
        this.publishHubChange(parentId)
        return result.ok ? { ok: true } : { ok: false, message: result.message }
      }
      // A new task: Switchboard may write one wake of its own for it again.
      this.hubNotes.task(root)
      const sent = await this.sendChildResume(live, false)
      span.end({ outcome: sent ? 'sent' : 'refused' })
      this.publishHubChange(parentId)
      return sent ? { ok: true } : { ok: false, message: `${child.title} did not take the resume turn.` }
    } catch (err) {
      span.end({ outcome: 'error' })
      log.warn(`could not resume child ${root}`, err)
      return { ok: false, message: err instanceof Error ? err.message : String(err) }
    }
  }

  /**
   * A child's turn ended: a move that waited for this boundary runs now, and
   * with `hub.autoMoveAtPercent` set, a child whose account passed that
   * percent of its five-hour window moves to the account with the most room.
   * Never throws into the event path.
   */
  private onChildTurnBoundary(threadId: string): void {
    if (!this.hubChildrenOn()) return
    const childId = resolveRootThreadId(threadId)
    const open = this.hubStarter.parentOfOpenChild(childId) !== null
    const pending = this.pendingMoves.get(childId)
    if (pending || !open) {
      // A child that settled or stopped meanwhile keeps no move waiting.
      this.pendingMoves.delete(childId)
      if (pending && open) void this.runQueuedMove(childId, pending)
      return
    }
    void this.autoMoveChild(childId).catch((err) => log.warn(`the auto-move check of ${childId} failed`, err))
  }

  /** A queued `move_child`, run at the turn boundary it waited for. Its outcome reaches the parent's chat. */
  private async runQueuedMove(childId: string, move: { parentId: string; targetId: string }): Promise<void> {
    const title = getHubChild(childId)?.title ?? 'A child chat'
    try {
      // The parent's mode as it is now: a parent that went into plan mode
      // while the turn ran moves nothing, as it would for a fresh call.
      const result = await this.moveHubChild(move.parentId, this.chatRuntimeMode(move.parentId), childId, move.targetId)
      if (!result.isError) return
      const text = result.content.map((c) => ('text' in c ? c.text : '')).join(' ')
      log.warn(`the queued move of ${childId} was refused: ${text}`)
      this.postSystemRow(
        move.parentId,
        'hubmoved',
        formatHubUpdateMarker([{ childId, title, kind: 'restart', summary: `Did not move: ${oneLine(text)}` }]),
      )
      this.publishHubChange(move.parentId)
    } catch (err) {
      log.warn(`the queued move of ${childId} failed`, err)
    }
  }

  /**
   * The auto-move: off unless `hub.autoMoveAtPercent` holds a percent. It
   * reads the child's OWN account first (at most once per child per 5
   * minutes, over the usage cache) and the other accounts only once that one
   * passed the percent, so an idle hub reads no account it has no reason to.
   */
  private async autoMoveChild(childId: string): Promise<void> {
    const atPercent = readHubAutoMovePercent(getSetting)
    if (atPercent === null) return
    const last = this.autoMoveChecks.get(childId) ?? 0
    if (Date.now() - last < AUTO_MOVE_CHECK_MS) return
    const live = this.liveSessionId(childId)
    const descriptor = live ? this.sessionDescriptors.get(live) : undefined
    const currentId = descriptor?.instanceId ?? null
    const child = getHubChild(childId)
    if (!live || !currentId || !child || child.machineId) return
    const agentType = getProviderInstanceFull(currentId, { withEnv: false })?.agentType
    if (!agentType) return
    // A child that reported is waiting to be settled, not waiting for room:
    // moving it would send it a resume turn and start work nobody asked for.
    if (awaitsReportSettle(childId)) return
    const others = listProviderInstances().filter((i) => i.enabled && i.agentType === agentType && i.id !== currentId)
    if (others.length === 0) return
    this.autoMoveChecks.set(childId, Date.now())
    const { fetchInstanceUsage } = await import('./usage')
    const room = async (instanceId: string): Promise<HubAccountRoom> => {
      try {
        const usage = await fetchInstanceUsage(instanceId)
        const windows = usage.status === 'ok' ? usage.windows.filter((w) => w.kind === 'session') : []
        const percents = windows.map((w) => w.usedPercent).filter((p): p is number => p !== null)
        return { instanceId, usedPercent: percents.length > 0 ? Math.max(...percents) : null }
      } catch (err) {
        log.warn(`could not read the usage of ${instanceId} for the auto-move`, err)
        return { instanceId, usedPercent: null }
      }
    }
    const current = await room(currentId)
    if (current.usedPercent === null || current.usedPercent < atPercent) return
    const targetId = autoMoveTarget({
      current,
      others: await Promise.all(others.map((i) => room(i.id))),
      atPercent,
    })
    if (!targetId) return
    // The usage reads above are awaits: a turn can have ended and reported in
    // them, and that child waits to be settled rather than for room.
    if (awaitsReportSettle(childId)) return
    log.info('auto-move', { childId, from: currentId, to: targetId, usedPercent: current.usedPercent, atPercent })
    // The parent's own mode decides, as it does for its move_child call: a
    // parent in plan mode moves nothing, whether or not it runs right now
    // (`chatRuntimeMode` reads the stored mode of a chat with no session).
    const result = await this.moveHubChild(child.parentId, this.chatRuntimeMode(child.parentId), childId, targetId)
    if (result.isError) log.warn(`the auto-move of ${childId} was refused`)
  }

  /**
   * Why a child on another machine cannot move to `targetId`, or null: the
   * target must be an account there, not one of this desktop or of another
   * machine. An account no machine lists goes to the child's machine, which
   * refuses an id it does not have.
   */
  private async remoteMoveProblem(
    child: HubChildRow,
    targetId: string,
  ): Promise<{ outcome: string; text: string } | null> {
    if (!this.remoteControlOf(child))
      return {
        outcome: 'remote_unsupported',
        text: `Moving a child on ${this.hubRemote?.machineName(child) ?? 'another machine'} comes in a later version.`,
      }
    const placeOf = async () => {
      let entries: HubMachineEntry[] = []
      try {
        entries = (await this.remoteHubClients?.entries()) ?? []
      } catch (err) {
        log.warn('could not read the machines for move_child', err)
      }
      return hubMoveTargetPlace({
        targetId,
        machineId: child.machineId!,
        accounts: entries.map((e) => ({
          machineId: e.id,
          instanceIds: (e.description?.agents ?? []).flatMap((a) => a.accounts.map((acc) => acc.instanceId)),
        })),
        localAccount: getProviderInstanceFull(targetId, { withEnv: false }) !== null,
      })
    }
    let place = await placeOf()
    // An account made on the child's machine after its last description is not listed yet.
    if (place === 'elsewhere' && this.remoteHubClients) {
      await this.remoteHubClients.describeNow(child.machineId!)
      place = await placeOf()
    }
    return place === 'elsewhere' ? { outcome: 'other_machine', text: HUB_REMOTE_MOVE_OTHER_MACHINE_TEXT } : null
  }

  /**
   * What a thread's held messages say, in queue order: a message whose body
   * the registry did not record (one the adapter queued on its own) is left
   * out, since sending a line meant for the chat would change what it says.
   */
  private heldTurnBodies(threadId: string): Array<{ label: string; body: string }> {
    return this.queuedTurns.list(threadId).flatMap((turn) => {
      const held = turn.failed ? undefined : this.queuedBodies.get(turn.messageId)
      return held ? [{ label: turn.text, body: held.body }] : []
    })
  }

  /** The messages a move carried over, sent again behind the new session's resume turn. */
  private async resendHeldTurns(threadId: string, held: Array<{ label: string; body: string }>): Promise<number> {
    let carried = 0
    for (const message of held) {
      if (await this.sendApprovalResultTurn(threadId, message.body, `moved-${randomUUID()}`, true, message.label))
        carried += 1
      else log.warn(`a held message of ${threadId} did not survive its move`)
    }
    return carried
  }

  /** The resume turn, through the approval result path, then the held queue behind it in enqueue order. */
  private async sendLimitResume(threadId: string): Promise<boolean> {
    // A turn of its own, never queued behind the held messages it must run before.
    if (!(await this.sendApprovalResultTurn(threadId, limitResumeTurn(), `limit-resume-${randomUUID()}`, false)))
      return false
    await this.resumeQueuedTurns(threadId)
    return true
  }

  /** The turn that starts a child's work again: the limit's text after a limit, else the hub's own. */
  private async sendChildResume(threadId: string, afterLimit: boolean): Promise<boolean> {
    if (afterLimit) return this.sendLimitResume(threadId)
    if (!(await this.sendApprovalResultTurn(threadId, hubResumeTurn(), `hub-resume-${randomUUID()}`, false)))
      return false
    await this.resumeQueuedTurns(threadId)
    return true
  }

  private publishLimitResume(conversationId: string, state: LimitState, resumed: boolean, gaveUp?: boolean): void {
    let row: { messageId: string; content: string; at: number } | undefined
    if (resumed) {
      const at = Date.now()
      const messageId = `limitresume_${at}_${++this.savedMessageSeq}`
      const content = limitResumeMarker()
      try {
        if (saveMessageIfAbsent(messageId, conversationId, 'system', content, undefined, undefined, at))
          row = { messageId, content, at }
      } catch (err) {
        log.warn(`could not store the resume row of ${conversationId}`, err)
      }
    }
    this.bus.publish({
      type: 'limit-resume.changed',
      threadId: this.liveSessionId(conversationId) ?? conversationId,
      state,
      ...(row ? { row } : {}),
      ...(gaveUp ? { gaveUp } : {}),
    })
  }

  getAdapter(provider: ProviderKind): ProviderAdapter | undefined {
    return this.adapters.get(provider)
  }

  /**
   * Renderer bridge subscriber: forward every event to the client via the
   * host (which no-ops if the window is gone). Other bus subscribers
   * receive it independently.
   */
  private forwardToRenderer(event: RuntimeEvent): void {
    this.host.emit(ProviderChannels.EVENT, event)
  }

  /** Breaks same-millisecond id collisions, which INSERT OR REPLACE would eat. */
  private savedMessageSeq = 0
  private senderLineTurns = 0

  /**
   * Size, rate and duplicate limits for session-to-session messages. Held by
   * the backend so every client pointed at these sessions shares one budget.
   */
  private readonly peerGuard = new PeerMessageGuard()

  /**
   * Hop depth and per-sender budget for sends the AGENT chose to make. The
   * user's own `/send-to` skips both: a human pressing enter is the approval,
   * and there is nobody to run away from.
   */
  private readonly peerAgentGuard = new PeerAgentSendGuard()

  /**
   * Session links the user made, keyed by root conversation id. An agent send
   * along a link skips `peerAgentGuard` and spends the edge's own budget.
   * In memory on purpose: a restart stops every session, and a stop removes
   * its links, so nothing a restart could restore would still be valid.
   */
  private readonly peerLinks = new PeerLinkBook()

  /**
   * Approval cards the Switchboard MCP server opens for its own tools. Their
   * answers arrive on RESPOND_TO_REQUEST like any other and are routed here
   * by request id instead of to the adapter. Stored, so a card outlives the
   * agent's turn and a restart (`shared/agent-approval-cards.ts`).
   */
  private readonly agentApprovals: AgentApprovalBroker
  /** Files `request_secret` saved; null in tests that inject adapters. */
  private readonly secretStore: SecretStore | null
  /** Auto-resume after a usage limit; null in tests that inject adapters. */
  readonly limitResumer: LimitResumer | null
  /** 'Before the cache expires' idle compaction; null in tests that inject adapters. */
  private readonly idleCompactor: IdleCompactor | null
  /** Names a new chat from its first turn (`conversations/chat-titler.ts`). */
  private readonly chatTitler: ChatTitler
  /** Starts child chats (`start_children`) and holds their run slots. */
  readonly hubStarter: HubStarter
  /** Ends a parent's children (`settle_children`, an archive of the parent). */
  private readonly hubSettler: HubSettler
  /** Parents whose settle card is being planned. */
  private readonly settleCardsOpening = new Set<string>()
  /** Sends children's wakes to their parents (`hub/hub-wakes.ts`). */
  readonly hubWakes: HubWakeScheduler
  /** Started `report_to_hub` tool call ids per thread, oldest first, for the wakes' pointers. */
  private readonly reportCalls = new Map<string, string[]>()
  /** The user's Stop for one thread; set when the IPC handlers are registered. */
  private stopChildSession: ((threadId: string) => Promise<StoppedSessionSnapshot | null>) | null = null
  /** Samples the agent process trees of open children; null in tests that inject adapters. */
  private readonly hubSampler: HubResourceSampler | null
  private readonly orphanReap: Promise<number>
  /** Running Agent/Task calls per thread: a child with one is Working and is never reaped. */
  readonly hubSubagents = new NativeSubagents()
  /** Each Claude thread's last `subagent.tasks` list, for the subagent tree. Kept after a stop, so ended tasks still show. */
  private readonly subagentTasks = new Map<string, SubagentTask[]>()
  private readonly visualPreviews = new VisualPreviewTurnCounter()
  /** The Instinct bridge's read tools (flag `instinct_bridge`); it records live activity from the bus. */
  private readonly bridgeReads: BridgeReadService
  /** Runs the owner's configured checks after a bridge turn; the only producer of measured check facts. */
  private readonly bridgeChecks: BridgeCheckService
  private readonly bridgeDelivery: BridgeDeliveryService
  /** Whether each child told its parent something since its last task (`hub/hub-stop.ts`). */
  private readonly hubNotes = new ChildTaskNotes()
  /** One parent update and one owner notice per child card left open past `HUB_CARD_ALERT_MS`. */
  readonly hubCardAlerts = new HubCardAlerts({
    parentOf: (childId) => (this.hubChildrenOn() ? this.hubStarter.parentOfOpenChild(childId) : null),
    stillOpen: (threadId, key) =>
      [...(this.pendingRequests.get(threadId)?.values() ?? []), ...this.getPendingRequests(threadId)].some(
        (e) => pendingRequestKey(e) === key,
      ),
    alert: (parentId, childId, card) => {
      log.info('child card waits', { childId, parentId, kind: card.kind })
      this.childWake(parentId, childId, 'blocked', card.summary)
      this.host.emit(ProviderChannels.HUB_CHILD_WAITING, {
        child: hubChatRef(childId, getHubChild(childId)?.title),
        parent: hubChatRef(parentId),
        summary: card.summary,
      })
    },
    // The child shows its state alone again, not "waits for approval", until its next update.
    answered: (childId) => this.clearChildUpdate(childId),
  })
  /** Stops the agent process of chats left idle. */
  readonly idleReaper: IdleAgentReaper
  /** Live chats whose idle agent process was stopped. Their next message starts it again. */
  private readonly parkedSessions = new Map<string, ParkedSession>()
  /** Skills and models as the agent last listed them, for a parked chat. */
  private readonly agentLists = new Map<string, { skills: ProviderSkill[]; models: AdapterModels }>()
  /** Threads whose agent ended a turn here. */
  private readonly agentRanTurn = new Set<string>()
  /** Events per thread, so the idle check sees one that arrives while it reads. */
  private readonly agentEvents = new Map<string, number>()
  /** When each turn of a thread first used a tool: a process older than that is not the agent's work. */
  private readonly agentToolTimes = new Map<string, number[]>()
  private readonly agentToolSeen = new Set<string>()
  /** The last error of each thread's running turn, for its child wake. */
  private readonly turnErrors = new Map<string, string>()
  /** When each child's turn last ended on a usage limit, by root id: an exit right after it is that limit. */
  private readonly limitedChildEnds = new Map<string, number>()
  /** Threads Switchboard is stopping: their exit is not the agent's. */
  private readonly stoppingThreads = new Set<string>()
  private stoppingAll = false
  private readonly approvalStore: ApprovalCardStore<AgentWritePlan>
  /** Agent messages a link refused only for time, until they are delivered (`shared/peer-held-messages.ts`). */
  private readonly heldPeerStore: HeldPeerMessageStore
  /** Runs a turn's mirror writes as one commit; tests that inject adapters run them plain. */
  private readonly mirrorTransaction: (write: () => void) => void
  private readonly heldPeerMessages = new Map<string, HeldPeerMessage>()
  /** Held messages a delivery is under way for, so two triggers do not send one twice. */
  private readonly deliveringHeld = new Set<string>()
  private readonly queuedRows: QueuedTurnRowStore | null

  /** Serves this backend's MCP tools to every agent; one per process, shared across registries. */
  private readonly switchboardMcp: SwitchboardMcpServer | null

  /** Pull request writes per chat, shared by every client of this backend. */
  private readonly agentWriteBudget = new AgentWriteBudget()
  /** Pull requests an agent asks to open, per chat: their own, smaller budget. */
  private readonly agentCreateBudget = createPullRequestBudget()
  private readonly secretLimiter = new SecretRequestLimiter()
  /** The machine this backend runs on, named in a saved secret's result. Null on the desktop's own backend. */
  private machineLabel: string | null = null
  private backendVersion: string | null = null
  /** The desktop's client to its other machines' backends. Never set on the headless server. */
  private remoteHubClients: RemoteHubClients | null = null
  /** Pulls and imports the outboxes of those machines; set with the clients. */
  private hubOutbox: HubRemoteOutbox | null = null
  /** The desktop's calls to children on other machines; null until `setRemoteHubClients`. */
  private hubRemote: HubRemoteControl | null = null
  /** `hub.children-changed`, coalesced per parent so a busy family sends one. */
  private readonly hubChanges = new HubChangeCoalescer((parentId) =>
    this.bus.publish({ type: 'hub.children-changed', threadId: parentId }),
  )

  /** On a child machine: `hub-remote:children-changed` for the parent stubs that changed. */
  private readonly hubRemoteChanges = new HubRemoteChangeNotifier((ids) =>
    this.host.emit(HubRemoteChannels.CHILDREN_CHANGED, ids),
  )
  private readonly hubOutboxSubscriptions: Array<() => void> = []
  /** A save's file, from `answerAgentSecret` to the card's result in `reportAgentCard`. */
  private readonly savedSecrets = new Map<string, SavedSecret>()
  /** Extends per secret id since this backend started, for the usage count only. */
  private readonly secretExtends = new Map<string, number>()

  /**
   * Hop depth of each thread's current turn - how many consecutive
   * agent-initiated peer messages stand between it and a human message.
   *
   * Deliberately NOT cleared at turn end. A session that acted on a peer
   * message stays at that depth until the user speaks to it again, so an
   * unattended chain cannot continue past the limit by waiting a turn.
   */
  private turnDepth = new Map<string, number>()
  /** Context window (tokens) each provider last reported per resolved model, for handoff budgets. */
  private contextWindows = new Map<string, number>()

  /** Accepted turns not yet matched by a turn.completed event. This is a
   * count, not a boolean: a queued message is its own turn after the running
   * one, and a profile switch must wait for both. A steer joins the running
   * turn and is not counted (`startsOwnProviderTurn`). */
  private outstandingTurns = new Map<string, number>()

  private hasOutstandingTurn(threadId: string): boolean {
    return (this.outstandingTurns.get(threadId) ?? 0) > 0
  }

  /**
   * A turn the agent is working on now. Messages held after a Stop or a failed
   * turn are still counted, but nothing runs until the user resumes them.
   */
  private hasRunningTurn(threadId: string): boolean {
    const waiting = this.queuedTurns.list(threadId).filter((turn) => !turn.failed).length
    return (this.outstandingTurns.get(threadId) ?? 0) > waiting
  }

  private beginOutstandingTurn(threadId: string): void {
    this.outstandingTurns.set(threadId, (this.outstandingTurns.get(threadId) ?? 0) + 1)
  }

  private finishOutstandingTurn(threadId: string): void {
    const remaining = (this.outstandingTurns.get(threadId) ?? 0) - 1
    if (remaining > 0) this.outstandingTurns.set(threadId, remaining)
    else this.outstandingTurns.delete(threadId)
  }

  /** Messages adapters hold until the running turn ends; see `QueuedTurnLedger`. */
  private queuedTurns = new QueuedTurnLedger()
  /**
   * What each held message says to the agent, by its row id. The ledger keeps
   * the line the chat shows; this keeps the body, so a move that restarts the
   * child's session can send the same messages again on the new account.
   */
  private readonly queuedBodies = new Map<string, { threadId: string; body: string }>()
  /** A fork's summaries waiting in its parent until the parent's next user turn. */
  private readonly mergeBacks = new MergeBackService({
    store: new SqliteMergeBackStore(() => getDb()),
    rootId: resolveRootThreadId,
    fork: (id) => {
      const row = getConversationById(id)
      if (!row?.parent_conversation_id || !row.forked_at_message_id) return null
      return {
        id: row.id,
        title: row.title,
        parentId: row.parent_conversation_id,
        createdAt: row.created_at,
        worktreePath: row.worktree_path ?? null,
        worktreeBranch: row.worktree_branch ?? null,
      }
    },
    parent: (id) => {
      const row = getConversationById(id)
      return row ? { id: row.id, title: row.title, archived: row.archived === 1 } : null
    },
    loadMessages: async (id) =>
      (await loadConversationHistory(id, getConversationById(id)?.project_path ?? '')).messages,
    forkBusy: (id) => {
      const live = this.liveSessionId(id)
      return live !== null && this.hasOutstandingTurn(live)
    },
    publishRow: (parentId, messageId, content, at) =>
      this.publish({
        type: 'merge-back.row',
        threadId: this.liveSessionId(parentId) ?? parentId,
        messageId,
        content,
        at,
      }),
  })

  /** The live thread a client's id names: its own, or the root it rotated from. */
  private liveThreadId(threadId: string): string {
    return this.sessionAdapters.has(threadId) ? threadId : resolveRootThreadId(threadId)
  }

  /** The ledger keeps the text as typed, for delivery; what goes out is masked. */
  listQueuedTurns(threadId: string): QueuedTurnSummary[] {
    return maskStoredValue(threadId, this.queuedTurns.list(this.liveThreadId(threadId)))
  }

  /**
   * Send a queued message into the running turn now, or take it back.
   * Outstanding-turn accounting is not done here but on the adapter's
   * `turn.dequeued`, in `publish`, so every way out of the queue settles it
   * in one place.
   */
  private async actOnQueuedTurn(
    action: 'promote' | 'cancel',
    threadId: string,
    messageId: string,
  ): Promise<QueuedTurnActionResult> {
    const live = this.liveThreadId(threadId)
    const turn = this.queuedTurns.get(live, messageId)
    if (turn?.failed) return this.actOnFailedQueuedTurn(action, live, messageId)
    const adapter = this.sessionAdapters.get(live)
    if (!turn || !adapter) {
      return { ok: false, reason: 'not-found', message: 'This message is no longer queued.' }
    }
    const unavailable =
      action === 'promote' ? promoteUnavailableReason(adapter.provider, this.sessionCanSteer(adapter, live)) : null
    const run = action === 'promote' ? adapter.promoteQueuedTurn : adapter.cancelQueuedTurn
    if (unavailable || !run) {
      return { ok: false, reason: 'unsupported', message: unavailable ?? 'This provider cannot change its queue.' }
    }
    let done: boolean
    try {
      done = await run.call(adapter, live, messageId)
    } catch (err) {
      log.warn(`${action} of queued message ${messageId} on ${live} failed: ${errorMessage(err)}`)
      return { ok: false, reason: 'failed', message: errorMessage(err) }
    }
    if (!done) {
      return { ok: false, reason: 'not-found', message: 'This message already started.' }
    }
    if (action === 'cancel') {
      // The row was committed with the accepted turn; the agent never saw it.
      try {
        deleteUserMessage(resolveRootThreadId(live), messageId)
      } catch (err) {
        log.warn(`could not delete cancelled queued message ${messageId}: ${errorMessage(err)}`)
      }
    }
    return { ok: true, turn }
  }

  /**
   * A queued message that could not start is no longer the adapter's: the
   * ledger keeps it, marked, so the user can take it back. It cannot be sent
   * now; Cancel puts its text back in the composer.
   */
  private actOnFailedQueuedTurn(action: 'promote' | 'cancel', live: string, messageId: string): QueuedTurnActionResult {
    if (action === 'promote') {
      return {
        ok: false,
        reason: 'failed',
        message: 'This message was not sent. Cancel it to edit it and send it again.',
      }
    }
    const turn = this.queuedTurns.removeFailed(live, messageId)
    if (!turn) return { ok: false, reason: 'not-found', message: 'This message is no longer queued.' }
    this.publish({ type: 'turn.dequeued', threadId: live, messageId, reason: 'cancelled' })
    try {
      deleteUserMessage(resolveRootThreadId(live), messageId)
    } catch (err) {
      log.warn(`could not delete failed queued message ${messageId}: ${errorMessage(err)}`)
    }
    return { ok: true, turn }
  }

  /** Start a queue the adapter held after a failed or usage-limited turn. */
  private async resumeQueuedTurns(threadId: string): Promise<{ ok: boolean; message?: string }> {
    const live = this.liveThreadId(threadId)
    const adapter = this.sessionAdapters.get(live)
    if (!adapter?.resumeQueuedTurns) return { ok: false, message: 'Nothing is held for this chat.' }
    try {
      return (await adapter.resumeQueuedTurns(live))
        ? { ok: true }
        : { ok: false, message: 'Nothing is held for this chat.' }
    } catch (err) {
      log.warn(`resume of the held queue on ${live} failed: ${errorMessage(err)}`)
      return { ok: false, message: errorMessage(err) }
    }
  }

  /**
   * In-flight assistant text per thread, mirrored to SQLite on turn end.
   * Without it a reply lives only in the provider's transcript file, which
   * Claude Code prunes and rotates. Persisted here, not in ChatPanel, for the
   * same reason as the error card above: a headless server has no window.
   */
  private pendingAssistantText = new Map<string, Map<string, { text: string; at: number }>>()

  /**
   * In-flight thinking per thread, stored beside the reply at turn end as its
   * own row (`reasoning`), so a reload shows "Thought for Xs" as the live chat
   * did. `endedAt` is set when the agent next does anything else.
   */
  private pendingReasoning = new Map<string, Map<string, { text: string; startedAt: number; endedAt?: number }>>()

  /** Thinking ends when the agent does anything else in the thread. */
  private endPendingReasoning(threadId: string, now: number): void {
    for (const entry of this.pendingReasoning.get(threadId)?.values() ?? []) entry.endedAt ??= now
  }

  /** Fold one content delta into the in-flight turn buffer. */
  private bufferAssistantText(event: RuntimeEvent): void {
    // A subagent's text renders inside its agent's row, live only; stored, it
    // would come back from a reload as the parent's own reply.
    if (event.type !== 'content' || event.parentToolCallId) return
    if (event.streamKind === 'reasoning') {
      // Switchboard's own notices ride this stream too; they are not thinking.
      if (isReasoningNoticeId(event.messageId)) return
      let byThought = this.pendingReasoning.get(event.threadId)
      if (!byThought) {
        byThought = new Map()
        this.pendingReasoning.set(event.threadId, byThought)
      }
      const pending = byThought.get(event.messageId)
      const now = Date.now()
      if (!pending) this.endPendingReasoning(event.threadId, now)
      byThought.set(event.messageId, {
        text: applyContentText(pending?.text, { text: event.text, append: event.append }),
        startedAt: pending?.startedAt ?? now,
        ...(pending?.endedAt !== undefined ? { endedAt: pending.endedAt } : {}),
      })
      return
    }
    if (event.streamKind !== 'assistant') return
    this.endPendingReasoning(event.threadId, Date.now())
    let byMessage = this.pendingAssistantText.get(event.threadId)
    if (!byMessage) {
      byMessage = new Map()
      this.pendingAssistantText.set(event.threadId, byMessage)
    }
    const pending = byMessage.get(event.messageId)
    byMessage.set(event.messageId, {
      text: applyContentText(pending?.text, { text: event.text, append: event.append }),
      // Last chunk, not flush time: a reload sorts by it and matches it to the
      // transcript line written when the message finished. Stamping the whole
      // turn at its end put interim text below the answer.
      at: Date.now(),
    })
  }

  /**
   * In-flight tool calls per thread, mirrored beside the text. Only Claude's
   * transcript keeps them, so a Codex, OpenCode or demo chat came back from a
   * reload with no "Used N tools" row.
   */
  private pendingToolCalls = new Map<string, Map<string, { call: ToolCall; at: number }>>()

  /**
   * A tool call of the running turn, which has no stored row until the turn
   * ends. Masked again: a secret may have been saved after the call finished.
   */
  pendingToolCall(threadId: string, toolId: string): ToolCall | null {
    const call = this.pendingToolCalls.get(threadId)?.get(toolId)?.call
    return call ? maskStoredValue(threadId, call) : null
  }

  private bufferToolCall(event: RuntimeEvent): void {
    if (event.type === 'tool.started') {
      this.endPendingReasoning(event.threadId, Date.now())
      let byTool = this.pendingToolCalls.get(event.threadId)
      if (!byTool) {
        byTool = new Map()
        this.pendingToolCalls.set(event.threadId, byTool)
      }
      const pending = byTool.get(event.toolId)
      byTool.set(event.toolId, {
        call: {
          ...pending?.call,
          id: event.toolId,
          name: event.toolName,
          input: storedToolText(toolInputText(event.input)),
          status: pending?.call.status ?? 'running',
          startedAt: pending?.call.startedAt ?? Date.now(),
          ...(event.parentToolCallId ? { parentToolCallId: event.parentToolCallId } : {}),
        },
        at: pending?.at ?? Date.now(),
      })
    } else if (event.type === 'tool.completed') {
      const pending = this.pendingToolCalls.get(event.threadId)?.get(event.toolId)
      if (pending)
        pending.call = {
          ...pending.call,
          ...(event.output !== undefined ? { output: storedToolText(event.output) } : {}),
          status: event.isError ? 'error' : 'completed',
          ...(pending.call.startedAt !== undefined
            ? { durationMs: Math.max(0, Date.now() - pending.call.startedAt) }
            : {}),
          ...(event.isError ? { isError: true as const } : {}),
        }
    }
  }

  /**
   * Mirror the turn's assistant messages and tool calls, then drop the
   * buffers. A stop keeps the stored status line: mid-turn it would leave half
   * a sentence as the chat's summary. `reply` is a finished reply in a turn
   * that goes on: its tool calls stay buffered, since a stored row is never
   * updated and one may still run.
   */
  private flushTurnMirror(threadId: string, end: 'turn' | 'reply' | 'stop'): void {
    const byThought = this.pendingReasoning.get(threadId)
    this.pendingReasoning.delete(threadId)
    const byMessage = this.pendingAssistantText.get(threadId)
    this.pendingAssistantText.delete(threadId)
    const byTool = end === 'reply' ? undefined : this.pendingToolCalls.get(threadId)
    if (end !== 'reply') this.pendingToolCalls.delete(threadId)
    if (!byThought && !byMessage && !byTool) return
    // The buffer holds the messages since the last flush, in order.
    const statusLine = turnPreviewLine(
      [...(byMessage?.values() ?? [])].map(({ text }) => ({ text, isAssistant: true, isUser: false })),
    )
    const now = Date.now()
    let statusStored = false
    // One commit per turn instead of one per row: a turn with many tool calls
    // wrote a WAL commit for each.
    const write = () => {
      for (const [messageId, { text, startedAt, endedAt }] of byThought ?? []) {
        if (!text.trim()) continue
        try {
          saveReasoningMessageIfAbsent({
            id: messageId,
            conversationId: threadId,
            content: text,
            timestamp: startedAt,
            durationMs: Math.max(0, (endedAt ?? now) - startedAt),
          })
        } catch (err) {
          log.warn(`failed to mirror reasoning ${messageId} for ${threadId}: ${err}`)
        }
      }
      if (end !== 'stop' && statusLine) {
        try {
          setConversationStatusLine(threadId, statusLine)
          statusStored = true
        } catch (err) {
          log.warn(`failed to store status line for ${threadId}: ${err}`)
        }
      }
      for (const [messageId, { text, at }] of byMessage ?? []) {
        if (!text.trim()) continue
        try {
          saveMessageIfAbsent(messageId, threadId, 'assistant', text, undefined, undefined, at)
        } catch (err) {
          log.warn(`failed to mirror assistant message ${messageId} for ${threadId}: ${err}`)
        }
      }
      for (const { call, at } of byTool?.values() ?? []) {
        try {
          saveActivityMessageIfAbsent({
            id: toolRowId(threadId, call.id),
            conversationId: threadId,
            timestamp: at,
            toolCalls: [call],
          })
        } catch (err) {
          log.warn(`failed to mirror tool call ${call.id} for ${threadId}: ${err}`)
        }
      }
    }
    try {
      this.mirrorTransaction(write)
    } catch (err) {
      statusStored = false
      log.warn(`failed to commit the turn mirror for ${threadId}: ${err}`)
    }
    // Lists that are not showing this chat live re-read the stored line.
    if (statusStored) this.host.emit(AppChannels.CONVERSATIONS_CHANGED)
  }

  /**
   * Mirror one changed-file card as it is published. Stamped with the turn's
   * end, not now: the diff runs after it, and a message sent meanwhile would
   * otherwise sort first and take the cards into the next turn on reload.
   */
  private mirrorFileEdit(event: RuntimeFileEditedEvent, turnEndedAt: number): void {
    const fileDiff: FileDiffAttachment = {
      fileEditId: event.fileEditId,
      repoRoot: event.repoRoot,
      relPath: event.relPath,
      changeKind: event.changeKind,
      oldContent: event.oldContent,
      newContent: event.newContent,
      status: 'pending',
      ...(event.noRevert ? { noRevert: event.noRevert } : {}),
      ...(event.diffOmitted ? { diffOmitted: event.diffOmitted } : {}),
    }
    const chars = fileDiff.oldContent.length + fileDiff.newContent.length
    if (chars > MIRRORED_FILE_DIFF_MAX_CHARS) {
      log.info(`not mirroring the ${event.relPath} diff card for ${event.threadId}: ${chars} chars`)
      return
    }
    try {
      saveActivityMessageIfAbsent({
        id: fileDiffRowId(event.fileEditId),
        conversationId: event.threadId,
        timestamp: turnEndedAt,
        fileDiff,
      })
    } catch (err) {
      log.warn(`failed to mirror file edit ${event.fileEditId} for ${event.threadId}: ${err}`)
    }
  }

  private addPendingRequest(event: PendingBlockingEvent): void {
    let byKey = this.pendingRequests.get(event.threadId)
    if (!byKey) {
      byKey = new Map()
      this.pendingRequests.set(event.threadId, byKey)
    }
    byKey.set(pendingRequestKey(event), event)
  }

  private resolvePendingRequest(threadId: string, key: string): void {
    const byKey = this.pendingRequests.get(threadId)
    if (!byKey) return
    byKey.delete(key)
    if (byKey.size === 0) this.pendingRequests.delete(threadId)
  }

  /**
   * The provider can no longer take an answer for anything open on this
   * thread. Every client is told, so no card is left with live buttons that
   * would answer nothing. A plan needs no answer from the provider (Implement
   * sends a new turn), so it is dropped without a notice.
   */
  private expirePendingRequests(threadId: string, reason: string): void {
    const byKey = this.pendingRequests.get(threadId)
    this.pendingRequests.delete(threadId)
    for (const event of byKey?.values() ?? []) {
      if (event.type === 'plan.proposed') continue
      log.info(`request ${event.requestId} on ${threadId} expired: ${reason}`)
      this.publish({ type: 'request.expired', threadId, requestId: event.requestId, reason })
    }
  }

  /** Whether the provider still waits on this approval or question. */
  private holdsPendingRequest(threadId: string, requestId: string): boolean {
    return [threadId, resolveRootThreadId(threadId)].some((id) => this.pendingRequests.get(id)?.has(requestId))
  }

  /**
   * Drop only the `plan.proposed` entries for a thread - called when the
   * user responds with a new turn (see the two `turnDepth` reset sites
   * below). A running turn can still be blocked on an open approval or
   * question at that moment (a Codex steer, or a `delivery: 'queue'` send
   * both prepare a turn while one is in flight), and those close only
   * through their own `request.closed` / `question.answered` events - never
   * through this.
   */
  private clearPendingPlans(threadId: string): void {
    const byKey = this.pendingRequests.get(threadId)
    if (!byKey) return
    for (const [key, event] of byKey) {
      if (event.type === 'plan.proposed') byKey.delete(key)
    }
    if (byKey.size === 0) this.pendingRequests.delete(threadId)
  }

  /**
   * A message the user sends while an approval card waits answers the card:
   * each open approval of the chat is denied with a reason, so the turn it
   * blocked goes on and takes the message as a steer (or, on an agent that
   * cannot steer, ends, and the queued message starts). Questions and plans are left alone, and so are the
   * broker's cards, which never hold a turn. A deny that fails refuses the send.
   */
  private async declinePendingApprovals(adapter: ProviderAdapter, threadId: string): Promise<void> {
    const open = new Set<string>()
    for (const id of [threadId, resolveRootThreadId(threadId)]) {
      for (const event of this.pendingRequests.get(id)?.values() ?? []) {
        if (event.type === 'request.opened') open.add(event.requestId)
      }
    }
    for (const requestId of open) {
      log.info(`request ${requestId} on ${threadId} declined by a user message`)
      try {
        await adapter.respondToRequest(threadId, requestId, 'deny', SEND_DECLINES_APPROVAL_REASON)
      } catch (error) {
        log.warn(`could not decline request ${requestId} on ${threadId}; the message is not sent`, error)
        throw new TurnNotAcceptedError('The waiting approval could not be declined, so the message was not sent.', {
          cause: error,
        })
      }
    }
  }

  /**
   * Original events for a thread's still-open cards. Resolves through
   * `resolveRootThreadId` because the id a client asks with can be the
   * rotated provider session id rather than the id these were recorded
   * under - the same gotcha `getConversationRuntimeMode` and friends hit
   * (see AGENTS.md's "Any new per-conversation setting..." note).
   */
  getPendingRequests(threadId: string): PendingBlockingEvent[] {
    const root = resolveRootThreadId(threadId)
    const byKey = this.pendingRequests.get(root)
    // Masked again: a secret saved after a card opened was not live when the card was published.
    return maskStoredValue(root, [...(byKey ? byKey.values() : []), ...this.agentApprovals.pendingEvents(root)])
  }

  /** A turn is running on this session id, or one is being prepared (before it counts as outstanding). */
  private runningOrPreparing(threadId: string): boolean {
    return this.sessionStatus.get(threadId) === 'running' || this.preparingTurns.has(threadId)
  }

  /** Whether any id of the thread runs, prepares or still owes a turn: a merge must not settle it. */
  isBusy(threadId: string): boolean {
    return this.isTurnInFlight(threadId) || threadFamilyIds(threadId).some((id) => this.runningOrPreparing(id))
  }

  /** Chats whose agent works on a turn now, or is about to. */
  runningTurnCount(): number {
    return [...this.sessionDescriptors.keys()].filter((id) => this.isBusy(id)).length
  }

  /** Whether the thread waits on the user: an open card, or a session that stopped with an error. */
  needsUser(threadId: string): boolean {
    return (
      this.getPendingRequests(threadId).length > 0 ||
      threadFamilyIds(threadId).some((id) => this.sessionStatus.get(id) === 'error')
    )
  }

  /** Whether any id of the thread has an accepted turn that has not completed. */
  isTurnInFlight(threadId: string): boolean {
    return threadFamilyIds(threadId).some((id) => this.hasOutstandingTurn(id))
  }

  /** Live sessions with their CURRENT status, not the status they started at. */
  listSessions(): ProviderSession[] {
    return [...this.sessionDescriptors.entries()].map(([threadId, session]) => {
      const title = getConversationTitle(threadId)
      return {
        ...session,
        status: this.sessionStatus.get(threadId) ?? session.status,
        ...(title ? { title } : {}),
      }
    })
  }

  /**
   * The other live sessions, for the `list_agent_sessions` tool.
   *
   * Keyed on the id each session started under, which is the id
   * `deliverPeerMessage` can look an adapter up by, so a model that passes one
   * back verbatim always resolves. Titles come from the DB rather than the
   * descriptor because that is what the user reads in the sidebar.
   */
  listPeerSessions(fromThreadId: string): PeerSessionSummary[] {
    const ownRoot = resolveRootThreadId(fromThreadId)
    const ownParent = this.hubStarter.parentOfOpenChild(ownRoot)
    const out: PeerSessionSummary[] = []
    for (const [threadId, session] of this.sessionDescriptors) {
      const root = resolveRootThreadId(threadId)
      if (threadId === fromThreadId || root === ownRoot) continue
      const lineage = this.peerLinks.isLineage(ownRoot, root)
      const expiresAt = this.peerLinks.expiresAtOf(ownRoot, root)
      out.push({
        sessionId: threadId,
        title: getConversationTitle(threadId) ?? threadId,
        folder: this.sessionCwd.get(threadId) ?? session.cwd,
        provider: session.provider,
        midTurn: this.hasOutstandingTurn(threadId),
        linked: this.peerLinks.isLinked(ownRoot, root),
        ...(expiresAt === null ? {} : peerLinkTimeFields(expiresAt, Date.now())),
        ...(lineage ? { hub: root === ownParent ? ('parent' as const) : ('child' as const) } : {}),
      })
    }
    // A parent on another machine's hub has no session here; the child still reaches it through the outbox.
    const stub = this.parentStubOf(ownRoot)
    if (stub && this.peerLinks.isLineage(ownRoot, stub))
      out.push({
        sessionId: stub,
        title: 'Parent chat (on another machine)',
        folder: '',
        midTurn: false,
        linked: false,
        hub: 'parent',
      })
    return out
  }

  isLinkedPeer(fromThreadId: string, sessionId: string): boolean {
    return this.peerLinks.isLinked(resolveRootThreadId(fromThreadId), resolveRootThreadId(sessionId))
  }

  isLineagePeer(fromThreadId: string, sessionId: string): boolean {
    return this.peerLinks.isLineage(resolveRootThreadId(fromThreadId), resolveRootThreadId(sessionId))
  }

  /** The parent stub of an open child here: its parent runs on another machine's hub. */
  private parentStubOf(threadId: string): string | null {
    const parentId = this.hubStarter.parentOfOpenChild(threadId)
    if (!parentId) return null
    try {
      return getHubParent(parentId)?.remoteHub ? parentId : null
    } catch (err) {
      log.warn(`could not read the parent of ${threadId}`, err)
      return null
    }
  }

  /**
   * An agent send from an open child to its parent stub, along the lineage
   * edge only: an outbox `message` item for the hub that owns the stub, which
   * charges the edge's budget there when it delivers. Any other target from
   * that child, and every other sender, takes the ordinary path. Null when
   * this send is not one.
   */
  private relayToParentStub(input: PeerMessageInput): { id: string; relayed: true } | null {
    const childId = resolveRootThreadId(input.fromThreadId)
    const parentId = this.parentStubOf(childId)
    if (!parentId || resolveRootThreadId(input.targetThreadId) !== parentId) return null
    const tooLarge = peerMessageTooLarge(input.text)
    if (tooLarge) throw new Error(tooLarge)
    if (countUnackedHubOutboxMessages(childId) >= HUB_OUTBOX_MESSAGES_PER_CHILD_MAX)
      throw new Error(HUB_OUTBOX_MESSAGES_FULL_TEXT)
    const id = insertHubOutboxMessage({ childId, parentId, text: input.text, delivery: input.delivery ?? 'queue' })
    log.info('child message for a parent on another machine stored in the outbox', {
      childId,
      parentId,
      chars: input.text.length,
    })
    this.notifyHubOutbox()
    return { id, relayed: true }
  }

  /** An open child of this hub that runs on another machine whose backend takes messages, or null. */
  private remoteChildTarget(targetThreadId: string): HubChildRow | null {
    if (!this.hubRemote || !this.hubChildrenOn() || !this.hubRemoteChildrenOn()) return null
    try {
      const row = getHubChild(resolveRootThreadId(targetThreadId))
      return row?.machineId && isOpenChildPhase(row.phase) && this.remoteControlOf(row) ? row : null
    } catch (err) {
      log.warn(`could not read the hub row of ${targetThreadId}`, err)
      return null
    }
  }

  /**
   * A parent's message (its agent's send, a Nudge passed on) to its child on
   * another machine. The lineage edge is charged here first, and the per-pair
   * guard; a spent budget refuses before any call. Then `hub-remote:deliver`
   * runs `peerDelivery` there; a failed call gives both charges back. The edge
   * is checked again once the client is ready, just before the write, as the
   * local path does after its checkpoint.
   */
  private async deliverToRemoteChild(
    input: PeerMessageInput,
    initiator: 'user' | 'agent',
    child: HubChildRow,
  ): Promise<{ id: string }> {
    const fromRoot = resolveRootThreadId(input.fromThreadId)
    if (initiator === 'user' || fromRoot !== child.parentId) throw new Error(CHILD_READ_ONLY_TEXT)
    const tooLarge = peerMessageTooLarge(input.text)
    if (tooLarge) throw new Error(tooLarge)
    const now = Date.now()
    const linkVerdict = this.peerLinks.checkSend(fromRoot, child.childId, now)
    if (!linkVerdict.linked) throw new Error(`${child.title} has no lineage edge to this chat.`)
    if (!linkVerdict.ok) {
      log.warn(`lineage peer send to a remote child refused (${linkVerdict.reason}): ${fromRoot} -> ${child.childId}`)
      throw new Error(linkVerdict.message)
    }
    const chargedEdge = this.peerLinks.edgeId(fromRoot, child.childId)
    const key = { fromThreadId: input.fromThreadId, targetThreadId: child.childId, text: input.text }
    const verdict = this.peerGuard.check(key, now)
    if (!verdict.ok) {
      this.peerLinks.release(fromRoot, child.childId, chargedEdge ?? undefined)
      throw new Error(verdict.message)
    }
    const fromLabel = input.fromLabel ?? getConversationTitle(input.fromThreadId) ?? 'Parent chat'
    const delivery = input.delivery ?? 'queue'
    const span = perfSpan('hub.remote-deliver', { childId: child.childId, machineId: child.machineId, delivery })
    try {
      await this.hubRemote!.deliver(child, input.text, delivery, fromLabel, () => {
        if (this.peerLinks.edgeId(fromRoot, child.childId) !== chargedEdge)
          throw new Error(
            `The lineage edge with "${child.title}" was removed while this message was being prepared. ${PEER_LINK_NOT_DELIVERED}`,
          )
      })
      span.end({ outcome: 'delivered' })
    } catch (err) {
      span.end({ outcome: 'refused' })
      this.peerGuard.release(verdict.id, key)
      this.peerLinks.release(fromRoot, child.childId, chargedEdge ?? undefined)
      throw err
    }
    const at = Date.now()
    try {
      saveMessageIfAbsent(
        `peer_${verdict.id}`,
        input.fromThreadId,
        'system',
        `${peerSentMarkerPrefix(initiator)} ${fromLabel} → ${child.title}`,
      )
    } catch (err) {
      log.warn(`failed to persist peer message ${verdict.id}: ${err}`)
    }
    log.info(`peer message delivered ${verdict.id} by ${initiator} to a child on another machine`, {
      lineage: true,
      requested: input.delivery ?? null,
      machineId: child.machineId,
    })
    this.publish({
      type: 'peer.message',
      threadId: input.fromThreadId,
      direction: 'sent',
      initiator,
      messageId: verdict.id,
      peerThreadId: child.childId,
      peerLabel: child.title,
      text: input.text,
      at,
    })
    this.announcePeerLinks([fromRoot, child.childId])
    return { id: verdict.id }
  }

  /** The id a live session runs under for this id: itself, its root, or another id rotated from that root. */
  private liveSessionId(threadId: string): string | null {
    if (this.sessionAdapters.has(threadId)) return threadId
    const root = resolveRootThreadId(threadId)
    if (this.sessionAdapters.has(root)) return root
    for (const id of this.sessionAdapters.keys()) if (resolveRootThreadId(id) === root) return id
    return null
  }

  private isLiveSession(threadId: string): boolean {
    return this.liveSessionId(threadId) !== null
  }

  private sessionTitle(threadId: string): string {
    return getConversationTitle(threadId) ?? threadId
  }

  /**
   * Link two live sessions on this backend, or renew an existing link with a
   * fresh budget of `messages` and a window of `windowMs` (the Link duration
   * setting when omitted). Reached only from the LINK_PEER handler, which is
   * user-directed and admin-scoped: no agent tool calls this.
   */
  linkPeers(threadId: string, peerThreadId: string, messages?: number, windowMs?: number): PeerLinkView[] {
    const a = resolveRootThreadId(threadId)
    const b = resolveRootThreadId(peerThreadId)
    // A child talks only with its parent, on the lineage edge Switchboard made.
    if (this.hubStarter.isOpenChild(a) || this.hubStarter.isOpenChild(b)) throw new Error(CHILD_READ_ONLY_TEXT)
    if (!this.isLiveSession(threadId))
      throw new Error('This chat is not running. Send it a message first, then link it.')
    if (!this.isLiveSession(peerThreadId)) {
      throw new Error(`"${this.sessionTitle(peerThreadId)}" is not running. Open it, then link again.`)
    }
    const windowLength = windowMs ?? peerLinkDefaultWindow(getSetting(PEER_LINK_DURATION_SETTING))
    const result = this.peerLinks.link(a, b, 'user', Date.now(), messages, windowLength)
    if (!result.ok) throw new Error(result.message)
    log.info(`peer link ${result.created ? 'created' : 'renewed'}: ${a} <-> ${b}`)
    this.announcePeerLinks([a, b])
    this.deliverHeldOnEdges(a, [b])
    return this.listPeerLinks(threadId)
  }

  /** Extend: more messages and a fresh window on one link. User-directed, admin-scoped. */
  extendPeerLink(threadId: string, peerThreadId: string): PeerLinkView[] {
    const a = resolveRootThreadId(threadId)
    const b = resolveRootThreadId(peerThreadId)
    const result = this.peerLinks.extend(a, b, 'user', Date.now())
    if (!result.ok) throw new Error(result.message)
    log.info(`peer link extended: ${a} <-> ${b}`)
    this.announcePeerLinks([a, b])
    this.deliverHeldOnEdges(a, [b])
    return this.listPeerLinks(threadId)
  }

  /**
   * Keep a message a spent link refused, in the sender's chat, where the user
   * can read it and send it by hand. The agent is told to report it too, but
   * an agent running unattended may never get that far.
   */
  private recordUndelivered(input: {
    fromThreadId: string
    fromLabel: string
    targetRoot: string
    targetLabel: string
    text: string
    reason: PeerLinkRefusal
    notify: boolean
    held?: boolean
  }): void {
    const messageId = peerUndeliveredId(input.fromThreadId, input.targetRoot, input.text)
    const content = formatUndeliveredMarker({
      to: input.targetRoot,
      toLabel: input.targetLabel,
      reason: input.reason,
      text: input.text,
      sent: false,
      ...(input.held ? { held: true } : {}),
    })
    try {
      // The same text refused again (its id is content-addressed) is undelivered
      // again, even if the user had sent the earlier copy by hand.
      if (!saveMessageIfAbsent(messageId, input.fromThreadId, 'system', content)) {
        rewriteSystemMarker(input.fromThreadId, messageId, PEER_UNDELIVERED_MARKER_PREFIX, () => content)
      }
    } catch (err) {
      log.warn(`failed to persist undelivered peer message ${messageId}: ${err}`)
    }
    this.publish({
      type: 'peer.undelivered',
      threadId: input.fromThreadId,
      messageId,
      peerThreadId: input.targetRoot,
      peerLabel: input.targetLabel,
      fromLabel: input.fromLabel,
      reason: input.reason,
      text: input.text,
      sent: false,
      ...(input.held ? { held: true } : {}),
      notify: input.notify,
      at: Date.now(),
    })
  }

  /**
   * The user sent a kept message by hand: its row now says so, on every client.
   * Only when what was delivered is that row's message to that session, so a
   * client cannot mark a row sent by delivering something else.
   */
  private markUndeliveredSent(
    fromThreadId: string,
    messageId: string,
    delivered: { targetRoot: string; text: string; fromLabel: string; bySwitchboard?: boolean },
  ): void {
    let rewritten: string | null = null
    try {
      // The row holds the text with live secrets masked.
      const storedText = maskStoredText(fromThreadId, delivered.text)
      rewritten = rewriteSystemMarker(fromThreadId, messageId, PEER_UNDELIVERED_MARKER_PREFIX, (content) => {
        const row = parseUndeliveredMarker(content)
        if (!row || row.to !== delivered.targetRoot || (row.text !== delivered.text && row.text !== storedText))
          return null
        const { held: _held, ...rest } = row
        return formatUndeliveredMarker(
          delivered.bySwitchboard ? { ...rest, sent: true, held: true } : { ...rest, sent: true },
        )
      })
    } catch (err) {
      log.warn(`failed to mark undelivered peer message ${messageId} as sent: ${err}`)
    }
    const row = rewritten === null ? null : parseUndeliveredMarker(rewritten)
    if (!row) return
    // Sent by hand: Switchboard no longer delivers it on its own.
    if (!delivered.bySwitchboard) this.dropHeldPeerMessage(messageId)
    this.publish({
      type: 'peer.undelivered',
      threadId: fromThreadId,
      messageId,
      peerThreadId: row.to,
      peerLabel: row.toLabel,
      fromLabel: delivered.fromLabel,
      reason: row.reason,
      text: row.text,
      sent: true,
      ...(row.held ? { held: true } : {}),
      notify: false,
      at: Date.now(),
    })
  }

  /**
   * Why a prepared peer delivery must not go out after all, or null. Run after
   * the checkpoint await: the target may have stopped or switched profile, and
   * a linked send's link may have been removed (or replaced by a new one).
   */
  private peerDeliveryProblem(input: {
    targetThreadId: string
    adapter: ProviderAdapter
    targetLabel: string
    chargedEdge: number | null
    fromRoot: string
    targetRoot: string
    /** The sender named a delivery, so a busy target queues it. */
    canQueue: boolean
  }): { reason: 'link-removed' | 'target-gone' | 'target-busy'; message: string } | null {
    if (input.chargedEdge !== null && this.peerLinks.edgeId(input.fromRoot, input.targetRoot) !== input.chargedEdge) {
      return {
        reason: 'link-removed',
        message: `The user removed the link with "${input.targetLabel}" while this message was being prepared. ${PEER_LINK_NOT_DELIVERED}`,
      }
    }
    if (
      this.sessionAdapters.get(input.targetThreadId) !== input.adapter ||
      this.switchingSessions.has(input.targetThreadId)
    ) {
      return {
        reason: 'target-gone',
        message: `"${input.targetLabel}" stopped or changed profiles before the message went out, so it was NOT delivered. Send it again once that session is running.`,
      }
    }
    // A turn may have started during the checkpoint await; an agent that cannot steer would drop the send.
    if (
      !input.canQueue &&
      !this.sessionCanSteer(input.adapter, input.targetThreadId) &&
      this.hasOutstandingTurn(input.targetThreadId)
    ) {
      return {
        reason: 'target-busy',
        message: `"${input.targetLabel}" is mid-turn and cannot take a message yet. Try again when it finishes.`,
      }
    }
    return null
  }

  /** Remove one link, or every link of this session when `peerThreadId` is omitted. */
  unlinkPeers(threadId: string, peerThreadId?: string): PeerLinkView[] {
    const root = resolveRootThreadId(threadId)
    const peers = this.peerLinks.unlink(
      root,
      peerThreadId === undefined ? undefined : resolveRootThreadId(peerThreadId),
    )
    if (peers.length > 0) {
      log.info(`peer link removed: ${root} <-> ${peers.join(', ')}`)
      this.announcePeerLinks([root, ...peers])
    }
    for (const peer of peers) this.releaseHeldPeerMessages(root, peer)
    return this.listPeerLinks(threadId)
  }

  listPeerLinks(threadId: string): PeerLinkView[] {
    return this.peerLinks
      .linksOf(resolveRootThreadId(threadId))
      .map((link) => ({ ...link, title: this.sessionTitle(link.peerThreadId) }))
  }

  /** A stopped or archived session takes its links with it. */
  dropPeerLinks(threadId: string): void {
    const root = resolveRootThreadId(threadId)
    const peers = this.peerLinks.removeSession(root)
    if (peers.length === 0) return
    log.info(`peer links dropped with ${root}: ${peers.join(', ')}`)
    this.announcePeerLinks([root, ...peers])
  }

  /** The user typed in this session: every link it is on gets a fresh budget. */
  private renewPeerLinks(threadId: string): void {
    const root = resolveRootThreadId(threadId)
    const peers = this.peerLinks.humanMessage(root, Date.now())
    if (peers.length > 0) this.announcePeerLinks([root, ...peers])
    this.deliverHeldOnEdges(root, peers)
  }

  /**
   * Keep an agent message a link refused only because its time was up, and
   * tell the sender's chat. It goes out on its own once the link is renewed or
   * the target chat's session next starts (`deliverHeldPeerMessages`).
   */
  private holdPeerMessage(message: HeldPeerMessage, notify: boolean): void {
    this.heldPeerMessages.set(message.id, message)
    try {
      this.heldPeerStore.put(message)
    } catch (err) {
      log.error(`could not store held peer message ${message.id}; it is kept until the backend stops`, err)
    }
    this.recordUndelivered({
      fromThreadId: message.fromThreadId,
      fromLabel: message.fromLabel,
      targetRoot: message.targetRoot,
      targetLabel: message.targetLabel,
      text: message.text,
      reason: 'link-expired',
      notify,
      held: true,
    })
  }

  private dropHeldPeerMessage(id: string): void {
    if (!this.heldPeerMessages.delete(id)) return
    try {
      this.heldPeerStore.remove(id)
    } catch (err) {
      log.warn(`could not remove delivered held peer message ${id} from the store`, err)
    }
  }

  /**
   * The user took the link away (unlink, or archived a chat): nothing held on
   * it goes out on its own any more. Each row turns back into an ordinary Not
   * delivered row the user can still send by hand.
   */
  releaseHeldPeerMessages(threadId: string, peerThreadId?: string): void {
    const root = resolveRootThreadId(threadId)
    const peer = peerThreadId === undefined ? undefined : resolveRootThreadId(peerThreadId)
    for (const m of [...this.heldPeerMessages.values()]) {
      const ends = [m.fromRoot, m.targetRoot]
      if (!ends.includes(root) || (peer !== undefined && !ends.includes(peer))) continue
      this.dropHeldPeerMessage(m.id)
      this.recordUndelivered({
        fromThreadId: m.fromThreadId,
        fromLabel: m.fromLabel,
        targetRoot: m.targetRoot,
        targetLabel: m.targetLabel,
        text: m.text,
        reason: 'link-removed',
        notify: false,
      })
    }
  }

  /** Held messages on the edges between `root` and each of `peers`, both directions. */
  private deliverHeldOnEdges(root: string, peers: readonly string[]): void {
    if (peers.length === 0) return
    this.deliverHeldPeerMessages(
      (m) =>
        (m.fromRoot === root && peers.includes(m.targetRoot)) || (m.targetRoot === root && peers.includes(m.fromRoot)),
    )
  }

  /**
   * Try every held message `which` picks. One that cannot go out yet (the
   * target is not running or is mid-turn) stays held for the next trigger.
   */
  private deliverHeldPeerMessages(which: (m: HeldPeerMessage) => boolean): void {
    for (const message of this.heldPeerMessages.values()) {
      if (!which(message) || this.deliveringHeld.has(message.id)) continue
      this.deliveringHeld.add(message.id)
      this.deliverPeerMessage(
        {
          fromThreadId: message.fromThreadId,
          fromLabel: message.fromLabel,
          targetThreadId: message.targetRoot,
          text: message.text,
          initiator: 'agent',
        },
        { held: message },
      )
        .catch((err) => log.info(`held peer message ${message.id} not delivered yet: ${errorMessage(err)}`))
        .finally(() => this.deliveringHeld.delete(message.id))
    }
  }

  private announcePeerLinks(threadIds: string[]): void {
    this.host.emit(ProviderChannels.PEER_LINKS_CHANGED, { threadIds })
  }

  async startManagedSession(opts: SessionStartOpts): Promise<ProviderSession> {
    if (!this.managedSessionStarter) throw new Error('Provider registry handlers are not ready.')
    return this.managedSessionStarter(opts)
  }

  /** `steerFallback`: a steer that cannot land when it reaches the adapter queues instead. */
  async submitManagedUserTurn(
    input: UserTurnSubmissionV1,
    opts: { steerFallback?: boolean } = {},
  ): Promise<UserTurnSubmissionResult> {
    const refusal = typeof input?.threadId === 'string' ? this.moveGate?.blocked(input.threadId) : null
    if (refusal) {
      const rejected = rejectedAtomicTurn(refusal)
      return rejected.status === 'rejected' ? { ...rejected, retryable: false } : rejected
    }
    return this.submitAtomicUserTurn(input, null, false, opts.steerFallback === true)
  }

  /**
   * Hand one live session's message to another on this backend.
   *
   * The ONE delivery path: the `/send-to` IPC handler calls it with
   * `initiator: 'user'` and the `send_agent_message` tool with
   * `initiator: 'agent'`. A second copy is how the guards, the approval gate or
   * the persistence would quietly diverge between the two.
   *
   * Delivery is an ordinary turn, which is what makes a peer message unable to
   * answer a pending approval: nothing here reaches `respondToRequest`.
   */
  async deliverPeerMessage(
    input: PeerMessageInput,
    opts: { held?: HeldPeerMessage; remoteChild?: true; remoteParent?: true } = {},
  ): Promise<{ id: string; held?: true; queued?: true; relayed?: true }> {
    const initiator = input.initiator ?? 'user'
    // A child here whose parent runs on another machine's hub: its message waits in the outbox for that hub.
    if (initiator === 'agent' && !opts.remoteChild && !opts.remoteParent) {
      const relayed = this.relayToParentStub(input)
      if (relayed) return relayed
    }
    // A child of this hub that runs on another machine: charged here, delivered there.
    const remoteTarget = opts.remoteChild || opts.remoteParent ? null : this.remoteChildTarget(input.targetThreadId)
    if (remoteTarget) return this.deliverToRemoteChild(input, initiator, remoteTarget)
    // Sent by the hub on another machine, which charged the lineage edge there: no row or event for the sender here.
    const noSenderRow = opts.remoteChild || opts.remoteParent
    // A held message already met the link once; it is not charged or refused for time again.
    const held = initiator === 'agent' ? opts.held : undefined
    // `sessionAdapters` is keyed by whatever id startSession ran under, so
    // try the caller's id before the resolved root. Resolving first reported
    // a live chat as "not running" whenever its session id had rotated.
    // A "not delivered" row names its target by root id, so a session running
    // under another id of that root is found too.
    let targetThreadId = this.liveSessionId(input.targetThreadId) ?? resolveRootThreadId(input.targetThreadId)
    const moveRefusal = this.moveGate?.blocked(targetThreadId)
    if (moveRefusal) throw new Error(moveRefusal)
    // An open child hears only from its parent (`/send-to` from the user included).
    const childParent = this.hubStarter.parentOfOpenChild(targetThreadId)
    if (childParent && (initiator === 'user' || resolveRootThreadId(input.fromThreadId) !== childParent)) {
      throw new Error(CHILD_READ_ONLY_TEXT)
    }
    if (childParent) {
      const childId = resolveRootThreadId(targetThreadId)
      this.hubNotes.task(childId)
      targetThreadId = await this.startStoredChild(childId, targetThreadId)
    }
    const senderParent = initiator === 'agent' ? this.hubStarter.parentOfOpenChild(input.fromThreadId) : null
    if (senderParent && resolveRootThreadId(targetThreadId) !== senderParent) {
      throw new Error('A child chat can message only its parent chat.')
    }
    if (this.switchingSessions.has(targetThreadId)) {
      throw new Error('That session is changing profiles. Try again when it reconnects.')
    }
    this.beginPreparingTurn(targetThreadId)
    let preparationPending = true
    const releasePreparation = (): void => {
      if (!preparationPending) return
      preparationPending = false
      this.finishPreparingTurn(targetThreadId)
    }
    try {
      // The adapter cannot know its own conversation's title, so the agent path
      // omits it. Without the fallback the peer is told the message came from
      // `agent_1712`.
      const fromLabel = input.fromLabel ?? getConversationTitle(input.fromThreadId) ?? input.fromThreadId
      // Prefer the id the caller named: a stale resolved root often has no
      // title row, and falling back to it labelled the error with a raw id.
      const targetLabel =
        getConversationTitle(input.targetThreadId) ?? getConversationTitle(targetThreadId) ?? targetThreadId
      // A session messaging itself loops. The composer already excludes it, but
      // the model picks its target from a list and can misread its own id.
      if (
        targetThreadId === input.fromThreadId ||
        resolveRootThreadId(input.fromThreadId) === resolveRootThreadId(targetThreadId)
      ) {
        throw new Error('That is this session. Pick one of the OTHER open sessions.')
      }
      const adapter = this.sessionAdapters.get(targetThreadId)
      if (!adapter) {
        throw new Error(`"${targetLabel}" is not running. Open it, then send again.`)
      }
      // An ACP agent that cannot steer drops a mid-turn send, so delivering into
      // a running turn would record a message the agent never saw. A send that
      // names a delivery queues there instead.
      if (
        !input.delivery &&
        !this.sessionCanSteer(adapter, targetThreadId) &&
        this.hasOutstandingTurn(targetThreadId)
      ) {
        throw new Error(`"${targetLabel}" is mid-turn and cannot take a message yet. Try again when it finishes.`)
      }

      // Exact for the agent path: `fromThreadId` there is the id the adapter runs
      // its session under, which is the id a turn was recorded against.
      const senderDepth = this.turnDepth.get(input.fromThreadId) ?? 0
      const fromRoot = resolveRootThreadId(input.fromThreadId)
      const targetRoot = resolveRootThreadId(targetThreadId)
      // Before the link check, which would otherwise keep an oversized body as
      // a "not delivered" row the per-pair guard never got to refuse.
      const tooLarge = peerMessageTooLarge(input.text)
      if (tooLarge) throw new Error(tooLarge)
      // A send along a link the user made spends that edge's budget INSTEAD of
      // the hop depth and per-sender budget. Only along that edge: the same
      // session sending anywhere else still meets both.
      // A held message is charged to the edge when the edge is live again; at a
      // target's start with the link out of time or gone it goes out uncharged.
      const linkVerdict =
        initiator === 'agent' &&
        !opts.remoteParent &&
        (!held || this.peerLinks.isLive(fromRoot, targetRoot, Date.now()))
          ? this.peerLinks.checkSend(fromRoot, targetRoot, Date.now())
          : { linked: false as const }
      if (held && linkVerdict.linked && !linkVerdict.ok) {
        throw new Error(`The link with "${targetLabel}" has no messages left, so the held message waits.`)
      }
      if (input.requireLink && !linkVerdict.linked) {
        throw new Error('The user removed the link with that session, so this message was not sent.')
      }
      const heldOnEdge = [...this.heldPeerMessages.values()].filter(
        (m) => m.fromRoot === fromRoot && m.targetRoot === targetRoot,
      ).length
      if (
        linkVerdict.linked &&
        !linkVerdict.ok &&
        linkVerdict.reason === 'link-expired' &&
        heldOnEdge < PEER_HELD_PER_EDGE_MAX
      ) {
        const id = peerUndeliveredId(input.fromThreadId, targetRoot, input.text)
        log.info(`linked peer send held until the link is renewed: ${input.fromThreadId} -> ${targetThreadId}`)
        this.holdPeerMessage(
          {
            id,
            fromThreadId: input.fromThreadId,
            fromRoot,
            fromLabel,
            targetRoot,
            targetLabel,
            text: input.text,
            heldAt: Date.now(),
          },
          linkVerdict.firstRefusal,
        )
        this.announcePeerLinks([fromRoot, targetRoot])
        return { id, held: true }
      }
      // A Send on the kept row would be a user message to an open child, which is refused,
      // so a lineage refusal keeps no row: the agent is told to report it instead.
      if (linkVerdict.linked && !linkVerdict.ok && this.peerLinks.isLineage(fromRoot, targetRoot)) {
        log.warn(`lineage peer send refused (${linkVerdict.reason}): ${input.fromThreadId} -> ${targetThreadId}`)
        throw new Error(linkVerdict.message)
      }
      if (linkVerdict.linked && !linkVerdict.ok) {
        log.warn(`linked peer send refused (${linkVerdict.reason}): ${input.fromThreadId} -> ${targetThreadId}`)
        this.recordUndelivered({
          fromThreadId: input.fromThreadId,
          fromLabel,
          targetRoot,
          targetLabel,
          text: input.text,
          reason: linkVerdict.reason,
          notify: linkVerdict.firstRefusal,
        })
        this.announcePeerLinks([fromRoot, targetRoot])
        throw new Error(linkVerdict.message)
      }
      // The edge this send was charged to. Checked again after the checkpoint
      // await: an unlink there, or an unlink and relink, is not the consent the
      // charge was made under.
      const chargedEdge = linkVerdict.linked ? this.peerLinks.edgeId(fromRoot, targetRoot) : null
      const releaseAgentSlot = (): void => {
        if (initiator !== 'agent') return
        if (chargedEdge !== null) this.peerLinks.release(fromRoot, targetRoot, chargedEdge)
        else this.peerAgentGuard.release(input.fromThreadId)
      }
      if (initiator === 'agent' && !linkVerdict.linked && !held && !opts.remoteParent) {
        const agentVerdict = this.peerAgentGuard.check({ fromThreadId: input.fromThreadId, senderDepth }, Date.now())
        if (!agentVerdict.ok) {
          log.warn(`agent peer send refused (${agentVerdict.reason}): ${input.fromThreadId} -> ${targetThreadId}`)
          throw new Error(agentVerdict.message)
        }
      }

      // A hand Send of a held row while Switchboard is delivering it would send it twice.
      const handSendOfHeld =
        initiator === 'user' && input.undeliveredId && this.heldPeerMessages.has(input.undeliveredId)
          ? input.undeliveredId
          : null
      if (handSendOfHeld) {
        if (this.deliveringHeld.has(handSendOfHeld))
          throw new Error('Switchboard is delivering this message now. Wait a moment.')
        this.deliveringHeld.add(handSendOfHeld)
      }
      try {
        const key = { fromThreadId: input.fromThreadId, targetThreadId, text: input.text }
        const verdict = this.peerGuard.check(key, Date.now())
        if (!verdict.ok) {
          releaseAgentSlot()
          log.warn(`peer message refused (${verdict.reason}): ${input.fromThreadId} -> ${targetThreadId}`)
          throw new Error(verdict.message)
        }

        const body = wrapPeerMessage(fromLabel, input.text)
        // Same pre-turn bookkeeping an ordinary send does, or this turn's file
        // edits produce no diff cards and notebook mirrors go unwatched.
        const targetCwd = this.sessionCwd.get(targetThreadId)
        const targetWasMidTurn = this.hasOutstandingTurn(targetThreadId)
        if (targetCwd) await this.checkpoints.beginTurn(targetThreadId, targetCwd, targetWasMidTurn)
        // The only await before sendTurn: everything from here to it is
        // synchronous, so what this sees is what the send runs under.
        const withdrawn = this.peerDeliveryProblem({
          targetThreadId,
          adapter,
          targetLabel,
          chargedEdge,
          fromRoot,
          targetRoot,
          canQueue: !!input.delivery,
        })
        if (withdrawn) {
          // A running turn keeps the checkpoint it now has; a fresh one belongs
          // to a turn that will not happen.
          // A turn that started meanwhile owns the checkpoint now.
          if (targetCwd && !targetWasMidTurn && withdrawn.reason !== 'target-busy')
            this.checkpoints.clear(targetThreadId)
          this.peerGuard.release(verdict.id, key)
          releaseAgentSlot()
          log.warn(
            `peer message withdrawn before delivery (${withdrawn.reason}): ${input.fromThreadId} -> ${targetThreadId}`,
          )
          if (withdrawn.reason === 'link-removed') {
            this.recordUndelivered({
              fromThreadId: input.fromThreadId,
              fromLabel,
              targetRoot,
              targetLabel,
              text: input.text,
              reason: 'link-removed',
              notify: false,
            })
          }
          throw new Error(withdrawn.message)
        }
        notebookManager.beginTurn(targetThreadId)
        const midTurn = this.hasOutstandingTurn(targetThreadId)
        const targetCanSteer = this.sessionCanSteer(adapter, targetThreadId)
        const targetSteerBlocked =
          this.steerBlocked.has(targetThreadId) ||
          (speaksAcp(adapter.provider) && this.hasOpenApprovalOrQuestion(targetThreadId, adapter))
        const delivery = input.delivery
          ? peerDelivery(adapter.provider, midTurn, input.delivery, targetSteerBlocked, targetCanSteer)
          : undefined
        const startsNewProviderTurn = startsOwnProviderTurn(adapter.provider, midTurn, delivery)
        if (startsNewProviderTurn) this.beginOutstandingTurn(targetThreadId)
        // Listed, promoted and cancelled by the id of the received row every client shows.
        const queuedId = delivery === 'queue' ? verdict.id : undefined
        const turnMessageId =
          queuedId ?? (midTurn && speaksAcp(adapter.provider) && targetCanSteer ? verdict.id : undefined)
        if (queuedId) {
          this.queuedTurns.expect(queuedId, `From "${fromLabel}": ${input.text}`, Date.now())
          this.queuedBodies.set(queuedId, { threadId: targetThreadId, body })
        }
        releasePreparation()
        // Set before the send, not after: the receiving model may call the peer
        // tool the moment its turn starts, and the depth has to already be there.
        const previousDepth = this.turnDepth.get(targetThreadId)
        this.turnDepth.set(targetThreadId, nextHopDepth(senderDepth, initiator))
        // Before the send: a snooze written while it is pending came after this message.
        const sentAt = Date.now()
        try {
          await this.wakeParked(targetThreadId)
          if (delivery) await adapter.sendTurn(targetThreadId, body, undefined, undefined, delivery, turnMessageId)
          else await adapter.sendTurn(targetThreadId, body)
        } catch (err) {
          if (startsNewProviderTurn) this.finishOutstandingTurn(targetThreadId)
          // The turn did NOT happen, so release the guard slot: otherwise an
          // identical retry is refused as a duplicate for the next 10 minutes.
          this.peerGuard.release(verdict.id, key)
          releaseAgentSlot()
          if (previousDepth === undefined) this.turnDepth.delete(targetThreadId)
          else this.turnDepth.set(targetThreadId, previousDepth)
          throw err
        } finally {
          if (queuedId) this.queuedTurns.settle(queuedId)
        }

        // A message a person sent wakes a snoozed chat; one from an agent does not.
        chatSnoozer()?.onEvent(targetRoot, {
          kind: 'message',
          from: initiator === 'user' ? 'person' : 'agent',
          at: sentAt,
        })
        const at = Date.now()
        // The receiving turn is persisted under the message id so a redelivery
        // of the same id cannot double-post, and the sender keeps a marker so
        // its own transcript says where the message went, and who decided. The
        // displayBody keeps the wrapper out of the bubble after a reload,
        // matching the live one.
        try {
          saveMessageIfAbsent(verdict.id, targetThreadId, 'user', body, undefined, `From "${fromLabel}": ${input.text}`)
          // A child on another machine has no chat here: its own transcript is on that machine.
          if (!noSenderRow)
            saveMessageIfAbsent(
              `peer_${verdict.id}`,
              input.fromThreadId,
              'system',
              `${peerSentMarkerPrefix(initiator)} ${fromLabel} → ${targetLabel}`,
            )
        } catch (err) {
          log.warn(`failed to persist peer message ${verdict.id}: ${err}`)
        }

        log.info(
          `peer message delivered ${verdict.id} by ${initiator}: ${input.fromThreadId} -> ${targetThreadId} chars=${input.text.length}`,
          {
            lineage: this.peerLinks.isLineage(fromRoot, targetRoot),
            requested: input.delivery ?? null,
            delivery: delivery ?? 'turn',
            ...(opts.remoteChild ? { remoteChild: true } : {}),
            ...(opts.remoteParent ? { remoteParent: true } : {}),
          },
        )
        if (!noSenderRow)
          this.publish({
            type: 'peer.message',
            threadId: input.fromThreadId,
            direction: 'sent',
            initiator,
            messageId: verdict.id,
            peerThreadId: targetThreadId,
            peerLabel: targetLabel,
            text: input.text,
            at,
          })
        this.publish({
          type: 'peer.message',
          threadId: targetThreadId,
          direction: 'received',
          initiator,
          messageId: verdict.id,
          peerThreadId: input.fromThreadId,
          peerLabel: fromLabel,
          text: input.text,
          at,
        })
        // A message the user sent along a link is a human message on that edge.
        const renewed = initiator === 'user' && this.peerLinks.renew(fromRoot, targetRoot, at)
        if (linkVerdict.linked || renewed) {
          this.announcePeerLinks([fromRoot, targetRoot])
        }
        if (initiator === 'user' && input.undeliveredId) {
          this.markUndeliveredSent(input.fromThreadId, input.undeliveredId, { targetRoot, text: input.text, fromLabel })
        }
        if (held) {
          this.dropHeldPeerMessage(held.id)
          this.markUndeliveredSent(input.fromThreadId, held.id, {
            targetRoot,
            text: input.text,
            fromLabel,
            bySwitchboard: true,
          })
        }
        if (renewed) this.deliverHeldOnEdges(fromRoot, [targetRoot])
        return { id: verdict.id, ...(queuedId ? { queued: true as const } : {}) }
      } finally {
        if (handSendOfHeld) this.deliveringHeld.delete(handSendOfHeld)
      }
    } finally {
      releasePreparation()
    }
  }

  /**
   * The mode a chat's writes are judged by: the adapter's own record, which
   * applies a queued message's mode only when it starts, or the saved mode of
   * a chat whose session is not running (a card answered after a restart).
   */
  private chatRuntimeMode(threadId: string): RuntimeMode {
    const live = this.liveSessionId(threadId)
    if (live)
      return (
        this.sessionAdapters.get(live)?.runtimeModeOf?.(live) ??
        this.sessionDescriptors.get(live)?.runtimeMode ??
        'sandbox'
      )
    try {
      const saved = getConversationRuntimeMode(resolveRootThreadId(threadId))
      return isRuntimeMode(saved) ? saved : 'sandbox'
    } catch (err) {
      log.warn(`could not read the saved runtime mode of ${threadId}`, err)
      return 'sandbox'
    }
  }

  /**
   * One of the MCP server's cards closed. Runs the write on an approval (with
   * every check after the card), records what happened as a system row in the
   * chat, and tells the agent unless the user chose quiet. The agent's turn is
   * Switchboard's: it leaves hop depth, session links and pending plans alone,
   * so a result can neither restart a peer chain nor stand in for the user.
   */
  private async reportAgentCard(
    card: AgentApprovalCard,
    close: ApprovalCardClose,
    response: HostWriteResponse,
  ): Promise<void> {
    const plan = card.plan
    if (isSecretRequestPlan(plan)) return this.reportSecretCard(card, plan.card.name, close)
    const what = isPrWritePlan(plan)
      ? prWritePlanSummary(plan)
      : isHubBatchPlan(plan)
        ? `the ${plan.view.rows.length} child chats`
        : isHubSettlePlan(plan)
          ? 'the settle of the child chats'
          : isDevicePlan(plan)
            ? devicePlanSummary(plan)
            : isAddProjectPlan(plan)
              ? 'the add of the project'
              : `the message to session ${plan.sessionId}`
    if (plan.kind === 'device-consent' && close.kind === 'deny') deviceService()?.deny(plan.deviceId, card.chatId)
    if (isHubBatchPlan(plan) && close.kind !== 'approve')
      this.hubStarter.closed(plan.batchId, close.kind === 'withdrawn' ? 'withdrawn' : 'denied')
    let outcome: ApprovalResultOutcome
    let text: string
    if (close.kind === 'approve') {
      try {
        const result = await this.runAgentWrite(card, response)
        outcome = result.isError ? 'failed' : 'done'
        text = result.content.map((c) => (c.type === 'text' ? c.text : '')).join('\n')
      } catch (err) {
        // The tools report refusals as results; a throw is a bug, and the agent still hears something it can act on.
        log.error(`running approved card ${card.requestId} threw`, err)
        outcome = 'failed'
        text = `Switchboard could not run ${what}: ${errorMessage(err)} It may or may not have been sent; tell the user rather than asking again.`
      }
    } else if (isAddProjectPlan(plan)) {
      outcome = close.kind === 'deny' ? (close.wake ? 'declined' : 'dismissed') : close.kind
      text = addProjectClosedText(plan, close.kind)
    } else if (close.kind === 'deny') {
      outcome = close.wake ? 'declined' : 'dismissed'
      text = declinedResultText(what)
    } else if (close.kind === 'withdrawn') {
      outcome = 'withdrawn'
      text = `You withdrew ${what}. Nothing was sent.`
    } else if (close.kind === 'expired') {
      outcome = 'expired'
      text = `Nobody answered the card for ${what} within 7 days, so it closed and nothing was sent.`
    } else {
      outcome = 'stopped'
      text = `The chat was stopped before the user answered, so ${what} was not sent.`
    }
    // A settle card made by an archive archived the chat: its agent is not woken.
    const wake =
      closeWakesAgent(close) &&
      !(isHubSettlePlan(plan) && plan.view.archiveParent && isConversationArchived(card.chatId))
    const delivery = await this.deliverApprovalResult(card, text, wake)
    const messageId = `apr_${card.requestId}`
    const plain = plan.kind === 'device-consent' ? deviceConsentRow(plan.deviceName, outcome, response) : null
    const content =
      plain ??
      formatApprovalResultMarker({
        requestId: card.requestId,
        title: card.hostWrite
          ? hostWriteTitle(card.hostWrite)
          : isHubBatchPlan(plan)
            ? HUB_START_RESULT_TITLE
            : isHubSettlePlan(plan)
              ? 'Settle child chats'
              : isDevicePlan(plan)
                ? `Use ${plan.deviceName}`
                : isAddProjectPlan(plan)
                  ? 'Add a project'
                  : 'Message another session',
        outcome,
        delivery,
        // The agent's text went to it above; the row gets the user's words.
        ...(isAddProjectPlan(plan) && close.kind !== 'approve'
          ? { text: 'No project was added.' }
          : agentResultUserCopy(outcome, text, isHubBatchPlan(plan))),
      })
    try {
      saveMessageIfAbsent(messageId, card.chatId, 'system', content)
    } catch (err) {
      log.warn(`failed to persist the result of approval card ${card.requestId}`, err)
    }
    this.publish({
      type: 'approval.result',
      threadId: this.liveSessionId(card.threadId) ?? card.threadId,
      messageId,
      requestId: card.requestId,
      content,
      at: Date.now(),
    })
  }

  /** A secret card closed: tell the agent the path (never the value) or why nothing was saved, and leave a row. */
  private async reportSecretCard(card: AgentApprovalCard, name: string, close: ApprovalCardClose): Promise<void> {
    let outcome: ApprovalResultOutcome
    let text: string
    if (close.kind === 'approve') {
      const saved = this.savedSecrets.get(card.requestId)
      this.savedSecrets.delete(card.requestId)
      if (!saved) {
        log.error(`secret card ${card.requestId} closed as saved without a saved file`)
        return
      }
      outcome = 'done'
      trackSecretAnswered('saved', Date.now() - card.openedAt)
      text = secretSavedText({
        name,
        file: saved.file,
        expiresAt: saved.expiresAt,
        machine: this.machineLabel ?? undefined,
        planMode: this.chatRuntimeMode(card.threadId) === 'plan',
      })
    } else if (close.kind === 'deny') {
      outcome = close.wake ? 'declined' : 'dismissed'
      trackSecretAnswered('declined', Date.now() - card.openedAt)
      text = secretDeclinedText(name)
    } else {
      outcome = close.kind
      // A Stop leaves secret cards open, so a secret card closed as stopped was archived.
      trackSecretClosed(close.kind === 'stopped' ? 'archived' : close.kind)
      text = secretClosedText(name, close.kind)
    }
    const delivery = await this.deliverApprovalResult(card, text, closeWakesAgent(close))
    const messageId = `apr_${card.requestId}`
    const content = formatApprovalResultMarker({
      requestId: card.requestId,
      title: `Secret ${name}`,
      outcome,
      text: close.kind === 'approve' ? `Saved ${name}.` : text,
      delivery,
    })
    try {
      saveMessageIfAbsent(messageId, card.chatId, 'system', content)
    } catch (err) {
      log.warn(`failed to persist the result of secret card ${card.requestId}`, err)
    }
    this.publish({
      type: 'approval.result',
      threadId: this.liveSessionId(card.threadId) ?? card.threadId,
      messageId,
      requestId: card.requestId,
      content,
      at: Date.now(),
    })
  }

  private async runAgentWrite(card: AgentApprovalCard, response: HostWriteResponse) {
    const threadId = this.liveSessionId(card.threadId) ?? card.threadId
    const runtimeMode = (): RuntimeMode => this.chatRuntimeMode(card.threadId)
    const publish = (event: RuntimeEvent): void => this.publish(event)
    const plan = card.plan
    if (isPrWritePlan(plan)) {
      return runPrWritePlan(
        { threadId, chatId: card.chatId, runtimeMode, publish, pullRequests: agentPullRequestAccess() },
        plan,
        response,
      )
    }
    if (isHubBatchPlan(plan)) {
      if (!this.hubChildrenOn()) return toolText('Child chats are turned off, so no children were started.', true)
      return this.hubStarter.approve(plan.batchId, runtimeMode())
    }
    if (isHubSettlePlan(plan)) {
      if (!this.hubChildrenOn()) return toolText('Child chats are turned off, so nothing was settled.', true)
      const shown = new Set(plan.view.rows.map((r) => r.childId))
      const settled = await this.hubSettler.run(plan.parentId, this.parentCwd(plan.parentId), 'card', shown)
      if (!settled.ok || !plan.view.archiveParent) return toolText(settled.text, !settled.ok)
      // Children started after the card opened are not on it: the chat stays until they settle too.
      if (this.unsettledChildren(plan.parentId).length > 0)
        return toolText(`${settled.text}\nThis chat has newer children, so it was not archived.`, true)
      await this.stopRemoteChildrenForArchive(plan.parentId)
      archiveConversation(plan.parentId)
      this.publishHubChange(plan.parentId, true)
      return toolText(settled.text)
    }
    if (isDevicePlan(plan)) {
      const devices = this.agentDevices()
      if (!devices) return toolText('Agents may not use devices any more, so nothing ran.', true)
      const deps = { threadId, chatId: () => card.chatId, runtimeMode, publish, devices }
      return runDevicePlan(deps, plan, response.deviceScope, () => this.turnInFlight(card.chatId))
    }
    // Saved only through answerAgentSecret, which reports its own result.
    if (isSecretRequestPlan(plan)) return toolText('A secret is not saved by an approval.', true)
    if (isAddProjectPlan(plan)) {
      const changed = (): void => this.host.emit(AppChannels.CONVERSATIONS_CHANGED)
      return runAddProjectPlan({ threadId, runtimeMode, publish, changed }, plan)
    }
    return runPeerSendPlan({ threadId, runtimeMode, publish, peers: this }, plan)
  }

  /**
   * Hand the agent its result: a new turn when it is idle, queued behind the
   * running turn when it is not, or held until the chat's session runs again.
   * Returns how it went, for the chat's row.
   */
  private async deliverApprovalResult(
    card: AgentApprovalCard,
    text: string,
    wake: boolean,
  ): Promise<ApprovalResultDelivery> {
    const body = approvalResultTurn({ requestId: card.requestId, toolName: card.toolName, text })
    const live = this.liveSessionId(card.threadId)
    // A profile switch or relocation is restarting the session: hold it, and
    // the move flushes it once it commits or rolls back (`flushHeldApprovalResults`).
    const running = live !== null && !this.switchingSessions.has(live) && !this.executionRoot?.isRelocating(live)
    const delivery = approvalResultDelivery({
      wake,
      live: running,
      midTurn: live !== null && this.hasOutstandingTurn(live),
    })
    if (delivery === 'none') return 'none'
    if (
      (delivery === 'turn' || delivery === 'queue') &&
      live &&
      (await this.sendApprovalResultTurn(live, body, card.requestId))
    )
      return delivery
    this.holdApprovalResult(card.chatId, card.requestId, body)
    return 'hold'
  }

  private holdApprovalResult(chatId: string, requestId: string, body: string): void {
    try {
      this.approvalStore.holdResult({ id: `apr_${requestId}`, chatId, body, at: Date.now() })
    } catch (err) {
      log.error(
        `could not keep the result of approval card ${requestId} for later; the agent will not hear about it`,
        err,
      )
    }
  }

  /**
   * One result turn, with the bookkeeping an ordinary send does (checkpoint,
   * outstanding turn) and none of a human one: `turnDepth`, links and pending
   * plans are untouched. False when the adapter refused it.
   */
  private async sendApprovalResultTurn(
    threadId: string,
    body: string,
    requestId: string,
    queueBehindTurn?: boolean,
    queuedLabel = 'Switchboard: an approval result',
  ): Promise<boolean> {
    const adapter = this.sessionAdapters.get(threadId)
    if (!adapter) return false
    const moveRefusal = this.moveGate?.blocked(threadId)
    if (moveRefusal) {
      log.info('turn not sent: the chat moved or is moving', { threadId, requestId })
      return false
    }
    this.beginPreparingTurn(threadId)
    let preparing = true
    const release = (): void => {
      if (!preparing) return
      preparing = false
      this.finishPreparingTurn(threadId)
    }
    try {
      const midTurn = queueBehindTurn ?? this.hasOutstandingTurn(threadId)
      const cwd = this.sessionCwd.get(threadId)
      if (!midTurn && cwd) await this.checkpoints.beginTurn(threadId, cwd)
      if (this.sessionAdapters.get(threadId) !== adapter) return false
      notebookManager.beginTurn(threadId)
      const delivery = midTurn ? ('queue' as const) : undefined
      // `midTurn`, not the count: a limit resume is its own turn while held messages still count.
      const startsNewProviderTurn = startsOwnProviderTurn(adapter.provider, midTurn, delivery)
      if (startsNewProviderTurn) this.beginOutstandingTurn(threadId)
      const queuedId = midTurn ? `apr_${requestId}` : undefined
      if (queuedId) {
        this.queuedTurns.expect(queuedId, queuedLabel, Date.now())
        this.queuedBodies.set(queuedId, { threadId, body })
      }
      release()
      try {
        await this.wakeParked(threadId)
        await adapter.sendTurn(threadId, body, undefined, undefined, delivery, queuedId)
      } catch (err) {
        if (startsNewProviderTurn) this.finishOutstandingTurn(threadId)
        log.warn(`approval result ${requestId} was not delivered to ${threadId}`, err)
        return false
      } finally {
        if (queuedId) this.queuedTurns.settle(queuedId)
      }
      log.info(`approval result ${requestId} delivered to ${threadId}${midTurn ? ' behind the running turn' : ''}`)
      return true
    } finally {
      release()
    }
  }

  /**
   * Results held while the chat was not running, delivered once its session
   * runs again: after a plain start, and after a profile switch or relocation
   * commits or rolls back. A no-op while one of those is still under way.
   */
  private async flushHeldApprovalResults(threadId: string): Promise<void> {
    if (
      !this.sessionAdapters.has(threadId) ||
      this.switchingSessions.has(threadId) ||
      this.executionRoot?.isRelocating(threadId)
    )
      return
    const chatId = resolveRootThreadId(threadId)
    let held
    try {
      held = this.approvalStore.takeHeldResults(chatId)
    } catch (err) {
      log.warn(`could not read held approval results for ${chatId}`, err)
      return
    }
    for (const result of held) {
      const requestId = result.id.replace(/^apr_/, '')
      if (!(await this.sendApprovalResultTurn(threadId, result.body, requestId)))
        this.holdApprovalResult(chatId, requestId, result.body)
    }
  }

  private flushHeldApprovalResultsLater(threadId: string): void {
    this.flushHeldApprovalResults(threadId).catch((err) =>
      log.warn(`held approval results for ${threadId} failed`, err),
    )
  }

  /** The user's Stop on a chat: its own turn. On an open child it stops the child itself. */
  private async interruptChat(threadId: string): Promise<{ live: boolean }> {
    deviceService()?.interruptChat(resolveRootThreadId(threadId))
    if (!this.hubChildrenOn()) return this.interruptOwnTurn(threadId)
    if (this.hubStarter.isOpenChild(threadId)) {
      if (
        (this.startingSessions.has(threadId) && !this.sessionAdapters.has(threadId)) ||
        this.parkedSessions.get(threadId)?.waking
      )
        return this.interruptOwnTurn(threadId)
      return { live: await this.stopHubChild(threadId, 'user') }
    }
    // A parent's Stop ends its own turn only: its children keep the work they
    // are doing, and their updates still reach it, since a hub runs on its
    // own. Stop all (`provider:hub-stop-children`) stops them and holds the
    // updates until the user's next message or Show now.
    return this.interruptOwnTurn(threadId)
  }

  private async interruptOwnTurn(threadId: string): Promise<{ live: boolean }> {
    const adapter = this.sessionAdapters.get(threadId)
    const waking = !!this.parkedSessions.get(threadId)?.waking
    if (!adapter || waking) {
      // A profile switch restarts the session itself; a Stop there is not
      // a cancel of the switch.
      if ((waking || this.startingSessions.has(threadId)) && !this.switchingSessions.has(threadId))
        this.stopRequestedDuringStart.add(threadId)
      return { live: false }
    }
    const live = this.hasOutstandingTurn(threadId) || this.sessionStatus.get(threadId) === 'running'
    this.limitResumer?.disarm(threadId, 'stop')
    this.settleAfterTurn.delete(resolveRootThreadId(threadId))
    if (live) {
      this.steerBlocked.add(threadId)
      this.turnInterrupted.add(threadId)
    }
    await adapter.interruptTurn(threadId)
    return { live }
  }

  /**
   * The user stopped or archived the chat: its open cards close unanswered.
   * A secret request and its saved files live with the chat, so only an
   * archive closes and deletes them.
   */
  closeAgentCards(threadId: string, opts: { archived?: boolean } = {}): void {
    const root = resolveRootThreadId(threadId)
    deviceService()
      ?.closeChat(root, opts.archived)
      .catch((err: unknown) => log.warn(`could not close the devices of ${root}`, err))
    try {
      this.agentApprovals.closeChat(root, { secrets: opts.archived })
    } finally {
      if (opts.archived && this.secretStore) {
        const store = this.secretStore
        try {
          const live = store.listChat(root).filter((row) => row.deletedAt === null)
          store.removeChat(root)
          for (const row of live) {
            const deletedAt = store.get(row.id)?.deletedAt ?? null
            if (deletedAt === null) continue
            this.secretExtends.delete(row.id)
            trackSecretClosed('archived')
          }
        } catch (err) {
          log.warn(`could not delete the secrets of archived chat ${root}; the sweep retries`, errCode(err))
        }
      }
    }
  }

  /**
   * The user's answer to a secret card, from the desktop's answer channel.
   * A save writes the file and its row, then closes the card, whose result
   * turn names the path. The value is dropped here and never logged.
   */
  answerAgentSecret(
    threadId: string,
    cardId: string,
    answer: { save: string } | { decline: true },
  ): { ok: true } | { ok: false; message: string } {
    if (!this.secretStore || !this.secretRequestOn()) return { ok: false, message: 'Secret requests are turned off.' }
    if (isConversationArchived(resolveRootThreadId(threadId))) return { ok: false, message: 'This chat is archived.' }
    if (!isSecretCardId(cardId)) return { ok: false, message: 'That request is no longer open.' }
    // The answer crosses IPC, so its shape is checked here, not trusted from the type.
    const raw = answer as { save?: unknown; decline?: unknown } | null
    if (raw?.decline === true && raw.save === undefined)
      return this.agentApprovals.respond(threadId, cardId, 'deny', {}, { mayApproveHostWrite: false, label: 'desktop' })
    if (typeof raw?.save !== 'string' || raw.decline !== undefined)
      return { ok: false, message: 'The answer must be a value to save or a decline.' }
    const value = Buffer.from(raw.save, 'utf8')
    try {
      if (value.length === 0 || value.length > SECRET_VALUE_MAX_BYTES)
        return { ok: false, message: 'The value must be 1 byte to 16 KiB.' }
      const store = this.secretStore
      return this.agentApprovals.saveSecret(threadId, cardId, (card) => {
        if (!isSecretRequestPlan(card.plan)) throw new Error('not a secret card')
        const saved = store.save({
          threadId: card.chatId,
          name: card.plan.card.name,
          value,
          cardId,
          expiresAt: Date.now() + SECRET_TTL_MS[card.plan.card.ttl],
          machineId: this.machineLabel,
        })
        this.savedSecrets.set(cardId, saved)
      })
    } catch (err) {
      log.warn(`could not save the secret for card ${cardId}; the card stays open`, errCode(err))
      return { ok: false, message: 'Switchboard could not save it. Try again.' }
    } finally {
      value.fill(0)
    }
  }

  /**
   * A secret of this chat, or null. Extend and Delete now act only on a
   * secret the asking chat owns, so another chat's id does nothing.
   */
  private ownedSecret(threadId: string, secretId: string) {
    const row = this.secretStore?.get(secretId) ?? null
    return row && row.rootThreadId === resolveRootThreadId(threadId) ? row : null
  }

  /** The headless server on an SSH machine names itself, so the agent's result says where the file is. */
  setMachineLabel(label: string): void {
    this.machineLabel = label
  }

  /** The desktop main process hands over its hub client to other machines (`ipc/machines.ts`). */
  setRemoteHubClients(clients: RemoteHubClients): void {
    this.remoteHubClients = clients
    this.hubOutbox?.dispose()
    for (const off of this.hubOutboxSubscriptions.splice(0)) off()
    const outbox = new HubRemoteOutbox(this.hubRemoteOutboxHost(clients))
    this.hubOutbox = outbox
    const control = new HubRemoteControl({
      enabled: () => this.hubRemoteChildrenOn(),
      installId: () => hubInstallId(),
      machineState: (machineId) => clients.machineState(machineId),
      machineName: (machineId) => clients.machineName(machineId),
      reconnecting: (machineId) => clients.reconnecting(machineId),
      lastSeenAt: (machineId) => getMachineSnapshotSyncedAt(machineId),
      control: (machineId) => clients.controlOf(machineId),
      supportsControl: (machineId) => clients.supportsControl(machineId),
      invoke: (machineId, channel, ...args) => clients.invoke(machineId, channel, ...args),
      changed: (parentId, rows) => this.publishHubChange(parentId, rows),
      stoppedWhileStarting: (childId, there) => {
        if (there) void this.hubStarter.reconcileRemote({ childId })
        else this.hubStarter.remoteChildFailedStart(childId)?.()
      },
    })
    this.hubRemote = control
    // A connect sends that machine's pending stops first; then remote starts left `starting`
    // (a quit, a timeout) are asked again, its outbox is pulled and its views are read.
    // A removal fails its starting rows.
    // A machine that was connected before in this run and came back: one `hub.remote-reconnect` line.
    const connected = async (machineId: string, downMs?: number): Promise<void> => {
      const span =
        downMs === undefined
          ? null
          : perfSpan('hub.remote-reconnect', {
              machineId,
              downMs,
              children: listOpenRemoteHubChildren().filter((c) => c.machineId === machineId).length,
            })
      await control.flush(machineId)
      void this.hubStarter.reconcileRemote({ machineId })
      const pulled = outbox.connected(machineId)
      await control.connected(machineId)
      span?.end({ outboxItems: await pulled })
    }
    clients.setMachineListener((machineId, change, downMs) => {
      if (change === 'removed') {
        this.hubStarter.remoteMachineRemoved(machineId)
        control.removed(machineId)
      } else void connected(machineId, downMs)
    })
    this.hubOutboxSubscriptions.push(
      clients.on(HubRemoteChannels.OUTBOX, (machineId) => void outbox.pull(machineId)),
      clients.on(HubRemoteChannels.CHILDREN_CHANGED, (machineId, ids) => control.childrenChanged(machineId, ids)),
      // A socket that reconnected under a connected machine: a Stop kept on a lost answer goes now,
      // then the views are read again, since change events may have been missed.
      clients.onResync((machineId) => {
        void control.connected(machineId)
        void outbox.pull(machineId)
      }),
    )
    // At launch too, pending stops go before the starts are asked again.
    const already = clients.connectedMachineIds()
    void Promise.all(already.map((machineId) => control.flush(machineId))).then(() => {
      void this.hubStarter.reconcileRemote()
      for (const machineId of already) {
        void outbox.connected(machineId)
        void control.connected(machineId)
      }
    })
  }

  private hubRemoteOutboxHost(clients: RemoteHubClients): HubRemoteOutboxHost {
    return {
      enabled: () => this.hubRemoteChildrenOn(),
      installId: () => hubInstallId(),
      supportsOutbox: (machineId) => clients.supportsOutbox(machineId),
      invoke: (machineId, channel, ...args) => clients.invoke(machineId, channel, ...args),
      recordWake: (w, inTransaction) => {
        this.hubWakes.record(w, inTransaction)
        this.publishHubChange(w.parentId)
      },
      failedStart: (childId) => this.hubStarter.remoteChildFailedStart(childId),
      parentRunning: (parentId) => {
        const target = this.liveSessionId(parentId)
        return target !== null && !this.switchingSessions.has(target)
      },
      // The pair `deliverPeerMessage` checks the rate on.
      rateHasRoom: (child) =>
        this.peerGuard.hasRoom(child.childId, this.liveSessionId(child.parentId) ?? child.parentId, Date.now()),
      deliverMessage: (m) => this.deliverRemoteChildMessage(m.child, m.text, m.delivery),
    }
  }

  /**
   * A message a child on another machine sent its parent, imported from that
   * machine's outbox: delivered along the lineage edge as the child's own send
   * would be, which charges the edge's budget here first. Only for an open
   * child of that parent with a live edge; never a card, a setting or a mode.
   */
  private async deliverRemoteChildMessage(
    child: HubChildRow,
    text: string,
    delivery: TurnDelivery,
  ): Promise<{ ok: true } | { ok: false; reason: string }> {
    if (!child.machineId || !isOpenChildPhase(child.phase)) return { ok: false, reason: 'the child is not open' }
    if (!this.peerLinks.isLineage(child.childId, child.parentId))
      return { ok: false, reason: 'the child has no lineage edge to its parent' }
    try {
      await this.deliverPeerMessage(
        {
          fromThreadId: child.childId,
          targetThreadId: child.parentId,
          text,
          initiator: 'agent',
          fromLabel: child.title,
          delivery,
        },
        { remoteChild: true },
      )
      return { ok: true }
    } catch (err) {
      return { ok: false, reason: err instanceof Error ? err.message : String(err) }
    }
  }

  /** The headless server's build version, for `hub-remote:describe`; the desktop answers its app version. */
  setBackendVersion(version: string): void {
    this.backendVersion = version
  }

  /** "Extend" on the saved line: 24 hours from now. The agent is not told. */
  extendAgentSecret(
    threadId: string,
    secretId: string,
  ): { ok: true; expiresAt: number } | { ok: false; message: string } {
    if (!this.secretStore || !this.secretRequestOn()) return { ok: false, message: 'Secret requests are turned off.' }
    const expiresAt = Date.now() + SECRET_EXTEND_MS
    if (!this.ownedSecret(threadId, secretId) || !this.secretStore.extend(secretId, expiresAt))
      return { ok: false, message: 'That secret is gone.' }
    // A same-name save retires a row without a callback here, so drop counts of retired rows on the way.
    // The expiry is already moved, so a failed lookup here must not fail the Extend.
    for (const id of this.secretExtends.keys()) {
      try {
        if (this.secretStore.get(id)?.deletedAt !== null) this.secretExtends.delete(id)
      } catch (err) {
        log.warn('could not read a secret row while pruning extend counts', errCode(err))
      }
    }
    const count = (this.secretExtends.get(secretId) ?? 0) + 1
    this.secretExtends.set(secretId, count)
    trackSecretExtended(count)
    return { ok: true, expiresAt }
  }

  /** A saved file reached its expiry and the store deleted it. */
  private secretFileExpired(secretId: string): void {
    this.secretExtends.delete(secretId)
    trackSecretClosed('expired')
  }

  /** "Delete now" on the saved line. The agent is not told. */
  deleteAgentSecret(threadId: string, secretId: string): { ok: true } | { ok: false; message: string } {
    if (!this.secretStore || !this.secretRequestOn()) return { ok: false, message: 'Secret requests are turned off.' }
    if (!this.ownedSecret(threadId, secretId) || !this.secretStore.remove(secretId))
      return { ok: false, message: 'That secret is gone.' }
    this.secretExtends.delete(secretId)
    trackSecretClosed('deleted')
    return { ok: true }
  }

  /** The chat's saved secrets for its saved lines: names, card ids and times, never a value. */
  listAgentSecrets(threadId: string): { ok: true; secrets: AgentSecretView[] } | { ok: false; message: string } {
    if (!this.secretStore || !this.secretRequestOn()) return { ok: false, message: 'Secret requests are turned off.' }
    const now = Date.now()
    const secrets = this.secretStore.listChat(threadId).map((row) => ({
      id: row.id,
      name: row.name,
      cardId: row.cardId,
      createdAt: row.createdAt,
      expiresAt: row.expiresAt,
      deletedAt: row.deletedAt,
      status: agentSecretStatus(row, now),
    }))
    return { ok: true, secrets }
  }

  /**
   * Give a starting session its Switchboard MCP server: a token bound to this
   * thread, and the tools built against this registry. A failure leaves the
   * agent without the tools rather than failing the session.
   */
  private async openSwitchboardMcp(threadId: string, provider: ProviderKind): Promise<SwitchboardMcpLaunch | null> {
    if (!this.switchboardMcp) return null
    const chatId = (): string => resolveRootThreadId(threadId)
    const runtimeMode = (): RuntimeMode => this.chatRuntimeMode(threadId)
    const publish = (event: RuntimeEvent): void => this.publish(event)
    // Depth 1: an open child gets no parent tools and no hub paragraph.
    const hubOn = this.hubChildrenOn()
    const openChild = hubOn && this.hubStarter.isOpenChild(threadId)
    const parentTools = hubOn && !openChild
    const hubClients = parentTools && this.listMachinesOffered() ? this.remoteHubClients : null
    // An open child chat is not where the user is looking, so it gets neither the tool nor the instructions.
    const secretsOn = this.secretRequestOn() && !openChild
    const previewRender = this.visualPreviewRender()
    const devices = this.agentDevices()
    const instructions = [
      parentTools ? HUB_INSTRUCTIONS : '',
      hubClients ? LIST_MACHINES_INSTRUCTIONS : '',
      secretsOn ? SECRET_INSTRUCTIONS : '',
      previewRender ? VISUAL_PREVIEW_INSTRUCTIONS : '',
      devices ? DEVICE_INSTRUCTIONS : '',
    ]
      .filter(Boolean)
      .join(' ')
    try {
      return await this.switchboardMcp.open(
        threadId,
        () => [
          ...buildPrTools({
            threadId,
            chatId: chatId(),
            agentLabel: agentLabel(toAgentProvider(provider)),
            cwd: () => this.sessionDescriptors.get(threadId)?.cwd ?? null,
            runtimeMode,
            publish,
            approvals: this.agentApprovals,
            budget: this.agentWriteBudget,
            createBudget: this.agentCreateBudget,
            pullRequests: agentPullRequestAccess(),
          }),
          ...buildPrLinkTools({
            threadId,
            chatId: chatId(),
            runtimeMode,
            publish,
            pullRequests: agentPullRequestAccess(),
          }),
          ...buildPeerMcpTools({
            threadId,
            chatId: chatId(),
            runtimeMode,
            publish,
            approvals: this.agentApprovals,
            peers: this,
            hubChildren: hubOn,
          }),
          ...buildRenameChatTool({
            threadId,
            chatId,
            runtimeMode,
            publish,
            isOpenChild: () => this.hubChildrenOn() && this.hubStarter.isOpenChild(threadId),
            rename: (id, title) => this.renameChatForAgent(id, title),
          }),
          ...buildSettleChatTool({
            threadId,
            chatId,
            runtimeMode,
            publish,
            isOpenChild: () => this.hubChildrenOn() && this.hubStarter.isOpenChild(threadId),
            blockedBy: (id) => this.settleBlockedBy(id),
            afterTurn: (id) => void this.settleAfterTurn.add(id),
          }),
          ...buildAddProjectTool({
            threadId,
            chatId: chatId(),
            runtimeMode,
            publish,
            approvals: this.agentApprovals,
          }),
          ...buildApprovalMcpTools({ chatId: chatId(), approvals: this.agentApprovals }),
          ...(secretsOn
            ? buildSecretMcpTools({
                threadId,
                chatId: chatId(),
                runtimeMode,
                isOpenChild: () => this.hubChildrenOn() && this.hubStarter.isOpenChild(threadId),
                archived: () => isConversationArchived(chatId()),
                approvals: this.agentApprovals,
                limiter: this.secretLimiter,
                agentKind: provider,
                remote: this.machineLabel !== null,
                storeLimits: () => this.secretStore?.limits() ?? {},
              })
            : []),
          ...(parentTools
            ? buildHubMcpTools({
                parent: () => ({
                  threadId: this.liveSessionId(threadId) ?? threadId,
                  parentId: chatId(),
                  projectPath:
                    getConversationById(chatId())?.project_path ?? this.sessionDescriptors.get(threadId)?.cwd ?? '',
                  cwd: this.sessionDescriptors.get(threadId)?.cwd ?? '',
                  mode: runtimeMode(),
                  agent: toAgentProvider(provider),
                  instanceId: this.sessionDescriptors.get(threadId)?.instanceId ?? null,
                  model: this.parentModelForHub(threadId, chatId(), toAgentProvider(provider)),
                }),
                accountsTool: hubClients ? 'list_machines' : this.instinctBridgeOn() ? 'list_agents' : null,
                starter: this.hubStarter,
                machines: hubClients !== null,
                resources: (id) => this.hubSampler?.resourcesOf(id),
                publish,
                subagents: (id) => this.hubSubagents.countsOf(this.liveSessionId(id) ?? id),
                waiting: (id) => this.hubCardAlerts.waiting(id),
                move: (childId, targetId) => this.moveHubChild(chatId(), runtimeMode(), childId, targetId),
                settle: async (childIds) => {
                  const r = await this.settleChildren(chatId(), false, childIds)
                  return toolText(r.text, r.status === 'refused')
                },
                interrupt: async (childId) => {
                  const child = getHubChild(resolveRootThreadId(childId))
                  if (!child || child.parentId !== chatId() || !isOpenChildPhase(child.phase))
                    return toolText('That is not an open child of this chat.', true)
                  if (child.machineId && !this.remoteControlOf(child)) return toolText(HUB_REMOTE_STOP_LATER_TEXT, true)
                  // The stop drops what waits behind the turn, so the parent
                  // is given the text back rather than losing it silently.
                  // Under the id the session runs under, as the stop reads it:
                  // the ledger is keyed by that id, not by the root. A child on
                  // another machine holds its queue there, so none is named.
                  const dropped = this.listQueuedTurns(this.liveSessionId(child.childId) ?? child.childId)
                    .map((q) => q.text.trim())
                    .filter(Boolean)
                  let ran: boolean
                  try {
                    ran = await this.stopHubChild(child.childId, 'parent')
                  } catch (err) {
                    return toolText(
                      `Could not stop ${child.title}: ${err instanceof Error ? err.message : String(err)}`,
                      true,
                    )
                  }
                  const held =
                    dropped.length === 0
                      ? ''
                      : ` ${dropped.length} message${dropped.length === 1 ? '' : 's'} waited behind its turn and did` +
                        ` not run. Send ${dropped.length === 1 ? 'it' : 'them'} again when it goes on:\n` +
                        dropped.map((text) => `- ${text}`).join('\n')
                  return toolText((ran ? `Stopped ${child.title}.` : `${child.title} had no running turn.`) + held)
                },
                read: (args) =>
                  readChild(
                    {
                      parentId: chatId(),
                      load: async (id) => (await loadConversationHistory(id, '')).messages,
                      remote: (child, readArgs) => this.remoteControlOf(child)?.read(child, readArgs) ?? null,
                    },
                    args,
                  ),
                remote: {
                  refresh: (parentId) =>
                    this.hubRemoteChildrenOn()
                      ? (this.hubRemote?.refreshParent(parentId) ?? Promise.resolve())
                      : Promise.resolve(),
                  factsOf: (child) => (this.hubRemoteChildrenOn() ? (this.hubRemote?.factsOf(child) ?? null) : null),
                },
              })
            : []),
          ...(hubClients
            ? [
                buildListMachinesTool({
                  projectPath: () =>
                    this.sessionCwd.get(threadId) ||
                    this.parentCwd(chatId()) ||
                    this.sessionDescriptors.get(threadId)?.cwd ||
                    '',
                  describeLocal: () => describeThisMachine(this.hubDescribeDeps()),
                  remoteEntries: () => hubClients.entries(),
                }),
              ]
            : []),
          ...(openChild
            ? buildChildHubMcpTools({
                threadId,
                runtimeMode,
                starter: this.hubStarter,
                report: (input) => this.reportToHub(threadId, input),
              })
            : []),
          ...(previewRender
            ? [buildVisualPreviewTool({ threadId, chatId, render: previewRender, counter: this.visualPreviews })]
            : []),
          ...(devices
            ? buildDeviceTools({
                threadId,
                chatId,
                runtimeMode,
                publish,
                devices,
                approvals: this.agentApprovals,
                agent: () => this.deviceAgent(threadId),
              })
            : []),
          // The bridge's rename_chat names any allowed chat; this chat's own
          // rename_chat (above) holds the name here, and a second tool with it
          // makes Antigravity refuse every turn.
          ...(this.instinctBridgeOn()
            ? buildBridgeTools({
                chatId,
                runtimeMode,
                service: this.bridgeReads,
                delivery: this.bridgeDelivery,
                enabled: () => this.instinctBridgeOn(),
              }).filter((tool) => tool.name !== RENAME_CHAT_TOOL)
            : []),
        ],
        instructions || undefined,
      )
    } catch (err) {
      log.warn(`Switchboard MCP server unavailable for ${threadId}; starting without its tools`, err)
      return null
    }
  }

  /**
   * A mode applied from any client is saved on the conversation (what a phone
   * reads when it opens the chat) and announced, so the desktop's picker and
   * every phone's follow it. Only the desktop used to save its own changes, so
   * a phone's change, or a turn carrying one, left every other client showing
   * the old mode.
   */
  private announceRuntimeMode(threadId: string, mode: RuntimeMode): void {
    try {
      setConversationRuntimeMode(threadId, mode)
    } catch (err) {
      log.warn(`failed to save runtime mode ${mode} for ${threadId}`, err)
    }
    const identity = this.sessionIdentity.get(threadId)
    if (identity) this.publish({ ...identity, runtimeMode: mode })
  }

  /**
   * After a turn carrying a mode was handed to the adapter: announce the mode
   * the adapter now runs in, if it changed. A message the adapter held keeps
   * the running turn's mode, so its mode is remembered and announced when it
   * starts. An adapter that cannot report its mode announces nothing.
   */
  private announceTurnRuntimeMode(
    adapter: ProviderAdapter,
    threadId: string,
    before: RuntimeMode | undefined,
    requested: RuntimeMode | undefined,
    queuedId?: string,
  ): void {
    const after = adapter.runtimeModeOf?.(threadId)
    if (!requested || after === undefined) return
    if (after !== before) this.announceRuntimeMode(threadId, after)
    else if (queuedId && after !== requested && this.queuedTurns.get(threadId, queuedId)) {
      this.heldTurnModes.set(queuedId, { threadId, mode: requested })
    }
  }

  /**
   * A queued message's row is stored when it is queued, so one that leaves
   * the queue without running would read as sent. Its row becomes an error
   * row that keeps the text, here or, after a restart, at the next launch.
   */
  private trackQueuedRow(event: RuntimeEvent): void {
    if (!this.queuedRows || (event.type !== 'turn.queued' && event.type !== 'turn.dequeued')) return
    try {
      if (event.type === 'turn.queued') {
        this.queuedRows.record({
          messageId: event.messageId,
          conversationId: resolveRootThreadId(event.threadId),
          text: event.text ?? '',
          queuedAt: event.queuedAt ?? Date.now(),
        })
      } else if (event.reason !== 'dropped') {
        this.queuedRows.forget(event.messageId)
      } else {
        const notSent = this.queuedRows.markNotSent(event.messageId, 'stopped')
        // Already stored by markNotSent, so straight to the bus.
        if (notSent)
          this.bus.publish({
            type: 'error',
            threadId: event.threadId,
            message: notSent.content.slice('Error: '.length),
          })
      }
    } catch (err) {
      log.warn(`could not track queued message ${event.messageId} on ${event.threadId}: ${errorMessage(err)}`)
    }
  }

  private sweepQueuedRowsFromEarlierLaunch(): void {
    if (!this.queuedRows) return
    try {
      const swept = this.queuedRows.sweepEarlierLaunches()
      if (swept.length > 0)
        log.warn(`${swept.length} queued message(s) never ran before the last exit; marked not sent`)
    } catch (err) {
      log.warn(`could not check for queued messages left by the last exit: ${errorMessage(err)}`)
    }
  }

  /**
   * Saved secrets are masked before anything below stores or sends the event
   * (`secrets/runtime-event-redaction.ts`). A streamed delta may come out
   * later, with the thread's next event.
   */
  private publish(event: RuntimeEvent): void {
    if (event.type === 'prompt.suggestion') return this.publishSuggestion(event)
    const { events, masked } = this.secretRedaction.apply(event)
    for (const next of events) this.publishEvent(next)
    if (masked) this.noteSecretMasked(event.threadId, masked)
    if (
      this.maskedTurns.size > 0 &&
      (event.type === 'turn.completed' ||
        (event.type === 'status' && (event.status === 'stopped' || event.status === 'error')))
    )
      this.maskedTurns.delete(resolveRootThreadId(event.threadId))
  }

  /**
   * A suggested next prompt goes out only while Settings > Chat > Suggest next
   * prompt is on (read per event, so the switch applies at once), and never
   * with a saved secret in it: a masked guess is no use to type.
   */
  private publishSuggestion(event: RuntimePromptSuggestionEvent): void {
    if (!promptSuggestionsEnabled()) return
    const { event: next, masked } = this.secretRedaction.mask(event)
    if (masked) return
    this.bus.publish(next)
  }

  private readonly secretRedaction = new RuntimeEventRedaction(secretRedactor, secretScope)
  /** Chats whose running turn already got its masked-secret row. */
  private readonly maskedTurns = new Set<string>()

  /**
   * One row per turn tells the user a saved secret showed up and was masked.
   * The turn goes on. A hit in a changed file names the file.
   */
  private noteSecretMasked(
    threadId: string,
    masked: NonNullable<RedactedEvents['masked']>,
    paths: string[] = [],
  ): void {
    const root = resolveRootThreadId(threadId)
    if (masked.where !== 'diff') {
      if (this.maskedTurns.has(root)) return
      this.maskedTurns.add(root)
    }
    log.info('saved secret masked', { threadId: root, where: masked.where })
    trackSecretMasked(masked.where)
    const files = paths.length > 0 ? paths : masked.path ? [masked.path] : []
    this.postSystemRow(
      root,
      'secretmasked',
      SECRET_MASKED_TEXT + (files.length > 0 ? ` It is in ${files.join(', ')}. Remove it before you commit.` : ''),
    )
  }

  /** Threads whose last published event was a turn end (see the snooze wake in `publishEvent`). */
  private readonly turnJustEnded = new Set<string>()

  private publishEvent(event: RuntimeEvent): void {
    // The composer band already says the chat hit its usage limit and when it
    // carries on, so the same news as a red error would say it twice. With no
    // reset time (a spend limit) only the error says what is wrong.
    if (
      event.type === 'error' &&
      event.usageLimit &&
      !['none', 'no_reset'].includes(this.limitResumer?.view(event.threadId).kind ?? 'none')
    ) {
      log.info('usage limit error shown by the limit band', { threadId: event.threadId })
      return
    }
    if (event.type === 'turn.queued' || event.type === 'turn.dequeued' || event.type === 'turn.queue-held') {
      const observed = this.queuedTurns.observe(event, this.sessionAdapters.get(event.threadId)?.provider)
      if (observed.beginsOutstandingTurn) {
        this.beginOutstandingTurn(event.threadId)
      }
      if (observed.releasesOutstandingTurn) {
        this.finishOutstandingTurn(event.threadId)
        // A queued message cancelled after its turn ended was the last thing keeping the chat busy.
        this.hubWakes.onIdleChance(event.threadId)
      }
      if (event.type === 'turn.dequeued') this.queuedBodies.delete(event.messageId)
      this.trackQueuedRow(observed.event)
      // The ledger filled in the text as typed, after the masking in `publish`.
      event = this.secretRedaction.mask(observed.event).event
    }
    // Persisted here, not in ChatPanel, which only exists when a desktop window
    // is attached - a phone on a headless server saw a 529 once and lost it on
    // reload. The `Error: ` prefix is load-bearing: `getSystemMarkerMessages`
    // matches on it to merge these back into a reloaded thread.
    if (event.type === 'error') {
      try {
        saveMessageIfAbsent(
          `error_${Date.now()}_${++this.savedMessageSeq}`,
          event.threadId,
          'system',
          event.usageLimitRow
            ? formatUsageLimitMarker({ ...event.usageLimitRow, message: event.message })
            : `Error: ${event.message}`,
        )
      } catch (err) {
        log.warn(`failed to persist error card for ${event.threadId}: ${err}`)
      }
    }
    // Claude queues some notices and drops them without a transcript line, so
    // without this copy a notice shown live is gone after a reload. Stamped
    // with the event's time so the reload can pair it with a line if one exists.
    // Stored under the root conversation, where a rotated session id reads it.
    if (event.type === 'task.notification') {
      try {
        const conversationId = resolveRootThreadId(event.threadId)
        saveMessageIfAbsent(
          storedTaskNoticeId(conversationId, event.messageId),
          conversationId,
          'user',
          taskNotificationText(event),
          undefined,
          undefined,
          event.at,
        )
      } catch (err) {
        log.warn(`failed to persist task notice ${event.taskId} for ${event.threadId}: ${err}`)
      }
    }
    if (event.type === 'session') {
      try {
        updateConversationSessionId(event.threadId, event.sessionId)
        recordThreadSession(event.sessionId, event.threadId)
      } catch (err) {
        log.warn(`failed to persist provider session mapping ${event.threadId} -> ${event.sessionId}: ${err}`)
      }
    }
    // Last known status per thread. The registry published these and kept
    // nothing, so a client that was not listening at the time - the desktop,
    // for a chat the phone started - had no way to ever learn a session was
    // running. `listSessions` and the re-attach descriptor both read this.
    // Claude repeats `running` on every tool call; only a change moves a child's shown state.
    const statusChanged = event.type === 'status' && this.sessionStatus.get(event.threadId) !== event.status
    if (event.type === 'status') this.sessionStatus.set(event.threadId, event.status)
    if (event.type === 'status' && event.compacting !== undefined) {
      if (event.compacting) {
        this.steerBlocked.add(event.threadId)
        this.compactingThreads.add(event.threadId)
      } else {
        this.steerBlocked.delete(event.threadId)
        this.compactingThreads.delete(event.threadId)
      }
    } else if ((event.type === 'status' && event.status !== 'running') || event.type === 'turn.completed') {
      this.steerBlocked.delete(event.threadId)
      this.compactingThreads.delete(event.threadId)
    }
    if (event.type === 'session.provider') this.sessionIdentity.set(event.threadId, event)
    // Open cards a reconnecting or reloaded client can recover - see
    // `getPendingRequests`. `request.opened` / `question.asked` block the
    // turn until answered, so they are always closed explicitly. A
    // `plan.proposed` is NOT: ExitPlanMode is denied at once and the turn
    // ends normally on `turn.completed` while the plan still awaits the
    // user's Implement/Iterate decision - clearing on `turn.completed` would
    // discard a plan seconds after proposing it, before there is any chance
    // to recover it. A plan is cleared only once the user actually responds
    // - see `clearPendingPlans`, called from the `turnDepth` reset to 0 in
    // `submitAtomicUserTurn`'s `prepare` and the legacy `SEND_TURN` handler's
    // `dispatch`, the same point that marks a turn as human-initiated rather
    // than a peer message or a queued follow-up. It clears ONLY plans there
    // - a Codex steer or a `delivery: 'queue'` send can reach that point
    // while the running turn is still blocked on an open approval or
    // question, which must keep waiting for its own closing event.
    // The broker keeps its own cards (`getPendingRequests` asks it): they
    // outlive the turn and the session, which this record does not.
    if (
      (event.type === 'request.opened' && !AgentApprovalBroker.owns(event.requestId)) ||
      event.type === 'question.asked' ||
      event.type === 'plan.proposed'
    ) {
      this.addPendingRequest(event)
    }
    if (event.type === 'request.opened' || event.type === 'question.asked' || event.type === 'plan.proposed')
      this.hubCardAlerts.opened(
        resolveRootThreadId(event.threadId),
        event.threadId,
        pendingRequestKey(event),
        hubCardAlert(event),
      )
    if (event.type === 'request.closed' || event.type === 'question.answered' || event.type === 'request.expired')
      this.hubCardAlerts.closed(resolveRootThreadId(event.threadId), event.requestId)
    if (event.type === 'request.closed') this.resolvePendingRequest(event.threadId, event.requestId)
    if (event.type === 'question.answered') this.resolvePendingRequest(event.threadId, event.requestId)
    // The provider reporting it died means nothing on this thread can still
    // be waiting - a stale card must not survive that either.
    if (event.type === 'status' && (event.status === 'error' || event.status === 'stopped')) {
      this.expirePendingRequests(
        event.threadId,
        event.status === 'error'
          ? 'The agent stopped with an error before it was answered.'
          : 'The agent session ended before it was answered.',
      )
    }
    if (event.type === 'context_window' && event.maxTokens && event.model) {
      const provider = this.sessionAdapters.get(event.threadId)?.provider
      if (provider) this.contextWindows.set(`${provider}\0${event.model}`, event.maxTokens)
    }
    this.bufferAssistantText(event)
    this.bufferToolCall(event)
    if (event.type === 'tool.completed' && (event.output?.length ?? 0) > TOOL_OUTPUT_PREVIEW_CHARS) {
      const toolName = this.pendingToolCalls.get(event.threadId)?.get(event.toolId)?.call.name
      if (toolName) event = { ...event, toolName }
    }
    // A steer is not counted, but one that lands after the turn's last tool
    // step runs as a turn of its own. Its tool calls mark the chat busy again
    // until that turn's own turn.completed. Only tool.started: it happens
    // inside a turn and nowhere else, unlike content, which also carries
    // notices sent while the chat is idle. Not a subagent's call: a background
    // subagent works on after its turn ended, and no turn.completed settles that.
    if (event.type === 'tool.started' && !event.parentToolCallId && !this.hasOutstandingTurn(event.threadId))
      this.beginOutstandingTurn(event.threadId)
    // A text-only one is marked by the adapter instead, and may start while a
    // queued message is still counted, so it counts whatever the total.
    if (event.type === 'status' && event.newTurn) this.beginOutstandingTurn(event.threadId)
    if (event.type === 'tool.started')
      this.checkpoints.noteToolStarted(event.threadId, event.toolId, event.toolName, event.input)
    if (event.type === 'tool.completed')
      this.checkpoints.noteToolCompleted(event.threadId, event.toolId, event.writtenPaths)
    if (event.type === 'turn.dequeued' && event.reason === 'started') this.checkpoints.startQueuedTurn(event.threadId)
    if (event.type === 'turn.completed') {
      this.finishOutstandingTurn(event.threadId)
      this.visualPreviews.reset(resolveRootThreadId(event.threadId))
    }
    // Counter for limit classification: one line per turn that ended on a
    // usage limit or a full context, so auto-resume arms can be counted per provider.
    if (event.type === 'turn.completed' && event.limit) {
      log.info('turn limit', {
        threadId: event.threadId,
        provider: this.sessionAdapters.get(event.threadId)?.provider,
        limitClass: event.limit.limitClass,
        hasReset: event.limit.resetAt !== null,
      })
    }
    this.bus.publish(event)
    // A card or a failure wakes a snoozed chat; a normal turn end does not.
    if (event.type === 'request.opened' || event.type === 'question.asked' || event.type === 'plan.proposed')
      chatSnoozer()?.onEvent(event.threadId, { kind: 'needs_you' })
    // Only a turn's failure: a session that fails to start is not news the user waited for.
    // Claude ends a failed query's turn first and reports the error next, so an
    // error right after a turn end belongs to that turn too.
    const followsTurnEnd = this.turnJustEnded.has(event.threadId)
    if (event.type === 'turn.completed') this.turnJustEnded.add(event.threadId)
    else this.turnJustEnded.delete(event.threadId)
    if (event.type === 'error' && (followsTurnEnd || this.isTurnInFlight(event.threadId)))
      chatSnoozer()?.onEvent(event.threadId, { kind: 'error', at: Date.now() })
    // After the event itself, so clients see the turn end before its Limited row.
    if (event.type === 'error') this.limitResumer?.onError(event.threadId)
    if (event.type === 'context_window') this.idleCompactor?.onUsage(event.threadId, event.usedTokens, event.maxTokens)
    if (event.type === 'status' && event.compacting === false) this.idleCompactor?.onCompacted(event.threadId)
    if (event.type === 'turn.completed') {
      this.idleCompactor?.onTurnEnded(event.threadId, event.usedTokens)
      this.limitResumer?.onTurnEnded(event.threadId, event.limit, event.turnId)
      this.hubStarter.onTurnEnded(event.threadId, event)
    }
    if (event.type === 'status' && (event.status === 'stopped' || event.status === 'error')) {
      this.hubStarter.onTurnEnded(event.threadId)
    }
    // A session that stops running may free a run slot a limited child waits for.
    if (event.type === 'status' && statusChanged && event.status !== 'running') this.limitResumer?.slotFreed()
    // A turn began: only a turn begun after the arm disarms an auto-resume.
    if (event.type === 'status' && statusChanged && event.status === 'running') {
      this.limitResumer?.onTurnStarted(event.threadId)
      this.idleCompactor?.onTurnStarted(event.threadId)
    }
    if (event.type === 'status' && (event.status === 'stopped' || event.status === 'error'))
      this.idleCompactor?.forget(event.threadId)
    // A turn boundary of a child: a queued move runs, and the auto-move looks.
    // `error` and `stopped` too: an agent that exits on a usage limit never
    // reports idle, and a move queued behind that turn must not be stranded.
    if (
      event.type === 'status' &&
      statusChanged &&
      (event.status === 'idle' || event.status === 'error' || event.status === 'stopped')
    )
      this.onChildTurnBoundary(event.threadId)
    this.hubSubagents.observe(event)
    if (event.type === 'subagent.tasks') this.subagentTasks.set(event.threadId, event.tasks)
    this.onChildEvent(event, statusChanged)
    if (event.type === 'turn.completed' || event.type === 'subagent.tasks') this.idleReaper.restartClock(event.threadId)
    this.noteAgentWork(event)
    if (event.type === 'tool.started' && /report_to_hub$/.test(event.toolName))
      this.reportCalls.set(event.threadId, [...(this.reportCalls.get(event.threadId) ?? []), event.toolId])
    if (event.type === 'status' && (event.status === 'stopped' || event.status === 'error'))
      this.reportCalls.delete(event.threadId)
    // Only the agent's own output: adapters announce `status: running` themselves before the CLI does anything.
    // The compaction notice is Switchboard's, not the agent's: its retry can still fail.
    // A background subagent's output is not the agent answering the wake turn.
    if (
      ((event.type === 'content' && !isCompactingNotice(event.messageId)) || event.type === 'tool.started') &&
      !event.parentToolCallId
    )
      this.hubWakes.onActivity(event.threadId)
    // The same output tells the auto-resume the chat runs again, minus every
    // notice Switchboard writes itself: a failed session resume writes one
    // (`sys_retry_`, `sys_migrate_`) for a turn the agent never ran.
    if ((event.type === 'content' && !isSwitchboardNotice(event.messageId)) || event.type === 'tool.started')
      this.limitResumer?.onActivity(event.threadId)
    if (
      event.type === 'turn.completed' ||
      (event.type === 'status' && (event.status === 'stopped' || event.status === 'error'))
    ) {
      this.hubWakes.onTurnEnded(event.threadId)
      deviceService()?.turnEnded(resolveRootThreadId(event.threadId))
    }
    if (event.type === 'turn.completed') this.wakeStartChatCaller(event.threadId, !!event.limit)
    this.settleOnRequest(event)
    if (event.type === 'turn.completed' || (event.type === 'status' && event.status === 'idle'))
      this.hubWakes.onIdleChance(event.threadId)
    if ((event.type === 'status' ? statusChanged : HUB_VIEW_EVENTS.has(event.type)) && this.hubChildrenOn()) {
      const parentId = this.hubStarter.parentOfOpenChild(event.threadId)
      if (parentId) this.publishHubChange(parentId)
    }
    if (event.type === 'turn.dequeued') {
      // A promoted message joins the running turn, whose mode stands.
      const held = this.heldTurnModes.get(event.messageId)
      this.heldTurnModes.delete(event.messageId)
      if (held && event.reason === 'started') this.announceRuntimeMode(held.threadId, held.mode)
    }

    if (event.type === 'context_window' && event.replyEnded) this.flushTurnMirror(event.threadId, 'reply')

    // A turn just ended - diff the start-of-turn checkpoint against the
    // working tree and stream one file.edited event per changed file. Fire
    // and forget; the cards land right after the turn.completed marker.
    if (event.type === 'turn.completed') {
      this.flushTurnMirror(event.threadId, 'turn')
      void this.emitFileEdits(event.threadId, Date.now())
      // After the mirror, so the title is written from a turn whose reply is
      // stored.
      this.chatTitler.onTurnEnded(event.threadId)
    }

    // Provider-agnostic worktree-drift detection: all three adapters emit
    // tool.started and turn.completed through here (tool.completed is NOT
    // universal - claude never sends it), so the watcher defers command
    // checks to the thread's next event. Worktrees may live anywhere (nested
    // under .switchboard/, /tmp, userData) - `git worktree list` names them.
    if (event.type === 'tool.started') {
      void this.driftHook(
        (watcher, cwd) => watcher.onToolStarted(event.threadId, cwd, event.toolName, event.input),
        event.threadId,
      )
    }
    if (event.type === 'turn.completed') {
      // A Follow clicked mid-turn waited for exactly this moment. Killing the
      // turn to satisfy the click would have been worse than the wait.
      const boundary = this.executionRoot?.onTurnBoundary(event.threadId)
      // A relocation queued for this boundary held any result answered meanwhile.
      if (boundary) void boundary.finally(() => this.flushHeldApprovalResultsLater(event.threadId))
      // A held message that met a busy target goes out once its turn ends, while the link is live.
      if (this.heldPeerMessages.size > 0) {
        const doneRoot = resolveRootThreadId(event.threadId)
        const now = Date.now()
        this.deliverHeldPeerMessages(
          (m) => m.targetRoot === doneRoot && this.peerLinks.isLive(m.fromRoot, doneRoot, now),
        )
      }
    }
  }

  private readonly switchFirstEventSpans = new Map<string, { span: PerfSpan; startAt: number }>()
  private readonly firstEventSpans = new Map<string, PerfSpan>()
  private readonly firstContentSpans = new Map<string, PerfSpan>()
  /** Threads whose running turn saw an error, or a Stop from the user: read by the turn_completed count. */
  private readonly turnErrored = new Set<string>()
  private readonly turnInterrupted = new Set<string>()
  private readonly firstTurnSent = new Set<string>()

  private beginFirstTurnTiming(threadId: string): PerfSpan | undefined {
    if (this.firstTurnSent.has(threadId)) return
    this.firstTurnSent.add(threadId)
    const span = perfSpan('turn.first-content', { thread: threadId })
    this.firstContentSpans.set(threadId, span)
    return span
  }

  private cancelFirstTurnTiming(threadId: string, span: PerfSpan | undefined, outcome: string): void {
    if (!span || this.firstContentSpans.get(threadId) !== span) return
    span.end({ outcome })
    this.firstContentSpans.delete(threadId)
    this.firstTurnSent.delete(threadId)
  }

  private publishAdapterEvent(event: RuntimeEvent, agentType: AgentType, providerInstanceId: string | null): void {
    if (event.type === 'content' && agentType !== 'claude-code')
      this.adapters.get('claude')?.forgetKeptMessages?.(event.threadId)
    if (event.type === 'content' || event.type === 'error' || event.type === 'turn.completed') {
      this.firstContentSpans.get(event.threadId)?.end({ outcome: event.type })
      this.firstContentSpans.delete(event.threadId)
    }
    if (event.type === 'session') {
      try {
        recordConversationSegment({
          conversationId: event.threadId,
          provider: agentType,
          providerSessionId: event.sessionId,
          providerInstanceId,
        })
      } catch (err) {
        log.warn(`failed to persist typed provider segment ${event.threadId} -> ${event.sessionId}: ${err}`)
      }
      const descriptor = this.sessionDescriptors.get(event.threadId)
      if (descriptor) {
        this.sessionDescriptors.set(event.threadId, { ...descriptor, sessionId: event.sessionId })
      }
    }
    // A usage-limit error follows its turn.completed, so it belongs to the turn that just ended.
    if (event.type === 'error' && !event.usageLimit) this.turnErrored.add(event.threadId)
    if (event.type === 'turn.completed') {
      trackAnalyticsEvent('turn_completed', {
        provider: analyticsProvider(agentType),
        model: analyticsModel(event.turnUsage?.model ?? this.sessionDescriptors.get(event.threadId)?.model),
        tokens_bucket: turnTokensBucket(event.turnUsage),
        outcome: turnOutcome({
          limit: !!event.limit,
          interrupted: this.turnInterrupted.delete(event.threadId),
          errored: this.turnErrored.delete(event.threadId),
        }),
      })
    }
    if (event.type === 'turn.completed' && event.turnUsage) {
      const model = event.turnUsage.model ?? this.sessionDescriptors.get(event.threadId)?.model
      try {
        recordTurnSpend({
          conversationId: resolveRootThreadId(event.threadId),
          agentType,
          instanceId: providerInstanceId,
          at: Date.now(),
          usage: model ? { ...event.turnUsage, model } : event.turnUsage,
        })
      } catch (err) {
        log.warn(`could not store the spend of a turn on ${event.threadId}: ${errorMessage(err)}`)
      }
    }
    this.publish(event)
  }

  private async driftHook(
    run: (
      watcher: DriftWatcher,
      cwd: string,
    ) => Promise<import('@shared/provider-events').RuntimeWorktreeDriftEvent | null>,
    threadId: string,
  ): Promise<void> {
    try {
      const cwd = this.sessionCwd.get(threadId)
      if (!cwd) return
      const event = await run(this.driftWatcher, cwd)
      if (!event) return
      // The check shells out to git and realpath, so it yields. A relocation
      // can commit in that window, and publishing now would suggest following
      // back to where the user just left. The result was computed against a
      // root this thread no longer has, so it is not evidence of anything.
      if (this.sessionCwd.get(threadId) !== cwd) {
        log.info(`dropping drift result for ${threadId} - the root moved while it was being checked`)
        return
      }
      log.info('worktree drift detected', { threadId, worktree: event.worktreePath, branch: event.branch })
      // The count and the chat's setting ride on the event, so a client
      // decides between the chip and the "off" line without asking.
      let follow: ConversationFollowSuggestions | null = null
      try {
        follow = recordConversationWorkedWorktrees(threadId, [cwd, event.worktreePath])
      } catch (err) {
        log.warn(`could not record worked worktrees for ${threadId}: ${errorMessage(err)}`)
      }
      this.bus.publish(
        follow
          ? {
              ...event,
              followSuggestions: follow.mode,
              followNoticeDismissed: follow.noticeDismissed,
              workedWorktrees: follow.workedWorktrees.length,
            }
          : event,
      )
    } catch (err) {
      log.warn(`worktree drift detection failed for ${threadId}: ${err instanceof Error ? err.message : String(err)}`)
    }
  }

  /** The conversation's worktree pointer moved (Follow / branch-picker swap):
   *  re-baseline drift detection so reverse drift stays detectable. */
  updateSessionCwd(threadId: string, cwd: string): void {
    if (!this.sessionCwd.has(threadId)) return
    this.sessionCwd.set(threadId, cwd)
    this.driftWatcher.onSessionMoved(threadId)
    // Re-root the notebook mirror system on the new tree, otherwise the
    // watcher stays on the abandoned worktree and diff-card filtering keys
    // off the old cwd.
    notebookManager.detach(threadId)
    void this.attachNotebooks(threadId, cwd)
  }

  /**
   * The committed execution root for a thread, as this backend sees it.
   *
   * `machineId` is taken from `SWITCHBOARD_MACHINE_ID` when the backend was
   * told its own identity, and otherwise echoes what the caller claimed. A
   * backend that does not know its own name cannot meaningfully refuse a
   * request for being on the wrong machine, and the preload routing table has
   * already sent the call to the machine that owns the thread. The check is
   * enforced where the identity is actually known.
   */
  private readExecutionRoot(threadId: string, claimedMachineId?: string): ExecutionRoot | null {
    const stored = getConversationExecutionRoot(threadId)
    if (!stored?.projectPath) return null
    return resolveExecutionRoot({
      // Realpath, because `resolveTarget` realpaths the target and the two
      // are compared. On macOS `/var` is a symlink to `/private/var`, so a
      // project under a temp dir compares unequal to itself and a move back
      // to the checkout is stored as a worktree pointer at the checkout.
      projectPath: realpathSyncOr(stored.projectPath),
      worktreePath: stored.worktreePath,
      worktreeBranch: stored.worktreeBranch,
      machineId: process.env.SWITCHBOARD_MACHINE_ID || claimedMachineId || LOCAL_MACHINE_ID,
      executionRootRevision: stored.revision,
    })
  }

  /** Notebook mirrors are rooted at the git toplevel because checkpoint diff
   *  relPaths are always toplevel-relative, even for subdir-rooted sessions. */
  private async attachNotebooks(threadId: string, cwd: string): Promise<void> {
    try {
      const root = await this.gitToplevel(cwd)
      notebookManager.attach(threadId, cwd, root)
    } catch (err) {
      log.warn(`notebook attach failed for ${threadId}: ${err instanceof Error ? err.message : String(err)}`)
    }
  }

  private async gitToplevel(cwd: string): Promise<string> {
    try {
      const { stdout } = await promisify(execFile)('git', ['rev-parse', '--show-toplevel'], { cwd })
      return stdout.trim() || cwd
    } catch {
      return cwd // not a git repo - root at the session folder
    }
  }

  private async listWorktrees(repoFolder: string, fresh = false): Promise<WorktreeRef[]> {
    const cached = this.worktreeCache.get(repoFolder)
    if (!fresh && cached && Date.now() - cached.at < 10_000) return cached.refs
    // Coalesce concurrent misses into one subprocess.
    if (cached?.inflight) return cached.inflight
    const inflight = (async () => {
      try {
        const { stdout } = await promisify(execFile)('git', ['worktree', 'list', '--porcelain'], {
          cwd: repoFolder,
          timeout: 5_000,
        })
        // Normalize once at the cache boundary - roots are stable for the TTL.
        const refs = await Promise.all(
          parseWorktreeList(stdout).map(async (wt) => ({ ...wt, path: await realpathOrAncestor(wt.path) })),
        )
        this.worktreeCache.set(repoFolder, { at: Date.now(), refs })
        return refs
      } catch (err) {
        // Negative cache: a non-git session folder must not spawn a failing
        // subprocess (and a warn line) per tool event.
        log.warn(`git worktree list failed for ${repoFolder}: ${err instanceof Error ? err.message : String(err)}`)
        this.worktreeCache.set(repoFolder, { at: Date.now(), refs: [] })
        return []
      }
    })()
    this.worktreeCache.set(repoFolder, { at: cached?.at ?? 0, refs: cached?.refs ?? [], inflight })
    return inflight
  }

  /**
   * Whether a changed-file card keeps both file versions. A settings read
   * that fails keeps them: losing the review is worse than keeping bytes the
   * user asked not to keep, and the next turn reads the row again.
   */
  private keepFileDiffs(): boolean {
    try {
      return keepFileDiffsFromSetting(getSetting(SETTING_KEEP_FILE_DIFFS))
    } catch (err) {
      log.warn(`could not read ${SETTING_KEEP_FILE_DIFFS}; diffs are kept: ${err}`)
      return true
    }
  }

  private async emitFileEdits(threadId: string, turnEndedAt: number): Promise<void> {
    try {
      // Notebook hygiene: checkpoint diffs the mirror system already covers
      // (mirror-path events, engine-performed .ipynb writes) are dropped -
      // the synthetic mirror events drained below are their card source.
      // Direct .ipynb edits that bypassed the mirror stay visible.
      const events = filterNotebookFileEdits(await this.checkpoints.finishTurn(threadId), (ev) =>
        notebookManager.explainsFileEdit(ev),
      )
      const maskedPaths: string[] = []
      // One read per turn, not per file: the setting cannot change mid-loop.
      const keepDiffs = this.keepFileDiffs()
      for (const edit of [...events, ...notebookManager.drainTurnEdits(threadId)]) {
        const { event: ev, masked } = this.secretRedaction.mask(edit)
        if (masked?.path) maskedPaths.push(masked.path)
        // Counted before it is stored or sent, so the live card and the stored
        // one say the same thing and no client holds contents the user turned off.
        const published = keepDiffs ? ev : omitFileEditContent(ev)
        if (isQuietFileDiff(published)) continue
        this.mirrorFileEdit(published, turnEndedAt)
        this.bus.publish(published)
      }
      if (maskedPaths.length > 0) this.noteSecretMasked(threadId, { where: 'diff' }, maskedPaths)
    } catch (err) {
      log.warn(`emitFileEdits failed for ${threadId}: ${err instanceof Error ? err.message : String(err)}`)
    }
  }

  /**
   * A turn a client sent. Any sender line it carries is dropped and the
   * backend's own goes to the provider in its place.
   */
  /**
   * Chat moves (`chat-move/service.ts`). `clientSend` answers a user's send: a
   * refusal for a chat that left or is leaving, and it cancels a pending move.
   * `blocked` answers every other turn (peer messages, managed and resume
   * turns, approval results): a refusal while the chat is leaving or left.
   */
  private moveGate: { clientSend(threadId: string): string | null; blocked(threadId: string): string | null } | null =
    null

  setMoveTurnGate(
    gate: { clientSend(threadId: string): string | null; blocked(threadId: string): string | null } | null,
  ): void {
    this.moveGate = gate
  }

  /** Whether the chat's live session is running a turn, for a move waiting on it. */
  isConversationTurnRunning(conversationId: string): boolean {
    return this.liveTurnRunning(conversationId)
  }

  private async submitClientUserTurn(input: UserTurnSubmissionV1): Promise<UserTurnSubmissionResult> {
    if (typeof input?.threadId === 'string' && this.moveGate) {
      const refusal = this.moveGate.clientSend(input.threadId)
      if (refusal) {
        const rejected = rejectedAtomicTurn(refusal)
        // A moved chat stays moved: retrying the same send cannot succeed.
        return rejected.status === 'rejected' ? { ...rejected, retryable: false } : rejected
      }
    }
    if (typeof input?.threadId === 'string' && input.runtimeMode)
      input = { ...input, runtimeMode: this.capChildMode(input.threadId, input.runtimeMode) }
    const result = await this.submitClientTurnText(input)
    if (result.status === 'accepted' && !result.duplicate) this.noteOwnerTurnToChild(input.threadId)
    return result
  }

  private submitClientTurnText(input: UserTurnSubmissionV1): Promise<UserTurnSubmissionResult> {
    if (typeof input?.providerText !== 'string') return this.submitAtomicUserTurn(input, null, true)
    const providerText = stripSenderLine(input.providerText)
    const turn = providerText === input.providerText ? input : { ...input, providerText }
    return this.submitAtomicUserTurn(turn, senderLineForTurn(providerText, this.threadCwd(input.threadId)), true)
  }

  /** An open child never runs above the mode its hub granted, whatever a client asks. */
  private capChildMode(threadId: string, mode: RuntimeMode): RuntimeMode {
    const childId = resolveRootThreadId(threadId)
    const child = this.hubStarter.isOpenChild(childId) ? getHubChild(childId) : null
    return child ? grantedMode(mode, child.grantedMode) : mode
  }

  /**
   * The owner typed in an open child's own chat (a client turn, never an
   * agent's: MCP sends go through `deliverPeerMessage` and the bridge through
   * `submitManagedUserTurn`). It is a task of the child, so its end still
   * wakes the parent, and that next update says the owner spoke to it.
   */
  private noteOwnerTurnToChild(threadId: string): void {
    const childId = resolveRootThreadId(threadId)
    if (!this.hubStarter.isOpenChild(childId)) return
    this.hubNotes.task(childId)
    this.hubWakes.noteOwnerMessage(childId)
    log.info('owner turn to open child', { childId })
  }

  /** True while any session of `provider` is live (not stopped), so its CLI must not be replaced. */
  hasLiveSessionOf(provider: ProviderKind): boolean {
    for (const [threadId, session] of this.sessionDescriptors) {
      if (this.parkedSessions.has(threadId)) continue
      if (session.provider === provider && session.status !== 'stopped') return true
    }
    return false
  }

  /** The config folder the chat's Claude or Codex account runs under, as its session resolved it. */
  private sessionAccountHome(threadId: string): string | null {
    const provider = this.sessionDescriptors.get(threadId)?.provider
    const credentials = this.sessionCredentials.get(threadId)
    if (!credentials || (provider !== 'claude' && provider !== 'codex')) return null
    return resolvedCredentialHome(
      provider === 'claude' ? 'claude-code' : 'codex',
      credentials.resolvedOauthDir,
      credentials.resolvedEnv,
    )
  }

  private threadCwd(threadId: string): string | undefined {
    return this.sessionCwd.get(threadId) ?? this.sessionDescriptors.get(threadId)?.cwd
  }

  /** Sends `text` to the adapter, with `senderLine` in front when there is one. */
  private async dispatchToAdapter(
    adapter: ProviderAdapter,
    threadId: string,
    text: string,
    senderLine: string | null,
    send: (text: string) => Promise<void>,
  ): Promise<void> {
    if (senderLine) this.senderLineTurns++
    const span = perfSpan('turn.dispatch', {
      thread: threadId,
      provider: adapter.provider,
      senderLineBytes: senderLine ? Buffer.byteLength(senderLine) : 0,
      senderLineTurns: this.senderLineTurns,
    })
    try {
      await send(senderLine ? withSenderLine(text, senderLine) : text)
      span.end({ outcome: 'sent' })
    } catch (error) {
      span.end({ outcome: 'failed' })
      throw error
    }
  }

  private async submitAtomicUserTurn(
    input: UserTurnSubmissionV1,
    senderLine: string | null = null,
    declineApprovals = false,
    steerFallback = false,
  ): Promise<UserTurnSubmissionResult> {
    const threadId = input.threadId
    if (this.switchingSessions.has(threadId)) {
      return rejectedAtomicTurn('Session queue full while a profile switch is in progress')
    }
    // A queued relocation commits at the next turn boundary, so accepting a
    // new turn here would start it in the directory the user is leaving.
    if (this.executionRoot?.isRelocating(threadId)) {
      return rejectedAtomicTurn('This chat is moving to its worktree right now. Send again in a moment.')
    }
    if (this.executionRoot?.hasQueued(threadId)) {
      return rejectedAtomicTurn(
        'This chat is moving to its worktree after the current turn. Send again once the move completes.',
      )
    }
    // Before the wait for a start: every message to a parked chat waits on the one wake, so they go out in order.
    try {
      await this.wakeParked(threadId)
    } catch (err) {
      return rejectedAtomicTurn(errorMessage(err))
    }
    const starting = this.startingSessions.get(threadId)
    if (starting) await starting
    if (this.switchingSessions.has(threadId)) {
      return rejectedAtomicTurn('Session queue full while a profile switch is in progress')
    }
    if (this.executionRoot?.isRelocating(threadId)) {
      return rejectedAtomicTurn('This chat is moving to its worktree right now. Send again in a moment.')
    }
    if (this.executionRoot?.hasQueued(threadId)) {
      return rejectedAtomicTurn(
        'This chat is moving to its worktree after the current turn. Send again once the move completes.',
      )
    }
    const adapter = this.sessionAdapters.get(threadId)
    if (!adapter) return rejectedAtomicTurn(`No session: ${threadId}`)
    const conversationId = resolveRootThreadId(threadId)
    if (!getConversationById(conversationId)) {
      return rejectedAtomicTurn('Conversation is not durably available yet. Retry this exact turn.')
    }

    const firstContentSpan = this.beginFirstTurnTiming(threadId)
    this.beginPreparingTurn(threadId)
    let preparationPending = true
    const releasePreparation = (): void => {
      if (!preparationPending) return
      preparationPending = false
      this.finishPreparingTurn(threadId)
    }
    try {
      log.info(
        `submitUserTurn ${threadId} chars=${input.providerText.length} mode=${input.runtimeMode ?? `${this.chatRuntimeMode(threadId)} (kept)`} images=${input.images?.length ?? 0}`,
      )
      const clientScope =
        currentBackendRequestContext()?.clientScope ??
        hashClientScope('unscoped-local', 'backend-host-without-request-context')
      let providerImages: typeof input.images
      const result = await this.atomicTurnSubmission.submit(input, {
        clientScope,
        conversationId,
        prepare: async () => {
          if (this.switchingSessions.has(threadId)) {
            throw new TurnNotAcceptedError('Session queue full while a profile switch is in progress')
          }
          // After validation and the duplicate check. The stored turn keeps
          // the images as sent; only the provider gets them shrunk.
          try {
            providerImages = fitImagesToProviderLimit(input.images)
          } catch (error) {
            throw new TurnNotAcceptedError(errorMessage(error), { cause: error })
          }
          if (!this.sessionCanSteer(adapter, threadId) && this.hasRunningTurn(threadId) && input.delivery !== 'queue') {
            throw new TurnNotAcceptedError(
              `${agentLabel(toAgentProvider(adapter.provider))} is mid-turn and cannot take another message yet`,
            )
          }
          try {
            const cwd = this.sessionCwd.get(threadId)
            if (cwd) await this.checkpoints.beginTurn(threadId, cwd, this.hasOutstandingTurn(threadId))
            notebookManager.beginTurn(threadId)
            this.turnDepth.set(threadId, 0)
            this.renewPeerLinks(threadId)
            // The user just responded, resolving any plan awaiting
            // Implement/Iterate - same as hop depth resetting. Only plans:
            // this `prepare` also runs for a Codex steer or a
            // `delivery: 'queue'` send while the running turn is still
            // blocked on an open approval or question, and those must keep
            // waiting for their own request.closed / question.answered.
            this.clearPendingPlans(threadId)
          } catch (error) {
            throw new TurnNotAcceptedError('turn preparation failed before provider dispatch', { cause: error })
          }
        },
        finalize: (turn) => this.withPendingHandoff(threadId, adapter, turn),
        dispatch: async (turn) => {
          // Checked again here, at the adapter boundary: compaction or a stop may have begun since the caller chose.
          const sessionSteers = this.sessionCanSteer(adapter, threadId)
          const acpCardOpen =
            this.hasRunningTurn(threadId) &&
            speaksAcp(adapter.provider) &&
            sessionSteers &&
            this.hasOpenApprovalOrQuestion(threadId, adapter)
          const midTurn = this.hasRunningTurn(threadId)
          const isCompact = turn.providerText.trim() === COMPACT_COMMAND && !input.images?.length
          const delivery =
            acpCardOpen || (input.delivery === 'steer' && steerFallback && this.bridgeSteerBlocked(threadId))
              ? 'queue'
              : userTurnDelivery(input.delivery, midTurn, this.compactingThreads.has(threadId), isCompact)
          // A `/compact` that starts now compacts at once: hold steers from here, not from the agent's first status.
          if (isCompact && !midTurn) this.compactingThreads.add(threadId)
          // Here, past every check that can still refuse the turn, so an agent
          // is never told of a message that then does not arrive. A message
          // queued on purpose where a steer was possible waits for the card.
          if (declineApprovals && !(delivery === 'queue' && sessionSteers))
            await this.declinePendingApprovals(adapter, threadId)
          // A queued message becomes a turn of its own once the running one
          // ends, so it counts; a Codex steer joins the running turn and does not.
          const startsNewProviderTurn = startsOwnProviderTurn(adapter.provider, this.hasRunningTurn(threadId), delivery)
          if (startsNewProviderTurn) this.beginOutstandingTurn(threadId)
          releasePreparation()
          // The chat row id every client already has for this message, which
          // is what a held message is listed, promoted and cancelled by.
          const queuedId = delivery === 'queue' ? echoMessageId(input.origin) : undefined
          const turnMessageId =
            queuedId ??
            (this.hasRunningTurn(threadId) && speaksAcp(adapter.provider) && sessionSteers
              ? echoMessageId(input.origin)
              : undefined)
          if (queuedId) {
            this.queuedTurns.expect(
              queuedId,
              queuedTurnComposerText(turn.providerText, turn.displayBody, turn.pillsMeta),
              Date.now(),
            )
          }
          const modeBefore = adapter.runtimeModeOf?.(threadId)
          // A fork's pending summaries ride on this message. Not on a queued
          // one: it may be cancelled before it ever reaches the agent.
          const mergeBack = queuedId ? null : this.mergeBacks.claimForTurn(threadId)
          // A parent's pending child updates ride along the same way.
          const wakes = queuedId || !this.hubChildrenOn() ? null : this.hubWakes.claimForTurn(threadId)
          // After finalize, so a fork summary follows any handoff preamble.
          const withMergeBack = mergeBack ? mergeBack.apply(turn.providerText) : turn.providerText
          const providerText = wakes ? wakes.apply(withMergeBack) : withMergeBack
          try {
            await this.dispatchToAdapter(adapter, threadId, providerText, senderLine, (text) =>
              adapter.sendTurn(
                threadId,
                withSavedImages(text, input.images),
                input.runtimeMode,
                providerImages,
                delivery,
                turnMessageId,
              ),
            )
          } catch (error) {
            mergeBack?.release()
            wakes?.release()
            if (isCompact && !midTurn) this.compactingThreads.delete(threadId)
            if (startsNewProviderTurn) this.finishOutstandingTurn(threadId)
            if (isDefiniteAdapterPreconditionFailure(error, threadId)) {
              throw new TurnNotAcceptedError(errorMessage(error), { cause: error })
            }
            throw error
          } finally {
            if (queuedId) this.queuedTurns.settle(queuedId)
          }
          try {
            this.announceTurnRuntimeMode(adapter, threadId, modeBefore, input.runtimeMode, queuedId)
          } catch (error) {
            // The turn ends ambiguous: the summaries stay pending, not held.
            mergeBack?.release()
            wakes?.release()
            throw error
          }
          if (!queuedId && !wakes && this.hubChildrenOn()) this.hubWakes.liftHold(threadId)
          return joinDispatched(providerText, [mergeBack?.dispatched(providerText), wakes?.dispatched()])
        },
      })
      if (result.state === 'rejected') this.cancelFirstTurnTiming(threadId, firstContentSpan, 'rejected')
      return result
    } catch (error) {
      this.cancelFirstTurnTiming(threadId, firstContentSpan, 'submission-error')
      throw error
    } finally {
      releasePreparation()
    }
  }

  /** Budget for a handoff to `provider` on this chat's pinned model, when its window is known. */
  private handoffMaxChars(provider: ProviderKind, rootId: string): number {
    const model = getConversationModel(rootId)
    return handoffBudgetChars(
      model ? this.contextWindows.get(`${provider}\0${model}`) : undefined,
      toAgentProvider(provider),
    )
  }

  /**
   * Prefix a turn with the chat's pending context handoff. Built here so
   * every client gets it, phones included, and the flag is consumed only in
   * the acceptance transaction. A client that already injected one (an older
   * desktop or Expo build) is left alone. A failed read sends the turn
   * without one and keeps the flag for the next turn.
   */
  private async withPendingHandoff(
    threadId: string,
    adapter: ProviderAdapter,
    turn: UserTurnSubmissionV1,
  ): Promise<UserTurnSubmissionV1> {
    if (turn.handoff || stripHandoffPreamble(turn.providerText) !== turn.providerText) return turn
    try {
      const rootId = resolveRootThreadId(threadId)
      const pendingFrom = getConversationPendingHandoff(rootId)
      if (!pendingFrom) return turn
      if (!isHandoffSource(pendingFrom)) {
        log.warn(`dropping pending handoff from an unknown provider on ${rootId}`)
        clearConversationPendingHandoff(rootId, pendingFrom)
        return turn
      }
      const { messages } = await loadConversationHistory(rootId, '')
      const plan = planTurnHandoff({
        messages,
        pendingFrom,
        target: toAgentProvider(adapter.provider),
        resumedNatively: adapter.resumedNativeSession?.(threadId) ?? false,
        maxChars: this.handoffMaxChars(adapter.provider, rootId),
        saveFullTranscript: (text) => saveHandoffTranscript(rootId, text),
      })
      log.info(`handoff ${rootId} from=${pendingFrom} to=${adapter.provider} chars=${plan.preamble?.length ?? 0}`)
      if (!plan.preamble) {
        // Nothing new to replay; left set, a later turn would replay itself.
        clearConversationPendingHandoff(rootId, pendingFrom)
        return turn
      }
      return {
        ...turn,
        providerText: `${plan.preamble}\n\n${turn.providerText}`,
        displayBody: turn.displayBody ?? turn.providerText,
        pillsMeta: turn.pillsMeta ?? {},
        handoff: { expectedFrom: pendingFrom, markerId: `handoff_${turn.origin}`, markerText: plan.markerText },
      }
    } catch (err) {
      log.warn(`could not build the pending handoff for ${threadId}; sending without it`, err)
      return turn
    }
  }

  /**
   * Write this chat's stored rows out as the Claude transcript the CLI deleted
   * (see `claude-transcript-rebuild.ts`), so the chat resumes its own session
   * id. `dir` is the credential home the query will run under, which the
   * adapter resolves. False when it could not be written; the caller falls
   * back to a new session carrying `portableHistory`.
   */
  private rebuildClaudeTranscript(threadId: string, sessionId: string, cwd: string, dir: string): boolean {
    const messages = storedConversationMessages(resolveRootThreadId(threadId))
    return writeClaudeTranscript({ messages, sessionId, cwd, dir })
  }

  /**
   * The visible conversation as a handoff preamble, for an adapter whose
   * native session could not be resumed. Leaves out the unanswered user
   * messages it is about to send as themselves.
   */
  private async portableHistory(threadId: string, provider: ProviderKind): Promise<string | null> {
    const rootId = resolveRootThreadId(threadId)
    const { messages } = await loadConversationHistory(rootId, '')
    return buildHandoffPreamble(answeredHistory(messages), {
      maxChars: this.handoffMaxChars(provider, rootId),
      target: toAgentProvider(provider),
      saveFullTranscript: (text) => saveHandoffTranscript(rootId, text),
    })
  }

  private hubDescribeDeps(): HubDescribeDeps {
    return {
      backendVersion: () => this.backendVersion ?? appVersion(),
      agentAvailable: (agent) => this.agentRunsHere(agent),
      runningSlotKeys: () => this.hubStarter.runningSlotKeys(),
      ...(process.env.SWITCHBOARD_REMOTE ? { hasLogin: accountHasLogin } : {}),
      startChild: (request) => this.hubStarter.startRemote(request),
    }
  }

  /** On a child machine: what the hub on another machine may ask of its children here. */
  private hubRemoteServeDeps(): HubRemoteServeDeps {
    return {
      childState: (row) => this.remoteChildState(row),
      read: (stubId, args) =>
        readChild({ parentId: stubId, load: async (id) => (await loadConversationHistory(id, '')).messages }, args),
      deliver: async (child, text, delivery, fromLabel) => {
        await this.deliverPeerMessage(
          {
            fromThreadId: child.parentId,
            targetThreadId: child.childId,
            text,
            initiator: 'agent',
            fromLabel,
            delivery,
          },
          { remoteParent: true },
        )
      },
      interrupt: (childId) => this.stopHubChild(childId, 'parent'),
      stop: (childId, cascade) => this.stopHubChild(childId, cascade ? 'cascade' : 'user'),
      settleAll: async (stubId) => {
        const r = await this.hubSettler.run(stubId, '', 'auto', undefined, { parentHead: null })
        return r.ok ? { ok: true } : { ok: false, text: r.text }
      },
      settle: async (stubId, childId, parentHead) => {
        const r = await this.hubSettler.run(stubId, '', 'auto', new Set([childId]), { parentHead })
        if (!r.ok) return { ok: false, text: r.text }
        return { ok: true, row: r.rows.find((row) => row.childId === childId) ?? null }
      },
      move: (stubId, parentMode, childId, instanceId) => this.moveHubChild(stubId, parentMode, childId, instanceId),
    }
  }

  /** One child here as the hub on another machine sees it: its strip and `list_children` facts. */
  private async remoteChildState(c: HubChildRow): Promise<HubRemoteChildState> {
    const wake = lastHubWakeOf(c.childId)
    const view = this.hubChildView(c, wake ? { kind: wake.kind, summary: wake.summary } : null)
    const live = this.liveSessionId(c.childId)
    const descriptor = live ? this.sessionDescriptors.get(live) : undefined
    const worktree = getConversationById(c.childId)?.worktree_path ?? null
    const git = worktree && c.baseSha ? await childGitStats(worktree, c.baseSha) : null
    const res = this.hubSampler?.resourcesOf(c.childId)
    const disk = this.hubStarter.diskUseOf(c.childId)
    const MB = 1024 * 1024
    return {
      childId: c.childId,
      phase: c.phase,
      state: view.state,
      ...(view.reported ? { reported: true as const } : {}),
      limit: view.limit,
      waitingForSlot: view.waitingForSlot,
      account: descriptor?.instanceId ?? c.providerInstanceId,
      model: descriptor?.model ?? c.requestedModel,
      mode: live ? this.chatRuntimeMode(live) : c.grantedMode,
      branch: c.branch,
      worktree: worktree ? homeRelative(worktree, homedir()) : null,
      git,
      lastTurn: view.lastTurn,
      resources: res ? { rssMb: Math.round(res.rssBytes / MB), cpuPct: res.cpuPct, processes: res.processes } : null,
      diskMb: disk === undefined ? null : Math.round(disk / MB),
      lastActivityAt: this.hubStarter.lastTurnOf(c.childId)?.at ?? null,
      lastWake: view.lastWake,
      nativeSubagents: this.hubSubagents.countsOf(live ?? c.childId),
    }
  }

  registerIpcHandlers(): void {
    registerHubRemoteHandlers(this.host, this.hubDescribeDeps())
    registerHubRemoteControlHandlers(this.host, this.hubRemoteServeDeps())
    this.host.handle(ProviderChannels.IS_AVAILABLE, async (provider: ProviderKind) => {
      const adapter = this.getAdapter(provider)
      if (!adapter) return false
      return adapter.isAvailable()
    })

    this.host.handle(ProviderChannels.SUBMIT_USER_TURN, async (input: UserTurnSubmissionV1) =>
      this.submitClientUserTurn(input),
    )
    this.host.handle(ProviderChannels.RESOLVE_USER_TURN, async (input: UserTurnResolutionV1) => {
      if (!this.atomicTurnSubmission.resolve) throw new Error('turn resolution is unavailable')
      const clientScope =
        currentBackendRequestContext()?.clientScope ??
        hashClientScope('unscoped-local', 'backend-host-without-request-context')
      return this.atomicTurnSubmission.resolve(input, {
        clientScope,
        conversationId: resolveRootThreadId(input.threadId),
      })
    })

    // Proactive remote-auth preflight for the chat-open banner. `_threadId`
    // exists ONLY so the preload RoutingTable (which keys on args[0]) routes
    // the call to the machine the session is bound to - the check itself
    // never uses it. Locally there is nothing to preflight, so a non-remote
    // backend always reports logged in; the START_SESSION backstop below
    // still catches any race.
    this.host.handle(
      ProviderChannels.CHECK_REMOTE_AUTH,
      async (
        _threadId: string,
        agentType: Extract<AgentType, 'claude-code' | 'codex'>,
        remoteConfigDir?: string,
        instanceId?: string,
      ) => {
        if (!process.env.SWITCHBOARD_REMOTE) return { loggedIn: true }
        const credential = remoteCredentialFor(
          agentType,
          remoteConfigDir,
          !remoteConfigDir && typeof instanceId === 'string' ? remoteOwnAccount(instanceId) : null,
        )
        const dir = credential.kind === 'config-dir' ? credential.dir : credential.loginCheckDir
        // An own account with env credentials has no login home to check.
        if (!dir) return { loggedIn: true }
        return await checkRemoteProviderAuth(agentType, dir)
      },
    )

    const stopSession = async (threadId: string): Promise<StoppedSessionSnapshot | null> => {
      const adapter = this.sessionAdapters.get(threadId)
      if (!adapter) return null
      const parked = this.parkedSessions.get(threadId)
      if (parked) {
        await parked.stopping
        // A start under way ends first: this stop is then an ordinary one. A failed start told its sender.
        await parked.waking?.catch((err) => log.debug(`stop of ${threadId} while its agent started`, err))
        this.parkedSessions.delete(threadId)
      }
      this.agentLists.delete(threadId)
      this.agentRanTurn.delete(threadId)
      const stopSpan = perfSpan('provider.stop', { thread: threadId })
      this.stoppingThreads.add(threadId)
      try {
        await adapter.stopSession(threadId)
      } finally {
        this.stoppingThreads.delete(threadId)
        stopSpan.end()
      }
      this.hubSubagents.clear(threadId)
      this.turnErrors.delete(threadId)
      const root = resolveRootThreadId(threadId)
      this.limitedChildEnds.delete(root)
      this.autoMoveChecks.delete(root)
      // A move waits for a turn of the session that is going away, not of the one after it.
      this.pendingMoves.delete(root)
      this.switchFirstEventSpans.get(threadId)?.span.end({ outcome: 'stopped-before-event' })
      this.switchFirstEventSpans.delete(threadId)
      this.firstEventSpans.get(threadId)?.end({ outcome: 'stopped-before-event' })
      this.firstEventSpans.delete(threadId)
      this.firstContentSpans.get(threadId)?.end({ outcome: 'stopped-before-content' })
      this.firstContentSpans.delete(threadId)
      this.firstTurnSent.delete(threadId)
      // stopSession is the adapter's drain boundary. Session-rotation events
      // remain valid through it, so snapshot only after it resolves.
      const descriptor = this.sessionDescriptors.get(threadId)
      const credentials = this.sessionCredentials.get(threadId)
      if (!descriptor || !credentials) {
        throw new Error('Provider stopped without a recoverable session snapshot')
      }
      this.sessionEpochs.delete(threadId)
      this.forgetAgentWork(threadId)
      this.flushTurnMirror(threadId, 'stop')
      this.sessionAdapters.delete(threadId)
      this.sessionCwd.delete(threadId)
      this.sessionStatus.delete(threadId)
      this.steerBlocked.delete(threadId)
      this.compactingThreads.delete(threadId)
      this.turnErrored.delete(threadId)
      this.turnInterrupted.delete(threadId)
      this.sessionIdentity.delete(threadId)
      for (const [id, held] of this.heldTurnModes) if (held.threadId === threadId) this.heldTurnModes.delete(id)
      this.sessionDescriptors.delete(threadId)
      this.sessionCredentials.delete(threadId)
      this.outstandingTurns.delete(threadId)
      this.queuedTurns.clear(threadId)
      for (const [id, held] of this.queuedBodies) if (held.threadId === threadId) this.queuedBodies.delete(id)
      this.turnDepth.delete(threadId)
      // Approval cards are not closed here: a profile switch or a relocation
      // restarts the session, and the cards are the chat's. A user stop closes them.
      this.switchboardMcp?.close(threadId)
      this.expirePendingRequests(threadId, 'The agent session restarted before it was answered.')
      this.checkpoints.clear(threadId)
      this.driftWatcher.onSessionStopped(threadId)
      notebookManager.detach(threadId)
      return {
        descriptor: { ...descriptor },
        credentials: {
          ...credentials,
          resolvedEnv: { ...credentials.resolvedEnv },
        },
      }
    }

    this.stopChildSession = async (threadId) => {
      this.dropPeerLinks(threadId)
      this.closeAgentCards(threadId)
      return stopSession(threadId)
    }

    // ── Execution-root relocation ──────────────────────────────────
    //
    // Built here so it can reuse the SAME `stopSession`/`startSession`
    // closures the profile switch uses. Those are the adapter drain boundary
    // and the rollback path; reimplementing them for relocation would be
    // reimplementing their bugs too.
    //
    // A relocation handle carries the stopped snapshot, the source path and
    // the staged-event gate, so `attachProvider` can tell a forward move from
    // a rollback without the coordinator having to know either exists.
    type RelocationHandle = {
      snapshot: StoppedSessionSnapshot
      /** Where the provider was. Logging and diagnostics only - never a decision. */
      sourcePath: string
      gate: ProviderEventGate
      threadId: string
    }

    const gitWorktrees = new ExecFileGitWorktreeAdapter()

    const executionRootHost: ExecutionRootHost = {
      currentRoot: (threadId, machineId) => this.readExecutionRoot(threadId, machineId),
      sessionState: (threadId) => {
        const descriptor = this.sessionDescriptors.get(threadId)
        return {
          threadIsLive: this.sessionAdapters.has(threadId),
          starting: this.startingSessions.has(threadId),
          switchingProfile: this.switchingSessions.has(threadId),
          preparingTurn: this.preparingTurns.has(threadId),
          turnActive: this.hasOutstandingTurn(threadId) || this.sessionStatus.get(threadId) === 'running',
          provider: descriptor?.provider ?? 'unknown',
        }
      },
      resolveTarget: async (currentRoot, targetPath): Promise<TargetResolution> => {
        try {
          await access(targetPath)
        } catch {
          return { ok: false, code: 'target-missing', message: `${targetPath} no longer exists.` }
        }
        try {
          // Repository identity by normalized `--git-common-dir`, not by
          // string containment: a worktree lives outside its parent checkout
          // as often as inside it, so a prefix test answers the wrong
          // question in both directions.
          const [here, there] = await Promise.all([
            gitWorktrees.resolveRepository(currentRoot.projectPath),
            gitWorktrees.resolveRepository(targetPath),
          ])
          if (here.repositoryId !== there.repositoryId) {
            return {
              ok: false,
              code: 'different-repository',
              message: 'That directory belongs to a different repository.',
            }
          }
        } catch (err) {
          log.warn(`relocation target ${targetPath} is not a usable git worktree`, err)
          return {
            ok: false,
            code: 'different-repository',
            message: 'That directory is not a worktree of this repository.',
          }
        }
        // The branch comes from git, never from the client. A renderer label
        // can be stale by the time the transaction runs.
        const branch = await getCurrentBranch(targetPath).catch(() => null)
        const resolved = await realpathOrAncestor(targetPath)
        return { ok: true, path: resolved, branch }
      },
      detachProvider: async (threadId): Promise<ProviderHandle> => {
        const descriptor = this.sessionDescriptors.get(threadId)
        const sourcePath = descriptor?.cwd ?? this.sessionCwd.get(threadId) ?? ''
        const gate: ProviderEventGate = { state: 'staging', events: [] }
        this.relocationGates.set(threadId, gate)
        try {
          const snapshot = await stopSession(threadId)
          if (!snapshot) throw new Error('The provider session disappeared during relocation')
          return { snapshot, sourcePath, gate, threadId }
        } catch (err) {
          // Every exit from here that is not a handle must drop the gate, or
          // this thread's events are staged for the life of the process and
          // the chat looks dead while the provider is fine.
          this.relocationGates.delete(threadId)
          throw err
        }
      },
      attachProvider: async (opaque, path, mode) => {
        const handle = opaque as RelocationHandle
        const restoring = mode === 'restore'
        const opts: SessionStartOpts = {
          threadId: handle.threadId,
          provider: handle.snapshot.descriptor.provider,
          cwd: path,
          model: handle.snapshot.descriptor.model,
          runtimeMode: handle.snapshot.descriptor.runtimeMode,
          // The native thread id is what makes this a move rather than a
          // restart. Claude re-runs its own resume preflight against the new
          // cwd on the next query, and Codex re-sends the cwd on every turn.
          resumeSessionId: handle.snapshot.descriptor.sessionId,
          instanceId: handle.snapshot.credentials.instanceId,
          remoteConfigDir: handle.snapshot.credentials.remoteConfigDir,
        }
        try {
          if (restoring) {
            // A rollback must not replay events the target produced before it
            // failed: they describe a directory the user is not in.
            handle.gate.state = 'discarded'
            handle.gate.events.length = 0
            this.relocationGates.delete(handle.threadId)
            await startSession(opts, true, undefined, handle.snapshot.credentials)
            return { ok: true, continuity: 'preserved' }
          }
          await startSession(opts, false, handle.gate, handle.snapshot.credentials)
          return {
            ok: true,
            continuity: handle.snapshot.descriptor.sessionId ? 'preserved' : 'not-needed',
          }
        } catch (err) {
          if (!restoring) {
            handle.gate.state = 'discarded'
            handle.gate.events.length = 0
            this.relocationGates.delete(handle.threadId)
            await stopSession(handle.threadId).catch(() => null)
          }
          const message = err instanceof Error ? err.message : String(err)
          if (restoring) throw new Error(message)
          return { ok: false, code: 'target-start-failed', message }
        }
      },
      commitRoot: (threadId, path, branch) => {
        const conversationId = resolveRootThreadId(threadId)
        const raw = getConversationById(conversationId)?.project_path ?? null
        const projectPath = raw ? realpathSyncOr(raw) : null
        // A relocation back to the parent checkout is stored as a NULL
        // pointer, not as the project path repeated, so every existing reader
        // of `worktree_path` keeps its current meaning.
        const pointer = projectPath && samePath(path, projectPath) ? null : path
        return commitConversationExecutionRoot(conversationId, pointer, pointer ? branch : null)
      },
      commitRuntime: (threadId, path) => {
        this.updateSessionCwd(threadId, path)
        const gate = this.relocationGates.get(threadId)
        if (!gate) return
        this.relocationGates.delete(threadId)
        const descriptor = this.sessionDescriptors.get(threadId)
        const agentType = toAgentProvider(descriptor?.provider ?? 'claude')
        const instanceId = this.sessionCredentials.get(threadId)?.instanceId ?? null
        gate.state = 'flushing'
        // One at a time, like the profile switch: a staged event can itself
        // trigger a publish, and draining the array in place keeps ordering.
        while (gate.events.length > 0) {
          const event = gate.events.shift()
          if (event) this.publishAdapterEvent(event, agentType, instanceId)
        }
        gate.state = 'committed'
        // Still relocating here: held results are flushed once relocate() returns.
      },
      publish: (event) => {
        this.bus.publish(event)
      },
    }
    this.executionRoot = new ExecutionRootCoordinator(executionRootHost)

    this.host.handle(ProviderChannels.RELOCATE_EXECUTION_ROOT, async (request: RelocateExecutionRootRequest) => {
      if (!this.executionRoot) throw new Error('Execution-root coordinator is not ready')
      try {
        return await this.executionRoot.relocate(request)
      } finally {
        // Committed or rolled back, results answered during the move go out now.
        this.flushHeldApprovalResultsLater(request.threadId)
      }
    })

    const startSession = async (
      initialOpts: SessionStartOpts,
      publishProviderIdentity = true,
      eventGate?: ProviderEventGate,
      credentialSnapshot?: ProviderCredentialSnapshot,
      /** A profile switch names its target outright: a dir the chat kept from before does not apply. */
      ignoreStoredRemoteDir = false,
    ): Promise<ProviderSession> => {
      const startSpan = perfSpan('provider.start', { thread: initialOpts.threadId, provider: initialOpts.provider })
      try {
        let opts = { ...initialOpts }
        const adapter = this.getAdapter(opts.provider)
        if (!adapter) throw new Error(`Unknown provider: ${opts.provider}`)

        // Idempotent re-attach: a second client must share a completed or
        // in-flight provider start instead of spawning another adapter process.
        // A parked chat is live too: only its own wake starts an agent for it.
        const waking = this.parkedSessions.get(opts.threadId)?.restart === initialOpts
        if (this.sessionAdapters.has(opts.threadId) && !waking) {
          log.info(`startSession ${opts.threadId} already live - re-attaching`)
          const live = this.sessionDescriptors.get(opts.threadId)
          const liveInstance = live?.instanceId ? getProviderInstanceFull(live.instanceId) : null
          this.publish({
            type: 'session.provider',
            threadId: opts.threadId,
            provider: live?.provider ?? opts.provider,
            instanceId: live?.instanceId ?? null,
            instanceName: liveInstance?.displayName ?? null,
            ...(adapter.canSteerSession ? { canSteer: this.sessionCanSteer(adapter, opts.threadId) } : {}),
          })
          return {
            ...live,
            threadId: opts.threadId,
            provider: live?.provider ?? opts.provider,
            // A descriptor captures startup state; the registry tracks the live
            // status so a client attaching mid-turn does not render the chat idle.
            status: this.sessionStatus.get(opts.threadId) ?? 'idle',
            runtimeMode: sessionDefaultsFor(
              opts.threadId,
              toAgentProvider(opts.provider),
              {
                runtimeMode: opts.runtimeMode,
              },
              opts.cwd,
            ).runtimeMode,
            cwd: this.sessionCwd.get(opts.threadId) ?? live?.cwd ?? opts.cwd,
            createdAt: live?.createdAt ?? Date.now(),
          } satisfies ProviderSession
        }
        const existingStart = this.startingSessions.get(opts.threadId)
        if (existingStart) {
          log.info(`startSession ${opts.threadId} already starting - waiting`)
          return await existingStart
        }
        let resolveStart!: (session: ProviderSession) => void
        let rejectStart!: (reason: unknown) => void
        const startPromise = new Promise<ProviderSession>((resolve, reject) => {
          resolveStart = resolve
          rejectStart = reject
        })
        // Real failures are surfaced to the actual awaiter below; this only
        // stops Node's unhandledRejection warning for the promise stashed in
        // `startingSessions` before anyone has awaited it.
        void startPromise.catch((err) => {
          log.debug(`startSession ${opts.threadId} rejected (handled by the real awaiter)`, err)
        })
        this.startingSessions.set(opts.threadId, startPromise)
        let allocatedEpoch: number | null = null
        this.firstEventSpans.set(
          opts.threadId,
          perfSpan('provider.first-event', { thread: opts.threadId, provider: opts.provider, switching: !!eventGate }),
        )
        try {
          let remoteProviderConfig: string | null = null

          // Fill in whatever the client left unsaid from this conversation's own
          // stored state, then the machine default. Without this a chat reopened
          // from the phone silently restarted in sandbox with the default profile,
          // whatever the desktop had set on it.
          const defaults = sessionDefaultsFor(
            opts.threadId,
            toAgentProvider(opts.provider),
            {
              runtimeMode: opts.runtimeMode,
              model: opts.model,
              instanceId: opts.instanceId,
              reasoningEffort: opts.reasoningEffort,
            },
            opts.cwd,
            (instanceId) => peekCatalog(toAgentProvider(opts.provider), instanceId, opts.remoteConfigDir),
          )
          opts = { ...opts, ...defaults }

          // Per-device login on a remote: one of this machine's own accounts runs
          // as a local one would; an older chat's forwarded config-dir name (or an
          // id unknown here) runs from `~/<name>`. Either way, a home with no
          // login fails with the provider-specific login command.
          if (process.env.SWITCHBOARD_REMOTE && (opts.provider === 'claude' || opts.provider === 'codex')) {
            const remoteAgentType = opts.provider === 'claude' ? 'claude-code' : 'codex'
            // A forwarded dir name is kept per chat, so an older chat stays on it even
            // when an account of this machine later shares its account id.
            // A switch's target is stored only once the switch commits, so a rollback keeps the old one.
            if (!credentialSnapshot && !ignoreStoredRemoteDir) {
              if (opts.remoteConfigDir) setConversationRemoteConfigDir(opts.threadId, opts.remoteConfigDir)
              else {
                const stored = getConversationRemoteConfigDir(opts.threadId)
                if (stored) opts = { ...opts, remoteConfigDir: stored }
              }
            }
            // A rollback restarts with the snapshot's own home, whichever kind it was.
            const credential: RemoteCredential = credentialSnapshot
              ? { kind: 'own', loginCheckDir: credentialSnapshot.resolvedOauthDir }
              : remoteCredentialFor(
                  remoteAgentType,
                  opts.remoteConfigDir,
                  opts.remoteConfigDir ? null : remoteOwnAccount(opts.instanceId),
                )
            if (credential.kind === 'config-dir') remoteProviderConfig = credential.dir
            const loginDir = credential.kind === 'config-dir' ? credential.dir : credential.loginCheckDir
            const prompt = loginDir ? await remoteProviderLoginPrompt(remoteAgentType, loginDir) : null
            if (prompt) throw new Error(prompt)
          }

          log.info(
            `startSession ${opts.threadId} provider=${opts.provider} cwd=${opts.cwd} mode=${defaults.runtimeMode} instance=${defaults.instanceId ?? '(default)'}`,
          )
          // Catch macOS TCC denials before the adapter spawns - otherwise the
          // SDK fails deep in the stack with cryptic EPERMs.
          await assertCwdReadable(opts.cwd)

          const agentType = toAgentProvider(opts.provider)
          // The auto-updater may be replacing this agent's CLI: start on the new one.
          await waitForCliUpdate(agentType)
          // A desktop-routed remote session carries the local profile id plus a
          // sanitized remote config-dir basename. Do not replace that identity
          // with the remote DB's default row merely because the ids differ.
          const instance =
            credentialSnapshot || remoteProviderConfig ? null : resolveProviderInstance(agentType, opts.instanceId)
          const resolvedInstanceId = credentialSnapshot?.instanceId ?? instance?.id ?? opts.instanceId
          const resolvedInstanceName = credentialSnapshot?.instanceName ?? instance?.displayName ?? resolvedInstanceId
          const resolvedEnv = credentialSnapshot?.resolvedEnv ?? instance?.env ?? {}
          const resolvedOauthDir = credentialSnapshot?.resolvedOauthDir ?? instance?.oauthDir ?? null
          // Every known oauth_dir for this agent kind, so the adapter can find a
          // resumeable JSONL across profiles. Includes the default dir so env-mode
          // sessions (no oauth_dir) are discoverable too.
          const candidateOauthDirs = Array.from(
            new Set([
              ...listOauthDirsForAgent(agentType),
              agentType === 'codex' ? remoteProviderConfigDir('codex', undefined) : defaultClaudeDir(),
            ]),
          )
          const enrichedOpts: SessionStartOpts = {
            ...opts,
            portableHistory: () => this.portableHistory(opts.threadId, opts.provider),
            rebuildTranscript: async (sessionId, dir) =>
              this.rebuildClaudeTranscript(opts.threadId, sessionId, opts.cwd, dir),
            instanceId: resolvedInstanceId,
            resolvedEnv,
            resolvedOauthDir,
            candidateOauthDirs,
          }
          // Remote: point the provider config env at its durable per-instance dir under this VM's $HOME.
          if (remoteProviderConfig) enrichedOpts.resolvedOauthDir = remoteProviderConfig
          // A catalog the picker already probed lets the first query be
          // reconciled before any live list exists. Cache only; never spawns.
          const knownModels = peekCatalog(agentType, resolvedInstanceId, opts.remoteConfigDir)
          if (knownModels?.length) enrichedOpts.knownModels = knownModels
          log.info(
            `startSession resolved instance=${instance?.id ?? '(none)'} oauthDir=${enrichedOpts.resolvedOauthDir ?? '(none)'} candidates=[${candidateOauthDirs.join(', ')}]`,
          )

          // Only a *synchronous* session event fired during this startSession call
          // (Codex resume/fresh-thread confirmation) should override the id the
          // adapter itself resolved. Seeding this from opts.resumeSessionId - the
          // raw, unvalidated hint - clobbered Claude's resolved resume id (root
          // thread + typed-segment lookup) whenever no such event fired, which is
          // every Claude startSession: Claude only emits 'session' later, mid-turn.
          let latestSessionId: string | undefined
          const providerInstanceId = resolvedInstanceId ?? null
          const executionEpoch = ++this.nextSessionEpoch
          allocatedEpoch = executionEpoch
          this.sessionEpochs.set(opts.threadId, executionEpoch)
          const switchboardMcp = await this.openSwitchboardMcp(opts.threadId, opts.provider)
          if (switchboardMcp) enrichedOpts.switchboardMcp = switchboardMcp
          // A folder path, never a value: a secret saved later lands in it, so the running agent finds it.
          if (switchboardMcp && this.secretRequestOn() && this.secretStore) {
            try {
              enrichedOpts.resolvedEnv = {
                ...enrichedOpts.resolvedEnv,
                [SECRETS_DIR_ENV]: this.secretStore.chatDir(opts.threadId),
              }
            } catch (err) {
              log.warn(`could not make the secrets folder for ${opts.threadId}; starting without it`, errCode(err))
            }
          }
          await this.orphanReap
          if (this.stopRequestedDuringStart.delete(opts.threadId)) throw new Error(SESSION_START_STOPPED)
          const session = await adapter.startSession(enrichedOpts, (event) => {
            if (this.sessionEpochs.get(opts.threadId) !== executionEpoch) return
            const switchTiming = this.switchFirstEventSpans.get(opts.threadId)
            switchTiming?.span.end({ event: event.type, startMs: performance.now() - switchTiming.startAt })
            this.switchFirstEventSpans.delete(opts.threadId)
            this.firstEventSpans.get(opts.threadId)?.end({ event: event.type })
            this.firstEventSpans.delete(opts.threadId)
            if (event.type === 'session') latestSessionId = event.sessionId
            // The chat never looked stopped, so its restart is not shown: the turn that woke it sets the status.
            if (waking && this.parkedSessions.has(opts.threadId) && event.type === 'status' && event.status !== 'error')
              return
            if (eventGate?.state === 'staging' || eventGate?.state === 'flushing') {
              eventGate.events.push(event)
              return
            }
            if (eventGate?.state === 'discarded') return
            this.publishAdapterEvent(event, agentType, providerInstanceId)
          })
          if (resolvedInstanceId) session.instanceId = resolvedInstanceId
          if (latestSessionId) session.sessionId = latestSessionId
          // Tell every client which profile this thread now runs on. A rotation
          // done on one client would otherwise leave the others showing the old
          // one, since only this resolution knows what was actually picked.
          if (publishProviderIdentity) {
            this.publish({
              type: 'session.provider',
              threadId: opts.threadId,
              provider: opts.provider,
              instanceId: resolvedInstanceId ?? null,
              instanceName: resolvedInstanceName ?? null,
              ...(adapter.canSteerSession ? { canSteer: this.sessionCanSteer(adapter, opts.threadId) } : {}),
            })
          }
          this.sessionAdapters.set(opts.threadId, adapter)
          this.sessionCwd.set(opts.threadId, session.cwd)
          // Kept so `listSessions` can describe this session to a client that
          // connects later, rather than only to the one that started it.
          this.sessionDescriptors.set(opts.threadId, session)
          this.sessionCredentials.set(opts.threadId, {
            instanceId: resolvedInstanceId,
            instanceName: resolvedInstanceName,
            resolvedEnv: { ...enrichedOpts.resolvedEnv },
            resolvedOauthDir: enrichedOpts.resolvedOauthDir ?? null,
            remoteConfigDir: credentialSnapshot?.remoteConfigDir ?? opts.remoteConfigDir,
          })
          await this.attachNotebooks(opts.threadId, session.cwd)
          // A turn an earlier process was running when it stopped: its cards now.
          if (!waking && this.checkpoints.restoreEarlier(opts.threadId))
            void this.emitFileEdits(opts.threadId, Date.now())
          if (!waking)
            trackAnalyticsEvent('session_started', {
              provider: analyticsProvider(opts.provider),
              model: analyticsModel(opts.model),
            })
          // Stop arrived while the adapter was starting: stop what just came up
          // instead of letting the waiting turn run in it. Checked before the flush
          // below, so held approval results stay held for the next start.
          if (this.stopRequestedDuringStart.delete(opts.threadId)) {
            log.info(`startSession ${opts.threadId} stopped by the user during start`)
            // Not parked any more: the stop must not wait for the wake it runs in.
            this.parkedSessions.delete(opts.threadId)
            await stopSession(opts.threadId)
            throw new Error(SESSION_START_STOPPED)
          }
          // Results of cards answered while the chat was not running. A start
          // inside a profile switch or relocation (gated, or a rollback) is
          // skipped here; that flow flushes once it settles.
          if (!eventGate) {
            this.flushHeldApprovalResultsLater(opts.threadId)
            this.limitResumer?.onSessionStarted(opts.threadId)
          }
          // Messages held for this chat while its link was out of time: it runs again.
          if (!waking && this.heldPeerMessages.size > 0) {
            const startedRoot = resolveRootThreadId(opts.threadId)
            this.deliverHeldPeerMessages((m) => m.targetRoot === startedRoot)
          }
          resolveStart(session)
          // A parent's `idle` came before it was live: look at its pending wakes once callers have the session.
          if (!eventGate) setImmediate(() => this.hubWakes.onIdleChance(opts.threadId))
          return session
        } catch (err) {
          this.switchFirstEventSpans.get(initialOpts.threadId)?.span.end({ outcome: 'start-error' })
          this.switchFirstEventSpans.delete(initialOpts.threadId)
          this.firstEventSpans.get(initialOpts.threadId)?.end({ outcome: 'start-error' })
          this.firstEventSpans.delete(initialOpts.threadId)
          if (allocatedEpoch !== null && this.sessionEpochs.get(initialOpts.threadId) === allocatedEpoch) {
            this.sessionEpochs.delete(initialOpts.threadId)
          }
          if (!this.sessionAdapters.has(initialOpts.threadId)) {
            this.switchboardMcp?.close(initialOpts.threadId)
          }
          rejectStart(err)
          throw err
        } finally {
          this.startingSessions.delete(opts.threadId)
          this.stopRequestedDuringStart.delete(opts.threadId)
        }
      } finally {
        startSpan.end()
      }
    }

    this.managedSessionStarter = (opts) => startSession(opts)

    this.host.handle(ProviderChannels.START_SESSION, startSession)

    // The third argument is the registry's own, never a client's: the handler
    // below passes two, so only `move_child` can switch a child that holds
    // messages behind the turn a usage limit ended.
    this.instanceSwitcher = async (
      threadId: string,
      input: ProviderInstanceSwitchRequest,
      options?: { allowHeldQueue?: boolean },
    ) => {
      const switchSpan = perfSpan('provider.switch', { thread: threadId })
      const switchTiming = { thread: threadId, stopMs: 0, compatibilityMs: 0, startMs: 0 }
      const firstEventSpan = perfSpan('provider.switch.first-event', switchTiming)
      let switched = false
      try {
        const descriptor = this.sessionDescriptors.get(threadId)
        const currentInstanceId = descriptor?.instanceId ?? null
        const failure = (
          code: string,
          message: string,
          rolledBack?: boolean,
          reportedInstanceId: string | null = currentInstanceId,
        ) => ({
          ok: false as const,
          code,
          message,
          currentInstanceId: reportedInstanceId,
          ...(rolledBack === undefined ? {} : { rolledBack }),
        })

        if (!descriptor || !this.sessionAdapters.has(threadId)) {
          return failure('context-unavailable', 'This thread is not attached to a live provider session')
        }
        // A relocation shares this flow's snapshot, gate and rollback path, so
        // the two must exclude each other in BOTH directions. The coordinator
        // already refuses to start while a switch holds the thread.
        if (
          this.switchingSessions.has(threadId) ||
          this.startingSessions.has(threadId) ||
          this.preparingTurns.has(threadId) ||
          (!options?.allowHeldQueue && this.hasOutstandingTurn(threadId)) ||
          this.sessionStatus.get(threadId) === 'running' ||
          this.executionRoot?.isRelocating(threadId) ||
          this.executionRoot?.hasQueued(threadId)
        ) {
          return failure('busy', 'Stop the current turn before switching profile')
        }
        if (input.expectedCurrentInstanceId !== currentInstanceId) {
          return failure('stale-selection', 'The active profile changed on another client')
        }
        if (input.targetInstanceId === currentInstanceId) {
          const current = getProviderInstanceFull(input.targetInstanceId)
          return {
            ok: true as const,
            threadId,
            provider: descriptor.provider,
            previousInstanceId: currentInstanceId,
            instanceId: currentInstanceId,
            instanceName: current?.displayName ?? input.targetInstanceId,
            continuity: 'not-needed' as const,
          }
        }

        const agentType = toAgentProvider(descriptor.provider)
        const target = getProviderInstanceFull(input.targetInstanceId)
        const remoteTargetConfig =
          (agentType === 'claude-code' || agentType === 'codex') &&
          process.env.SWITCHBOARD_REMOTE &&
          input.targetRemoteConfigDir
            ? remoteProviderConfigDir(agentType, input.targetRemoteConfigDir)
            : null
        if (!remoteTargetConfig && (!target || !target.enabled || target.agentType !== agentType)) {
          return failure('invalid-instance', 'That profile is unavailable for this provider')
        }
        if (speaksAcp(descriptor.provider)) {
          return failure(
            'unsupported-provider',
            `${agentLabel(agentType)} cannot preserve an existing thread across profile changes yet`,
          )
        }

        // Claim the thread before any transcript migration can await. Otherwise
        // a second switch or a new turn can race the preflight and attach to the
        // provider session that is about to be stopped.
        this.switchingSessions.add(threadId)
        try {
          const oldCredentials = this.sessionCredentials.get(threadId)
          if (!oldCredentials) {
            return failure('context-unavailable', 'The live profile credentials are unavailable for a safe rollback')
          }
          let oldOpts: SessionStartOpts = {
            threadId,
            provider: descriptor.provider,
            cwd: descriptor.cwd,
            model: descriptor.model,
            runtimeMode: descriptor.runtimeMode,
            resumeSessionId: descriptor.sessionId,
            instanceId: currentInstanceId ?? undefined,
            remoteConfigDir: oldCredentials.remoteConfigDir,
          }
          const targetInstanceId = input.targetInstanceId
          const targetInstanceName = target?.displayName ?? input.targetInstanceName ?? targetInstanceId
          // A target with no forwarded config-dir name is one of this machine's
          // own accounts: it must not inherit the old profile's dir.
          let targetOpts: SessionStartOpts = {
            ...oldOpts,
            instanceId: targetInstanceId,
            remoteConfigDir: input.targetRemoteConfigDir,
          }
          const targetEventGate: ProviderEventGate = { state: 'staging', events: [] }
          const oldRemoteConfig =
            oldCredentials.remoteConfigDir && (agentType === 'claude-code' || agentType === 'codex')
              ? remoteProviderConfigDir(agentType, oldCredentials.remoteConfigDir)
              : null
          const codexDefaultDir = remoteProviderConfigDir('codex', undefined)
          const startFresh = input.onContextConflict === 'start-fresh'
          try {
            const stopStart = performance.now()
            const stopped = await stopSession(threadId)
            switchTiming.stopMs = performance.now() - stopStart
            if (!stopped) throw new Error('The source provider session disappeared during the switch')
            oldOpts = {
              ...oldOpts,
              resumeSessionId: stopped.descriptor.sessionId,
            }
            targetOpts = startFresh
              ? { ...targetOpts, resumeSessionId: undefined }
              : { ...targetOpts, resumeSessionId: stopped.descriptor.sessionId }
          } catch (stopError) {
            this.publish({ type: 'status', threadId, status: 'error' })
            return failure(
              'target-start-failed',
              stopError instanceof Error ? stopError.message : String(stopError),
              false,
            )
          }

          if (!startFresh && oldOpts.resumeSessionId) {
            const compatibilityStart = performance.now()
            const preparation =
              descriptor.provider === 'claude'
                ? await prepareClaudeProfileSwitch({
                    sessionId: oldOpts.resumeSessionId,
                    cwd: descriptor.cwd,
                    fromDir: oldRemoteConfig ?? oldCredentials.resolvedOauthDir ?? defaultClaudeDir(),
                    toDir: remoteTargetConfig ?? target?.oauthDir ?? defaultClaudeDir(),
                  })
                : await prepareCodexProfileSwitch({
                    sessionId: oldOpts.resumeSessionId,
                    fromDir: oldRemoteConfig ?? oldCredentials.resolvedOauthDir ?? codexDefaultDir,
                    toDir: remoteTargetConfig ?? target?.oauthDir ?? codexDefaultDir,
                  })
            switchTiming.compatibilityMs = performance.now() - compatibilityStart
            if (!preparation.ok) {
              try {
                await startSession(oldOpts, true, undefined, oldCredentials)
                const conflict =
                  preparation.reason === 'context-conflict' || preparation.reason === 'concurrent-modification'
                return failure(conflict ? 'context-conflict' : 'context-preparation-failed', preparation.detail, true)
              } catch (rollbackError) {
                this.publish({ type: 'status', threadId, status: 'error' })
                return failure(
                  'rollback-failed',
                  `Context preparation failed: ${preparation.detail}. Rollback failed: ${rollbackError instanceof Error ? rollbackError.message : String(rollbackError)}`,
                  false,
                  null,
                )
              }
            }
          }

          const continuity = startFresh
            ? ('degraded' as const)
            : oldOpts.resumeSessionId
              ? ('preserved' as const)
              : ('not-needed' as const)
          try {
            const startStart = performance.now()
            this.switchFirstEventSpans.set(threadId, { span: firstEventSpan, startAt: startStart })
            const targetSession = await startSession(targetOpts, false, targetEventGate, undefined, true)
            switchTiming.startMs = performance.now() - startStart
            commitConversationProviderSwitch({
              conversationId: threadId,
              provider: agentType,
              providerInstanceId: targetInstanceId,
              providerSessionId: targetSession.sessionId ?? null,
              ...(startFresh ? { pendingHandoffFrom: agentType } : {}),
            })
            // The chat now runs on the target: its forwarded dir, or none for an own account.
            if (process.env.SWITCHBOARD_REMOTE)
              setConversationRemoteConfigDir(threadId, input.targetRemoteConfigDir ?? null)
          } catch (targetError) {
            targetEventGate.state = 'discarded'
            targetEventGate.events.length = 0
            await stopSession(threadId).catch((stopErr) => {
              log.warn(`cleanup stopSession(${threadId}) failed after a failed provider switch`, stopErr)
            })
            try {
              await startSession(oldOpts, true, undefined, oldCredentials)
              return failure(
                'target-start-failed',
                targetError instanceof Error ? targetError.message : String(targetError),
                true,
              )
            } catch (rollbackError) {
              this.publish({ type: 'status', threadId, status: 'error' })
              this.publish({
                type: 'session.provider',
                threadId,
                provider: descriptor.provider,
                instanceId: null,
                instanceName: null,
              })
              return failure(
                'rollback-failed',
                `Target failed: ${targetError instanceof Error ? targetError.message : String(targetError)}. Rollback failed: ${rollbackError instanceof Error ? rollbackError.message : String(rollbackError)}`,
                false,
                null,
              )
            }
          }

          targetEventGate.state = 'flushing'
          while (targetEventGate.events.length > 0) {
            const event = targetEventGate.events.shift()
            if (event) this.publishAdapterEvent(event, agentType, targetInstanceId)
          }
          targetEventGate.state = 'committed'
          switched = true
          // The old account's usage limit is not this one's: the chat's
          // Limited row goes, rather than naming an account it left.
          this.limitResumer?.accountChanged(threadId)
          this.childAccountChanged(threadId)

          this.publish({
            type: 'session.provider',
            threadId,
            provider: descriptor.provider,
            instanceId: targetInstanceId,
            instanceName: targetInstanceName,
          })
          return {
            ok: true as const,
            threadId,
            provider: descriptor.provider,
            previousInstanceId: currentInstanceId,
            instanceId: targetInstanceId,
            instanceName: targetInstanceName,
            continuity,
          }
        } finally {
          this.switchingSessions.delete(threadId)
          // Committed or rolled back, results answered during the switch go out now.
          this.flushHeldApprovalResultsLater(threadId)
        }
      } finally {
        switchSpan.end(switchTiming)
        if (!switched) {
          firstEventSpan.end({ outcome: 'not-switched' })
          if (this.switchFirstEventSpans.get(threadId)?.span === firstEventSpan)
            this.switchFirstEventSpans.delete(threadId)
        }
      }
    }
    this.host.handle(ProviderChannels.SWITCH_INSTANCE, (threadId: string, input: ProviderInstanceSwitchRequest) =>
      this.instanceSwitcher!(threadId, input),
    )

    this.host.handle(
      ProviderChannels.SEND_TURN,
      async (
        threadId: string,
        message: string,
        runtimeMode?: RuntimeMode,
        images?: Array<{ url: string; mimeType?: string }>,
        origin?: string,
      ): Promise<TurnAcceptanceResult | undefined> => {
        if (typeof message === 'string') message = stripSenderLine(message)
        if (origin) {
          const result = await this.submitClientUserTurn({
            version: 1,
            threadId,
            origin,
            providerText: message,
            autoTitleText: message,
            runtimeMode: runtimeMode ?? undefined,
            images: images ?? undefined,
          })
          return legacyAcceptanceResult(result)
        }
        if (runtimeMode) runtimeMode = this.capChildMode(threadId, runtimeMode)
        const moveRefusal = this.moveGate?.clientSend(threadId)
        if (moveRefusal) throw new TurnNotAcceptedError(moveRefusal)
        if (this.switchingSessions.has(threadId)) {
          // "queue full" intentionally classifies this as retryable in the
          // durable mobile outbox. The reservation has not crossed the provider
          // boundary and may safely be attempted after the switch commits.
          throw new TurnNotAcceptedError('Session queue full while a profile switch is in progress')
        }
        try {
          await this.wakeParked(threadId)
        } catch (err) {
          throw new TurnNotAcceptedError(errorMessage(err), { cause: err })
        }
        const starting = this.startingSessions.get(threadId)
        if (starting) await starting
        if (this.switchingSessions.has(threadId)) {
          throw new TurnNotAcceptedError('Session queue full while a profile switch is in progress')
        }
        this.beginPreparingTurn(threadId)
        let preparationPending = true
        const releasePreparation = (): void => {
          if (!preparationPending) return
          preparationPending = false
          this.finishPreparingTurn(threadId)
        }
        let firstContentSpan: PerfSpan | undefined
        try {
          const adapter = this.sessionAdapters.get(threadId)
          if (!adapter) {
            log.warn(`sendTurn ${threadId} - no adapter (session not started?)`)
            throw new Error(`No session: ${threadId}`)
          }
          const acceptedImages = validateUserMessageImages(images)
          const providerImages = fitImagesToProviderLimit(acceptedImages)
          firstContentSpan = this.beginFirstTurnTiming(threadId)
          log.info(
            `sendTurn ${threadId} chars=${message.length} mode=${runtimeMode ?? 'sandbox'} images=${acceptedImages?.length ?? 0}`,
          )
          if (!this.sessionCanSteer(adapter, threadId) && this.hasRunningTurn(threadId)) {
            throw new TurnNotAcceptedError(
              `${agentLabel(toAgentProvider(adapter.provider))} is mid-turn and cannot take another message yet`,
            )
          }
          const dispatch = async (): Promise<void> => {
            // These operations happen before the provider boundary. A failure here
            // is a definite rejection and may safely release the reservation.
            try {
              const cwd = this.sessionCwd.get(threadId)
              if (cwd) await this.checkpoints.beginTurn(threadId, cwd, this.hasOutstandingTurn(threadId))
              notebookManager.beginTurn(threadId)
              this.turnDepth.set(threadId, 0)
              this.renewPeerLinks(threadId)
              // The user just responded, resolving any plan awaiting
              // Implement/Iterate - same as hop depth resetting. Only plans:
              // this can also run as a Codex steer while the running turn is
              // still blocked on an open approval or question, and those must
              // keep waiting for their own request.closed / question.answered.
              this.clearPendingPlans(threadId)
            } catch (error) {
              throw new TurnNotAcceptedError('turn preparation failed before provider dispatch', { cause: error })
            }
            await this.declinePendingApprovals(adapter, threadId)

            const startsNewProviderTurn = startsOwnProviderTurn(
              adapter.provider,
              this.hasRunningTurn(threadId),
              undefined,
            )
            if (startsNewProviderTurn) this.beginOutstandingTurn(threadId)
            releasePreparation()
            const modeBefore = adapter.runtimeModeOf?.(threadId)
            try {
              await this.dispatchToAdapter(
                adapter,
                threadId,
                message,
                senderLineForTurn(message, this.threadCwd(threadId)),
                (text) =>
                  adapter.sendTurn(threadId, withSavedImages(text, acceptedImages), runtimeMode, providerImages),
              )
            } catch (error) {
              if (startsNewProviderTurn) this.finishOutstandingTurn(threadId)
              // Once the provider call starts, a generic failure is ambiguous. It
              // must remain dispatching so a retry cannot execute the turn twice.
              throw error
            }
            this.announceTurnRuntimeMode(adapter, threadId, modeBefore, runtimeMode ?? undefined)
          }

          // Positional callers without an origin predate durable idempotency. Keep
          // that wire shape installable, but never route origin-bearing clients
          // through this compatibility writer.
          await dispatch()
          this.noteOwnerTurnToChild(threadId)
          const messageId = `turn_${Date.now()}_${++this.savedMessageSeq}`
          try {
            saveMessageIfAbsent(
              messageId,
              threadId,
              'user',
              message,
              acceptedImages ? JSON.stringify(acceptedImages) : undefined,
            )
          } catch (error) {
            log.warn(`failed to persist originless compatibility turn for ${threadId}: ${error}`)
          }
          this.publish({
            type: 'user.message',
            threadId,
            text: message,
            images: acceptedImages,
            at: Date.now(),
          })
          return undefined
        } catch (error) {
          this.cancelFirstTurnTiming(threadId, firstContentSpan, 'submission-error')
          throw error
        } finally {
          releasePreparation()
        }
      },
    )

    // A client asked, so the user typed it. `initiator` is forced rather than
    // read: honouring a claimed `'agent'` would let a client take the agent
    // path's budget while skipping the approval canUseTool gives it.
    this.host.handle(ProviderChannels.DELIVER_PEER_MESSAGE, async (input: PeerMessageInput) =>
      this.deliverPeerMessage({ ...input, delivery: undefined, initiator: 'user' }),
    )
    this.host.handle(
      ProviderChannels.LINK_PEER,
      async (input: { threadId: string; peerThreadId: string; messages?: number; windowMs?: number }) =>
        this.linkPeers(input.threadId, input.peerThreadId, input.messages, input.windowMs),
    )
    this.host.handle(ProviderChannels.EXTEND_PEER_LINK, async (input: { threadId: string; peerThreadId: string }) =>
      this.extendPeerLink(input.threadId, input.peerThreadId),
    )
    this.host.handle(ProviderChannels.UNLINK_PEER, async (input: { threadId: string; peerThreadId?: string }) =>
      this.unlinkPeers(input.threadId, input.peerThreadId),
    )
    this.host.handle(ProviderChannels.LIST_PEER_LINKS, async (input: { threadId: string }) =>
      this.listPeerLinks(input.threadId),
    )

    // `live` says whether this backend had a turn to stop. A client whose
    // status says running after a resume gap clears it on `live: false`,
    // since no closing event will ever come for a turn that is not there.
    this.host.handle(ProviderChannels.INTERRUPT, (threadId: string) => this.interruptChat(threadId))

    this.host.handle(ProviderChannels.SET_RUNTIME_MODE, async (threadId: string, mode: RuntimeMode) => {
      if (!isRuntimeMode(mode)) throw new Error(`Unknown runtime mode: ${String(mode)}`)
      mode = this.capChildMode(threadId, mode)
      // Saved even with no live session, so the chat starts in it next time.
      const parked = await this.parkedDescriptor(threadId)
      if (parked) parked.runtimeMode = mode
      else await this.sessionAdapters.get(threadId)?.setRuntimeMode(threadId, mode)
      this.announceRuntimeMode(threadId, mode)
    })

    this.host.handle(ProviderChannels.SET_MODEL, async (threadId: string, model: string) => {
      // Before any await: the client stores the new model right after this call.
      const before = getConversationModel(threadId) ?? this.sessionDescriptors.get(threadId)?.model
      if (getConversationAgentType(threadId) === 'opencode' && changesModelProvider(before, model)) {
        this.limitResumer?.accountChanged(threadId, 'model_changed')
        this.childAccountChanged(threadId)
      }
      const adapter = this.sessionAdapters.get(threadId)
      if (!adapter) return
      const parked = await this.parkedDescriptor(threadId)
      if (parked) {
        parked.model = model
        return
      }
      if (adapter.setModel) await adapter.setModel(threadId, model)
    })

    this.host.handle(ProviderChannels.SET_REASONING_EFFORT, async (threadId: string, effort: string) => {
      if (!isReasoningEffort(effort)) throw new Error(`Unknown reasoning effort: ${String(effort)}`)
      const parked = await this.parkedDescriptor(threadId)
      if (parked) parked.reasoningEffort = effort
      else await this.sessionAdapters.get(threadId)?.setReasoningEffort?.(threadId, effort)
    })

    // An answer to a request the provider no longer waits on is refused, so
    // the card shows an error rather than hanging on "Submitting...".
    this.host.handle(
      ProviderChannels.ANSWER_QUESTION,
      async (threadId: string, requestId: string, answers: string[][]) => {
        const adapter = this.sessionAdapters.get(threadId)
        if (!adapter || !this.holdsPendingRequest(threadId, requestId)) throw new Error(REQUEST_EXPIRED)
        if (adapter.answerQuestion) await adapter.answerQuestion(threadId, requestId, answers)
      },
    )

    this.host.handle(
      ProviderChannels.RESPOND_TO_REQUEST,
      async (threadId: string, requestId: string, decision: ApprovalDecision, response?: unknown) => {
        await this.refuseAgentsPhone(decision)
        if (AgentApprovalBroker.owns(requestId)) {
          const asked = this.agentApprovals.devicePlan(requestId)?.deviceId
          const requester = asked && decision !== 'deny' ? this.deviceRequester() : null
          const sameDevice = asked && requester ? await deviceService()?.sameAs(asked, requester) : undefined
          // A device that may send the agent turns (the chat scope, which a
          // phone has) may approve the post it asked for: the card shows the
          // text, and a full-access turn is the larger power. Only an admin
          // device may change that text, so a phone's approval posts the draft
          // it showed, and must prove it showed all of it (`shown`). The Reviews
          // write channels stay admin-scoped in device-auth.
          const parsed = parseHostWriteResponse(response)
          const mayEdit = remoteDeviceHasScope('admin')
          const answer = this.agentApprovals.respond(
            threadId,
            requestId,
            decision,
            mayEdit ? parsed : approvalChoiceOnly(parsed),
            {
              mayApproveHostWrite: remoteDeviceHasScope('chat'),
              mustProveShown: !mayEdit,
              remote: currentBackendRequestContext()?.transport === 'remote',
              label: describeRequestClient(),
              sameDevice,
            },
          )
          if (!answer.ok) throw new Error(answer.message)
          return
        }
        const adapter = this.sessionAdapters.get(threadId)
        if (!adapter || !this.holdsPendingRequest(threadId, requestId)) throw new Error(REQUEST_EXPIRED)
        await adapter.respondToRequest(threadId, requestId, decision)
      },
    )

    this.host.handle(ProviderChannels.LIST_SKILLS, async (threadId: string) => {
      if (this.parkedSessions.has(threadId)) return this.agentLists.get(threadId)?.skills ?? []
      const adapter = this.sessionAdapters.get(threadId)
      if (!adapter?.listSkills) return []
      try {
        return await adapter.listSkills(threadId)
      } catch (err) {
        log.warn(`listSkills failed for ${threadId}: ${err}`)
        return []
      }
    })

    this.host.handle(ProviderChannels.READ_SKILL, async (threadId: string, name: string) => {
      const adapter = this.sessionAdapters.get(threadId)
      const skills = this.parkedSessions.has(threadId)
        ? (this.agentLists.get(threadId)?.skills ?? [])
        : ((await adapter?.listSkills?.(threadId)) ?? [])
      const skill = skills.find((s) => s.name.toLowerCase() === String(name).toLowerCase())
      if (!skill) throw new Error(`This chat's agent does not list a skill named "${name}".`)
      return skillBody(
        await readSkillFile(skill.name, {
          cwd: this.threadCwd(threadId),
          reportedPath: skill.path,
          accountHome: this.sessionAccountHome(threadId),
        }),
      )
    })

    this.host.handle(
      ProviderChannels.LIST_CATALOG,
      async (req: {
        threadId?: string
        agentType: string
        instanceId?: string | null
        remoteConfigDir?: string
        force?: boolean
        cached?: boolean
      }) => {
        if (!isAgentProvider(req?.agentType)) return []
        // The probe starts the real CLI with this machine's credentials, so the
        // demo adapter's recordings and screenshots would list whatever models
        // that account has. The demo has a fixed one instead.
        if (process.env.SB_DEMO_ADAPTER === '1') return demoCatalog(req.agentType)
        // `cached`: answer from what is already known and never start a CLI.
        // Settings lists every account at once, and starting each one's agent
        // to label a menu is exactly what the agent rules forbid. An hour-old
        // answer is still the agent's own, and a better label than the list
        // this build shipped, so a cache-only read takes a stale entry too.
        let thread: { agentType: string | null; instanceId: string | null } | null = null
        if (req.threadId) {
          try {
            thread = {
              agentType: getConversationAgentType(req.threadId),
              instanceId: getConversationProviderInstanceId(req.threadId),
            }
          } catch (err) {
            log.warn(`catalog: reading the account of ${req.threadId} failed, using the client's`, err)
          }
        }
        const instanceId = catalogInstanceId(req.agentType, req.instanceId, thread)
        if (req.cached === true)
          return peekCatalog(req.agentType, instanceId, req.remoteConfigDir, { stale: true }) ?? []
        return probeCatalog(req.agentType, instanceId, req.remoteConfigDir, { force: req.force === true })
      },
    )

    this.host.handle(ProviderChannels.LIST_MODELS, async (threadId: string) => {
      if (this.parkedSessions.has(threadId)) return this.agentLists.get(threadId)?.models ?? []
      const adapter = this.sessionAdapters.get(threadId)
      if (!adapter?.listModels) return null
      try {
        return await adapter.listModels(threadId)
      } catch (err) {
        log.warn(`listModels failed for ${threadId}: ${err}`)
        return null
      }
    })

    // What is running here, for a client that was not connected when it
    // started. Without this the desktop could never learn about a session the
    // phone began: events are broadcast live, never replayed from before the
    // session existed, and every store reducer no-ops on an unknown threadId.
    this.host.handle(ProviderChannels.LIST_SESSIONS, () => this.listSessions())

    // A thread's still-open approval/question/plan cards - see
    // `getPendingRequests`. Not gated on a live adapter: the whole point is
    // recovering a card after the process that opened it may be long gone
    // from this client's view (reload, resume gap).
    this.host.handle(ProviderChannels.GET_PENDING_REQUESTS, (threadId: string) => this.pendingForClient(threadId))

    this.host.handle(ProviderChannels.MERGE_BACK_PREVIEW, (forkThreadId: string) =>
      this.mergeBacks.preview(forkThreadId),
    )
    this.host.handle(ProviderChannels.MERGE_BACK_SEND, (forkThreadId: string, text: unknown, token: unknown) =>
      this.mergeBacks.send(forkThreadId, text, token),
    )
    this.host.handle(
      ProviderChannels.MERGE_BACK_EDIT,
      async (parentThreadId: string, mergeBackId: string, text: unknown) =>
        this.mergeBacks.edit(parentThreadId, mergeBackId, text),
    )
    this.host.handle(ProviderChannels.MERGE_BACK_DISCARD, async (parentThreadId: string, mergeBackId: string) =>
      this.mergeBacks.discard(parentThreadId, mergeBackId),
    )
    this.host.handle(ProviderChannels.LIST_QUEUED_TURNS, (threadId: string) => this.listQueuedTurns(threadId))
    this.host.handle(ProviderChannels.RESUME_QUEUED_TURNS, (threadId: string) => this.resumeQueuedTurns(threadId))
    this.host.handle(ProviderChannels.HUB_LIST_CHILDREN, (threadId: string) => this.hubView(threadId))
    this.host.handle(ProviderChannels.SUBAGENT_TREE, (threadId: string) => {
      if (typeof threadId !== 'string' || threadId.length === 0) throw new Error('subagent-tree: threadId required')
      return this.subagentTree(threadId)
    })
    // Stop all, or one child, from any client: routed by the parent's machine.
    this.host.handle(ProviderChannels.HUB_STOP_CHILDREN, async (parentId: string, childId?: string) => {
      if (typeof parentId !== 'string' || !this.hubChildrenOn()) return
      if (childId === undefined) return this.stopHubChildren(parentId)
      if (typeof childId !== 'string' || this.hubStarter.parentOfOpenChild(childId) !== resolveRootThreadId(parentId))
        throw new Error('That is not an open child of this chat.')
      await this.stopHubChild(childId, 'user')
    })
    this.host.handle(ProviderChannels.STOP_DEVICE_ACCESS, async (threadId: string) => {
      if (typeof threadId !== 'string') return
      log.info(`device access of ${threadId} stopped by ${describeRequestClient()}`)
      const context = currentBackendRequestContext()
      const session = context?.deviceSessionId ? listSessions().find((s) => s.id === context.deviceSessionId) : null
      const from =
        context?.transport === 'remote'
          ? (session?.customName ?? session?.identity?.name ?? session?.label ?? 'a phone')
          : undefined
      await deviceService()?.stopChat(resolveRootThreadId(threadId), from)
    })
    this.host.handle(ProviderChannels.LATEST_DEVICE_SHOT, (threadId: string) =>
      typeof threadId === 'string' ? (deviceService()?.latestShot(resolveRootThreadId(threadId)) ?? null) : null,
    )
    this.host.handle(ProviderChannels.HUB_RESUME_CHILD, async (parentId: string, childId: string) => {
      if (typeof parentId !== 'string' || typeof childId !== 'string' || !this.hubChildrenOn())
        return { ok: false, message: 'Child chats are off.' }
      if (this.hubStarter.parentOfOpenChild(childId) !== resolveRootThreadId(parentId))
        throw new Error('That is not an open child of this chat.')
      return this.resumeHubChild(childId)
    })
    // Settle one child from its row in the parent's list: the same settle, with that one id.
    this.host.handle(ProviderChannels.HUB_SETTLE_CHILD, async (parentId: string, childId: string) => {
      if (typeof parentId !== 'string' || typeof childId !== 'string' || !this.hubChildrenOn())
        return { ok: false, message: 'Child chats are off.' }
      const root = resolveRootThreadId(parentId)
      const child = getHubChild(resolveRootThreadId(childId))
      if (!child || child.parentId !== root || child.phase === 'settled')
        throw new Error('That is not a child of this chat.')
      const result = await this.hubSettler.run(root, this.parentCwd(root), 'user', new Set([child.childId]))
      return { ok: result.ok, message: result.text }
    })
    this.host.handle(ProviderChannels.HUB_DELIVER_HELD_WAKES, (threadId: string) => {
      if (typeof threadId !== 'string' || !this.hubChildrenOn()) return
      this.hubWakes.deliverHeld(threadId)
    })
    this.host.handle(ProviderChannels.LIMIT_RESUME_ENABLED, () => Boolean(this.limitResumer?.enabled()))
    this.host.handle(
      ProviderChannels.LIMIT_RESUME_GET,
      (threadId: string): LimitState => this.limitResumer?.view(threadId) ?? { kind: 'none' },
    )
    this.host.handle(
      ProviderChannels.LIMIT_RESUME_OUTLOOK,
      (threadId: string): LimitOutlook | null => this.limitResumer?.outlook(threadId) ?? null,
    )
    this.host.handle(ProviderChannels.COMPACTION_POLICY, (threadId: string) => this.compactionPolicy(threadId))
    this.host.handle(ProviderChannels.LIMIT_RESUME_CANCEL, (threadId: string) => {
      this.limitResumer?.disarm(threadId, 'cancel')
    })
    this.host.handle(
      ProviderChannels.LIMIT_RESUME_NOW,
      async (threadId: string) =>
        (await this.limitResumer?.resumeNow(threadId)) ?? { ok: false, message: 'Auto-resume is off.' },
    )
    this.host.handle(ProviderChannels.PROMOTE_QUEUED_TURN, (threadId: string, messageId: string) =>
      this.actOnQueuedTurn('promote', threadId, messageId),
    )
    this.host.handle(ProviderChannels.CANCEL_QUEUED_TURN, (threadId: string, messageId: string) =>
      this.actOnQueuedTurn('cancel', threadId, messageId),
    )

    // The secret card's answer channel. Its arguments hold the value: never log them.
    // Every shape is checked here, since a remote backend gets them off the wire.
    const badRequest = { ok: false, message: 'That request is not valid.' } as const
    const isId = (v: unknown): v is string => typeof v === 'string' && v.length > 0 && v.length <= 512
    this.host.handle(AgentSecretChannels.ANSWER, (threadId: unknown, cardId: unknown, answer: unknown) => {
      if (!isId(threadId) || !isId(cardId) || !isSecretCardId(cardId) || !isAgentSecretAnswer(answer)) return badRequest
      return this.answerAgentSecret(threadId, cardId, answer)
    })
    this.host.handle(AgentSecretChannels.EXTEND, (threadId: unknown, secretId: unknown) =>
      isId(threadId) && isId(secretId) ? this.extendAgentSecret(threadId, secretId) : badRequest,
    )
    this.host.handle(AgentSecretChannels.DELETE, (threadId: unknown, secretId: unknown) =>
      isId(threadId) && isId(secretId) ? this.deleteAgentSecret(threadId, secretId) : badRequest,
    )
    this.host.handle(AgentSecretChannels.LIST, (threadId: unknown) =>
      isId(threadId) ? this.listAgentSecrets(threadId) : badRequest,
    )

    // A user stop is deliberate: a relocation waiting for a turn that will
    // never arrive must not fire against the next session on this thread.
    this.host.handle(ProviderChannels.STOP_SESSION, async (threadId: string) => {
      this.executionRoot?.onSessionStopped(threadId)
      this.dropPeerLinks(threadId)
      this.closeAgentCards(threadId)
      const starting = this.startingSessions.get(threadId)
      if (starting && !this.sessionAdapters.has(threadId) && !this.switchingSessions.has(threadId)) {
        this.stopRequestedDuringStart.add(threadId)
        // The start stops its own session once it exists; wait for that.
        await starting.catch((err) =>
          log.info(`stop of ${threadId} during start: ${err instanceof Error ? err.message : String(err)}`),
        )
        return null
      }
      return await stopSession(threadId)
    })

    log.info('IPC handlers registered')
  }

  async stopAll(): Promise<void> {
    this.stoppingAll = true
    // A title is a nicety and the database is about to close: nothing waiting
    // starts, so no late write fails against a closed database.
    this.chatTitler.stop()
    for (const { span } of this.switchFirstEventSpans.values()) span.end({ outcome: 'shutdown' })
    this.switchFirstEventSpans.clear()
    for (const span of this.firstEventSpans.values()) span.end({ outcome: 'shutdown' })
    for (const span of this.firstContentSpans.values()) span.end({ outcome: 'shutdown' })
    this.firstEventSpans.clear()
    this.firstContentSpans.clear()
    this.firstTurnSent.clear()
    this.limitResumer?.dispose()
    this.hubSampler?.stop()
    this.hubWakes.stop()
    this.hubCardAlerts.stop()
    this.idleReaper.stop()
    this.hubStarter.dispose()
    this.hubOutbox?.dispose()
    this.hubChanges.dispose()
    this.hubRemoteChanges.dispose()
    this.bridgeChecks.dispose()
    setBridgeCheckService(null)
    for (const off of this.hubOutboxSubscriptions.splice(0)) off()
    this.secretStore?.stop()
    // Open approval cards stay in the store: a quit or a closed window is not an answer.
    for (const threadId of this.sessionAdapters.keys()) this.switchboardMcp?.close(threadId)
    for (const [threadId, adapter] of this.sessionAdapters) {
      await adapter.stopSession(threadId).catch((err) => {
        log.warn(`stopSession failed for ${threadId}: ${err instanceof Error ? err.message : String(err)}`)
      })
    }
    this.sessionAdapters.clear()
    this.sessionCwd.clear()
    this.sessionEpochs.clear()
    if (this.rendererUnsub) {
      this.rendererUnsub()
      this.rendererUnsub = null
    }
    this.bus.clear()
  }
}

/** See `ProviderRegistry.settleBeforeArchive`. */
export function settleBeforeArchive(conversationId: string): Promise<string | null> {
  return activeRegistry ? activeRegistry.settleBeforeArchive(conversationId) : Promise.resolve(null)
}

/**
 * The user asked for a chat's title again. Answers why it could not start, or
 * null when it did; the title itself lands later as `app:conversation-titled`.
 */
export function regenerateConversationTitle(conversationId: string): Promise<string | null> {
  if (!activeRegistry) return Promise.resolve('No backend is running.')
  return activeRegistry.regenerateTitle(conversationId)
}

/** Last-constructed registry, for callers without a reference (ipc/app.ts's
 *  worktree-swap handler re-baselines drift detection through this). */
let activeRegistry: ProviderRegistry | null = null

export function notifyWorktreeSwap(threadId: string, cwd: string | null): void {
  if (cwd) activeRegistry?.updateSessionCwd(threadId, cwd)
}

/** The divider of an answered device card; null when it did not end in a yes or a no. */
function deviceConsentRow(device: string, outcome: ApprovalResultOutcome, response: HostWriteResponse): string | null {
  if (outcome === 'done') return deviceRow.allowed(device, response.deviceScope === 'always' ? 'always' : 'once')
  return outcome === 'declined' || outcome === 'dismissed' ? deviceRow.denied(device) : null
}

/**
 * An archived conversation loses its session links, cards and secrets. Runs
 * on every archive (the sidebar, a phone, an agent) through
 * `onConversationArchived`.
 */
export function notifyConversationArchived(conversationId: string): void {
  activeRegistry?.dropPeerLinks(conversationId)
  activeRegistry?.releaseHeldPeerMessages(conversationId)
  activeRegistry?.closeAgentCards(conversationId, { archived: true })
  activeRegistry?.limitResumer?.disarm(conversationId, 'archive')
}
onConversationArchived(notifyConversationArchived)

/**
 * Fan an event that no adapter produced out to every client.
 *
 * The bus is the only path that reaches the registry's MultiHost, so this is
 * what gets a broadcast to the renderer AND every paired phone at once. Skips
 * the registry's own `publish()` on purpose: that layer adds session-id
 * persistence and post-turn diffing, neither of which applies here.
 */
export function publishRuntimeEvent(event: RuntimeEvent): void {
  if (!activeRegistry) {
    log.warn(`no active registry - dropping ${event.type} for ${event.threadId}`)
    return
  }
  activeRegistry.bus.publish(event)
}
