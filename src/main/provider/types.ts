/**
 * Provider abstraction layer - internal (main-process) adapter interface.
 *
 * The wire-format event types (RuntimeEvent union, Question, etc.) live in
 * `src/shared/provider-events.ts` so both preload and renderer can type their
 * IPC boundary against the same discriminated union. This file re-exports
 * those for adapter-internal convenience and adds main-only types.
 */

import type { TurnDelivery } from '@shared/turn-delivery'
import type { ModelOption, ReasoningEffort } from '@shared/models'
import type { Effect } from 'effect'

export type {
  ProviderKind,
  RuntimeMode,
  ProviderSessionStatus,
  ApprovalDecision,
  RuntimeEvent,
  RuntimeContentEvent,
  RuntimeToolStartedEvent,
  RuntimeToolCompletedEvent,
  RuntimeToolDeniedEvent,
  RuntimeRequestOpenedEvent,
  RuntimeRequestClosedEvent,
  RuntimeTurnCompletedEvent,
  RuntimeErrorEvent,
  RuntimeStatusEvent,
  RuntimeSessionEvent,
  RuntimeContextWindowEvent,
  RuntimeModelVariantsEvent,
  RuntimePlanProposedEvent,
  RuntimeQuestionAskedEvent,
  RuntimeQuestionAnsweredEvent,
  RuntimeFileEditedEvent,
  Question,
  QuestionOption,
} from '@shared/provider-events'

import type {
  ProviderKind,
  RuntimeMode,
  ProviderSessionStatus,
  ApprovalDecision,
  RuntimeEvent,
} from '@shared/provider-events'

// ─── Session Management ────────────────────────────────────────

export interface SessionStartOpts {
  threadId: string
  provider: ProviderKind
  cwd: string
  model?: string
  runtimeMode?: RuntimeMode
  resumeSessionId?: string
  /** Thinking effort: Claude sends it as `effort`, Codex per turn, OpenCode ignores it (its effort is the model variant). */
  reasoningEffort?: ReasoningEffort
  /** provider_instances row id; falls back to `<agent-type>-default`. */
  instanceId?: string
  /** Resolved env overlay (registry-populated; do not set from renderer). */
  resolvedEnv?: Record<string, string>
  /** Per-instance config dir → CLAUDE_CONFIG_DIR (claude) or CODEX_HOME (codex). */
  resolvedOauthDir?: string | null
  /**
   * Remote-only oauth_dir basename. It is sanitized into a single path segment
   * under the VM user's home; unset uses the provider's default config dir.
   */
  remoteConfigDir?: string
  /** A fresh catalog-probe result, so the first query can be reconciled. */
  knownModels?: ModelOption[]
  /**
   * All known config dirs for this agent kind (every enabled instance's
   * resolved oauth_dir, plus the default). Used by adapters to find a
   * resumeable JSONL across profiles when in-memory rotation tracking is
   * cold (e.g. after an app restart).
   */
  candidateOauthDirs?: string[]
  /**
   * How the agent spawns the Switchboard MCP server (registry-populated).
   * Registered under the name `switchboard` next to the user's own servers.
   * The server enforces its own approvals, so an adapter must not prompt for
   * these tools a second time.
   */
  switchboardMcp?: import('../mcp/switchboard-mcp-server').SwitchboardMcpLaunch
  /**
   * The visible conversation as a handoff preamble (registry-populated). An
   * adapter that could not resume its native session prefixes the next
   * message it sends with it, so the agent does not continue blind.
   */
  portableHistory?: () => Promise<string | null>
  /**
   * Write the chat's stored rows out as a provider transcript for `sessionId`
   * under the credential home `dir`, and report whether it landed
   * (registry-populated, Claude only). An adapter calls it when the session it
   * should resume has no transcript left, so the chat keeps its own session id
   * instead of continuing blind. The adapter passes `dir` because only it
   * knows the home the query will actually run under (an oauth_dir, or one
   * named in the instance's own env overlay). See
   * `claude-transcript-rebuild.ts`.
   */
  rebuildTranscript?: (sessionId: string, dir: string) => Promise<boolean>
}

export interface ProviderSession {
  threadId: string
  provider: ProviderKind
  status: ProviderSessionStatus
  model?: string
  runtimeMode: RuntimeMode
  cwd: string
  sessionId?: string
  createdAt: number
  /** Thinking effort the session applies (see SessionStartOpts.reasoningEffort). */
  reasoningEffort?: ReasoningEffort
  /** ID of the provider_instances row this session resolved to. */
  instanceId?: string
  /** Persisted Switchboard title when the registry returns a live-session summary. */
  title?: string
  /** Whether this live session accepts mid-turn steers (gated on agent capability/version). */
  canSteer?: boolean
}

// ─── Provider Adapter Interface ────────────────────────────────

export interface ProviderAdapter {
  readonly provider: ProviderKind

  /**
   * Start a new session. The adapter should begin listening for events
   * and emit RuntimeEvents via the onEvent callback.
   */
  startSession(opts: SessionStartOpts, onEvent: (event: RuntimeEvent) => void): Promise<ProviderSession>

  /**
   * Send a user message to an active session.
   * The adapter should stream responses as RuntimeEvents.
   */
  sendTurn(
    threadId: string,
    message: string,
    runtimeMode?: RuntimeMode,
    images?: Array<{ url: string; mimeType?: string }>,
    /** Mid-turn: `queue` holds the message until the running turn ends. */
    delivery?: TurnDelivery,
    /**
     * With `queue`: the id a held message is known by (its chat row id). An
     * adapter that holds the message emits `turn.queued` with it, and
     * `turn.dequeued` once the message leaves the queue for any reason.
     */
    queuedId?: string,
  ): Promise<void>

  /**
   * Take back a held message before it runs. Resolves true when it was still
   * queued (and `turn.dequeued` 'cancelled' was emitted), false when it had
   * already left the queue.
   */
  cancelQueuedTurn?(threadId: string, queuedId: string): Promise<boolean>

  /**
   * Steer a held message into the running turn now. Same result contract as
   * `cancelQueuedTurn`, with reason 'promoted'. Absent where the provider
   * cannot take a mid-turn message.
   */
  promoteQueuedTurn?(threadId: string, queuedId: string): Promise<boolean>

  /**
   * Start a queue the adapter held after a failed or usage-limited turn
   * (`turn.queue-held`). False when nothing was held.
   */
  resumeQueuedTurns?(threadId: string): Promise<boolean>

  /** Another agent answered in this chat: drop what a signed-out session of it left unsent. */
  forgetKeptMessages?(threadId: string): void

  /**
   * Interrupt the current turn (cancel in-progress work).
   */
  interruptTurn(threadId: string): Promise<void>

  /**
   * Respond to an approval request (tool permission prompt). A deny's
   * `reason` reaches the agent where the provider's answer carries one.
   */
  respondToRequest(threadId: string, requestId: string, decision: ApprovalDecision, reason?: string): Promise<void>

  /**
   * Stop and clean up a session.
   */
  stopSession(threadId: string): Promise<void>

  /**
   * Change the runtime/permission mode of a running session.
   * Applies immediately if the adapter supports mid-turn updates; otherwise
   * updates the stored mode so the next turn uses the new value.
   */
  setRuntimeMode(threadId: string, mode: RuntimeMode): Promise<void>

  /**
   * Update the model used for subsequent turns. Needed because the renderer
   * allows switching models mid-conversation; without this, the adapter
   * keeps using whatever was set at startSession. Claude/Codex can no-op if
   * they don't support mid-session model changes.
   */
  setModel?(threadId: string, model: string): Promise<void>
  /** Applies to the next turn of a live session (Codex reads it per turn). */
  setReasoningEffort?(threadId: string, effort: ReasoningEffort): Promise<void>

  /**
   * Answer an AskUserQuestion request (unblocks the agent).
   * `answers` is an array parallel to `questions`: each inner array is the
   * set of selected labels for that question (single-select = length 1).
   */
  answerQuestion?(threadId: string, requestId: string, answers: string[][]): Promise<void>

  /**
   * Check if this provider is available on the system.
   */
  isAvailable(): Promise<boolean>

  /**
   * List the agent-defined slash commands / skills available for this
   * session (Claude SDK's `init.commands`, Codex's `skills/list`, etc.).
   * Returns `[]` when the provider has none or hasn't initialized yet.
   *
   * Optional - providers without a skill registry (OpenCode) can omit it.
   */
  listSkills?(threadId: string): Promise<import('@shared/types').ProviderSkill[]>

  /**
   * List the models the provider reports as available for this session
   * (Claude SDK's `supportedModels()`). Returns `[]` before the session's
   * live query exists; the renderer falls back to the static list.
   *
   * Optional - providers without a live model registry can omit it.
   */
  listModels?(threadId: string): Promise<Array<{ id: string; label: string; tier: 'fast' | 'balanced' | 'max' }>>

  /**
   * The mode the session runs its CURRENT turn in. The Switchboard MCP server
   * enforces plan mode itself, and a queued message's mode applies only when
   * that message starts, which only the adapter knows.
   */
  runtimeModeOf?(threadId: string): RuntimeMode | undefined

  /**
   * True when the live session resumed this chat's earlier native session,
   * so the agent already holds what it saw before. Decides between a delta
   * and a full context handoff; absent means a full one.
   */
  resumedNativeSession?(threadId: string): boolean

  /** Whether this live session can steer a running turn (e.g. agy 1.5+ yes, older agy and other ACP no). */
  canSteerSession?(threadId: string): boolean

  /**
   * Why this session's agent process must not be stopped while the chat is
   * idle: a timer, background work, a kept message, no way to resume. Empty
   * when nothing holds it. Null, or no such method: the adapter cannot tell,
   * and the process stays (`provider/idle-agents.ts`).
   */
  idleHolds?(threadId: string): Promise<string[] | null>

  /** True while the adapter holds an open permission card or agent question for this thread. */
  hasPendingRequest?(threadId: string): boolean
}

// Re-export Effect for internal adapter use (avoids extra imports elsewhere)
export type { Effect }
