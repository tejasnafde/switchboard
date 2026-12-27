/**
 * Generic Agent Client Protocol adapter: speaks ACP (the Zed-led standard)
 * to a long-lived agent child over JSON-RPC on stdio. One class serves every
 * ACP agent; an `AcpLaunchConfig` says how to find, start and configure each
 * one (OpenCode's lives in `../opencode-acp-adapter.ts`, the others in
 * `./agents.ts`).
 *
 * The child boots once per session, after which:
 *   - `session/prompt` streams text, reasoning, tool calls, plans and usage
 *   - permissions surface as a real `requestPermission` RPC
 *   - `available_commands_update` pushes the skill list
 *   - the model catalog arrives inline on `session/new` (`models`, or a
 *     config option of category `model`)
 *
 * Wire layer: `./connection` wraps the official `@agentclientprotocol/sdk`
 * client app (stable ACP v1) around the child's stdio.
 */

import { approvalDetail } from '../../approval-detail'
import { joinTurnInput, takeQueuedBatch, type TurnDelivery, type TurnInput } from '@shared/turn-delivery'
import { costDelta, NO_TOKENS, turnTokenCounts, type TurnUsage } from '@shared/spend'
import { takeTurnDuration } from '../../turn-duration'
import { parseImageDataUrl } from '@shared/provider-events'
import { withVisibleHistory, type VisibleHistoryState } from '../../visible-history'
import { type ChildProcessWithoutNullStreams } from 'child_process'
import spawn from 'cross-spawn'
import { promises as fs } from 'fs'
import { inferModelTier, type ModelOption } from '@shared/models'
import { withTimeout } from '@shared/promise-timeout'
import { TurnNotAcceptedError } from '../../durable-turn-acceptance'
import {
  RequestError,
  type AgentCapabilities,
  type SessionNotification,
  type SessionUpdate,
  type ContentBlock,
  type RequestPermissionRequest,
  type RequestPermissionResponse,
  type ReadTextFileRequest,
  type ReadTextFileResponse,
  type WriteTextFileRequest,
  type WriteTextFileResponse,
  type NewSessionRequest,
  type NewSessionResponse,
  type AvailableCommand,
  type SessionModeState,
  type SessionConfigOption,
  type SystemPrompt,
} from '@agentclientprotocol/sdk'
import { createMainLogger as createLogger } from '../../../logger'
import { LogLines, maskLog } from '../../../secrets/log-redaction'
import { secretsRootDir } from '../../../runtime'
import type {
  ProviderAdapter,
  ProviderSession,
  SessionStartOpts,
  RuntimeEvent,
  RuntimeMode,
  ApprovalDecision,
} from '../../types'
import type { ProviderSkill } from '@shared/types'
import { denialMessage } from '../../policy'
import { acpSecurityWarning, decideAcpPermission } from './acp-permission'
import { resolveResumeSegment } from '../../../db/database'
import { acpSwitchboardMcpServer, uniqueAcpMcpServers } from '../../../mcp/agent-registration'
import { markAgentSpawnEnv } from '../../agent-spawn-env'
import { killAgent } from '../../kill-agent'
import type { TurnLimit } from '@shared/limit-resume'
import {
  acpInitializeRequest,
  type AcpExpectedCapability,
  type AcpLaunchConfig,
  type AcpCompactionNotice,
  type AcpLimitNotice,
  type AcpProviderKind,
  type AcpSessionPrep,
} from './launch-config'
import {
  ACP_PROTOCOL_VERSION,
  AcpConnection,
  advertisesFork,
  type AcpClientHandlers,
  type AcpPromptResponse,
} from './connection'
import { acpFsProblem, sliceTextLines } from './fs-access'
import {
  acpModeFor,
  CONFIG_EFFORT_DEFAULT,
  configEffortVariants,
  effortFromConfigOptions,
  legacyModelCatalog,
  modelsFromConfigOptions,
  splitConfigModelId,
  resolveAcpModeIds,
  type AcpConfigEffort,
  type AcpModeIds,
  type AcpModelInfo,
} from './session-config'
import { stripSenderLine } from '@shared/sender-line'
import {
  COMPACT_COMMAND,
  compactingStatusId,
  compactionStatusText,
  type CompactionState,
} from '../../claude-prompt-too-long'

const log = createLogger('provider:acp')
const LOG_PAYLOAD_LIMIT = 4000

/**
 * The chat's Switchboard guide as an ACP `systemPrompt` in append mode, when
 * the agent advertises `sessionCapabilities.systemPrompt` (every agent that
 * does takes append). Never override: the agent keeps its own instructions.
 * Null leaves the request as it was before the capability existed.
 */
export function acpSystemPrompt(
  caps: AgentCapabilities | null | undefined,
  guide: string | null | undefined,
): SystemPrompt | null {
  if (!guide || !caps?.sessionCapabilities?.systemPrompt) return null
  return { mode: 'append', content: [{ type: 'text', text: guide }] }
}

/**
 * The fields that carry the chat's guide on `session/new` and `session/resume`:
 * the standard `systemPrompt` when advertised, else Antigravity's own append
 * extension (`_meta.antigravity.systemPrompt.append`) when that is advertised.
 */
export function acpSystemPromptFields(
  caps: AgentCapabilities | null | undefined,
  guide: string | null | undefined,
): { systemPrompt: SystemPrompt } | { _meta: Record<string, unknown> } | null {
  const systemPrompt = acpSystemPrompt(caps, guide)
  if (systemPrompt) return { systemPrompt }
  const antigravity = (caps?._meta as { antigravity?: { systemPrompt?: { append?: unknown } } } | null | undefined)
    ?.antigravity
  if (!guide || antigravity?.systemPrompt?.append !== true) return null
  return { _meta: { antigravity: { systemPrompt: { append: guide } } } }
}

/** JSON-RPC "invalid params", what an agent answers to a system prompt it cannot apply. */
const ACP_INVALID_PARAMS = -32602

/** ACP's JSON-RPC error code for "authentication required". */
const ACP_AUTH_REQUIRED = -32000

/** An agent error that means the user has to sign in first. */
function needsSignIn(err: unknown): boolean {
  if (!(err instanceof RequestError)) return false
  // Antigravity with no stored sign-in and no display to open one on.
  return err.code === ACP_AUTH_REQUIRED || /^No browser is available here/i.test(err.message)
}

/** Masked before the cut, so a truncated line never keeps part of a saved secret. */
function truncate(raw: string): string {
  const v = maskLog(raw)
  return v.length > LOG_PAYLOAD_LIMIT ? `${v.slice(0, LOG_PAYLOAD_LIMIT)}…<truncated>` : v
}

/** The expected capabilities `initialize` did not advertise. */
export function missingCapabilities(
  caps: AgentCapabilities | null | undefined,
  expected: readonly AcpExpectedCapability[],
): AcpExpectedCapability[] {
  const has: Record<AcpExpectedCapability, boolean> = {
    loadSession: !!caps?.loadSession,
    resume: !!caps?.sessionCapabilities?.resume,
    fork: advertisesFork(caps),
    image: !!caps?.promptCapabilities?.image,
    mcpHttp: !!caps?.mcpCapabilities?.http,
  }
  return expected.filter((cap) => !has[cap])
}

interface PendingPermission {
  /** Resolves the requestPermission RPC the agent is awaiting. */
  resolve: (outcome: RequestPermissionResponse) => void
  /** Original tool name (used by respondToRequest to log denial). */
  toolName: string
  /** Maps decision → optionId for the agent. */
  allowOptionId: string | null
  rejectOptionId: string | null
  /** Set for the agent's own question: its options are the answers. */
  answers?: RequestPermissionRequest['options']
}

interface HeldSteer {
  id: string
  message: string
  runtimeMode?: RuntimeMode
  images?: Array<{ url: string; mimeType?: string }>
  queuedAt: number
}

/** A steer request the agent has not settled: still open, or handed back while an older one is open. */
interface SentSteer {
  steer: HeldSteer
  refused: boolean
}

interface ActiveSession extends VisibleHistoryState {
  session: ProviderSession
  /** What the session was started with, to start it again after `endStuckTurn`. */
  startOpts: SessionStartOpts
  onEvent: (event: RuntimeEvent) => void
  /** Resolved binary path used to spawn this session (reused by error classifiers like `agy usage`). */
  binPath: string
  /** True when `initialize` confirmed this session supports mid-turn prompt steering. */
  canSteer: boolean
  /** The session resumed the chat's earlier agent session. */
  resumed?: boolean
  /** The latest running cost from `usage_update`, and the one the last stored turn ended at. */
  costTotalUsd?: number
  costCountedUsd?: number | null
  /** Usage of the prompts this turn has settled so far; a steered turn spans several. */
  turnPromptUsage?: AcpPromptResponse['usage']
  child: ChildProcessWithoutNullStreams | null
  connection: AcpConnection | null
  /** ACP session id returned by `session/new`. */
  sessionId: string | null
  /** The Switchboard MCP server was registered on this session. */
  switchboardMcp: boolean
  /** Exact tool names exposed on this session's Switchboard MCP server, when known. */
  switchboardMcpToolNames: ReadonlySet<string> | null
  /** What the launch config worked out from the agent's own config. */
  prep: AcpSessionPrep
  /** The modes `session/new` advertised, as it advertised them (null: none). */
  advertisedModes?: SessionModeState | null
  /** The agent's current mode id, when it reports one. */
  currentModeId: string | null
  /** Set when the model picker is a session config option, not `models`. */
  modelConfigId: string | null
  /** The account's probed catalog, for the effort levels of models not yet picked. */
  knownModels: ModelOption[]
  /**
   * The config option that carries the model variant (OpenCode 2.x `effort`),
   * from the preflight or the first effort option the agent reports. While
   * set, a `provider/model/variant` id is split across the two options.
   */
  effortConfigId: string | null
  /** Bumped by each model change, so a pick a newer one replaced is skipped. */
  modelChangeSeq: number
  /** The config-option model changes, run one after another. */
  modelChange: Promise<void>
  /** Pending `requestPermission` calls awaiting user decision. */
  pendingPermissions: Map<string, PendingPermission>
  /** What each `tool_call` update said, by toolCallId (`noteToolCall`). */
  toolCalls: Map<string, ToolCallFields>
  /** Tool calls with no `completed` or `failed` yet. One left after a turn is background work. */
  openToolCalls: Set<string>
  /** Tool calls the agent asked about (see `mustAsk`). */
  askedToolCalls: Set<string>
  /** True while `session/load` replays the history the chat already shows. */
  replaying?: boolean
  /** Steer requests on their way (`steerRequest` agents), oldest first. Nothing queued starts before they settle. */
  sentSteers: SentSteer[]
  /** Runs while no turn does: a request that never settles must not block the queue for ever. */
  steerDeadline?: ReturnType<typeof setTimeout>
  /** Why a steer that comes back now is held instead of run: a Stop or a failed turn came after it was sent. */
  steerHoldReason?: string
  /** The agent can resume a session, so its process may be stopped and started again. */
  canResume: boolean
  /** Cached skill list, kept fresh by `available_commands_update`. */
  skills: ProviderSkill[]
  /** Catalog from `session/new`: `models.availableModels`, or a model config option. */
  availableModels: AcpModelInfo[]
  /** In-flight prompt promise (so we know a turn is active). */
  inFlightPrompt: Promise<void> | null
  /** Monotonic prompt counter and active prompt seqs in the current turn (steering overlaps prompts). */
  promptSeq: number
  livePromptSeqs: Set<number>
  /** True while the agent is mid-reply (chunks arriving before `usage_update` ends the reply). */
  replyOpen: boolean
  /** The status row id of a compaction in flight: a `/compact` turn (`compactCommand` agents) or the agent's own. */
  compactingId?: string
  /** The message the agent's own last compaction writes its summary in. Its chunks can arrive after the end. */
  summaryMessageId?: string
  /** Mid-turn steers held until `usage_update` ends the streaming reply, oldest first. */
  heldSteers: HeldSteer[]
  /** Counter for fallback ids when a steer caller did not pass a chat row id. */
  steerIdSeq: number
  /** Incremented at each steer boundary so post-steer replies get a fresh messageId. */
  steerEpoch: number
  /** Message ids closed before a steer boundary so reused ids never merge across a steer. */
  closedMessageIds: Set<string>
  /** Ends the status watcher (`AcpPreflight.watchStatus`). */
  stopStatusWatch?: () => void
  /** The usage limit the running turn hit: its end is reported as that limit. */
  limitNotice?: AcpLimitNotice
  /** The agent was killed because a Stop got no answer; the next message starts it again. */
  parked?: boolean
  /** The restart of a parked session, shared by sends that arrive meanwhile. */
  reviving?: Promise<ActiveSession>
  /** True once a fatal prompt failure already finalized the current turn. */
  turnFailed: boolean
  /** True while drainQueued sets up the next queued prompt (the slot stays taken). */
  drainingQueue: boolean
  /** True while a send applies its mode, before its prompt is in flight. */
  startingPrompt: boolean
  /** Messages sent with delivery 'queue' while a prompt ran, oldest first. */
  queuedTurns: Array<{
    id?: string
    message: string
    runtimeMode?: RuntimeMode
    images?: Array<{ url: string; mimeType?: string }>
  }>
  /** What the running or last turn was given. */
  turnInput?: TurnInput
  /** The turn a signed-out agent refused: sent on resume, or with the next message. */
  signedOut?: TurnInput
  /** Nothing queued starts until the user resumes: a turn failed (see holdQueue). */
  queueHeld: boolean
  /** Wall-clock turn-start timestamp; null when no turn is in flight. */
  turnStartedAt: number | null
  /** Accumulates chunk deltas by messageId for text and reasoning blocks. */
  assistantMessageText: Map<string, string>
  /** The first user message of the turn, used to generate a title. */
  firstUserMessage?: string
}

function noteOpenToolCall(open: Set<string>, update: SessionUpdate): void {
  if (update.sessionUpdate !== 'tool_call' && update.sessionUpdate !== 'tool_call_update') return
  if (update.status === 'completed' || update.status === 'failed') open.delete(update.toolCallId)
  else open.add(update.toolCallId)
}

/** A prompt that is only `/compact` (no images, no instructions). */
export function isCompactPrompt(prompt: ContentBlock[]): boolean {
  return prompt.length === 1 && prompt[0].type === 'text' && prompt[0].text.trim() === COMPACT_COMMAND
}

/**
 * Antigravity (1.5.28+) numbers its messages per session (`step-3`), and a
 * stored message id must be unique across chats: the second chat's `step-3`
 * was dropped as already saved.
 */
function withUniqueMessageId(params: SessionNotification): SessionNotification {
  const { update } = params
  if (update.sessionUpdate !== 'agent_message_chunk' && update.sessionUpdate !== 'agent_thought_chunk') return params
  if (!update.messageId || !/^step-\d+$/.test(update.messageId)) return params
  return { ...params, update: { ...update, messageId: `${params.sessionId}:${update.messageId}` } }
}

const FALLBACK_REPLY_KEY = '__fallback_id:agent_message_chunk'
const FALLBACK_THOUGHT_KEY = '__fallback_id:agent_thought_chunk'

/**
 * Map an ACP `SessionUpdate` into zero or more Switchboard `RuntimeEvent`s.
 *
 * Pure / exported so the unit tests don't need a live agent.
 * The adapter's `Client.sessionUpdate` handler consumes the result.
 */
export function mapSessionUpdate(
  threadId: string,
  notification: SessionNotification,
  assistantMessageText: Map<string, string>,
): RuntimeEvent[] {
  const update = notification.update
  const events: RuntimeEvent[] = []

  // Antigravity sends no message ids, so only the order separates its thought
  // summaries, its replies and its tool calls. A run ends at the other kind of
  // chunk or at a tool call; without this every thought of a turn landed in
  // one row and text after a tool joined the bubble above it.
  if (update.sessionUpdate === 'agent_thought_chunk' || update.sessionUpdate === 'tool_call')
    assistantMessageText.delete(FALLBACK_REPLY_KEY)
  if (update.sessionUpdate === 'agent_message_chunk' || update.sessionUpdate === 'tool_call')
    assistantMessageText.delete(FALLBACK_THOUGHT_KEY)

  switch (update.sessionUpdate) {
    case 'agent_message_chunk':
    case 'agent_thought_chunk': {
      const delta = textFromContent(update.content)
      if (!delta) break
      const fallbackIdKey = `__fallback_id:${update.sessionUpdate}`
      // An agent may give a reply and the thinking before it one message id;
      // thinking is its own row, so it gets its own id.
      let messageId =
        update.messageId && update.sessionUpdate === 'agent_thought_chunk'
          ? `${update.messageId}:thought`
          : update.messageId
      if (!messageId) {
        messageId = assistantMessageText.get(fallbackIdKey)
        if (!messageId) {
          messageId = `acp_msg_${update.sessionUpdate}_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`
          assistantMessageText.set(fallbackIdKey, messageId)
        }
      }

      // The accumulated copy is kept for the fallback message id bookkeeping
      // below; only the wire carries the increment, which is what keeps a long
      // reply from costing O(n^2) bytes.
      assistantMessageText.set(messageId, `${assistantMessageText.get(messageId) ?? ''}${delta}`)

      events.push({
        type: 'content',
        threadId,
        messageId,
        text: delta,
        append: true,
        streamKind: update.sessionUpdate === 'agent_thought_chunk' ? 'reasoning' : 'assistant',
      })
      break
    }

    case 'tool_call': {
      events.push({
        type: 'tool.started',
        threadId,
        toolId: update.toolCallId,
        toolName: update.title || update.kind || 'tool',
        input: update.rawInput ?? null,
      })
      break
    }

    case 'tool_call_update': {
      // Only emit `tool.completed` on terminal status. Intermediate status
      // (`pending` / `in_progress`) keeps the user-visible state inside the
      // already-emitted `tool.started` card.
      if (update.status === 'completed' || update.status === 'failed') {
        const output = stringifyOutput(update)
        const isError = update.status === 'failed' || nonZeroExit(update.rawOutput)
        const writtenPaths = isError ? [] : acpEditPaths(update)
        events.push({
          type: 'tool.completed',
          threadId,
          toolId: update.toolCallId,
          ...(output ? { output } : {}),
          ...(writtenPaths.length > 0 ? { writtenPaths } : {}),
          ...(isError ? { isError } : {}),
        })
      }
      break
    }

    case 'plan': {
      const planMarkdown = update.entries
        .map((e) => `- [${e.status === 'completed' ? 'x' : ' '}] ${e.content}`)
        .join('\n')
      events.push({
        type: 'plan.proposed',
        threadId,
        planId: `acp_plan_${Date.now()}`,
        planMarkdown,
      })
      break
    }

    case 'usage_update': {
      events.push({
        type: 'context_window',
        threadId,
        usedTokens: update.used,
        maxTokens: update.size,
        ...(update.cost?.amount !== undefined ? { costUsd: update.cost.amount } : {}),
      })
      break
    }

    case 'available_commands_update':
      // No RuntimeEvent for skill changes - adapter caches and the renderer
      // re-fetches via listSkills(). Returning [] signals "consumed".
      break

    case 'current_mode_update':
    case 'config_option_update':
    case 'session_info_update':
    case 'user_message_chunk':
      // History replay during loadSession + state-only updates we don't yet
      // surface to the renderer. Quietly consumed.
      break

    default:
      // Forward as-is into the log so we notice new wire types.
      log.debug(`unhandled sessionUpdate: ${(update as { sessionUpdate?: string }).sessionUpdate ?? 'unknown'}`)
  }

  return events
}

/** Files an ACP edit tool call wrote: its locations, plus the path its input names. */
/** A command that ran and exited non-zero: agy reports such a run_command as `completed`. */
function nonZeroExit(rawOutput: unknown): boolean {
  if (typeof rawOutput !== 'object' || rawOutput === null) return false
  const { exit_code, exitCode } = rawOutput as { exit_code?: unknown; exitCode?: unknown }
  const code = exit_code ?? exitCode
  return typeof code === 'number' && code !== 0
}

function acpEditPaths(update: SessionUpdate & { sessionUpdate: 'tool_call_update' }): string[] {
  if (update.kind !== 'edit') return []
  const input = (typeof update.rawInput === 'object' && update.rawInput !== null ? update.rawInput : {}) as Record<
    string,
    unknown
  >
  return [
    ...(update.locations ?? []).map((l) => l.path),
    ...(typeof input.filePath === 'string' ? [input.filePath] : []),
  ]
}

/** Pluck the displayable text out of an ACP ContentBlock. */
function textFromContent(content: ContentBlock): string {
  if (content.type === 'text') return content.text ?? ''
  if (content.type === 'resource') {
    const r = content.resource as { text?: string } | undefined
    return r?.text ?? ''
  }
  return ''
}

/** Convert tool-call output blocks into a single string for the UI. */
function stringifyOutput(update: SessionUpdate & { sessionUpdate: 'tool_call_update' }): string | null {
  if (typeof update.rawOutput === 'string') return update.rawOutput
  if (update.content && update.content.length > 0) {
    const parts: string[] = []
    for (const block of update.content) {
      if (block.type === 'content' && block.content.type === 'text') {
        parts.push(block.content.text)
      } else if (block.type === 'diff') {
        parts.push(block.newText ?? '')
      }
    }
    if (parts.length > 0) return parts.join('\n')
  }
  if (update.rawOutput !== undefined && update.rawOutput !== null) {
    try {
      return JSON.stringify(update.rawOutput, null, 2)
    } catch (err) {
      log.debug('failed to stringify ACP tool output', { err })
      return String(update.rawOutput)
    }
  }
  return null
}

/**
 * Convert an `available_commands_update` payload into Switchboard skills.
 * Exported pure for unit tests.
 */
export function mapAvailableCommands(
  commands: AvailableCommand[],
  source: AcpProviderKind = 'opencode',
): ProviderSkill[] {
  const out: ProviderSkill[] = []
  const seen = new Set<string>()
  for (const cmd of commands) {
    const name = cmd.name?.replace(/^\$/, '').replace(/^\//, '').trim()
    if (!name || seen.has(name.toLowerCase())) continue
    seen.add(name.toLowerCase())
    out.push({
      name,
      ...(cmd.description ? { description: cmd.description } : {}),
      source,
    })
  }
  return out
}

/**
 * Pick the allow/reject option ids out of an ACP permission request.
 * ACP describes options via `kind` ("allow_once" | "allow_always" |
 * "reject_once") so the client can render labels itself.
 */
export function pickPermissionOptions(options: RequestPermissionRequest['options']): {
  allow: string | null
  reject: string | null
} {
  // Once-only first: an "always" grant persists in the agent and would skip
  // Switchboard's runtime mode on later calls.
  let allow: string | null =
    options.find((o) => o.kind === 'allow_once')?.optionId ??
    options.find((o) => o.kind === 'allow_always')?.optionId ??
    null
  let reject: string | null =
    options.find((o) => o.kind === 'reject_once')?.optionId ??
    options.find((o) => o.kind === 'reject_always')?.optionId ??
    null
  // Fall back to first/last when kinds aren't tagged as expected. A deny never
  // falls back to an allow option: with none to pick, it cancels.
  if (!allow && options.length > 0) allow = options[0].optionId
  const last = options.at(-1)
  if (!reject && options.length > 1 && last && last.kind !== 'allow_once' && last.kind !== 'allow_always')
    reject = last.optionId
  return { allow, reject }
}

/**
 * True when the request is the agent asking the user a question, with the
 * answers as options (Antigravity sends its questions this way, with a
 * `toolCallId` starting `interaction_`).
 */
export function isAgentQuestion(req: RequestPermissionRequest): boolean {
  return req.toolCall.toolCallId.startsWith('interaction_')
}

/**
 * True when the options are a real allow and a real reject, so the policy
 * may answer the request alone. Anything else (untagged options, or only
 * allow options, which may be answers to a question) goes to the user.
 */
export function canAutoAnswer(options: RequestPermissionRequest['options']): boolean {
  return (
    options.some((o) => o.kind === 'allow_once' || o.kind === 'allow_always') &&
    options.some((o) => o.kind === 'reject_once' || o.kind === 'reject_always')
  )
}

type ToolCallFields = { title?: string | null; kind?: string | null; rawInput?: unknown }
const TOOL_CALLS_KEPT = 200

/** Remembers the title, kind and input of each tool call the agent announced. */
export function noteToolCall(seen: Map<string, ToolCallFields>, update: SessionUpdate): void {
  if (update.sessionUpdate !== 'tool_call' && update.sessionUpdate !== 'tool_call_update') return
  const { title, kind, rawInput } = update
  const fields = { ...seen.get(update.toolCallId) }
  if (title) fields.title = title
  if (kind) fields.kind = kind
  if (rawInput !== undefined) fields.rawInput = rawInput
  seen.delete(update.toolCallId)
  seen.set(update.toolCallId, fields)
  // ponytail: oldest-first drop at a fixed count, plenty for the calls one approval can refer to.
  if (seen.size > TOOL_CALLS_KEPT) seen.delete(seen.keys().next().value!)
}

/**
 * Antigravity's `session/request_permission` leaves `kind`, `rawInput` and
 * `title` out of its toolCall; they come from the earlier `tool_call` with
 * the same id.
 */
export function withSeenToolCall(
  toolCall: RequestPermissionRequest['toolCall'],
  seen: Map<string, ToolCallFields>,
): RequestPermissionRequest['toolCall'] {
  const earlier = seen.get(toolCall.toolCallId)
  if (!earlier) return toolCall
  return {
    ...toolCall,
    title: toolCall.title || earlier.title,
    kind: (toolCall.kind || earlier.kind) as typeof toolCall.kind,
    rawInput: toolCall.rawInput ?? earlier.rawInput,
  }
}

/** The approval card's detail: the tool input, or the call itself when it has none. */
export function permissionDetail(toolCall: RequestPermissionRequest['toolCall']): string {
  const { rawInput, title, kind } = toolCall
  return approvalDetail(rawInput ?? { title, kind })
}

/** Derive a stable tool name string from the agent's permission request. */
function toolNameFromPermission(req: RequestPermissionRequest): string {
  const tc = req.toolCall as { title?: string; kind?: string } | undefined
  return tc?.title || tc?.kind || 'tool'
}

/** Plain prep for an agent with no config of its own to read. */
function defaultSessionPrep(env: Record<string, string>): AcpSessionPrep {
  return {
    env,
    mcpServerNames: [],
    autoAllowSwitchboardTool: () => false,
    displayToolName: (toolName) => toolName,
  }
}

function isWaitingForPermissionOrQuestionError(err: unknown): boolean {
  const msg = errorText(err)
  return /waiting for a permission or question answer/i.test(msg)
}

function buildPromptBlocks(message: string, images?: Array<{ url: string; mimeType?: string }>): ContentBlock[] {
  const prompt: ContentBlock[] = []
  if (message && message.length > 0) {
    prompt.push({ type: 'text', text: message })
  }
  if (images && images.length > 0) {
    for (const img of images) {
      const { mimeType, data } = parseImageInput(img)
      if (data) {
        prompt.push({ type: 'image', mimeType: mimeType ?? 'image/png', data })
      } else if (img.url) {
        prompt.push({ type: 'image', mimeType: mimeType ?? 'image/png', uri: img.url, data: '' })
      }
    }
  }
  return prompt
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

/**
 * Plain words for a turn refused because its model was retired: an HTTP 410
 * whose text says end of life or no longer available. Null for anything else,
 * a 410 about something other than a model included.
 */
export function retiredModelText(message: string): string | null {
  if (!/"status"\s*:\s*410\b/.test(message)) return null
  if (!/\bmodel\b/i.test(message) || !/reached its end of life|no longer available/i.test(message)) return null
  const model = /\bmodel '([^'\s]+)'/i.exec(message)?.[1]
  return `${model ? `The model ${model}` : 'This model'} is no longer available. Pick another one in the model menu.`
}

/**
 * OpenCode 2.x streams a subagent's (child session's) updates into the
 * parent's session, tagged `_meta["opencode/child-session"]`. Its text would
 * run into the parent's own message, so it is dropped; the subagent's answer
 * still arrives as its tool call's result, and its tool calls stay visible.
 */
export function isChildSessionText(update: SessionUpdate): boolean {
  if (update.sessionUpdate !== 'agent_message_chunk' && update.sessionUpdate !== 'agent_thought_chunk') return false
  return update._meta?.['opencode/child-session'] != null
}

/**
 * Ceiling on the whole ACP handshake: `initialize` through `resumeSession`
 * or `newSession`. An agent binary that does an interactive first-run or
 * sign-in step instead of speaking ACP never answers these calls, which
 * without a deadline leaves the session in 'connecting' forever with no
 * error. Same shared `withTimeout` codex-adapter uses for its own
 * `initialize` RPC (`INIT_TIMEOUT_MS`, 30s) - ACP's is longer because it
 * also covers resume/new-session, and because OpenCode's free tier can take
 * up to a few minutes to cold-boot (see AGENTS.md).
 * ponytail: 3 minutes matches that documented OpenCode cold-boot ceiling,
 * so a slow but real first boot still finishes inside it.
 */
export const ACP_HANDSHAKE_TIMEOUT_MS = 180_000
/** After a Stop the agent has this long to end the turn before it is killed. */
export const STOP_DEADLINE_MS = 3_000
/** Once no turn runs, an open steer request has this long to be settled before its message is queued. */
export const STEER_DEADLINE_MS = 10_000
const ACP_HANDSHAKE_OP = 'ACP handshake'
/** Matches the error `withTimeout` produces for `ACP_HANDSHAKE_OP` - mirrors `updater-error.ts`'s `CHECK_TIMEOUT_RE`. */
const ACP_HANDSHAKE_TIMEOUT_RE = new RegExp(`^${ACP_HANDSHAKE_OP} timed out after \\d+ms$`)

/**
 * One ACP agent, driven by its launch config. The registry holds one
 * instance per agent kind; each keeps a long-lived child per session.
 */
export class AcpAdapter implements ProviderAdapter {
  readonly provider: AcpProviderKind
  promoteQueuedTurn?: (threadId: string, queuedId: string) => Promise<boolean>
  private sessions = new Map<string, ActiveSession>()

  constructor(private readonly config: AcpLaunchConfig) {
    this.provider = config.provider
    if (config.steersWithPrompt) {
      this.promoteQueuedTurn = (threadId, queuedId) => this.promoteQueuedTurnImpl(threadId, queuedId)
    }
  }

  async isAvailable(): Promise<boolean> {
    return this.config.findBinary() !== null
  }

  async startSession(opts: SessionStartOpts, onEvent: (event: RuntimeEvent) => void): Promise<ProviderSession> {
    const { config } = this
    const binPath = config.findBinary(opts.instanceId)
    if (!binPath) throw new Error(config.notFoundMessage)

    // Provider-instance env vars (API keys and the like) overlay the config's
    // own layers, so per-instance keys win.
    const overlay: Record<string, string> = {}
    for (const [k, v] of Object.entries(opts.resolvedEnv ?? {})) {
      if (v.length > 0) overlay[k] = v
    }
    const baseEnv = config.buildEnv(overlay)
    // Before any session state exists, so a refused binary leaves nothing to clean up.
    const preflight = await config.preflight?.(binPath, baseEnv, opts.cwd)

    const session: ProviderSession = {
      threadId: opts.threadId,
      provider: this.provider,
      status: 'connecting',
      model: opts.model,
      runtimeMode: opts.runtimeMode ?? 'sandbox',
      cwd: opts.cwd,
      createdAt: Date.now(),
      instanceId: opts.instanceId,
    }

    const switchboardMcpToolNames = opts.switchboardMcp?.toolNames ? new Set(opts.switchboardMcp.toolNames) : null
    const parked = this.sessions.get(opts.threadId)
    const parkedSessionId = parked?.parked && parked.session.instanceId === opts.instanceId ? parked.sessionId : null
    const active: ActiveSession = {
      session,
      startOpts: opts,
      onEvent,
      binPath,
      canSteer: false,
      portableHistory: opts.portableHistory,
      child: null,
      connection: null,
      sessionId: null,
      switchboardMcp: !!opts.switchboardMcp,
      switchboardMcpToolNames,
      prep: defaultSessionPrep(baseEnv),
      advertisedModes: null,
      currentModeId: null,
      modelConfigId: null,
      knownModels: opts.knownModels ?? [],
      effortConfigId: preflight?.effortConfigId ?? null,
      modelChangeSeq: 0,
      modelChange: Promise.resolve(),
      pendingPermissions: new Map(),
      toolCalls: new Map(),
      openToolCalls: new Set(),
      askedToolCalls: new Set(),
      sentSteers: [],
      canResume: false,
      skills: [],
      availableModels: [],
      inFlightPrompt: null,
      promptSeq: 0,
      livePromptSeqs: new Set(),
      replyOpen: false,
      heldSteers: [],
      steerIdSeq: 0,
      steerEpoch: 0,
      closedMessageIds: new Set(),
      turnFailed: false,
      drainingQueue: false,
      startingPrompt: false,
      queuedTurns: [],
      queueHeld: false,
      turnStartedAt: null,
      assistantMessageText: new Map(),
    }
    this.sessions.set(opts.threadId, active)

    onEvent({ type: 'status', threadId: opts.threadId, status: 'connecting' })

    if (config.prepareSession) {
      active.prep = await config.prepareSession({
        cwd: opts.cwd,
        env: baseEnv,
        runtimeMode: session.runtimeMode,
        switchboardMcp: active.switchboardMcp,
        switchboardMcpToolNames: active.switchboardMcpToolNames,
      })
    }

    // `cross-spawn`, not `child_process.spawn` directly: every generic ACP
    // agent (gemini, vibe-acp, cline, copilot) is a global npm/uv install,
    // and on Windows those resolve to a `.cmd`/`.bat` shim that plain
    // `spawn()` cannot execute without a shell. cross-spawn detects that
    // case itself and launches through `cmd.exe` with each argument quoted
    // and shell metacharacters escaped, so a cwd or arg containing spaces or
    // `&`/`|`/`"` cannot break the command line or inject one. It is an
    // exact passthrough to `child_process.spawn` on macOS/Linux.
    const spawnCwd = config.spawnCwd?.(opts.instanceId) ?? opts.cwd
    const child = spawn(binPath, preflight?.args ?? config.args(opts.cwd, opts.instanceId), {
      cwd: spawnCwd,
      stdio: ['pipe', 'pipe', 'pipe'],
      env: markAgentSpawnEnv({ ...active.prep.env, ...preflight?.env }),
    }) as ChildProcessWithoutNullStreams
    active.child = child
    log.info(`spawned ${this.provider} acp pid=${child.pid} cwd=${spawnCwd}`)

    const stderrLines = new LogLines((text) => log.info(`${this.provider} acp stderr: ${truncate(text)}`))
    child.stderr.on('data', (data: Buffer) => stderrLines.push(data.toString()))

    child.on('close', (code) => {
      stderrLines.end()
      log.info(`${this.provider} acp exited: code=${code} threadId=${opts.threadId}`)
      active.stopStatusWatch?.()
      // `endStuckTurn` already ended the turn and keeps the queue for the next process.
      if (active.parked) return
      const wasActive = active.child !== null
      active.child = null
      active.connection = null
      // Reject any pending permissions so the UI doesn't hang
      for (const [reqId, pending] of active.pendingPermissions) {
        pending.resolve({ outcome: { outcome: 'cancelled' } })
        active.onEvent(
          pending.answers
            ? { type: 'request.expired', threadId: opts.threadId, requestId: reqId, reason: `${config.label} exited.` }
            : { type: 'request.closed', threadId: opts.threadId, requestId: reqId, decision: 'deny' },
        )
      }
      active.pendingPermissions.clear()
      active.livePromptSeqs.clear()
      this.moveSteersToQueue(opts.threadId, active)
      active.replyOpen = false
      this.dropQueuedOnExit(opts.threadId, active)
      if (wasActive) {
        active.session.status = code === 0 ? 'stopped' : 'error'
        onEvent({ type: 'status', threadId: opts.threadId, status: active.session.status })
      }
    })

    child.on('error', (err) => {
      log.error(`${this.provider} acp spawn error: ${err.message}`)
      active.session.status = 'error'
      onEvent({ type: 'error', threadId: opts.threadId, message: err.message })
      onEvent({ type: 'status', threadId: opts.threadId, status: 'error' })
    })

    const connection = new AcpConnection(this.makeClient(opts.threadId), child.stdin, child.stdout)
    active.connection = connection

    try {
      const { newSession, resumeId } = await withTimeout(
        (async () => {
          const init = await connection.initialize(acpInitializeRequest(config, true))
          const canSteer = config.steersWithPrompt?.(init) === true
          active.canSteer = canSteer
          session.canSteer = canSteer
          log.info(
            `acp initialize: protocolVersion=${init.protocolVersion} agent=${init.agentInfo?.name ?? 'unknown'} ${init.agentInfo?.version ?? ''} systemPrompt=${init.agentCapabilities?.sessionCapabilities?.systemPrompt ? 'yes' : 'no'} canSteer=${canSteer}`,
          )
          if (init.protocolVersion !== ACP_PROTOCOL_VERSION)
            log.warn(
              `${this.provider} acp answered protocol version ${init.protocolVersion}; speaking ${ACP_PROTOCOL_VERSION}`,
            )
          const missing = missingCapabilities(init.agentCapabilities, config.expectedCapabilities)
          if (missing.length > 0)
            log.warn(`${this.provider} acp does not advertise expected capabilities: ${missing.join(', ')}`)
          const authMethodId = config.authMethodId?.(active.prep.env)
          if (authMethodId && init.authMethods?.some((method) => method.id === authMethodId)) {
            await connection.authenticate({ methodId: authMethodId })
            log.info(`acp authenticate: ${authMethodId}`)
          }

          // The agent also loads the MCP servers in the user's own config.
          const mcpServers = uniqueAcpMcpServers(
            opts.switchboardMcp ? [acpSwitchboardMcpServer(opts.switchboardMcp)] : [],
          )
          const systemPrompt = acpSystemPromptFields(init.agentCapabilities, opts.switchboardMcp?.instructions)
          // The session this chat last ran (or a native fork's), when the agent
          // can resume one; otherwise a new session, which starts without the
          // chat's earlier context.
          const loads =
            !init.agentCapabilities?.sessionCapabilities?.resume &&
            config.resumeWithLoad === true &&
            init.agentCapabilities?.loadSession === true
          const canResume = loads || Boolean(init.agentCapabilities?.sessionCapabilities?.resume)
          active.canResume = canResume
          const resumeId = canResume ? (parkedSessionId ?? this.resumeTarget(opts)) : null
          // An agent that cannot resume starts this chat's next session blind.
          if (!canResume && (parkedSessionId ?? this.resumeTarget(opts))) active.needsVisibleHistory = true
          let newSession:
            | (Pick<NewSessionResponse, 'sessionId' | 'modes' | 'configOptions'> & { models: AcpModelInfo[] | null })
            | null = null
          if (resumeId) {
            try {
              const request = { sessionId: resumeId, cwd: opts.cwd, mcpServers, ...systemPrompt }
              active.replaying = loads
              const resumed = await (loads ? connection.loadSession(request) : connection.resumeSession(request))
              newSession = {
                sessionId: resumeId,
                models: legacyModelCatalog(resumed),
                modes: resumed?.modes,
                configOptions: resumed?.configOptions,
              }
              active.resumed = true
            } catch (err) {
              if (needsSignIn(err)) throw err
              const reason = errorText(err)
              log.warn(`acp resumeSession ${resumeId} failed, starting a new session: ${reason}`)
              active.needsVisibleHistory = true
              onEvent({
                type: 'error',
                threadId: opts.threadId,
                message: `Could not resume ${config.label} session ${resumeId}; this chat continues in a new session with the visible conversation as context. ${reason}`,
              })
            } finally {
              active.replaying = false
            }
          }
          if (!newSession) {
            const created = await this.newSessionWith(connection, { cwd: opts.cwd, mcpServers }, systemPrompt)
            newSession = { ...created, models: legacyModelCatalog(created) }
          }
          return { newSession, resumeId }
        })(),
        ACP_HANDSHAKE_TIMEOUT_MS,
        ACP_HANDSHAKE_OP,
      )
      active.sessionId = newSession.sessionId
      session.sessionId = newSession.sessionId
      log.info(`acp ${resumeId === newSession.sessionId ? 'resumeSession' : 'newSession'}: ${newSession.sessionId}`)
      onEvent({ type: 'session', threadId: opts.threadId, sessionId: newSession.sessionId })

      // Capture the initial model catalog: `models` when the agent sends it,
      // else a model picker among its config options.
      const legacyModels = config.modelsFromConfig ? null : newSession.models
      const configModels = legacyModels ? null : modelsFromConfigOptions(newSession.configOptions)
      if (legacyModels) {
        active.availableModels = legacyModels
      } else if (configModels) {
        active.availableModels = configModels.models
        active.modelConfigId = configModels.configId
        // With no model to push, the starting model's variants go out now.
        if (!opts.model) this.publishConfigEffort(opts.threadId, active, configModels.current, newSession.configOptions)
      }
      await this.pinOptions(active, newSession.configOptions)
      active.advertisedModes = newSession.modes ?? null
      active.currentModeId = newSession.modes?.currentModeId ?? null

      // If caller supplied a model, push it now so the agent uses it on the
      // first prompt. OpenCode's set_model returns _meta with variant info we
      // forward to the renderer.
      if (opts.model && opts.model.length > 0) {
        try {
          await this.applyModel(opts.threadId, opts.model)
        } catch (err) {
          log.warn(`acp setModel failed at start: ${err instanceof Error ? err.message : String(err)}`)
        }
      }

      // Push the initial mode when it differs from the one the session starts in.
      const acpMode = acpModeFor(this.modeIds(active), session.runtimeMode)
      const startsIn = config.modes.kind === 'fixed' ? config.modes.other : active.currentModeId
      if (acpMode && acpMode !== startsIn) await this.applyMode(active, acpMode)

      active.stopStatusWatch = preflight?.watchStatus?.(
        (notice) => this.onLimitNotice(opts.threadId, active, notice),
        (notice) => this.onCompactionNotice(opts.threadId, active, notice),
      )
      active.session.status = 'idle'
      onEvent({ type: 'status', threadId: opts.threadId, status: 'idle' })
    } catch (err) {
      log.error(`acp init/newSession failed: ${errorText(err)}`)
      active.session.status = 'error'
      const { signedOut, hint } = this.signInFailure(active, err)
      const timedOut = err instanceof Error && ACP_HANDSHAKE_TIMEOUT_RE.test(err.message)
      const message = timedOut
        ? `${config.label} did not answer over ACP within ${ACP_HANDSHAKE_TIMEOUT_MS / 1000}s. Run it once in a terminal to finish any first-run or sign-in step, then try again.`
        : `${config.label} ACP init failed: ${errorText(err)}${hint}`
      onEvent({
        type: 'error',
        threadId: opts.threadId,
        message,
        ...(signedOut ? { signedOut: true as const } : {}),
      })
      onEvent({ type: 'status', threadId: opts.threadId, status: 'error' })
      // Tear down the child so the user can retry cleanly
      try {
        child.kill('SIGTERM')
      } catch (killErr) {
        log.debug(`SIGTERM on ${this.provider} child failed during init cleanup`, { threadId: opts.threadId, killErr })
      }
      active.child = null
      active.connection = null
      this.sessions.delete(opts.threadId)
      throw new Error(message)
    }

    return session
  }

  /**
   * `session/new` with the system prompt. An agent may refuse one it advertised
   * but cannot apply (`-32602`); the chat then starts without it, as it would
   * have before the capability existed.
   */
  private async newSessionWith(
    connection: AcpConnection,
    request: NewSessionRequest,
    systemPrompt: ReturnType<typeof acpSystemPromptFields>,
  ): Promise<NewSessionResponse> {
    if (!systemPrompt) return connection.newSession(request)
    try {
      return await connection.newSession({ ...request, ...systemPrompt })
    } catch (err) {
      if (!(err instanceof RequestError && err.code === ACP_INVALID_PARAMS)) throw err
      log.warn(`${this.provider} acp refused the system prompt, starting without it: ${errorText(err)}`)
      return connection.newSession(request)
    }
  }

  /**
   * The session, started again first when a Stop had to kill its agent. It
   * resumes the same agent session, with the queue and settings it had.
   */
  private async liveSession(threadId: string): Promise<ActiveSession | undefined> {
    const old = this.sessions.get(threadId)
    if (!old?.parked) return old
    old.reviving ??= this.revive(threadId, old).finally(() => {
      old.reviving = undefined
    })
    return old.reviving
  }

  private async revive(threadId: string, old: ActiveSession): Promise<ActiveSession> {
    log.info(`starting ${this.provider} again after a forced stop: ${threadId}`)
    let starting = true
    const opts = { ...old.startOpts, model: old.session.model, runtimeMode: old.session.runtimeMode }
    try {
      await this.startSession(opts, (event) => {
        // The chat already has a session; the turn about to start says it runs.
        if (starting && event.type === 'status' && event.status !== 'error') return
        old.onEvent(event)
      })
    } catch (err) {
      // Kept, so the next message tries again, unless the chat was closed meanwhile.
      if (!this.sessions.has(threadId) && old.parked) this.sessions.set(threadId, old)
      throw err
    } finally {
      starting = false
    }
    const active = this.sessions.get(threadId)
    if (!active) throw new TurnNotAcceptedError(`${this.config.label} session was closed`)
    active.queuedTurns.unshift(...old.queuedTurns.splice(0))
    active.queueHeld = old.queueHeld
    active.firstUserMessage = old.firstUserMessage
    active.costCountedUsd = old.costCountedUsd
    active.signedOut = old.signedOut
    return active
  }

  /**
   * Whether a login would repair this refusal, and what to tell the user. An
   * account that runs on its own key has no login to renew.
   */
  private signInFailure(active: ActiveSession, err: unknown): { signedOut: boolean; hint: string } {
    if (!needsSignIn(err)) return { signedOut: false, hint: '' }
    const ownKey = this.config.ownKeyHint?.(Object.keys(active.startOpts.resolvedEnv ?? {}))
    if (ownKey) return { signedOut: false, hint: ` ${ownKey}` }
    if (this.config.authMethodId?.(active.prep.env)) return { signedOut: false, hint: '' }
    return { signedOut: true, hint: ` ${this.config.signInHint}` }
  }

  private resumeTarget(opts: SessionStartOpts): string | null {
    try {
      const segment = resolveResumeSegment(opts.threadId, this.provider, opts.instanceId)
      // Instances can keep sessions in different data dirs, so never cross one.
      if (!segment || segment.provider_instance_id !== (opts.instanceId ?? null)) return null
      return segment.provider_session_id
    } catch (err) {
      log.warn(`resolveResumeSegment failed - starting a new ${this.config.label} session`, {
        threadId: opts.threadId,
        err,
      })
      return null
    }
  }

  /**
   * Start the oldest queued message, with the ones behind it that can join it
   * (`takeQueuedBatch`), as one prompt. The slot stays reserved until its prompt
   * is in flight; one that cannot start is reported and resolved with a
   * turn.completed (which the registry counts), and the next one is tried.
   */
  private drainQueued(threadId: string, active: ActiveSession): void {
    // A steer that comes back was sent before anything in the queue, so it goes first.
    if (active.sentSteers.length > 0) {
      active.drainingQueue = false
      this.armSteerDeadline(threadId, active)
      return
    }
    const batch = active.queueHeld ? null : takeQueuedBatch(active.queuedTurns)
    if (!batch) {
      active.drainingQueue = false
      return
    }
    const { turn: next, joined } = batch
    active.drainingQueue = true
    if (next.id) active.onEvent({ type: 'turn.dequeued', threadId, messageId: next.id, reason: 'started' })
    this.deliverTurn(threadId, next.message, next.runtimeMode, next.images, undefined, undefined, true).then(
      () => {
        active.drainingQueue = false
        for (const t of joined)
          if (t.id) active.onEvent({ type: 'turn.dequeued', threadId, messageId: t.id, reason: 'promoted' })
      },
      (err: unknown) => {
        active.queuedTurns.unshift(...joined)
        const reason = err instanceof Error ? err.message : String(err)
        log.warn(`queued ${this.provider} turn failed to start for ${threadId}: ${reason}`)
        active.onEvent({ type: 'error', threadId, message: `A queued message could not be sent: ${reason}` })
        if (next.id)
          active.onEvent({ type: 'turn.dequeued', threadId, messageId: next.id, reason: 'failed', error: reason })
        active.onEvent({ type: 'turn.completed', threadId })
        // The next one would most likely fail the same way.
        this.holdQueue(threadId, active, 'A queued message could not be sent.')
        this.drainQueued(threadId, active)
      },
    )
  }

  /**
   * Stop starting queued messages after a failed turn: the next one would
   * run straight into the same failure. The user resumes or cancels them.
   */
  private holdQueue(threadId: string, active: ActiveSession, reason: string): void {
    if (active.sentSteers.length > 0) active.steerHoldReason = reason
    if (active.queueHeld || active.queuedTurns.length === 0) return
    active.queueHeld = true
    log.info(`holding ${active.queuedTurns.length} queued message(s) on ${threadId}: ${reason}`)
    active.onEvent({ type: 'turn.queue-held', threadId, held: true, reason })
  }

  async resumeQueuedTurns(threadId: string): Promise<boolean> {
    const current = this.sessions.get(threadId)
    if (!current?.queueHeld && !current?.signedOut) return false
    const active = await this.liveSession(threadId)
    const kept = active?.signedOut
    if (active && kept && active.inFlightPrompt === null && !active.startingPrompt && !active.drainingQueue) {
      active.signedOut = undefined
      if (active.queueHeld) {
        active.queueHeld = false
        active.onEvent({ type: 'turn.queue-held', threadId, held: false })
      }
      active.onEvent({ type: 'status', threadId, status: 'running', newTurn: true })
      try {
        await this.deliverTurn(threadId, kept.message, undefined, kept.images, undefined, undefined, true)
      } catch (err) {
        active.signedOut = kept
        active.onEvent({ type: 'turn.completed', threadId })
        this.holdQueue(threadId, active, 'Your message could not be sent.')
        throw err
      }
      return true
    }
    if (!active?.queueHeld) return false
    active.queueHeld = false
    active.steerHoldReason = undefined
    active.onEvent({ type: 'turn.queue-held', threadId, held: false })
    if (
      active.inFlightPrompt === null &&
      (active.livePromptSeqs?.size ?? 0) === 0 &&
      !active.startingPrompt &&
      !active.drainingQueue
    )
      this.drainQueued(threadId, active)
    return true
  }

  async sendTurn(
    threadId: string,
    message: string,
    runtimeMode?: RuntimeMode,
    images?: Array<{ url: string; mimeType?: string }>,
    delivery?: TurnDelivery,
    queuedId?: string,
  ): Promise<void> {
    await this.liveSession(threadId)
    return this.deliverTurn(threadId, message, runtimeMode, images, delivery, queuedId, false)
  }

  /**
   * The process is gone, so nothing queued can run. Announce each message as
   * dropped and end its accepted turn, so the registry does not wait on it.
   */
  private dropQueuedOnExit(threadId: string, active: ActiveSession): void {
    const dropped = active.queuedTurns.splice(0)
    if (dropped.length === 0) return
    log.warn(`dropping ${dropped.length} queued message(s): the process exited before they ran`, { threadId })
    active.onEvent({
      type: 'error',
      threadId,
      message: `${dropped.length === 1 ? 'A queued message was' : `${dropped.length} queued messages were`} not sent because the session stopped. Send again.`,
    })
    for (const turn of dropped) {
      if (turn.id) active.onEvent({ type: 'turn.dequeued', threadId, messageId: turn.id, reason: 'dropped' })
      active.onEvent({ type: 'turn.completed', threadId })
    }
  }

  /** Take back a held message before it runs. */
  async cancelQueuedTurn(threadId: string, queuedId: string): Promise<boolean> {
    const active = this.sessions.get(threadId)
    const index = active?.queuedTurns.findIndex((turn) => turn.id === queuedId) ?? -1
    if (!active || index < 0) return false
    active.queuedTurns.splice(index, 1)
    active.onEvent({ type: 'turn.dequeued', threadId, messageId: queuedId, reason: 'cancelled' })
    return true
  }

  /**
   * Steer a queued message into the running turn now (only exposed on launch
   * configs with `steersWithPrompt`, and gated on `initialize` version).
   */
  private async promoteQueuedTurnImpl(threadId: string, queuedId: string): Promise<boolean> {
    const active = this.sessions.get(threadId)
    if (!active?.canSteer) return false
    if (active.pendingPermissions.size > 0) {
      throw new Error('Answer the open approval or question before sending now.')
    }
    const index = active.queuedTurns.findIndex((turn) => turn.id === queuedId)
    if (index < 0 || (active.livePromptSeqs.size === 0 && !active.startingPrompt)) return false
    const [turn] = active.queuedTurns.splice(index, 1)
    try {
      this.steerTurn(threadId, active, {
        id: turn.id ?? queuedId,
        message: turn.message,
        runtimeMode: turn.runtimeMode,
        images: turn.images,
        queuedAt: Date.now(),
      })
    } catch (err) {
      active.queuedTurns.splice(Math.min(index, active.queuedTurns.length), 0, turn)
      throw err
    }
    active.onEvent({ type: 'turn.dequeued', threadId, messageId: queuedId, reason: 'promoted' })
    return true
  }

  canSteerSession(threadId: string): boolean {
    return this.sessions.get(threadId)?.canSteer === true
  }

  hasPendingRequest(threadId: string): boolean {
    return (this.sessions.get(threadId)?.pendingPermissions.size ?? 0) > 0
  }

  private closeAssistantMessages(active: ActiveSession): void {
    for (const key of active.assistantMessageText.keys()) {
      if (!key.startsWith('__fallback_id:')) active.closedMessageIds.add(key)
    }
    active.assistantMessageText.delete(FALLBACK_REPLY_KEY)
    active.assistantMessageText.delete(FALLBACK_THOUGHT_KEY)
    active.steerEpoch += 1
  }

  private nextSteerId(active: ActiveSession): string {
    active.steerIdSeq = (active.steerIdSeq ?? 0) + 1
    return `steer_${Date.now()}_${active.steerIdSeq}`
  }

  /** Move any held steers to the head of the queue. */
  private moveHeldSteersToQueue(threadId: string, active: ActiveSession): number {
    const held = active.heldSteers?.splice(0) ?? []
    this.queueSteersFirst(threadId, active, held)
    return held.length
  }

  /** The agent will settle no request any more: every steer it did not confirm goes to the head of the queue. */
  private moveSteersToQueue(threadId: string, active: ActiveSession): void {
    this.moveHeldSteersToQueue(threadId, active)
    this.queueSentSteers(threadId, active)
  }

  private queueSentSteers(threadId: string, active: ActiveSession): void {
    clearTimeout(active.steerDeadline)
    active.steerDeadline = undefined
    const steers = active.sentSteers.splice(0).map((sent) => sent.steer)
    const reason = active.steerHoldReason
    active.steerHoldReason = undefined
    if (steers.length === 0) return
    this.queueSteersFirst(threadId, active, steers)
    if (reason) this.holdQueue(threadId, active, reason)
  }

  /**
   * Put steers the running turn did not take ahead of later queued messages,
   * announcing each with `turn.queued` so clients and the registry can show,
   * cancel, resume or mark them not-sent instead of silently dropping them.
   */
  private queueSteersFirst(threadId: string, active: ActiveSession, steers: HeldSteer[]): void {
    if (steers.length === 0) return
    if (active.queuedTurns.length === 0 && active.queueHeld) {
      active.queueHeld = false
      active.onEvent({ type: 'turn.queue-held', threadId, held: false })
    }
    active.queuedTurns.unshift(
      ...steers.map(({ id, message, runtimeMode, images }) => ({ id, message, runtimeMode, images })),
    )
    for (const steer of steers) {
      active.onEvent({
        type: 'turn.queued',
        threadId,
        messageId: steer.id,
        text: stripSenderLine(steer.message),
        queuedAt: steer.queuedAt,
        newTurn: true,
      })
    }
  }

  /**
   * Send a mid-turn steer, or hold it until `usage_update` ends the streaming
   * reply so the prior reply finishes cleanly before the steer's answer starts.
   * An agent with `steerMidReply` gets it at once: OpenCode sends
   * `usage_update` only at the turn's end, so a held steer would miss the turn.
   */
  private steerTurn(threadId: string, active: ActiveSession, steer: HeldSteer): void {
    active.heldSteers ??= []
    if ((active.replyOpen && !this.config.steerMidReply) || active.startingPrompt || active.heldSteers.length > 0) {
      active.heldSteers.push(steer)
      return
    }
    this.sendSteer(threadId, active, steer)
  }

  private sendSteer(threadId: string, active: ActiveSession, steer: HeldSteer): void {
    this.closeAssistantMessages(active)
    if (this.config.steerRequest) void this.requestSteer(threadId, active, steer)
    else this.dispatchPrompt(threadId, active, buildPromptBlocks(steer.message, steer.images), true, false, steer)
  }

  /**
   * Steer with `_session/steering`: the message joins the running turn, which
   * keeps its one prompt and its one end. When no turn can take it any more
   * the agent hands it back (`promptRequired`), and it runs as a turn of its own.
   */
  private async requestSteer(threadId: string, active: ActiveSession, steer: HeldSteer): Promise<void> {
    const { connection, sessionId } = active
    const sent: SentSteer = { steer, refused: false }
    active.sentSteers.push(sent)
    let injected = false
    try {
      const res = await connection?.request<{ outcome?: string } | null>('_session/steering', {
        sessionId,
        prompt: buildPromptBlocks(steer.message, steer.images),
        _meta: { steering: { idleBehavior: 'promptRequired' } },
      })
      injected = res?.outcome === 'injected'
      if (!injected) log.info(`acp steer not taken (${res?.outcome ?? 'no outcome'}); queueing it: ${threadId}`)
    } catch (err) {
      log.warn(`acp steer failed; queueing it: ${errorText(err)}`)
    }
    const index = active.sentSteers.indexOf(sent)
    // Already back in the queue: the agent was stopped, or answered too late.
    if (index < 0) return
    if (injected) active.sentSteers.splice(index, 1)
    else sent.refused = true
    if (active.sentSteers.some((other) => !other.refused)) return
    this.settleSteers(threadId, active)
  }

  /** Every steer is settled: queue the ones handed back, and start the queue if no turn runs. */
  private settleSteers(threadId: string, active: ActiveSession): void {
    this.queueSentSteers(threadId, active)
    const free = active.inFlightPrompt === null && !active.startingPrompt && !active.drainingQueue
    if (free && active.connection) this.drainQueued(threadId, active)
  }

  private armSteerDeadline(threadId: string, active: ActiveSession): void {
    clearTimeout(active.steerDeadline)
    active.steerDeadline = setTimeout(() => {
      // A turn that started meanwhile arms it again when it ends.
      if (active.inFlightPrompt !== null || active.startingPrompt) return
      log.warn(`acp steer not settled ${STEER_DEADLINE_MS} ms after the turn; queueing it: ${threadId}`)
      this.settleSteers(threadId, active)
    }, STEER_DEADLINE_MS)
    active.steerDeadline.unref()
  }

  private flushNextHeldSteer(threadId: string, active: ActiveSession): boolean {
    if (!active.heldSteers || active.heldSteers.length === 0 || active.pendingPermissions.size > 0 || active.turnFailed)
      return false
    if (!active.connection || !active.sessionId) return false
    const next = active.heldSteers.shift()!
    // With no prompt left to join, a steer request would only be handed back.
    if (this.config.steerRequest && active.livePromptSeqs.size === 0) {
      active.heldSteers.unshift(next)
      return false
    }
    this.sendSteer(threadId, active, next)
    return true
  }

  /** The compaction's one status row and `status.compacting`; a result ends it. */
  private showCompaction(
    threadId: string,
    active: ActiveSession,
    end: Pick<CompactionState, 'result' | 'error'>,
  ): void {
    const id = active.compactingId
    if (!id) return
    const done = end.result !== undefined
    if (done) active.compactingId = undefined
    active.onEvent({ type: 'status', threadId, status: 'running', compacting: !done })
    active.onEvent({
      type: 'content',
      threadId,
      messageId: id,
      text: compactionStatusText({ id, ...end, ...(done ? { done } : {}) }),
      streamKind: 'reasoning',
    })
  }

  /** The agent compacts by itself, in the middle of a turn: the same row as a `/compact`, and the turn goes on. */
  private onCompactionNotice(threadId: string, active: ActiveSession, notice: AcpCompactionNotice): void {
    if (notice.sessionId !== active.sessionId || !active.inFlightPrompt) return
    if (notice.end) {
      if (active.compactingId === compactingStatusId(notice.messageId))
        this.showCompaction(threadId, active, notice.end)
      return
    }
    // A `/compact` has its row already, and the server repeats the event while the summary is written.
    if (active.compactingId || active.summaryMessageId === notice.messageId) return
    active.summaryMessageId = notice.messageId
    active.compactingId = compactingStatusId(notice.messageId)
    this.showCompaction(threadId, active, {})
  }

  private dispatchPrompt(
    threadId: string,
    active: ActiveSession,
    prompt: ContentBlock[],
    isSteer: boolean,
    fromQueue: boolean,
    steerPayload?: HeldSteer,
  ): void {
    const connection = active.connection
    const sessionId = active.sessionId
    if (!connection || !sessionId) {
      throw new TurnNotAcceptedError(`${this.config.label} ACP session not initialized`)
    }
    const liveSeqs = (active.livePromptSeqs ??= new Set())
    active.heldSteers ??= []
    active.closedMessageIds ??= new Set()
    const seq = (active.promptSeq = (active.promptSeq ?? 0) + 1)
    if (!isSteer) active.turnPromptUsage = undefined
    liveSeqs.add(seq)
    let dispatchedPrompt: ReturnType<AcpConnection['prompt']>
    const compacting = !isSteer && this.config.compactCommand === true && isCompactPrompt(prompt)
    if (compacting) {
      active.compactingId = compactingStatusId(`${threadId}_${seq}`)
      this.showCompaction(threadId, active, {})
    }
    try {
      dispatchedPrompt = connection.prompt({ sessionId, prompt })
    } catch (error) {
      liveSeqs.delete(seq)
      if (compacting) this.showCompaction(threadId, active, { result: 'failed', error: 'not sent' })
      if (!isSteer) {
        active.session.status = 'idle'
        active.turnStartedAt = null
        active.startingPrompt = false
        active.onEvent({ type: 'status', threadId, status: 'idle' })
        if (!fromQueue) this.drainQueued(threadId, active)
      }
      throw new TurnNotAcceptedError(
        error instanceof Error ? error.message : `${this.config.label} rejected the turn before dispatch`,
        { cause: error },
      )
    }

    const promptPromise = dispatchedPrompt
      .then((res) => {
        liveSeqs.delete(seq)
        if (this.sessions.get(threadId) !== active || active.turnFailed) return
        active.turnPromptUsage = addAcpUsage(active.turnPromptUsage, res?.usage)
        // A steered turn has a newer prompt still running; this earlier prompt
        // settled with end_turn while work continues under the newer prompt.
        if (liveSeqs.size > 0) return
        if (res?.stopReason !== 'cancelled' && this.flushNextHeldSteer(threadId, active)) return
        const movedHeld = this.moveHeldSteersToQueue(threadId, active)
        if (movedHeld > 0 && (res?.stopReason === 'cancelled' || active.pendingPermissions.size > 0)) {
          this.holdQueue(
            threadId,
            active,
            res?.stopReason === 'cancelled' ? 'Stopped.' : 'Waiting for an approval or question answer.',
          )
        }
        active.inFlightPrompt = null
        active.replyOpen = false
        active.session.status = 'idle'
        const durationMs = takeTurnDuration(active)
        // A resumed session's first running cost already holds its earlier turns.
        const previous = active.costCountedUsd === undefined ? (active.resumed ? null : 0) : active.costCountedUsd
        if (active.costTotalUsd !== undefined) active.costCountedUsd = active.costTotalUsd
        // The summary request's size is the old context, not the new one: leave the meter for the next turn.
        const compacted = active.compactingId !== undefined
        if (compacted) this.showCompaction(threadId, active, { result: 'success' })
        const limited = this.reportLimit(threadId, active)
        active.onEvent({
          type: 'turn.completed',
          threadId,
          ...(res?.usage?.totalTokens !== undefined && !compacted ? { usedTokens: res.usage.totalTokens } : {}),
          ...(durationMs !== undefined ? { durationMs } : {}),
          ...withTurnTokens(acpTurnUsage(active.turnPromptUsage, { previous, total: active.costTotalUsd })),
          ...(limited ? { limit: limited } : {}),
        })
        active.session.status = limited ? 'error' : 'idle'
        active.onEvent({ type: 'status', threadId, status: active.session.status })
        this.drainQueued(threadId, active)
      })
      .catch(async (err: unknown) => {
        liveSeqs.delete(seq)
        if (active.compactingId)
          this.showCompaction(threadId, active, {
            result: 'failed',
            error: err instanceof Error ? err.message : String(err),
          })
        if (this.sessions.get(threadId) !== active || active.turnFailed) return
        // Race: the agent opened a permission or question right as we steered.
        // Keep the running prompt alive and queue the steer behind it instead
        // of wedging the session or dismissing the open card.
        if (
          isSteer &&
          steerPayload &&
          liveSeqs.size > 0 &&
          (active.pendingPermissions.size > 0 || isWaitingForPermissionOrQuestionError(err))
        ) {
          log.warn(`acp steer rejected while waiting on permission/question for ${threadId}; queueing behind turn`)
          this.queueSteersFirst(threadId, active, [steerPayload])
          return
        }
        active.turnFailed = true
        const failedSeq = active.promptSeq
        const hasOrphanedPrompt = liveSeqs.size > 0
        liveSeqs.clear()
        active.replyOpen = false
        // Keep active.inFlightPrompt set until classifyPromptError finishes so a
        // concurrent send cannot start a new prompt ahead of the error emits below.
        if (hasOrphanedPrompt) {
          for (const [reqId, pending] of active.pendingPermissions) {
            pending.resolve({ outcome: { outcome: 'cancelled' } })
            active.onEvent({
              type: 'request.expired',
              threadId,
              requestId: reqId,
              reason: `${this.config.label} prompt failed.`,
            })
          }
          active.pendingPermissions.clear()
          active.connection?.cancel({ sessionId }).catch((cancelErr) => {
            log.warn(`acp cancel after failed steer failed: ${errorText(cancelErr)}`)
          })
        }
        // Cancellation surfaces as `cancelled` stopReason - the SDK still
        // resolves cleanly, so this catch is for hard transport errors.
        const { signedOut, hint } = this.signInFailure(active, err)
        const reason =
          err instanceof RequestError ? `${err.code}: ${err.message}` : err instanceof Error ? err.message : String(err)
        const msg = `${reason}${hint}`
        if (signedOut) active.signedOut = active.turnInput
        log.error(`acp prompt failed: ${msg}`)
        const shown = retiredModelText(msg) ?? msg
        const notice = active.limitNotice
        active.limitNotice = undefined
        let limit: TurnLimit | null = notice?.limit ?? null
        if (!limit && this.config.classifyPromptError) {
          try {
            limit = await this.config.classifyPromptError({
              error: err,
              message: msg,
              instanceId: active.session.instanceId,
              model: active.session.model,
              binPath: active.binPath,
              env: active.prep.env,
            })
          } catch (classifyErr) {
            log.warn(`acp prompt error classifier failed: ${errorText(classifyErr)}`)
          }
        }
        if (this.sessions.get(threadId) !== active || active.promptSeq !== failedSeq) return
        active.inFlightPrompt = null
        this.moveHeldSteersToQueue(threadId, active)
        active.session.status = 'error'
        const resetAt = limit?.limitClass === 'usage_limit' ? limit.resetAt : null
        active.onEvent({
          type: 'error',
          threadId,
          message: notice?.message ?? shown,
          ...(resetAt !== null ? { usageLimitRow: { agent: this.config.label, resetAt } } : {}),
          ...(signedOut ? { signedOut: true as const } : {}),
        })
        // The failed prompt still ends its turn, which the registry counts.
        // The queue behind it is held, not started.
        this.holdQueue(threadId, active, shown)
        active.onEvent({ type: 'turn.completed', threadId, ...(limit ? { limit } : {}) })
        active.onEvent({ type: 'status', threadId, status: 'error' })
        this.drainQueued(threadId, active)
      })
    active.inFlightPrompt = promptPromise
  }

  private async deliverTurn(
    threadId: string,
    message: string,
    runtimeMode: RuntimeMode | undefined,
    images: Array<{ url: string; mimeType?: string }> | undefined,
    delivery: TurnDelivery | undefined,
    queuedId: string | undefined,
    /** Set only by drainQueued, which already holds the prompt slot. */
    fromQueue: boolean,
  ): Promise<void> {
    const active = this.sessions.get(threadId)
    if (!active) throw new Error(`No ${this.config.label} ACP session: ${threadId}`)
    const refusal = this.config.refuseMessage?.(message)
    if (refusal) throw new TurnNotAcceptedError(refusal)
    if (!active.connection || !active.sessionId) {
      throw new Error(`${this.config.label} ACP session not initialized`)
    }
    // While a queued message is being set up the slot counts as busy, or a
    // new send could start a second prompt ahead of it.
    const busy =
      active.inFlightPrompt !== null ||
      (active.livePromptSeqs?.size ?? 0) > 0 ||
      active.startingPrompt ||
      (active.drainingQueue && !fromQueue)
    // An earlier steer may still come back, and it goes first. After a Stop it is held, and a new message is not.
    const behindSteer = !busy && !fromQueue && active.sentSteers.length > 0 && !active.steerHoldReason
    if ((busy && delivery === 'queue') || behindSteer) {
      // A message joining an empty queue starts a new one, not held.
      if (active.queuedTurns.length === 0) active.queueHeld = false
      active.queuedTurns.push({ id: queuedId, message, runtimeMode, images })
      if (queuedId) active.onEvent({ type: 'turn.queued', threadId, messageId: queuedId })
      return
    }
    if (busy && active.canSteer && !active.turnFailed) {
      // If an approval card or question is open, queue instead of steering:
      // agy rejects a mid-turn prompt while waiting for an answer. A steer
      // into a compaction would land in the summary request, so it queues too.
      if (active.pendingPermissions.size > 0 || active.compactingId) {
        const id = queuedId ?? this.nextSteerId(active)
        if (active.queuedTurns.length === 0 && active.queueHeld) {
          active.queueHeld = false
          active.onEvent({ type: 'turn.queue-held', threadId, held: false })
        }
        active.queuedTurns.push({ id, message, runtimeMode, images })
        active.onEvent({
          type: 'turn.queued',
          threadId,
          messageId: id,
          text: stripSenderLine(message),
          queuedAt: Date.now(),
          newTurn: true,
        })
        return
      }
      this.steerTurn(threadId, active, {
        id: queuedId ?? this.nextSteerId(active),
        message,
        runtimeMode,
        images,
        queuedAt: Date.now(),
      })
      return
    }
    // Refused, not ignored: resolving here would store the message as sent
    // while the agent never sees it.
    if (busy) {
      log.warn(`sendTurn refused while a turn is in progress for ${threadId}`)
      throw new TurnNotAcceptedError(`${this.config.label} is mid-turn and cannot take another message yet`)
    }
    // Hold the slot across the mode await below, or a queued send arriving
    // now would start its own prompt ahead of this one.
    active.startingPrompt = true
    // The message a sign-out kept goes first, in the same turn.
    const kept = active.signedOut && joinTurnInput(active.signedOut, { message, images })
    if (kept) {
      active.signedOut = undefined
      message = kept.message
      images = kept.images
    }
    active.turnInput = { message, images }
    // The title and first-prompt hook use what the user typed, never the history preamble or sender line.
    const userText = stripSenderLine(message)
    message = await withVisibleHistory(active, threadId, message)

    if (runtimeMode && runtimeMode !== active.session.runtimeMode) {
      active.session.runtimeMode = runtimeMode
      const modeId = acpModeFor(this.modeIds(active), runtimeMode)
      if (modeId) await this.applyMode(active, modeId)
    }

    active.session.status = 'running'
    active.turnStartedAt = Date.now()
    active.assistantMessageText.clear()
    active.closedMessageIds?.clear()
    active.steerEpoch = 0
    active.replyOpen = false
    active.turnFailed = false
    active.limitNotice = undefined
    active.onEvent({ type: 'status', threadId, status: 'running' })

    const sessionId = active.sessionId
    this.dispatchPrompt(threadId, active, buildPromptBlocks(message, images), false, fromQueue)
    active.startingPrompt = false
    if ((active.heldSteers?.length ?? 0) > 0 && !active.replyOpen && active.pendingPermissions.size === 0) {
      // A `steerMidReply` agent takes every steer sent while this prompt was starting.
      let flushed = this.flushNextHeldSteer(threadId, active)
      while (flushed && this.config.steerMidReply) flushed = this.flushNextHeldSteer(threadId, active)
    }

    // Only after the ACP connection has accepted the prompt invocation: an
    // OpenCode summary makes the session visible to scanners.
    if (!active.firstUserMessage) {
      active.firstUserMessage = userText
      try {
        await this.config.onFirstPrompt?.({ sessionId, message: userText, session: active.session })
      } catch (err) {
        log.warn(`${this.provider} first-prompt hook failed: ${errorText(err)}`)
      }
    }
  }

  async interruptTurn(threadId: string): Promise<void> {
    const active = this.sessions.get(threadId)
    if (!active?.connection || !active.sessionId) return
    // Stop means stop: the queued messages wait for Resume or Cancel instead
    // of starting when the cancelled prompt ends.
    this.moveHeldSteersToQueue(threadId, active)
    this.holdQueue(threadId, active, 'Stopped.')
    // ACP: after a cancel the client answers every open request with `cancelled`.
    for (const [requestId, pending] of active.pendingPermissions) {
      active.pendingPermissions.delete(requestId)
      pending.resolve({ outcome: { outcome: 'cancelled' } })
      active.onEvent({ type: 'request.expired', threadId, requestId, reason: 'Stopped.' })
    }
    await this.cancelTurn(threadId, active)
  }

  /** Sends the cancel, and ends the turn itself when the agent does not. */
  private async cancelTurn(threadId: string, active: ActiveSession): Promise<void> {
    const { connection, sessionId } = active
    if (!connection || !sessionId) return
    const stopped = [...active.livePromptSeqs]
    if (stopped.length > 0) {
      setTimeout(() => {
        const stuck = stopped.some((seq) => active.livePromptSeqs.has(seq))
        if (stuck && this.sessions.get(threadId) === active && active.child) this.endStuckTurn(threadId, active)
      }, STOP_DEADLINE_MS).unref()
    }
    try {
      await connection.cancel({ sessionId })
      log.info(`acp cancel sent: ${threadId}`)
    } catch (err) {
      log.warn(`acp cancel failed: ${err instanceof Error ? err.message : String(err)}`)
    }
  }

  /**
   * The agent did not end a stopped turn: kill it and end the turn here. The
   * session stays, parked, and the next message resumes it in a new process.
   */
  private endStuckTurn(threadId: string, active: ActiveSession): void {
    log.warn(`${this.provider} did not end its turn ${STOP_DEADLINE_MS} ms after Stop; killing it: ${threadId}`)
    this.killAndEndTurn(threadId, active, 'Stopped.')
  }

  /** The agent no longer follows the chat's mode: stop it now, and say why. */
  private stopUngated(threadId: string, active: ActiveSession, what: string): void {
    log.error(`${this.provider} ${what}; killing it: ${threadId}`)
    const reason = `${this.config.label} ${what}, so Switchboard stopped it. Check what it changed before you go on.`
    active.onEvent({ type: 'error', threadId, message: reason })
    this.killAndEndTurn(threadId, active, reason)
  }

  private killAndEndTurn(threadId: string, active: ActiveSession, reason: string): void {
    const child = active.child
    const midTurn = active.inFlightPrompt !== null
    active.parked = true
    // The killed process rejects its prompts; this turn is already over.
    active.turnFailed = true
    active.child = null
    active.connection = null
    active.stopStatusWatch?.()
    if (child) killAgent(child)
    for (const [requestId, pending] of active.pendingPermissions) {
      pending.resolve({ outcome: { outcome: 'cancelled' } })
      active.onEvent({ type: 'request.expired', threadId, requestId, reason })
    }
    active.pendingPermissions.clear()
    active.livePromptSeqs.clear()
    active.inFlightPrompt = null
    active.replyOpen = false
    this.moveSteersToQueue(threadId, active)
    this.holdQueue(threadId, active, reason)
    if (active.compactingId) this.showCompaction(threadId, active, { result: 'failed', error: reason })
    const durationMs = takeTurnDuration(active)
    const limit = this.reportLimit(threadId, active)
    if (midTurn)
      active.onEvent({
        type: 'turn.completed',
        threadId,
        ...(durationMs !== undefined ? { durationMs } : {}),
        ...(limit ? { limit } : {}),
      })
    active.session.status = limit ? 'error' : 'idle'
    active.onEvent({ type: 'status', threadId, status: active.session.status })
  }

  /** The agent sleeps until a usage limit resets: stop it, and end the turn on the limit. */
  private onLimitNotice(threadId: string, active: ActiveSession, notice: AcpLimitNotice): void {
    if (this.sessions.get(threadId) !== active || active.livePromptSeqs.size === 0 || active.limitNotice) return
    log.info(`${this.provider} waits for a usage limit; ending the turn: ${threadId}`)
    active.limitNotice = notice
    this.moveHeldSteersToQueue(threadId, active)
    this.holdQueue(threadId, active, notice.message)
    void this.cancelTurn(threadId, active)
  }

  /** Shows the limit the ending turn hit, and returns it for `turn.completed`. */
  private reportLimit(threadId: string, active: ActiveSession): TurnLimit | null {
    const notice = active.limitNotice
    if (!notice) return null
    active.limitNotice = undefined
    const { resetAt } = notice.limit
    active.onEvent({
      type: 'error',
      threadId,
      message: notice.message,
      ...(resetAt !== null ? { usageLimitRow: { agent: this.config.label, resetAt } } : {}),
    })
    return notice.limit
  }

  async respondToRequest(threadId: string, requestId: string, decision: ApprovalDecision): Promise<void> {
    const active = this.sessions.get(threadId)
    if (!active) return
    const pending = active.pendingPermissions.get(requestId)
    if (!pending) return
    active.pendingPermissions.delete(requestId)

    const optionId = decision === 'approve' ? pending.allowOptionId : pending.rejectOptionId
    if (optionId) {
      pending.resolve({ outcome: { outcome: 'selected', optionId } })
    } else {
      pending.resolve({ outcome: { outcome: 'cancelled' } })
    }
    active.onEvent({ type: 'request.closed', threadId, requestId, decision })
  }

  resumedNativeSession(threadId: string): boolean {
    return this.sessions.get(threadId)?.resumed === true
  }

  runtimeModeOf(threadId: string): RuntimeMode | undefined {
    return this.sessions.get(threadId)?.session.runtimeMode
  }

  async setRuntimeMode(threadId: string, mode: RuntimeMode): Promise<void> {
    const active = this.sessions.get(threadId)
    if (!active) return
    active.session.runtimeMode = mode
    const modeId = acpModeFor(this.modeIds(active), mode)
    if (modeId && (await this.applyMode(active, modeId))) log.info(`acp setSessionMode → ${mode} (${modeId})`)
  }

  async setModel(threadId: string, model: string): Promise<void> {
    if (!model || model.length === 0) return
    const active = this.sessions.get(threadId)
    if (!active) return
    active.session.model = model
    if (active.connection && active.sessionId) {
      await this.applyModel(threadId, model)
    }
  }

  async idleHolds(threadId: string): Promise<string[] | null> {
    const active = this.sessions.get(threadId)
    if (!active) return null
    const holds: Array<[boolean, string]> = [
      [!active.child, 'no_process'],
      [!active.canResume || !active.sessionId, 'no_resume'],
      [
        active.inFlightPrompt !== null || active.startingPrompt || active.drainingQueue || active.turnStartedAt != null,
        'turn',
      ],
      [active.queuedTurns.length + active.heldSteers.length + active.sentSteers.length > 0, 'queued'],
      [!!active.signedOut, 'signed_out'],
      [active.pendingPermissions.size > 0, 'card'],
      [!!active.compactingId, 'compacting'],
      [active.openToolCalls.size > 0, 'background_command'],
    ]
    return holds.filter(([held]) => held).map(([, why]) => why)
  }

  async stopSession(threadId: string): Promise<void> {
    const active = this.sessions.get(threadId)
    if (!active) return
    active.stopStatusWatch?.()
    active.parked = false
    if (active.child) {
      try {
        active.child.kill('SIGTERM')
      } catch (killErr) {
        log.debug(`SIGTERM on ${this.provider} child failed during stopSession`, { threadId, killErr })
      }
      active.child = null
    }
    for (const [, pending] of active.pendingPermissions) {
      pending.resolve({ outcome: { outcome: 'cancelled' } })
    }
    active.pendingPermissions.clear()
    active.livePromptSeqs.clear()
    this.moveSteersToQueue(threadId, active)
    active.replyOpen = false
    for (const turn of active.queuedTurns.splice(0)) {
      if (turn.id) active.onEvent({ type: 'turn.dequeued', threadId, messageId: turn.id, reason: 'dropped' })
    }
    this.sessions.delete(threadId)
    log.info(`session stopped: ${threadId}`)
  }

  async listSkills(threadId: string): Promise<ProviderSkill[]> {
    const active = this.sessions.get(threadId)
    if (!active) return []
    return active.skills
  }

  /**
   * The catalog `session/new` returned, in the same shape the Claude and
   * Codex adapters give LIST_MODELS, so every client (desktop, phone) reads
   * ACP models through one channel. This thread's catalog first; any
   * other session's otherwise, since the list belongs to the binary, not
   * the cwd. Empty until a session has started; clients retry.
   */
  async listModels(threadId: string): Promise<ModelOption[]> {
    const active = this.sessions.get(threadId)
    const own = active?.availableModels ?? []
    const catalog =
      own.length > 0
        ? own
        : ([...this.sessions.values()].find((s) => s.availableModels.length > 0)?.availableModels ?? [])
    return catalog.map((m) => {
      const effortLevels = active?.knownModels.find((k) => k.id === m.modelId)?.effortLevels
      return {
        id: m.modelId,
        label: this.config.modelLabel(m),
        tier: inferModelTier(m.modelId),
        ...(effortLevels ? { effortLevels } : {}),
      }
    })
  }

  // ── Internals ────────────────────────────────────────────────

  private modeIds(active: ActiveSession): AcpModeIds {
    return resolveAcpModeIds(this.config.modes, active.advertisedModes)
  }

  /** Set the agent's mode; true when it took. A refusal is logged, not thrown. */
  private async applyMode(active: ActiveSession, modeId: string): Promise<boolean> {
    if (!active.connection || !active.sessionId) return false
    if (this.config.modes.kind === 'advertised' && modeId === active.currentModeId) return true
    try {
      await active.connection.setSessionMode({ sessionId: active.sessionId, modeId })
      active.currentModeId = modeId
      return true
    } catch (err) {
      log.warn(`acp setSessionMode failed: ${errorText(err)}`)
      return false
    }
  }

  /** Set each pinned option that is not at its value. Throws when the agent refuses: it must not run without them. */
  private async pinOptions(
    active: ActiveSession,
    options: readonly SessionConfigOption[] | null | undefined,
  ): Promise<void> {
    for (const [configId, value] of Object.entries(this.config.pinnedOptions ?? {})) {
      const option = options?.find((o) => o.id === configId)
      if (!option || option.currentValue === value || !active.connection || !active.sessionId) continue
      await active.connection.setSessionConfigOption({ sessionId: active.sessionId, configId, value })
      log.info(`acp ${configId} set back to ${value}`)
    }
  }

  private async applyModel(threadId: string, modelId: string): Promise<void> {
    const active = this.sessions.get(threadId)
    if (!active?.connection || !active.sessionId) return
    try {
      if (active.modelConfigId) {
        // One change at a time, so the agent never applies an older pick last.
        const seq = ++active.modelChangeSeq
        const run = active.modelChange.then(() => this.applyConfigModel(threadId, active, seq, modelId))
        active.modelChange = run
        await run
        return
      }
      // `session/set_model` left the SDK with the unstable model selectors
      // (0.24); OpenCode 1.x still serves it, so it goes out as a raw request.
      const res = await active.connection.request<{ _meta?: unknown } | null>('session/set_model', {
        sessionId: active.sessionId,
        modelId,
      })
      const variants = this.config.modelVariants?.(res?._meta) ?? null
      if (variants) {
        active.onEvent({
          type: 'model.variants',
          threadId,
          modelId: variants.modelId ?? modelId,
          availableVariants: variants.availableVariants,
          currentVariant: variants.variant,
        })
      }
      log.info(`acp setSessionModel → ${modelId}${variants?.variant ? ` (variant=${variants.variant})` : ''}`)
    } catch (err) {
      log.warn(`acp setSessionModel(${modelId}) failed: ${errorText(err)}`)
    }
  }

  /**
   * Set the model through its config option, then the variant through the
   * effort option. Runs on `active.modelChange`, one at a time; a pick that a
   * newer one replaced while it waited, or while its model was being set,
   * does nothing more. Never rejects, so the chain keeps going.
   */
  private async applyConfigModel(threadId: string, active: ActiveSession, seq: number, modelId: string): Promise<void> {
    if (seq !== active.modelChangeSeq || !active.connection || !active.sessionId || !active.modelConfigId) return
    // Only an agent with an effort option takes the variant apart from the model.
    const { model, variant } = active.effortConfigId
      ? splitConfigModelId(
          modelId,
          active.availableModels.map((m) => m.modelId),
        )
      : { model: modelId, variant: '' }
    try {
      const res = await active.connection.setSessionConfigOption({
        sessionId: active.sessionId,
        configId: active.modelConfigId,
        value: model,
      })
      log.info(`acp setSessionConfigOption ${active.modelConfigId} → ${model}`)
      if (seq !== active.modelChangeSeq) return
      await this.applyConfigEffort(threadId, active, seq, model, variant, res?.configOptions)
    } catch (err) {
      log.warn(`acp setSessionConfigOption ${active.modelConfigId}(${model}) failed: ${errorText(err)}`)
    }
  }

  /**
   * After a model change, set the variant through the effort option (the base
   * level when `variant` is empty) and report the model's variants. Only for
   * agents whose effort is a model variant (`modelVariants`).
   */
  private async applyConfigEffort(
    threadId: string,
    active: ActiveSession,
    seq: number,
    model: string,
    variant: string,
    options: readonly SessionConfigOption[] | null | undefined,
  ): Promise<void> {
    const effort = this.readConfigEffort(active, options)
    if (variant && !effort) log.warn(`acp ${model} has no effort option; variant ${variant} not applied`)
    const target = variant || (effort?.values.includes(CONFIG_EFFORT_DEFAULT) ? CONFIG_EFFORT_DEFAULT : '')
    if (effort && target && target !== effort.current && active.connection && active.sessionId) {
      if (!effort.values.includes(target)) {
        log.warn(`acp ${model} does not offer effort ${target}`)
      } else {
        try {
          const res = await active.connection.setSessionConfigOption({
            sessionId: active.sessionId,
            configId: effort.configId,
            value: target,
          })
          log.info(`acp setSessionConfigOption ${effort.configId} → ${target}`)
          if (seq !== active.modelChangeSeq) return
          this.publishConfigEffort(threadId, active, model, res?.configOptions)
          return
        } catch (err) {
          log.warn(`acp setSessionConfigOption ${effort.configId}(${target}) failed: ${errorText(err)}`)
        }
      }
    }
    this.publishConfigEffort(threadId, active, model, options)
  }

  /**
   * The effort option in `options`, remembered on the session. Null for an
   * agent whose effort is not a model variant (no `modelVariants`), and when
   * the current model has none.
   */
  private readConfigEffort(
    active: ActiveSession,
    options: readonly SessionConfigOption[] | null | undefined,
  ): AcpConfigEffort | null {
    if (!this.config.modelVariants || !options) return null
    const effort = effortFromConfigOptions(options, active.effortConfigId)
    if (effort) active.effortConfigId = effort.configId
    return effort
  }

  /**
   * Emit `model.variants` from the effort option in `options` (an empty list
   * when the model has none). An agent that never reported an effort option
   * keeps 1.x behaviour: no event. A null `options` reports nothing.
   */
  private publishConfigEffort(
    threadId: string,
    active: ActiveSession,
    model: string,
    options: readonly SessionConfigOption[] | null | undefined,
  ): void {
    const effort = this.readConfigEffort(active, options)
    if (!options || !active.effortConfigId) return
    const variants = effort ? configEffortVariants(effort) : { available: [], current: '' }
    active.onEvent({
      type: 'model.variants',
      threadId,
      modelId: model,
      availableVariants: variants.available,
      currentVariant: variants.current,
    })
  }

  /** Show the agent's question on the question card; the answer picks its option. */
  private askQuestion(
    threadId: string,
    active: ActiveSession,
    params: RequestPermissionRequest,
    question: string,
  ): Promise<RequestPermissionResponse> {
    const requestId = `q_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`
    return new Promise<RequestPermissionResponse>((resolve) => {
      active.pendingPermissions.set(requestId, {
        resolve,
        toolName: question,
        allowOptionId: null,
        rejectOptionId: null,
        answers: params.options,
      })
      active.onEvent({
        type: 'question.asked',
        threadId,
        requestId,
        questions: [
          {
            id: params.toolCall.toolCallId,
            header: this.config.label,
            question,
            options: params.options.map((o) => ({ label: o.name })),
            multiSelect: false,
          },
        ],
      })
    })
  }

  async answerQuestion(threadId: string, requestId: string, answers: string[][]): Promise<void> {
    const active = this.sessions.get(threadId)
    const pending = active?.pendingPermissions.get(requestId)
    if (!active || !pending?.answers) return
    active.pendingPermissions.delete(requestId)
    // A typed answer matches no option; the agent then hears the question was dismissed.
    const optionId = pending.answers.find((o) => o.name === answers[0]?.[0])?.optionId
    pending.resolve(optionId ? { outcome: { outcome: 'selected', optionId } } : { outcome: { outcome: 'cancelled' } })
    active.onEvent({ type: 'question.answered', threadId, requestId, answers })
  }

  /** What the agent can call back on us over the connection. */
  private makeClient(threadId: string): AcpClientHandlers {
    const adapter = this
    return {
      async sessionUpdate(notification: SessionNotification): Promise<void> {
        const active = adapter.sessions.get(threadId)
        if (!active) return
        const params = withUniqueMessageId(notification)

        // available_commands_update never produces a RuntimeEvent - handled
        // adapter-side via the skills cache.
        if (params.update.sessionUpdate === 'available_commands_update') {
          active.skills = mapAvailableCommands(params.update.availableCommands ?? [], adapter.provider).filter(
            (skill) => !adapter.config.hidesCommand?.(skill.name),
          )
          log.info(`acp available_commands_update: ${active.skills.length} skill(s)`)
          return
        }

        if (params.update.sessionUpdate === 'current_mode_update') {
          active.currentModeId = params.update.currentModeId
        }

        if (params.update.sessionUpdate === 'config_option_update' && !active.replaying) {
          adapter.pinOptions(active, params.update.configOptions).catch((err: unknown) => {
            log.warn(`acp pinned option not set: ${errorText(err)}`)
            if (active.child) adapter.stopUngated(threadId, active, 'refused to keep asking for permission')
          })
        }

        if (active.replaying || isChildSessionText(params.update)) return

        // The model catalog can change mid-session for agents that carry it
        // as a config option.
        if (params.update.sessionUpdate === 'config_option_update' && active.modelConfigId) {
          const configModels = modelsFromConfigOptions(params.update.configOptions)
          if (configModels) active.availableModels = configModels.models
        }

        if (params.update.sessionUpdate === 'agent_message_chunk' && params.update.messageId) {
          if (params.update.messageId === active.summaryMessageId) return
          // The next reply began, so the agent's own compaction is over even if its end was missed.
          if (active.summaryMessageId && active.compactingId === compactingStatusId(active.summaryMessageId))
            adapter.showCompaction(threadId, active, { result: 'success' })
        }

        // A compaction's summary streams as a reply, and its usage is the old context: the row stands for both.
        if (
          active.compactingId &&
          (params.update.sessionUpdate === 'agent_message_chunk' ||
            params.update.sessionUpdate === 'agent_thought_chunk' ||
            params.update.sessionUpdate === 'usage_update')
        )
          return

        if (
          (params.update.sessionUpdate === 'tool_call_update' || params.update.sessionUpdate === 'tool_call') &&
          !active.askedToolCalls.has(params.update.toolCallId)
        ) {
          const call = withSeenToolCall(params.update, active.toolCalls)
          // Output is proof that a command runs, before it ends and when it ends as `failed`.
          const ran =
            params.update.status === 'completed' || (call.kind === 'execute' && !!params.update.content?.length)
          if (ran && adapter.config.mustAsk?.(call)) {
            adapter.stopUngated(threadId, active, `ran a tool without asking first (${call.title || 'no name'})`)
            return
          }
        }
        noteToolCall(active.toolCalls, params.update)
        noteOpenToolCall(active.openToolCalls, params.update)
        let mappedParams = params
        if (
          params.update.sessionUpdate === 'agent_message_chunk' ||
          params.update.sessionUpdate === 'agent_thought_chunk'
        ) {
          active.replyOpen = true
          if (active.canSteer && params.update.messageId && active.closedMessageIds.has(params.update.messageId)) {
            mappedParams = {
              ...params,
              update: { ...params.update, messageId: `${params.update.messageId}_s${active.steerEpoch}` },
            }
          }
        }
        if (params.update.sessionUpdate === 'usage_update' && typeof params.update.cost?.amount === 'number') {
          active.costTotalUsd = params.update.cost.amount
        }
        const replyEnded =
          active.canSteer &&
          params.update.sessionUpdate === 'usage_update' &&
          (params.update.used > 0 || active.replyOpen)
        const events = mapSessionUpdate(threadId, mappedParams, active.assistantMessageText)
        for (const ev of events) active.onEvent(replyEnded && ev.type === 'context_window' ? { ...ev, replyEnded } : ev)
        if (replyEnded) {
          active.replyOpen = false
          adapter.closeAssistantMessages(active)
          if (!active.startingPrompt) adapter.flushNextHeldSteer(threadId, active)
        }
      },

      async requestPermission(params: RequestPermissionRequest): Promise<RequestPermissionResponse> {
        const active = adapter.sessions.get(threadId)
        if (!active) {
          return { outcome: { outcome: 'cancelled' } }
        }

        active.askedToolCalls.add(params.toolCall.toolCallId)
        const reading = adapter.config.readPermission?.(params, active.session.cwd)
        const toolName = reading?.name ?? toolNameFromPermission(params)
        // The user answers the agent's questions in every mode, plan included.
        if (isAgentQuestion(params)) return adapter.askQuestion(threadId, active, params, toolName)
        const { allow, reject } = pickPermissionOptions(params.options)
        const autoAnswer = canAutoAnswer(params.options)
        // For our own MCP tools the server already enforces plan mode and
        // shows the card; the launch config decides which names are ours.
        if (
          active.switchboardMcp &&
          allow &&
          autoAnswer &&
          active.prep.autoAllowSwitchboardTool(toolName, active.session.runtimeMode, params)
        ) {
          return { outcome: { outcome: 'selected', optionId: allow } }
        }
        // Older agy builds send kind and rawInput only on the earlier tool_call update.
        const toolCall = withSeenToolCall(params.toolCall, active.toolCalls)
        // A reading's name goes in with the agent's id, so it never matches another agent's tool of that name.
        const policy = reading
          ? decideAcpPermission(
              active.session.runtimeMode,
              `${adapter.provider}:${reading.name}`,
              { kind: reading.kind, locations: reading.paths.map((path) => ({ path })) },
              active.session.cwd,
            )
          : decideAcpPermission(active.session.runtimeMode, toolName, toolCall, active.session.cwd)

        // Fast paths keep the user out of trivial decisions.
        if (policy === 'allow' && allow && autoAnswer) {
          return { outcome: { outcome: 'selected', optionId: allow } }
        }
        if (policy === 'deny') {
          active.onEvent({
            type: 'tool.denied',
            threadId,
            toolName,
            reason: denialMessage(active.session.runtimeMode, toolName),
            mode: active.session.runtimeMode,
          })
          if (reject) {
            return { outcome: { outcome: 'selected', optionId: reject } }
          }
          return { outcome: { outcome: 'cancelled' } }
        }

        // policy === 'prompt' - bubble up to the user via approval card.
        const requestId = `req_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`
        const detail = permissionDetail(toolCall)
        const warning = acpSecurityWarning(params.options)

        return new Promise<RequestPermissionResponse>((resolve) => {
          active.pendingPermissions.set(requestId, {
            resolve,
            toolName,
            allowOptionId: allow,
            rejectOptionId: reject,
          })
          active.onEvent({
            type: 'request.opened',
            threadId,
            requestId,
            requestType: 'tool',
            toolName: active.prep.displayToolName(reading?.name ?? toolNameFromPermission({ ...params, toolCall })),
            detail,
            ...(warning ? { reason: warning } : {}),
          })
        })
      },

      async readTextFile(params: ReadTextFileRequest): Promise<ReadTextFileResponse> {
        const problem = acpFsProblem('read', params.path, adapter.sessions.get(threadId)?.session.runtimeMode)
        if (problem) {
          log.warn('acp readTextFile refused', { threadId, problem })
          throw new RequestError(-32603, `readTextFile refused: ${problem}`)
        }
        try {
          const content = await fs.readFile(params.path, 'utf-8')
          return { content: sliceTextLines(content, params.line, params.limit) }
        } catch (err) {
          throw new RequestError(-32603, `readTextFile failed: ${err instanceof Error ? err.message : String(err)}`)
        }
      },

      async writeTextFile(params: WriteTextFileRequest): Promise<WriteTextFileResponse> {
        const problem = acpFsProblem(
          'write',
          params.path,
          adapter.sessions.get(threadId)?.session.runtimeMode,
          secretsRootDir(),
        )
        if (problem) {
          log.warn('acp writeTextFile refused', { threadId, problem })
          throw new RequestError(-32603, `writeTextFile refused: ${problem}`)
        }
        try {
          await fs.writeFile(params.path, params.content, 'utf-8')
          return {}
        } catch (err) {
          throw new RequestError(-32603, `writeTextFile failed: ${err instanceof Error ? err.message : String(err)}`)
        }
      },
    }
  }
}

/**
 * Normalize a Switchboard image attachment for ACP.
 * Image attachments arrive from ChatPanel as a data URL (`data:image/png;base64,…`).
 * ACP wants raw base64 in `data` + a separate `mimeType` field.
 *
 * Exported for unit tests.
 */
export function parseImageInput(img: { url: string; mimeType?: string }): {
  mimeType: string | undefined
  data: string | null
} {
  const parsed = img.url ? parseImageDataUrl(img.url) : null
  return parsed ?? { mimeType: img.mimeType, data: null }
}

/** Two prompt responses' `usage` summed: a steered turn answers each of its prompts. */
export function addAcpUsage(a: AcpPromptResponse['usage'], b: AcpPromptResponse['usage']): AcpPromptResponse['usage'] {
  if (!a || !b) return a ?? b ?? undefined
  const sum = (x: number | null | undefined, y: number | null | undefined) => (x ?? 0) + (y ?? 0)
  return {
    inputTokens: sum(a.inputTokens, b.inputTokens),
    outputTokens: sum(a.outputTokens, b.outputTokens),
    totalTokens: sum(a.totalTokens, b.totalTokens),
    cachedReadTokens: sum(a.cachedReadTokens, b.cachedReadTokens),
    cachedWriteTokens: sum(a.cachedWriteTokens, b.cachedWriteTokens),
  }
}

/** The turn's usage plus its input and output counts for the line next to the cost. */
function withTurnTokens(usage: { turnUsage: TurnUsage }) {
  return { ...usage, ...turnTokenCounts(usage.turnUsage) }
}

/**
 * A prompt response's per-turn `usage` (unstable ACP) as `turnUsage`, or
 * `NO_TOKENS` when the agent sent none, so the turn still counts. Output is
 * what the total leaves after input and cache, so reasoning counts once
 * whether the agent puts `thoughtTokens` inside output (Antigravity) or
 * beside it (OpenCode). `cost` is the session's running cost from
 * `usage_update` before and after the turn (OpenCode); a running cost of 0 is
 * a free model, so the turn cost 0.
 */
export function acpTurnUsage(
  usage: AcpPromptResponse['usage'],
  cost?: { previous: number | null; total: number | undefined },
): { turnUsage: TurnUsage } {
  const costUsd = cost?.total === 0 ? 0 : costDelta(cost?.previous ?? null, cost?.total)
  const priced = costUsd !== undefined ? { costUsd } : {}
  if (typeof usage?.inputTokens !== 'number' || typeof usage.outputTokens !== 'number') {
    return { turnUsage: { ...NO_TOKENS, ...priced } }
  }
  // ponytail: input is taken as sent; ACP does not say whether it includes cached reads.
  const cacheRead = usage.cachedReadTokens ?? 0
  const cacheWrite = usage.cachedWriteTokens ?? 0
  const rest = (usage.totalTokens ?? 0) - usage.inputTokens - cacheRead - cacheWrite
  return {
    turnUsage: {
      inputTokens: usage.inputTokens,
      outputTokens: Math.max(usage.outputTokens, rest),
      cacheReadTokens: cacheRead,
      cacheWriteTokens: cacheWrite,
      ...priced,
    },
  }
}
