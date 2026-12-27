/**
 * Provider runtime events - the wire format for main → renderer provider updates.
 *
 * Lives in `shared/` so both the preload (main-scope) and renderer can type
 * `window.api.provider.onEvent` against the same discriminated union. Keeping
 * these types out of `src/main/provider/types.ts` (main-only) prevents the
 * "as any" casts that used to flood ChatPanel.
 *
 * Adapter-specific types (ProviderAdapter interface, SessionStartOpts, etc.)
 * stay in `src/main/provider/types.ts`; only the wire events are shared.
 */

import type { DeviceAccessCard } from './device-panel'
import type { HostWriteCard } from './agent-host-writes'
import type { CodexPermissionView } from './codex-permission-request'
import type { HubBatchView, HubSettleView } from './hub'
import type { SecretRequestCard } from './agent-secret-request'
import type { OverageScope } from './claude-rate-limit'
import type { PeerMessageInitiator } from './peer-messaging'
import type { PeerLinkRefusal } from './peer-links'
import { stripHandoffPreamble } from './handoff'
import { splitSyntheticUserText } from './synthetic-message'
import type { AgentProvider } from './types'
import type { TurnUsage } from './spend'
import { GENERIC_ACP_AGENTS, type GenericAcpAgent } from './acp-agents'
import type { QueuedTurnExit } from './turn-delivery'
import type { LimitState, TurnLimit } from './limit-resume'
import type { FollowSuggestionMode } from './follow-suggestions'
import type { SubagentTask } from './subagent-tree'

export type ProviderSessionStatus = 'connecting' | 'idle' | 'running' | 'error' | 'stopped'

export type ApprovalDecision = 'approve' | 'deny'

export type RuntimeMode = 'plan' | 'sandbox' | 'accept-edits' | 'auto' | 'full-access'

/** The one list of runtime modes; every validator goes through isRuntimeMode. */
export const RUNTIME_MODES: readonly RuntimeMode[] = ['plan', 'sandbox', 'accept-edits', 'auto', 'full-access']

/**
 * The name the user reads for each mode. One term for one thing: the mode
 * chip, the settings pickers and the backend's refusals all say the same
 * word, so a refusal names a control the owner can find.
 */
export const RUNTIME_MODE_LABELS: Readonly<Record<RuntimeMode, string>> = {
  plan: 'Plan',
  sandbox: 'Supervised',
  'accept-edits': 'Auto-accept edits',
  auto: 'Auto',
  'full-access': 'Full access',
}

/**
 * Error text of a session start the user stopped before it finished. Errors
 * cross the transport as strings, so clients match on this to treat it as a
 * stop rather than a failure.
 */
export const SESSION_START_STOPPED = 'Stopped before the session started'

/** What `provider:interrupt` answers. Backends before 2026-10 answer nothing. */
export interface InterruptResult {
  /** Whether the backend had a turn to stop. */
  live: boolean
}

/**
 * True only when the backend says it had no turn to stop, so a client still
 * showing one as running is stale. An older backend's empty answer is false:
 * the client keeps waiting for the closing event, as it always did.
 */
export function interruptFoundNoTurn(result: unknown): boolean {
  return typeof result === 'object' && result !== null && (result as Partial<InterruptResult>).live === false
}

export function isRuntimeMode(value: unknown): value is RuntimeMode {
  return typeof value === 'string' && (RUNTIME_MODES as readonly string[]).includes(value)
}

export type ProviderKind = 'claude' | 'codex' | 'opencode' | GenericAcpAgent

export interface UserTurnHandoffV1 {
  expectedFrom: AgentProvider | 'cursor'
  markerId: string
  markerText: string
}

export interface UserTurnSubmissionV1 {
  version: 1
  threadId: string
  origin: string
  providerText: string
  displayBody?: string
  pillsMeta?: UserMessagePillsMeta
  images?: Array<{ url: string; mimeType?: string; name?: string }>
  runtimeMode?: RuntimeMode
  handoff?: UserTurnHandoffV1
  autoTitleText?: string
  /**
   * Mid-turn only: `queue` holds the message until the running turn ends;
   * absent or `steer` delivers it into the running turn where the provider
   * can. Needs the `turn_queue_v1` capability; an older backend ignores it.
   */
  delivery?: 'steer' | 'queue'
}

export interface UserTurnResolutionV1 {
  version: 1
  threadId: string
  origin: string
  action: 'abandon'
}

export type UserTurnResolutionResult =
  | { status: 'abandoned'; changed: boolean }
  | { status: 'completed'; changed: false }
  | { status: 'pending'; changed: false; reason: string }
  | { status: 'not_found'; changed: false; reason: string }

export type UserTurnSubmissionResult =
  | {
      status: 'accepted'
      accepted: true
      duplicate: boolean
      state: 'completed'
      acceptedAt: number
      conversationTitle?: string
    }
  | {
      status: 'pending' | 'ambiguous'
      accepted: false
      duplicate: boolean
      state: 'pending' | 'ambiguous'
      reason: string
    }
  | {
      status: 'rejected'
      accepted: false
      duplicate: boolean
      state: 'rejected'
      retryable: boolean
      reason: string
      blockingOrigin?: string
      /** A machine-readable reason, when the backend has one. */
      code?: string
    }
  | {
      status: 'conflict'
      accepted: false
      duplicate: true
      state: 'conflict'
      reason: string
    }

// ─── Event union ───────────────────────────────────────────────

/**
 * The session's agent wrote into a git worktree other than the session's
 * folder. Surfaced as a follow affordance: accepting swaps the conversation's
 * worktree pointer, which the branch chip, IDE pane, terminals, and diff
 * review all derive from. Detection feeds on the session's OWN tool stream,
 * so parallel agents in sibling worktrees never cross-contaminate.
 */
export interface RuntimeWorktreeDriftEvent {
  type: 'worktree.drift'
  threadId: string
  worktreePath: string
  branch: string
  /** The conversation's Follow-chip setting; absent from older backends (auto). */
  followSuggestions?: FollowSuggestionMode
  /** The user closed the "off" notice in this chat; absent from older backends. */
  followNoticeDismissed?: boolean
  /** Distinct worktrees the conversation has worked in, this one included. */
  workedWorktrees?: number
}

/**
 * The conversation's execution root COMMITTED to a new directory.
 *
 * Distinct from `worktree.drift`, which is only a suggestion. This event is
 * published after the provider is already running at `to.path` and the
 * database row has been updated, so every client can converge without asking.
 *
 * `revision` is what makes convergence safe with more than one client
 * attached: a client that receives an older revision than it already holds is
 * looking at a superseded move and must ignore it, rather than repainting the
 * branch chip backwards.
 */
export interface RuntimeExecutionRootChangedEvent {
  type: 'session.execution-root-changed'
  threadId: string
  machineId: string
  from: { path: string; branch: string | null }
  to: { path: string; branch: string | null; isWorktree: boolean }
  revision: number
  reason: import('./execution-root-relocation').RelocationReason
  continuity: import('./execution-root-relocation').RelocationContinuity
}

/**
 * A turn was refused because the model billed to extra usage and that pool is
 * unavailable. Separate from `error` so the renderer can remember the
 * (instance, model) pair and warn before the next send.
 */
export interface RuntimeSpendBlockedEvent {
  type: 'spend.blocked'
  threadId: string
  /** Provider instance in use, so a sibling profile is not tarred with this. */
  instanceId: string | null
  /** Resolved model id, e.g. `claude-fable-5`. */
  model: string | null
  /** Raw provider reason, e.g. `org_level_disabled_until`. */
  reason: string | null
  /** Classified scope, so the composer warning cannot contradict this error. */
  scope: OverageScope
  /** Epoch ms when the credit pool resets. null when unknown. */
  resetsAtMs: number | null
}

/**
 * A client marked a thread read. Read state lives on the backend, so this is
 * how the OTHER clients learn to drop their badge - each one counting unread on
 * its own is what let the phone and the Mac disagree.
 */
export interface RuntimeThreadReadEvent {
  type: 'thread.read'
  threadId: string
  at: number
}

/**
 * A message was handed from one session to another on this backend.
 *
 * Emitted twice per delivery, once per thread, so both transcripts record it
 * without either client having to see the other's events. The sending side
 * renders a compact marker; the receiving side renders the injected turn.
 *
 * `text` is the user's own words. The receiver rebuilds the wire body with
 * `wrapPeerMessage` from shared/peer-messaging rather than the event carrying
 * the wrapper a second time.
 */
export interface RuntimePeerMessageEvent {
  type: 'peer.message'
  threadId: string
  direction: 'sent' | 'received'
  /**
   * Who decided to send. The sending transcript says so, because "the agent
   * messaged another chat on its own" is a different event to the user typing
   * `/send-to` and reads as a bug if the two look alike.
   */
  initiator: PeerMessageInitiator
  /** Content-addressed id, identical on both sides of one delivery. */
  messageId: string
  /** The thread at the other end of the delivery. */
  peerThreadId: string
  /** That thread's title, so a client can label it without its own lookup. */
  peerLabel: string
  text: string
  at: number
}

/**
 * A session link refused an agent's message (budget or time used up), or the
 * user then sent that message by hand (`sent`). On the SENDER's thread; the
 * backend stores the same row under `messageId` as a
 * `PEER_UNDELIVERED_MARKER_PREFIX` system message, so a reload shows it too.
 */
export interface RuntimePeerUndeliveredEvent {
  type: 'peer.undelivered'
  threadId: string
  messageId: string
  /** Root id of the session the message was for. */
  peerThreadId: string
  peerLabel: string
  /** The sending session's title, for a notification that names both sides. */
  fromLabel: string
  reason: PeerLinkRefusal
  text: string
  sent: boolean
  /** Held for delivery later rather than refused (`PeerUndelivered.held`). Absent means false. */
  held?: boolean
  /** The first refusal since the link ran out: worth a notification. Later ones are not. */
  notify: boolean
  at: number
}

/**
 * A chat's auto-resume after a usage limit changed (`shared/limit-resume.ts`):
 * armed, fired, given up or disarmed. `state` is what its Limited row shows.
 * `row` is the stored `[[sb:limit-resume]]` system row of a resume just sent,
 * so a live client shows what a reload shows.
 */
export interface RuntimeLimitResumeChangedEvent {
  type: 'limit-resume.changed'
  threadId: string
  state: LimitState
  row?: { messageId: string; content: string; at: number }
  /** Set only on the change that gave up after the third quick failure; the backend pushes for it. */
  gaveUp?: boolean
}

/**
 * A parent's children changed (`hub_children`): one started, ended a turn,
 * opened or closed a card, or reported. `threadId` is the parent's root id.
 * Clients read the parent's view again with `provider:hub-list-children`.
 */
export interface RuntimeHubChildrenChangedEvent {
  type: 'hub.children-changed'
  threadId: string
}

/**
 * An agent's approval card closed and Switchboard recorded what happened
 * (`shared/agent-approval-cards.ts`). `content` is the stored system row, so
 * a live client shows exactly what a reload shows.
 */
export interface RuntimeApprovalResultEvent {
  type: 'approval.result'
  threadId: string
  messageId: string
  requestId: string
  content: string
  at: number
}

/**
 * A fork's merge-back card in the parent chat changed: sent, edited, delivered
 * with the parent's next message, or discarded (`content: null`).
 * `content` is the stored system row (`shared/merge-back.ts`), under the same
 * `messageId`, so a live client shows exactly what a reload shows.
 */
export interface RuntimeMergeBackRowEvent {
  type: 'merge-back.row'
  threadId: string
  messageId: string
  content: string | null
  at: number
}

/** One entry of an agent's own progress checklist. */
export type TodoStatus = 'pending' | 'in_progress' | 'completed'
export interface TodoItem {
  text: string
  status: TodoStatus
}

/**
 * The agent's progress checklist changed (Codex `update_plan`, and Claude's
 * TodoWrite if it is wired later).
 *
 * Distinct from `plan.proposed`, which asks the user to approve a plan before
 * work starts. A todo list needs no decision, and it is replaced in place
 * rather than appended, because it updates many times per turn.
 */
export interface RuntimeTodoUpdatedEvent {
  type: 'todo.updated'
  threadId: string
  /** Stable per list, so an update replaces its predecessor. */
  todoId: string
  items: TodoItem[]
}

/**
 * The chat's picked model is not in the provider's live catalog any more, so
 * the adapter dropped it and this turn runs on the provider default. Sent so
 * every client can say so, instead of the fallback happening silently.
 */
export interface RuntimeModelUnavailableEvent {
  type: 'model.unavailable'
  threadId: string
  /** The pick that was dropped, e.g. `claude-opus-4-7`. */
  model: string
}

/**
 * A background task (a backgrounded Bash command or subagent) settled. Claude
 * writes the same notice into the transcript as a `<task-notification>` user
 * line, which is what a reload shows; this is the live copy of it, so clients
 * render it through `taskNotificationText` and the same synthetic-row split.
 * The registry stores each one (`storedTaskNoticeId`), because the CLI
 * drops some queued notices without writing a line. A reload pairs the stored
 * copy with the transcript line when there is one, so it shows once.
 */
export interface RuntimeTaskNotificationEvent {
  type: 'task.notification'
  threadId: string
  /** Stable across replays, so a redelivered event lands on its own row. */
  messageId: string
  taskId: string
  status: string
  summary: string
  outputFile?: string
  /** The tool call that started the task (a background command, or a
   *  background subagent's own Agent call), which places the notice. */
  toolUseId?: string
  at: number
}

/**
 * A Claude session's subagents and background tasks after a change, the whole
 * list (REPLACE). Read by the registry for the subagent tree; gated for phones
 * (`subagent_tree_events_v1`), which read the tree on demand instead.
 */
export interface RuntimeSubagentTasksEvent {
  type: 'subagent.tasks'
  threadId: string
  tasks: SubagentTask[]
}

export type RuntimeEvent = (
  | RuntimeContentEvent
  | RuntimeUserMessageEvent
  | RuntimeToolStartedEvent
  | RuntimeToolCompletedEvent
  | RuntimeToolDeniedEvent
  | RuntimeRequestOpenedEvent
  | RuntimeRequestClosedEvent
  | RuntimeRequestExpiredEvent
  | RuntimeTurnCompletedEvent
  | RuntimePromptSuggestionEvent
  | RuntimeTurnRetryingEvent
  | RuntimeTurnQueuedEvent
  | RuntimeTurnDequeuedEvent
  | RuntimeTurnQueueHeldEvent
  | RuntimeLimitResumeChangedEvent
  | RuntimeHubChildrenChangedEvent
  | RuntimeErrorEvent
  | RuntimeStatusEvent
  | RuntimeSessionEvent
  | RuntimeSessionProviderEvent
  | RuntimeContextWindowEvent
  | RuntimeModelVariantsEvent
  | RuntimePlanProposedEvent
  | RuntimeQuestionAskedEvent
  | RuntimeQuestionAnsweredEvent
  | RuntimeFileEditedEvent
  | RuntimeWorktreeDriftEvent
  | RuntimeExecutionRootChangedEvent
  | RuntimeSpendBlockedEvent
  | RuntimeModelUnavailableEvent
  | RuntimeThreadReadEvent
  | RuntimePeerMessageEvent
  | RuntimePeerUndeliveredEvent
  | RuntimeApprovalResultEvent
  | RuntimeMergeBackRowEvent
  | RuntimeTodoUpdatedEvent
  | RuntimeTaskNotificationEvent
  | RuntimeSubagentTasksEvent
) & {
  /** Which machine emitted this event ('local' or a remote's id). Stamped by
   *  preload's provider.onEvent, not the adapter - used to reject cross-machine
   *  bleed when two machines emit the same threadId. */
  machineId?: string
}

/**
 * The message id a `user.message` echo will carry.
 *
 * A client appends its own turn optimistically and the backend then broadcasts
 * it to everyone. Using this id for BOTH means the echo collapses onto the
 * optimistic message by id, in whatever store the client keeps. The alternative
 * - a set of "origins I sent" consulted on arrival - has to survive a remount,
 * a hot reload and a second panel claiming the event, and did not.
 */
/**
 * Switchboard's own notices in the live stream carry a `sys_` message id (the
 * compacting notice, the resume-recovery ones). They are Switchboard's text,
 * not the agent's output, so nothing may read them as the agent working.
 */
export function isSwitchboardNotice(messageId: string): boolean {
  return messageId.startsWith('sys_')
}

export function echoMessageId(origin: string): string {
  return `remote_${origin}`
}

/** The image types every provider accepts; also the composer's file filter. */
export const USER_MESSAGE_IMAGE_TYPES: readonly string[] = ['image/png', 'image/jpeg', 'image/webp', 'image/gif']
const USER_MESSAGE_IMAGE_DATA_LIMIT = 3 * 1024 * 1024

/** `data:image/png;base64,AAAA` -> its MIME type and raw base64, or null. */
export function parseImageDataUrl(url: string): { mimeType: string; data: string } | null {
  const match = /^data:([^;,]+);base64,(.*)$/s.exec(url)
  return match ? { mimeType: match[1], data: match[2] } : null
}

/** Validate attachments before they cross the provider, persistence, or replay boundaries. */
export function validateUserMessageImages<T extends { url: string; mimeType?: string; name?: string }>(
  images?: T[],
): T[] | undefined {
  if (!images?.length) return undefined
  let encodedBytes = 0
  for (const image of images) {
    const parsed = parseImageDataUrl(image.url)
    if (!parsed || !USER_MESSAGE_IMAGE_TYPES.includes(parsed.mimeType) || !/^[A-Za-z0-9+/=]+$/.test(parsed.data)) {
      throw new Error('Images must be PNG, JPEG, WebP, or GIF data URLs')
    }
    if (image.mimeType && image.mimeType !== parsed.mimeType) {
      throw new Error('Image MIME type does not match its data URL')
    }
    encodedBytes += image.url.length
    if (encodedBytes > USER_MESSAGE_IMAGE_DATA_LIMIT) {
      throw new Error('Images exceed the 3 MiB synchronization limit')
    }
  }
  return images
}

const USER_TURN_HANDOFF_PROVIDERS = new Set<string>([
  'claude-code',
  'codex',
  'opencode',
  ...GENERIC_ACP_AGENTS,
  'cursor',
])
const USER_TURN_PILL_KINDS = new Set<UserMessagePillKind>(['file', 'terminal', 'chat-message', 'review'])

/** Validate the complete commit-bearing turn before any submission mutation. */
export function validateUserTurnSubmission(input: unknown): UserTurnSubmissionV1 {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new Error('User turn submission must be an object')
  }
  const value = input as Partial<UserTurnSubmissionV1>
  if (value.version !== 1) throw new Error('Unsupported user turn submission version')
  if (typeof value.threadId !== 'string' || !value.threadId.trim()) {
    throw new Error('User turn thread identity is required')
  }
  if (typeof value.origin !== 'string' || !value.origin.trim()) {
    throw new Error('User turn origin is required')
  }
  if (typeof value.providerText !== 'string') {
    throw new Error('User turn provider text is required')
  }
  if (value.displayBody !== undefined && typeof value.displayBody !== 'string') {
    throw new Error('User turn display body must be text')
  }
  if (value.runtimeMode !== undefined && !isRuntimeMode(value.runtimeMode)) {
    throw new Error('User turn runtime mode is invalid')
  }
  if (value.autoTitleText !== undefined && typeof value.autoTitleText !== 'string') {
    throw new Error('User turn title text must be text')
  }
  if (value.delivery !== undefined && value.delivery !== 'steer' && value.delivery !== 'queue') {
    throw new Error('User turn delivery is invalid')
  }
  if (value.pillsMeta !== undefined) {
    if (!value.pillsMeta || typeof value.pillsMeta !== 'object' || Array.isArray(value.pillsMeta)) {
      throw new Error('User turn pill metadata is invalid')
    }
    for (const [id, pill] of Object.entries(value.pillsMeta)) {
      if (
        !id ||
        !pill ||
        typeof pill !== 'object' ||
        typeof pill.label !== 'string' ||
        !USER_TURN_PILL_KINDS.has(pill.kind) ||
        (pill.sourceConversationId !== undefined && typeof pill.sourceConversationId !== 'string') ||
        (pill.sourceMessageId !== undefined && typeof pill.sourceMessageId !== 'string')
      ) {
        throw new Error('User turn pill metadata is invalid')
      }
    }
  }
  if (value.handoff !== undefined) {
    const handoff = value.handoff
    if (
      !handoff ||
      typeof handoff !== 'object' ||
      !USER_TURN_HANDOFF_PROVIDERS.has(handoff.expectedFrom) ||
      typeof handoff.markerId !== 'string' ||
      !handoff.markerId ||
      typeof handoff.markerText !== 'string' ||
      !handoff.markerText
    ) {
      throw new Error('User turn handoff metadata is invalid')
    }
  }
  validateUserMessageImages(value.images)
  return value as UserTurnSubmissionV1
}

/** Stable exact serialization used as the input to the backend SHA-256 hash. */
export function canonicalUserTurnSubmission(input: unknown): string {
  const value = validateUserTurnSubmission(input)
  const pillsMeta = value.pillsMeta
    ? Object.fromEntries(Object.entries(value.pillsMeta).sort(([left], [right]) => left.localeCompare(right)))
    : null
  return JSON.stringify({
    version: value.version,
    threadId: value.threadId,
    origin: value.origin,
    providerText: value.providerText,
    displayBody: value.displayBody ?? null,
    pillsMeta,
    images:
      value.images?.map((image) => ({
        url: image.url,
        mimeType: image.mimeType ?? null,
        name: image.name ?? null,
      })) ?? null,
    runtimeMode: value.runtimeMode ?? null,
    handoff: value.handoff
      ? {
          expectedFrom: value.handoff.expectedFrom,
          markerId: value.handoff.markerId,
          markerText: value.handoff.markerText,
        }
      : null,
    autoTitleText: value.autoTitleText ?? null,
    // Only when set, so every fingerprint minted before this field stays identical.
    ...(value.delivery ? { delivery: value.delivery } : {}),
  })
}

/**
 * Resolve the body a human should see for a submitted user turn.
 *
 * Some clients send a provider-only wrapper while persisting a separate
 * display body. Provider bootstraps can also surface as user-role transcript
 * entries; a message made only of generated context blocks is filtered.
 * Anything with a row-worthy block (a task notification, an interrupt) or real
 * text comes back whole, and the surface splits it with `splitSyntheticUserText`.
 */
export function visibleUserMessageText(text: string, displayBody?: string): string | null {
  if (displayBody !== undefined) return displayBody
  const handoffBody = stripHandoffPreamble(text)
  if (handoffBody !== text) return handoffBody
  const split = splitSyntheticUserText(text)
  return split && split.parts.length === 0 && !split.userText ? null : text
}

export interface RuntimeContentEvent {
  type: 'content'
  threadId: string
  messageId: string
  /** An increment when `append` is set, otherwise the whole message body. */
  text: string
  /**
   * True when `text` extends the message rather than replacing it.
   *
   * Adapters set this wherever their provider hands them a delta, which is the
   * common case. Emitting the accumulated body every token cost O(n^2) bytes,
   * invisible over local IPC and ruinous over a phone's radio.
   *
   * Absent means a full snapshot, which is what non-streaming providers and
   * one-shot notices produce. Fold with `applyContentText` in shared/
   * content-stream rather than deciding per call site.
   */
  append?: boolean
  streamKind: 'assistant' | 'reasoning' | 'plan'
  /** A subagent's own text: the Agent/Task call it ran inside. */
  parentToolCallId?: string
}

/**
 * A user turn was submitted. The adapter never emits this - the registry does,
 * on send-turn, because the typed text otherwise exists only in the client that
 * typed it. Without it a phone's message never reaches the desktop, even though
 * the agent's reply does.
 *
 * `origin` is a client-generated id echoed back so the sender can skip its own
 * message, which it already appended optimistically.
 */
export interface RuntimeUserMessageEvent {
  type: 'user.message'
  threadId: string
  text: string
  displayBody?: string
  pillsMeta?: UserMessagePillsMeta
  images?: Array<{ url: string; mimeType?: string; name?: string }>
  origin?: string
  at: number
  conversationTitle?: string
  handoffMarker?: { id: string; text: string }
}

export type UserMessagePillKind = 'file' | 'terminal' | 'chat-message' | 'review'
/**
 * Where a chat-message pill was quoted from: the chat and the message. Optional,
 * so a pill stored before these fields existed still parses (it opens by quote).
 */
export interface PillMessageSource {
  sourceConversationId?: string
  sourceMessageId?: string
}
export type UserMessagePillMeta = { label: string; kind: UserMessagePillKind } & PillMessageSource
export type UserMessagePillsMeta = Record<string, UserMessagePillMeta>

export interface RuntimeToolStartedEvent {
  type: 'tool.started'
  threadId: string
  toolId: string
  toolName: string
  input: unknown
  /** Set when a subagent made this call: the Agent/Task call it ran inside. */
  parentToolCallId?: string
}

export interface RuntimeToolCompletedEvent {
  type: 'tool.completed'
  threadId: string
  toolId: string
  /** Set by the registry on a long output, so a host can tell which rows need it whole. */
  toolName?: string
  output?: string
  /** `output` is only its start (`shared/live-event-previews`); `app:load-tool-call` serves the rest. */
  preview?: true
  /** The provider reported the result as an error. */
  isError?: boolean
  /** Set when a subagent made this call: the Agent/Task call it ran inside. */
  parentToolCallId?: string
  /**
   * Files the tool wrote, for adapters whose `tool.started` input does not
   * name them yet (OpenCode). Absolute, or relative to the session folder.
   */
  writtenPaths?: string[]
}

/**
 * Emitted when `canUseTool` hard-denies a tool call (e.g. Plan mode blocking
 * Write). Causes the UI to render a denial pill in the chat stream so the
 * user sees the policy-level block, not just the agent's text reaction.
 */
export interface RuntimeToolDeniedEvent {
  type: 'tool.denied'
  threadId: string
  toolName: string
  reason: string
  mode: RuntimeMode
}

export interface RuntimeRequestOpenedEvent {
  type: 'request.opened'
  threadId: string
  requestId: string
  requestType: 'command' | 'file' | 'tool'
  toolName: string
  detail: string
  /** Why the provider asked (Claude's decision reason and matched ask rule), in plain text. */
  reason?: string
  /** A pull request write an agent asked for through the Switchboard MCP server. `detail` still describes it for clients that do not render the card. */
  hostWrite?: HostWriteCard
  /** A Codex permissions request: every permission and path an approval grants. `detail` lists the same in plain text. */
  permissions?: CodexPermissionView
  /** A batch of child chats an agent asked to start (`start_children`). `detail` lists the same in plain text. */
  hubBatch?: HubBatchView
  /** An agent asked to settle its child chats (`settle_children`), or an archive of the parent did. `detail` lists the same. */
  hubSettle?: HubSettleView
  /** An agent asks the user for a secret (`request_secret`). `detail` says to answer on the computer, without the title. */
  secretRequest?: SecretRequestCard
  /** An agent asks to use a phone, emulator or simulator (`device_open`). `detail` says the same in plain text. */
  deviceAccess?: DeviceAccessCard
}

export interface RuntimeRequestClosedEvent {
  type: 'request.closed'
  threadId: string
  requestId: string
  decision: ApprovalDecision
}

/**
 * An approval or question the provider can no longer take an answer for: its
 * session ended, errored or restarted first. Clients replace the card with a
 * notice naming the reason, and the backend refuses a late answer
 * (`REQUEST_EXPIRED`) instead of dropping it silently.
 */
export interface RuntimeRequestExpiredEvent {
  type: 'request.expired'
  threadId: string
  requestId: string
  reason: string
}

/** Error text of an answer to an approval or question the backend no longer holds. */
export const REQUEST_EXPIRED = 'This request has expired: the agent is no longer waiting for an answer'

/** The notice that replaces an expired card, the same words on every client. */
export function expiredRequestNotice(kind: 'approval' | 'question', reason: string): string {
  return kind === 'approval'
    ? `Approval expired, nothing was approved. ${reason}`
    : `Question expired, no answer was sent. ${reason}`
}

export interface RuntimeTurnCompletedEvent {
  type: 'turn.completed'
  threadId: string
  turnId?: string
  costUsd?: number
  /** Context size at the turn end, cached tokens included. */
  usedTokens?: number
  maxTokens?: number
  numTurns?: number
  /**
   * Wall-clock duration of the turn in milliseconds, measured from when the
   * adapter accepted the user message to when the agent finished responding.
   * Optional - adapters that can't measure (e.g. legacy paths) omit it.
   * Rendered by MessageBubble as "Worked for X.Xs".
   */
  durationMs?: number
  /** Set when the turn ended on a usage limit or a full context window (`shared/limit-resume.ts`). */
  limit?: TurnLimit
  /** What this turn used, when the agent reports it; stored for Usage > Spend & tokens. */
  turnUsage?: TurnUsage
  /**
   * This turn's input tokens, cached input included, and output tokens, for the
   * line next to the cost. Absent when the agent did not report them, and from
   * backends older than these fields (`turnTokenCounts` in shared/spend).
   */
  inputTokens?: number
  outputTokens?: number
}

/**
 * The agent's guess at the user's next message, sent after a turn ends (Claude
 * `promptSuggestions`, Codex `thread/prediction/updated`). Shown in the empty
 * composer, never stored. Clients drop it when a new turn starts. Phones show
 * it only on a backend that advertises `prompt_suggestion_v1`.
 */
export interface RuntimePromptSuggestionEvent {
  type: 'prompt.suggestion'
  threadId: string
  text: string
}

/**
 * The adapter is holding a `delivery: 'queue'` message until the running turn
 * ends. Adapters emit `threadId` + `messageId` only; the registry fills in
 * `text` and `queuedAt` before publishing, from the submission it dispatched.
 */
export interface RuntimeTurnQueuedEvent {
  type: 'turn.queued'
  threadId: string
  /** The chat row this message already has on every client. */
  messageId: string
  text?: string
  queuedAt?: number
  /** Filled by the registry: the queue this joins is held. */
  held?: boolean
  /** True when a mid-turn steer moved to the queue and needs its own turn count. */
  newTurn?: boolean
}

/** A queued message left the queue; see `QueuedTurnExit` for the reasons. */
export interface RuntimeTurnDequeuedEvent {
  type: 'turn.dequeued'
  threadId: string
  messageId: string
  reason: QueuedTurnExit
  /** With `reason: 'failed'`: why it could not start. */
  error?: string
}

/**
 * The adapter stopped starting queued messages (`held: true`, after a failed
 * or usage-limited turn, or a queued message that could not start) or
 * started again (`held: false`, the user resumed). Sent only while messages
 * are queued.
 */
export interface RuntimeTurnQueueHeldEvent {
  type: 'turn.queue-held'
  threadId: string
  held: boolean
  reason?: string
}

export interface RuntimeTurnRetryingEvent {
  type: 'turn.retrying'
  threadId: string
  turnId: string
  message: string
}

export interface RuntimeErrorEvent {
  type: 'error'
  threadId: string
  message: string
  turnId?: string
  /**
   * The account's login is gone or expired, so the turn's message was not
   * answered. The adapter keeps it; `provider:resume-queued-turns` sends it
   * once the account is signed in.
   */
  signedOut?: true
  /**
   * The usage limit the turn just ended on (sent after that `turn.completed`).
   * The backend drops it while the chat's composer band shows the limit.
   */
  usageLimit?: true
  /**
   * The turn ended on a usage limit whose reset the backend parsed from the
   * agent's text (`message`). The backend stores the row as a
   * `[[sb:usage-limit]]` marker and clients show `usageLimitRowText` with
   * `message` in the details (`shared/usage-limit-row.ts`).
   */
  usageLimitRow?: { agent: string; resetAt: number }
}

export interface RuntimeStatusEvent {
  type: 'status'
  threadId: string
  status: ProviderSessionStatus
  /**
   * With `running`: a turn started that no send accounted for, such as a
   * steer that missed the turn it was sent into and runs as its own. The
   * backend counts it as running until its `turn.completed`.
   */
  newTurn?: boolean
  /** With `running`: the turn is compacting its context (true) or has finished compacting (false). A steer while compacting could be lost. */
  compacting?: boolean
}

/**
 * Which provider and credential profile a thread is now running on.
 *
 * Published by the registry whenever a session starts, so EVERY connected
 * client agrees. Without it a rotation done on one client leaves the others
 * labelling the thread with the profile it used to run on.
 */
export interface RuntimeSessionProviderEvent {
  type: 'session.provider'
  threadId: string
  provider: ProviderKind
  instanceId: string | null
  /** Display name, so a client can label the chip without its own lookup. */
  instanceName: string | null
  /**
   * Set when the thread's runtime mode changed (a client's picker, or a turn
   * that carried a mode), so every client's picker follows. Rides on this
   * event rather than a new type because a phone build older than the field
   * ignores it, where it would render an unknown event type as a raw notice.
   */
  runtimeMode?: RuntimeMode
  /** Whether the live session supports steering a running turn (e.g. agy 1.5+ yes, older agy no). */
  canSteer?: boolean
}

export interface ProviderInstanceSwitchRequest {
  targetInstanceId: string
  expectedCurrentInstanceId: string | null
  /** Desktop-router enrichment for a session hosted on another machine. This
   * is a sanitized config-directory basename, never a token or secret. */
  targetRemoteConfigDir?: string
  /** Presentation-only fallback when the remote has no copy of the desktop's
   * provider_instances row. */
  targetInstanceName?: string
  /** Recovery is opt-in: the first attempt always refuses divergent native
   * transcripts, then the client may retry with an explicit fresh start. */
  onContextConflict?: 'fail' | 'start-fresh'
}

export type ProviderInstanceSwitchResult =
  | {
      ok: true
      threadId: string
      provider: ProviderKind
      previousInstanceId: string | null
      instanceId: string
      instanceName: string
      continuity: 'preserved' | 'not-needed' | 'degraded'
    }
  | {
      ok: false
      code:
        | 'busy'
        | 'stale-selection'
        | 'invalid-instance'
        | 'context-unavailable'
        | 'context-conflict'
        | 'context-preparation-failed'
        | 'unsupported-provider'
        | 'target-start-failed'
        | 'rollback-failed'
      message: string
      currentInstanceId: string | null
      rolledBack?: boolean
    }

export interface RuntimeSessionEvent {
  type: 'session'
  threadId: string
  sessionId: string
}

export interface RuntimeContextWindowEvent {
  type: 'context_window'
  threadId: string
  usedTokens: number
  maxTokens: number | null
  /**
   * The agent finished the messages it has sent so far, though its turn may
   * stay open: Antigravity keeps a turn open while a background task runs.
   */
  replyEnded?: boolean
  /**
   * Model the session RESOLVED to, e.g. `claude-fable-5`. Lets the UI name the
   * real model when the user pinned nothing.
   */
  model?: string
  /** Cumulative session cost in USD, when the agent reports it. ACP's
   * `usage_update` carries this; legacy adapters omit it. */
  costUsd?: number
}

/**
 * Emitted when the agent reports an updated set of model variants for the
 * currently selected model (ACP's `_meta.opencode.availableVariants`).
 * Variants like 'low' / 'medium' / 'high' / 'max' map to thinking-budget
 * tiers - not all models support them, hence the dynamic shape.
 */
export interface RuntimeModelVariantsEvent {
  type: 'model.variants'
  threadId: string
  modelId: string
  /** Empty array when the model has no variants. */
  availableVariants: string[]
  /** The variant currently in effect (empty string if base model). */
  currentVariant: string
}

/** Agent exited plan mode with a proposed plan (markdown) */
export interface RuntimePlanProposedEvent {
  type: 'plan.proposed'
  threadId: string
  planId: string
  planMarkdown: string
}

export interface QuestionOption {
  label: string
  description?: string
}

export interface Question {
  id: string
  header: string
  question: string
  options: QuestionOption[]
  multiSelect: boolean
}

/** Agent invoked AskUserQuestion - show UI to collect answers */
export interface RuntimeQuestionAskedEvent {
  type: 'question.asked'
  threadId: string
  requestId: string
  questions: Question[]
}

export interface RuntimeQuestionAnsweredEvent {
  type: 'question.answered'
  threadId: string
  requestId: string
  answers: string[][]
}

/**
 * Emitted once per file changed during a turn, derived from a git checkpoint
 * diff (start-of-turn snapshot vs end-of-turn working tree). Provider-agnostic
 * - git is the source of truth, so this fires identically for Claude / Codex /
 * OpenCode regardless of how each surfaces its edits. Drives the
 * in-chat diff card with per-hunk accept/reject.
 */
export interface RuntimeFileEditedEvent {
  type: 'file.edited'
  threadId: string
  /** Turn identity (the adapter's turnStartedAt timestamp, stringified). */
  turnId: string
  /** Stable id for coalescing re-edits of the same file within a turn. */
  fileEditId: string
  /** Absolute repo root the edit is relative to - renderer needs it for write-back. */
  repoRoot: string
  relPath: string
  changeKind: 'add' | 'modify' | 'delete'
  /** File content at the start-of-turn checkpoint. Empty for an added file. */
  oldContent: string
  /** File content at end of turn. Empty for a deleted file. */
  newContent: string
  /** Set when Reject must not be offered. Absent on events from older backends. */
  noRevert?: FileDiffNoRevertReason
  /**
   * True when this chat's own edit tools wrote the file during the turn.
   * Read by anything that must attribute a change, since `noRevert` answers a
   * different question: a file this chat wrote can still be unrevertable.
   */
  wroteIt?: boolean
  /** Set when the contents were not kept; see `FileDiffOmission`. */
  diffOmitted?: FileDiffOmission
}

/**
 * What is left of a changed-file card whose contents were not kept ("Keep
 * file diffs" off in Settings > Storage): how many lines moved, measured
 * before the contents were dropped. `countsExact` is false for a file too
 * large to align line by line.
 */
export interface FileDiffOmission {
  reason: 'setting'
  addedLines: number
  removedLines: number
  countsExact: boolean
}

/**
 * Why a diff card offers no Reject:
 * - `outside`: this chat's own edit tools did not write the file (another
 *   chat, the user, or a command did), so reverting it could undo their work.
 * - `binary`: the content is not text, and a text write would corrupt it.
 * - `unknown`: a side could not be read, so there is nothing safe to write.
 */
export type FileDiffNoRevertReason = 'outside' | 'binary' | 'unknown'
