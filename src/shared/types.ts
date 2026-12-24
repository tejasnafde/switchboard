/** Shared types between main process and renderer */
import type {
  FileDiffNoRevertReason,
  FileDiffOmission,
  ProviderKind,
  RuntimeMode,
  UserMessagePillsMeta,
} from './provider-events'
import { GENERIC_ACP_AGENTS, GENERIC_ACP_AGENT_LABELS, isGenericAcpAgent, type GenericAcpAgent } from './acp-agents'

// ─── Terminal ────────────────────────────────────────────────────────

export interface TerminalCreateOptions {
  id: string
  shell?: string
  cwd?: string
  cols?: number
  rows?: number
  env?: Record<string, string>
  /** Command to run in the terminal after shell init */
  initialCommand?: string
  /** Wait for this string in ANY terminal's output before running initialCommand */
  waitFor?: string
  /** Routes PTY creation to this machine's backend (default local). */
  machineId?: string
}

export interface TerminalResizePayload {
  id: string
  cols: number
  rows: number
}

export interface TerminalDataPayload {
  id: string
  data: string
}

export type TerminalStatus = 'running' | 'exited' | 'error'

// ─── Agent ───────────────────────────────────────────────────────────

export type AgentType = 'claude-code' | 'codex' | 'opencode' | GenericAcpAgent

export const AGENT_TYPES: readonly AgentType[] = ['claude-code', 'codex', 'opencode', ...GENERIC_ACP_AGENTS] as const

/** A supported chat agent. */
export type AgentProvider = AgentType

export const AGENT_PROVIDERS: readonly AgentProvider[] = ['claude-code', 'codex', 'opencode', ...GENERIC_ACP_AGENTS]

export function isAgentProvider(value: unknown): value is AgentProvider {
  return typeof value === 'string' && (AGENT_PROVIDERS as readonly string[]).includes(value)
}

/**
 * The store and DB say `claude-code`; the provider wire says `claude`. Takes
 * either spelling. Unknown values map to Claude, the default agent.
 */
export function toAgentProvider(value: string | undefined | null): AgentProvider {
  return value === 'codex' || value === 'opencode' || isGenericAcpAgent(value) ? value : 'claude-code'
}

export function providerKindFor(agentType: string | undefined | null): ProviderKind {
  return agentType === 'codex' || agentType === 'opencode' || isGenericAcpAgent(agentType) ? agentType : 'claude'
}

export function isAgentType(v: unknown): v is AgentType {
  return AGENT_TYPES.includes(v as AgentType)
}

/** Canonical id for the seed-default instance of an agent kind. */
export function defaultInstanceId(kind: AgentType): string {
  return `${kind}-default`
}

/**
 * Human-readable label for an agent type. Use everywhere the UI needs to
 * display the agent's name - message-bubble author, notifications,
 * export headers - so we never drift to hardcoded "Claude" strings.
 */
export function agentLabel(type: AgentType | 'cursor' | undefined): string {
  if (type === 'codex') return 'Codex'
  if (type === 'opencode') return 'OpenCode'
  if (isGenericAcpAgent(type)) return GENERIC_ACP_AGENT_LABELS[type].label
  if (type === 'cursor') return 'Cursor'
  return 'Claude Code'
}

/** Short form (message bubble header, session picker rows). */
export function agentShortLabel(type: AgentType | undefined): string {
  if (type === 'codex') return 'Codex'
  if (type === 'opencode') return 'OpenCode'
  if (isGenericAcpAgent(type)) return GENERIC_ACP_AGENT_LABELS[type].short
  return 'Claude'
}

export type AgentStatus = 'idle' | 'running' | 'thinking' | 'error' | 'exited'

/**
 * A slash command/skill exposed by an agent runtime (Claude Code's
 * `/commit`, Codex's project skills, etc.) - surfaced in the chat input's
 * slash menu alongside Switchboard's built-ins so the user can fire them
 * directly without switching context.
 *
 * Source determines the prefix used when the command is selected:
 *   - `claude-code`: prefix `/<name> ` (Claude SDK reads `/cmd` from the
 *     prompt and dispatches its own `SlashCommand` handler).
 *   - `codex`: prefix `$<name> ` (Codex's app-server uses `$skill`
 *     invocations in user input).
 *   - `switchboard`: built-in client-side action, no agent prefix -
 *     handled by `SlashCommand.run()` instead.
 */
export interface ProviderSkill {
  name: string
  description?: string
  argumentHint?: string
  /** Codex app-server requires the resolved SKILL.md path in a skill input block. */
  path?: string
  source: AgentProvider
}

/**
 * Where `effectiveOauthDir` on a `ProviderInstance` came from - see
 * `ProviderInstanceWire` in main/db/provider-instances.ts, the source of
 * truth for this contract. Settings must brand the display by this field,
 * not infer isolation from whether `oauthDir` happens to be set: a legacy
 * `env`-sourced row has no `oauthDir` at all but is still isolated.
 *
 *   'oauth_dir'  - the row's own oauth_dir column - normal, isolated.
 *   'env'        - a CODEX_HOME/CLAUDE_CONFIG_DIR in the row's env overlay -
 *                  a legacy env-mode profile, still isolated, still honored
 *                  at spawn, but must be labeled distinctly from oauth_dir.
 *   'default'    - the CLI's canonical `~/.claude` / `~/.codex` - shared
 *                  ambient home, must carry an isolation warning.
 *   'unresolved' - only the encrypted overlay could answer and it was not
 *                  decrypted (or could not be). Must render as "cannot
 *                  verify", never as a guessed directory.
 */
export type EffectiveOauthDirSource = 'oauth_dir' | 'env' | 'default' | 'unresolved'

/** Whether this backend can run Claude Code (`provider-instances:claude-cli`); `bundled` only from servers before 0.13. */
export type ClaudeCliSource = 'installed' | 'bundled' | 'missing'

/**
 * A named credential set for an agent kind. Multiple instances per kind
 * are supported (e.g. `claude-work`, `claude-personal`). The renderer
 * receives this redacted shape - secret values stay in main, never
 * cross IPC. `envKeys` lists which env vars are configured so the
 * Settings UI can show "ANTHROPIC_API_KEY ●●●" without leaking it.
 */
export interface ProviderInstance {
  id: string
  agentType: AgentType
  displayName: string
  accentColor: string | null
  authMode: 'env' | 'oauth_dir'
  envKeys: string[]
  oauthDir: string | null
  /** Backend-authoritative canonical directory this instance's credential
   *  home actually resolves to - see ProviderInstanceWire in
   *  main/db/provider-instances.ts. Settings must display this, not `oauthDir`,
   *  as "the directory in use". */
  effectiveOauthDir: string | null
  /** Where `effectiveOauthDir` came from - see `EffectiveOauthDirSource`. */
  effectiveOauthDirSource: EffectiveOauthDirSource
  /** The plan the last usage reading named ("max", "pro"); null when none has.
   *  Absent from an older backend. */
  lastPlan?: string | null
  enabled: boolean
  createdAt: number
  updatedAt: number
}

export interface TerminalContext {
  text: string
  paneName: string
  command?: string
  timestamp: number
}

// ─── Messages (normalized conversation format) ──────────────────────

export type MessageRole = 'user' | 'assistant' | 'system'

export interface ToolCall {
  id: string
  name: string
  input: string
  output?: string
  /** `input` and `output` are shortened (`history_tool_previews_v1`); fetch
   *  the whole call with `app:load-tool-call`. */
  preview?: true
  /** The Agent/Task call this one ran inside, for a subagent's own steps
   *  (`shared/subagent-steps.ts`). Absent for the parent agent's calls. */
  parentToolCallId?: string
  /** The provider reported the result as an error (a failed command, a
   *  subagent that failed). Absent when it did not say. */
  isError?: true
  /** Set by the clients and the turn mirror from `tool.started` / `tool.completed`.
   *  Absent on transcript calls; read it with `toolCallStatus` (shared/work-log). */
  status?: 'running' | 'completed' | 'error'
  /** When the call started and how long it ran, in ms, where it was measured. */
  startedAt?: number
  durationMs?: number
}

export interface HistoryImageRef {
  messageId: string
  index: number
  /** Decoded size of the image, for display before it loads. */
  bytes: number
}

export interface MessageImage {
  /** Data URL or object URL for rendering. Empty when `ref` is set. */
  url: string
  /** A history image sent by reference (`history_image_refs_v1`); fetch the
   *  bytes with `app:load-history-image`. */
  ref?: HistoryImageRef
  /** Optional MIME type (e.g. image/png) */
  mimeType?: string
  /** Optional filename */
  name?: string
}

export interface PlanAttachment {
  /** Unique ID of the plan (used as messageId anchor) */
  id: string
  /** Plan content as Markdown */
  markdown: string
}

export interface QuestionAttachment {
  requestId: string
  questions: Array<{
    id: string
    header: string
    question: string
    options: Array<{ label: string; description?: string }>
    multiSelect: boolean
  }>
  /** 'pending' | 'answered' */
  status: 'pending' | 'answered'
  /** Selected labels per question (parallel to questions array) */
  answers?: string[][]
}

/**
 * A per-file diff card derived from a git checkpoint around a turn. Rendered
 * inline in the chat (one card per edited file) with per-hunk
 * accept/reject. The agent has already written `newContent` to disk; the card
 * lets the user keep or revert all-or-part of it.
 */
export interface FileDiffAttachment {
  /** `${turnId}:${relPath}` - stable id used to coalesce re-edits in a turn. */
  fileEditId: string
  /** Absolute repo root for write-back via files:write-file. */
  repoRoot: string
  relPath: string
  changeKind: 'add' | 'modify' | 'delete'
  /** Content at the start-of-turn checkpoint (baseline). Empty for an add. */
  oldContent: string
  /** Content the agent wrote (current disk). Empty for a delete. */
  newContent: string
  /**
   * pending  - awaiting user decision
   * accepted - kept as-is (disk already holds newContent)
   * rejected - reverted to oldContent on disk
   * partial  - user kept a subset of hunks; disk holds the resolved content
   */
  status: 'pending' | 'accepted' | 'rejected' | 'partial'
  /** Set when Reject must not be offered (see `FileDiffNoRevertReason`). */
  noRevert?: FileDiffNoRevertReason
  /**
   * Set when Switchboard did not keep the two file versions ("Keep file
   * diffs" off in Settings > Storage). `oldContent` and `newContent` are then
   * empty and `noRevert` is `unknown`, so a client that does not know this
   * field shows a card it can neither expand nor revert.
   */
  diffOmitted?: FileDiffOmission
}

export interface ChatMessage {
  id: string
  role: MessageRole
  content: string
  /** A subagent's own text: the Agent/Task call it belongs to. */
  parentToolCallId?: string
  /**
   * The agent's thinking, not its reply: `content` is the thinking text and
   * the timeline shows it as a "Thought for Xs" row (shared/work-log).
   * `durationMs` is set once the thinking ended. Readers that take assistant
   * text as the reply drop these with `withoutReasoning`.
   */
  reasoning?: { durationMs?: number }
  toolCalls?: ToolCall[]
  images?: MessageImage[]
  timestamp: number
  context?: TerminalContext[]
  /** For approval requests - shows Accept/Reject UI */
  approval?: {
    toolName: string
    detail: string
    status: 'pending' | 'accepted' | 'rejected'
    /** Why the provider asked. */
    reason?: string
    /** A pull request write the Switchboard MCP server holds for the user. */
    hostWrite?: import('./agent-host-writes').HostWriteCard
    /** A Codex permissions request, listed in full. */
    permissions?: import('./codex-permission-request').CodexPermissionView
    /** Child chats an agent asked to start, one row each. */
    hubBatch?: import('./hub').HubBatchView
    /** Child chats a settle ends, one row each. */
    hubSettle?: import('./hub').HubSettleView
    /** An agent asks for a secret (`request_secret`). Never holds the value. */
    secretRequest?: import('./agent-secret-request').SecretRequestCard
    /** An agent asks to use a device. */
    deviceAccess?: import('./device-panel').DeviceAccessCard
  }
  /** Plan proposal from agent exiting plan mode */
  plan?: PlanAttachment
  /**
   * The agent's own progress checklist. No decision attached, unlike `plan`,
   * so it renders without Implement / Iterate controls.
   */
  todos?: { id: string; items: Array<{ text: string; status: 'pending' | 'in_progress' | 'completed' }> }
  /** AskUserQuestion request */
  question?: QuestionAttachment
  /** Per-file diff card (git-checkpoint derived) with accept/reject controls */
  fileDiff?: FileDiffAttachment
  /**
   * Set when canUseTool hard-denied a tool (e.g. Plan mode blocking Write).
   * Renders as a small pill in the chat stream so the user sees the policy
   * block, not just the agent's prose reaction.
   */
  denial?: {
    toolName: string
    reason: string
    mode: RuntimeMode
  }
  /**
   * Wall-clock duration of the assistant turn that produced this message,
   * in ms. Set on the LAST assistant message of a turn when `turn.completed`
   * fires. Rendered by MessageBubble as "Worked for X.Xs" under the bubble.
   */
  turnDurationMs?: number
  /**
   * Pill-aware display body with `[[pill:<id>]]` tokens. `content` holds
   * the expanded text the agent saw; `displayBody` is what the bubble
   * renders so chips reappear after reload. Persisted in the messages
   * table and merged back during JSONL load via content match.
   */
  displayBody?: string
  /** Pill metadata keyed by token id. Persisted as JSON alongside `displayBody`. */
  pillsMeta?: UserMessagePillsMeta
  /**
   * Renderer-only state for a Desktop turn that has not received its
   * canonical backend echo. Pending messages are never persisted through the
   * ordinary transcript path; the accepted echo clears this field in place.
   */
  deliveryState?: 'pending'
}

// ─── Projects & Sessions ─────────────────────────────────────────

export type SessionSource = 'claude-code' | 'codex' | 'cursor' | 'switchboard' | 'opencode' | GenericAcpAgent

export interface Bookmark {
  id: string
  sessionId: string
  projectPath: string
  sessionTitle: string
  agentType: string
  messageRole: 'user' | 'assistant'
  contentExcerpt: string
  messageTimestamp: number
  savedAt: number
  /** The machine whose database holds it; set by the desktop when it lists, never stored. */
  machineId?: string
}

export interface SessionSummary {
  id: string
  source: SessionSource
  title: string
  startedAt: number
  messageCount: number
  filePath: string
  /**
   * Set if this session was created in worktree mode or had a worktree
   * assigned via the branch picker. The renderer passes this through to
   * `addSession` so the agent's cwd routes via `worktreePath ?? projectPath`.
   */
  worktreePath?: string | null
  worktreeBranch?: string | null
  /** Durable backend creation journal used to recover startup receipts after renderer reload. */
  worktreeCreationId?: string | null
  /** Present only when a retained worktree needs recovery. Such a row is discoverable, not chat-ready. */
  worktreeRecovery?: {
    status: 'cleanup_required'
    cleanupDisposition: 'retained'
  }
  /** Provider identity from the stored conversation. */
  agentType?: string | null
  /** Native discovery classification. Present only in Import/Recovery. */
  nativeRole?: 'foreground' | 'subagent' | 'utility' | 'unknown'
  parentSessionId?: string | null
  depth?: number | null
  forkMetadata?: import('./conversation-fork').ForkLineageMetadata
  /**
   * The last finished turn's preview line (agent digest, else plain text),
   * stored by the backend so a list can show it before messages load.
   */
  statusLine?: string | null
  /** When the chat was settled out of Recents' "Done recently"; see `isSettled` in `shared/chat-settle.ts`. */
  settledAt?: number | null
  /** Snooze and the Woke marker (`shared/chat-snooze.ts`). Absent from an older backend: not snoozed. */
  snoozedUntil?: number | null
  snoozedAt?: number | null
  snoozePr?: string | null
  snoozeRev?: number
  wokeAt?: number | null
  wokeReason?: import('./chat-snooze').WakeReason | null
  /** The status line of a PR wake, from the broadcast only (a reload shows the generic line). */
  wokePrSummary?: string | null
  /** Child chats (flag `hub_children` on): `{ parentId }` on an open child, `{ openChildren }` on its parent. */
  hub?: import('./hub').SessionHubField
  /** The chat moved to another machine, is moving, or arrived from one (`shared/chat-move.ts`). Absent otherwise. */
  move?: import('./chat-move').SessionMoveField
  /** The chat was started or messaged through the Instinct bridge, with its last stop state. Absent otherwise. */
  bridgeOrigin?: import('./bridge').BridgeOriginMarker
  /** A model is writing this chat's title (`shared/chat-titles.ts`): the row shows what it has, dimmed. */
  titlePending?: boolean
}

export interface Project {
  path: string
  name: string
  sessions: SessionSummary[]
  /** Sidebar workspace this project belongs to. `null` = "Ungrouped". */
  workspaceId?: string | null
  /** The triage project: its chats show in Recents, the project itself in no list. */
  hidden?: boolean
  /** Repository / anchor identity computed on the owning backend (credentials stripped). */
  identity?: import('./project-anchor').ProjectIdentity
}

export interface ProjectOrganizationItem {
  path: string
  workspaceId: string | null
}

/**
 * Sidebar workspace - the outer grouping above projects. Users assign
 * projects to a workspace; projects with `workspaceId == null` render
 * under the implicit "Ungrouped" pseudo-workspace at the bottom.
 */
export interface Workspace {
  id: string
  name: string
  color: string | null
  sortOrder: number
  createdAt: number
}

// ─── Conversation persistence ───────────────────────────────────

export interface CreateConversationParams {
  id: string
  projectPath: string
  agentType: AgentType
  title?: string
  /** Set when the session was created in worktree mode. */
  worktreePath?: string | null
  worktreeBranch?: string | null
}

export interface SaveMessageParams {
  id: string
  conversationId: string
  role: MessageRole
  content: string
  toolCalls?: string
  images?: string
  /** Pill-tokenized body (`[[pill:<id>]]` form). Persisted alongside `content`
   *  so reloaded user messages can re-render their chips. */
  displayBody?: string
  /** JSON-serialized pill metadata map keyed by token id. */
  pillsMeta?: string
}

/**
 * Whether the desktop app is actually serving the mobile pairing endpoint.
 * Surfaced in Settings > Mobile so a QR can never silently point at a dead
 * port (the usual cause being `npm run server` already holding it).
 */
export interface MobilePairingStatus {
  listening: boolean
  port: number | null
  /** Human-readable reason when not listening. */
  reason: string | null
  /** SHA-256 (hex) of the endpoint's TLS certificate, for the QR's `fp`.
   *  Absent when the endpoint serves ws:// only. */
  fingerprint?: string | null
}

export interface ConversationRow {
  id: string
  project_path: string
  agent_type: string
  session_id: string | null
  title: string
  created_at: number
  updated_at: number
  /** Import provenance, distinct from the provider used to continue the chat. */
  origin_source?: SessionSource | null
  /**
   * The wire carries the whole row, and a client starting a session must route
   * cwd as `worktree_path ?? project_path`. Optional: a synthesized row omits
   * them.
   */
  worktree_path?: string | null
  worktree_branch?: string | null
  worktree_creation_id?: string | null
  /** See `SessionSummary.statusLine`. */
  status_line?: string | null
  /** See `SessionSummary.hub`: an open child names its parent (flag `hub_children` on). */
  hub?: import('./hub').SessionHubField
  /** See `SessionSummary.move`. */
  move?: import('./chat-move').SessionMoveField
}

/** A chat visual's Save image: the chosen path, a cancelled dialog, or why the write failed. */
export type SaveImageResult = { ok: true; path: string } | { ok: false; canceled: true } | { ok: false; error: string }
