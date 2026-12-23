/**
 * Codex app-server adapter.
 *
 * Spawns `codex app-server` as a child process and communicates
 * via JSON-RPC 2.0 over newline-delimited JSON on stdio.
 */

import { approvalDetail } from '../approval-detail'
import { codexTurnTokens, NO_TOKENS, turnTokenCounts, type CodexTokenBreakdown, type TurnUsage } from '@shared/spend'
import { cleanPromptSuggestion } from '@shared/prompt-suggestion'
import { joinTurnInput, takeQueuedBatch, type TurnDelivery, type TurnInput } from '@shared/turn-delivery'
import { loginShellFor, oauthLoginCommand } from '@shared/provider-auth-format'
import { codexErrorLimit, codexErrorSignedOut, mergeTurnLimit, type TurnLimit } from '@shared/limit-resume'
import { AGENT_DIGEST_PROMPT_RULE } from '@shared/agent-digest'
import { withVisibleHistory, type VisibleHistoryState } from '../visible-history'
import { takeTurnDuration } from '../turn-duration'
import { COMPACT_COMMAND, compactingStatusId, compactionStatusText } from '../claude-prompt-too-long'
import { spawn, type ChildProcessWithoutNullStreams } from 'child_process'
import { inferModelTier, type ModelOption, type ReasoningEffort } from '@shared/models'
import { codexWireEffort, parseEffortLevels } from '@shared/effort'
import { isReasoningEffort } from '@shared/provider-option-memory'
import { createInterface } from 'readline'
import { createMainLogger as createLogger } from '../../logger'
import { LogLines, maskLog } from '../../secrets/log-redaction'
import type {
  ProviderAdapter,
  ProviderSession,
  SessionStartOpts,
  RuntimeEvent,
  RuntimeMode,
  ApprovalDecision,
} from '../types'
import { decidePermission, denialMessage } from '../policy'
import { readCodexPermissionRequest } from '@shared/codex-permission-request'
import { parseCodexTodoItems, parseCodexTodoMarkdown } from './codex-todo'
import { markAgentSpawnEnv } from '../agent-spawn-env'
import { applyEnvOverlay } from '../env-overlay'
import { codexCliPathRepairArgs } from './codex-cli-path'
import { createExecutableCache, executableIdentity, withManagedPath } from '../managed-bin'
import { findUserCli } from '../cli-resolve'
import { crossLaunch } from '../platform-exec'
import { commitCatalog, reconcileSelectedModel, shouldRefreshCatalog, type CatalogCache } from '../model-catalog'
import { applyCodexHome, canonicalCodexHome } from '../codex-home'
import { peekShellEnv } from '../../shell-env'
import type { ProviderSkill } from '@shared/types'
import { withTimeout } from '@shared/promise-timeout'
import { conversationSessionHints, resolveResumeSegment } from '../../db/database'
import { scanCodexSessionCopies } from '../../projects/session-scanner'
import { codexCandidateDirs } from '../codex-session-dirs'
import {
  codexSecretsDirArgs,
  codexSwitchboardMcpArgs,
  isSwitchboardCodexElicitation,
} from '../../mcp/agent-registration'
import { SECRETS_DIR_ENV } from '@shared/agent-secret-request'

/**
 * Map our runtime modes to Codex app-server approval policies.
 *
 * Codex's own policies:
 *   - `never`       -> auto-approve everything (our full-access)
 *   - `on-request`  → ask per tool (our sandbox)
 *   - `untrusted`   → deny non-read tools (our plan)
 *
 * Our policy still gates via decidePermission() for correctness - this
 * mapping is best-effort for Codex to bias its own asking behavior.
 */
const RUNTIME_MODE_TO_CODEX_POLICY: Record<RuntimeMode, string> = {
  plan: 'untrusted',
  sandbox: 'on-request',
  'accept-edits': 'on-request',
  auto: 'on-request',
  'full-access': 'never',
}

const RUNTIME_MODE_TO_CODEX_THREAD_SANDBOX: Record<RuntimeMode, string> = {
  plan: 'read-only',
  sandbox: 'read-only',
  'accept-edits': 'workspace-write',
  auto: 'workspace-write',
  'full-access': 'danger-full-access',
}

const RUNTIME_MODE_TO_CODEX_TURN_SANDBOX: Record<RuntimeMode, { type: string }> = {
  plan: { type: 'readOnly' },
  sandbox: { type: 'readOnly' },
  'accept-edits': { type: 'workspaceWrite' },
  auto: { type: 'workspaceWrite' },
  'full-access': { type: 'dangerFullAccess' },
}

/** Auto routes approval requests to Codex's own risk-reviewing subagent
 *  instead of the user. Every other mode leaves the default (`user`). */
function codexReviewer(mode: RuntimeMode) {
  return mode === 'auto' ? { approvalsReviewer: 'auto_review' as const } : {}
}

const SWITCHBOARD_CLIENT_INFO = {
  name: 'switchboard',
  title: 'Switchboard',
  version: '0.1.0',
}

const log = createLogger('provider:codex')
const LOG_PAYLOAD_LIMIT = 4000
const MAX_TOOL_OUTPUT_CHARS = 256 * 1024

/**
 * Hard ceiling for the `initialize` JSON-RPC. If `codex app-server` is the
 * wrong binary, hung on auth, or otherwise silent, we want the user to see
 * an error in seconds - not when they happen to switch agents and the
 * pending RPC gets rejected by stopSession (which historically presented as
 * the cryptic "Init failed: Session stopped" hours after the fact).
 */
const INIT_TIMEOUT_MS = 30_000

/**
 * Window during which we collect stderr to attach to init failures. Anything
 * codex prints during startup (auth prompts, "command not found", protocol
 * mismatch warnings) is the most useful diagnostic and otherwise only ends
 * up in the file logger.
 */
const INIT_STDERR_CAPTURE_LIMIT = 2000

/** Masked before the cut, so a truncated line never keeps part of a saved secret. */
function truncateLogPayload(raw: string): string {
  const value = maskLog(raw)
  return value.length > LOG_PAYLOAD_LIMIT
    ? `${value.slice(0, LOG_PAYLOAD_LIMIT)}…<truncated ${value.length - LOG_PAYLOAD_LIMIT} chars>`
    : value
}

/**
 * Per-frame wire logging is off by default: the app-server streams one
 * JSON-RPC notification per delta during a turn, and logging each one wrote
 * a line to disk per token. Set SB_CODEX_WIRE_LOG=1 to debug the protocol.
 */
const WIRE_LOG = process.env.SB_CODEX_WIRE_LOG === '1'

interface JsonRpcRequest {
  jsonrpc: '2.0'
  id: number
  method: string
  params?: unknown
}

interface JsonRpcNotification {
  jsonrpc: '2.0'
  method: string
  params?: unknown
}

interface JsonRpcResponse {
  jsonrpc: '2.0'
  id: number
  result?: unknown
  error?: { code: number; message: string; data?: unknown }
}

interface PendingRpc {
  resolve: (result: unknown) => void
  reject: (error: Error) => void
}

interface PendingApproval {
  jsonRpcId: number
  requestId: string
  questionIds?: string[]
  mcpFields?: McpElicitationField[]
  mcpConfirm?: boolean
  /** The answer to a `requestApproval` server request, by its method. */
  approvalResult?: (approved: boolean) => Record<string, unknown>
}

const PERMISSIONS_APPROVAL = 'item/permissions/requestApproval'

/**
 * The answer a Codex `item/<kind>/requestApproval` request takes. Command and file
 * approvals take a decision; a permissions request takes the profile it is
 * granted, for this turn only: exactly what `readCodexPermissionRequest` lists
 * on the card, or nothing when it cannot list all of it.
 */
export function codexApprovalResult(method: string, params: unknown, approved: boolean): Record<string, unknown> {
  if (method === PERMISSIONS_APPROVAL) {
    const read = approved ? readCodexPermissionRequest(params) : null
    return { permissions: read?.ok ? read.granted : {}, scope: 'turn' }
  }
  return { decision: approved ? 'accept' : 'decline' }
}

interface ToolOutputAccumulator {
  head: string
  tail: string
  totalChars: number
}

function appendToolOutput(current: ToolOutputAccumulator | undefined, delta: string): ToolOutputAccumulator {
  const half = MAX_TOOL_OUTPUT_CHARS / 2
  if (!current) {
    if (delta.length <= MAX_TOOL_OUTPUT_CHARS) {
      return { head: delta, tail: '', totalChars: delta.length }
    }
    return {
      head: delta.slice(0, half),
      tail: delta.slice(-half),
      totalChars: delta.length,
    }
  }

  const totalChars = current.totalChars + delta.length
  if (totalChars <= MAX_TOOL_OUTPUT_CHARS) {
    return { head: current.head + current.tail + delta, tail: '', totalChars }
  }
  const crossing = current.totalChars <= MAX_TOOL_OUTPUT_CHARS
  const combined = crossing ? current.head + current.tail + delta : current.tail + delta
  const head = crossing ? combined.slice(0, half) : current.head
  const tail = combined.slice(-half)
  return { head, tail, totalChars }
}

function boundedToolOutput(output: string): string {
  if (output.length <= MAX_TOOL_OUTPUT_CHARS) return output
  const omitted = output.length - MAX_TOOL_OUTPUT_CHARS
  const marker = `\n…<truncated ${omitted.toLocaleString('en-US')} chars>…\n`
  const remaining = MAX_TOOL_OUTPUT_CHARS - marker.length
  const headChars = Math.ceil(remaining / 2)
  return `${output.slice(0, headChars)}${marker}${output.slice(-(remaining - headChars))}`
}

function accumulatedToolOutput(accumulator: ToolOutputAccumulator | undefined): string | undefined {
  if (!accumulator) return undefined
  if (accumulator.totalChars <= MAX_TOOL_OUTPUT_CHARS) {
    return accumulator.head + accumulator.tail
  }
  const marker = `\n…<truncated ${(accumulator.totalChars - MAX_TOOL_OUTPUT_CHARS).toLocaleString('en-US')} chars>…\n`
  const remaining = MAX_TOOL_OUTPUT_CHARS - marker.length
  const headChars = Math.ceil(remaining / 2)
  return `${accumulator.head.slice(0, headChars)}${marker}${accumulator.tail.slice(-(remaining - headChars))}`
}

interface McpElicitationField {
  id: string
  type: 'string' | 'boolean' | 'number' | 'integer' | 'array'
}

interface ActiveSession extends VisibleHistoryState {
  session: ProviderSession
  /** What started this app-server, to start a new one if it dies. */
  startOpts: SessionStartOpts
  /** `thread/resume` succeeded: the agent holds this chat's earlier thread. */
  resumed?: boolean
  child: ChildProcessWithoutNullStreams | null
  onEvent: (event: RuntimeEvent) => void
  nextRpcId: number
  pendingRpcs: Map<number, PendingRpc>
  pendingApprovals: Map<string, PendingApproval>
  assistantMessageText: Map<string, string>
  toolOutputText: Map<string, ToolOutputAccumulator>
  threadId: string | null
  /** The Switchboard MCP server was registered on this app-server. */
  switchboardMcp: boolean
  /** Cached `skills/list` response. Populated on first listSkills() call. */
  skills: ProviderSkill[] | null
  /** Live `model/list`, keyed on the resolved CLI's identity. Never empty. */
  models: CatalogCache | null
  /** Wall-clock turn-start timestamp; null when no turn is in flight. */
  turnStartedAt: number | null
  /** The running turn's first and latest token readings, for its `turnUsage`. */
  turnTokens?: {
    turnId: string
    first: { total: CodexTokenBreakdown; last: CodexTokenBreakdown }
    end: { total: CodexTokenBreakdown }
  }
  /** Messages sent with delivery 'queue' while a turn ran, oldest first. */
  queuedTurns: Array<{
    id?: string
    message: string
    runtimeMode?: RuntimeMode
    images?: Array<{ url: string; mimeType?: string }>
  }>
  /** Nothing queued starts until the user resumes: a turn failed (see holdQueue). */
  queueHeld: boolean
  /** What the running or last turn was given, steers included. */
  turnInput?: TurnInput
  /** The turn a signed-out account refused: sent on resume, or with the next message. */
  signedOut?: TurnInput
  /** Replaced by a new app-server on purpose: its exit is not reported. */
  replaced?: boolean
  /** From the running turn's final `error` notification; its turn/completed carries it. */
  turnLimit?: TurnLimit | null
  /** Active codex turn id (from turn/start response or turn/started); null
   * when idle. Required as `expectedTurnId` to steer a running turn. */
  activeTurnId: string | null
  /** A turn/start RPC that has been sent but has not returned its turn id yet.
   * Follow-up sends wait for it so they steer instead of starting a second
   * provider turn in the response gap. */
  turnStartPromise: Promise<void> | null
  /** Turns Stop interrupted whose own turn/completed has not arrived yet. */
  stoppedTurnIds: Set<string>
  /** Commands and tool calls that started and did not complete. */
  openItems: Set<string>
  /** Codex threads of the agents this one spawned. */
  agentThreads: Set<string>
}

const OPEN_ITEM_TYPES = new Set(['commandExecution', 'mcpToolCall', 'dynamicToolCall', 'collabAgentToolCall'])

/** What an item says about work that can outlive the turn: open calls and spawned agents. */
function noteCodexWork(active: ActiveSession, method: string, item: Record<string, unknown>): void {
  const id = typeof item.id === 'string' ? item.id : ''
  if (id && OPEN_ITEM_TYPES.has(String(item.type))) {
    if (method === 'item/started') active.openItems.add(id)
    else if (method === 'item/completed') active.openItems.delete(id)
  }
  const receivers = Array.isArray(item.receiverThreadIds) ? item.receiverThreadIds : []
  for (const agent of [...receivers, item.agentThreadId])
    if (typeof agent === 'string' && agent !== active.threadId) active.agentThreads.add(agent)
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' ? (value as Record<string, unknown>) : null
}

function stringifyMaybe(value: unknown): string | undefined {
  if (value === undefined || value === null) return undefined
  if (typeof value === 'string') return value
  try {
    return JSON.stringify(value, null, 2)
  } catch {
    return String(value)
  }
}

/** An account that runs on its own key has no login to renew. */
function isSignedOut(active: ActiveSession, error: Parameters<typeof codexErrorSignedOut>[0]): boolean {
  if (!codexErrorSignedOut(error)) return false
  const env = active.startOpts.resolvedEnv
  return !env?.OPENAI_API_KEY && !env?.CODEX_API_KEY
}

function signedOutMessage(active: ActiveSession): string {
  const command = oauthLoginCommand('codex', active.startOpts.resolvedOauthDir || '~/.codex', loginShellFor())
  return `This Codex account is signed out. Your message is kept and is sent when you sign in. In a terminal: \`${command}\``
}

function isMissingThreadError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error)
  return /thread(?:\s+\S+)?\s+(?:is\s+)?not (?:found|loaded)\b|no rollout found\b/i.test(message)
}

type ParsedMcpElicitation =
  | {
      kind: 'confirm'
      message: string
      toolName: string
      policyToolName: string
    }
  | {
      kind: 'form'
      fields: McpElicitationField[]
      questions: Array<{
        id: string
        header: string
        question: string
        options: Array<{ label: string }>
        multiSelect: boolean
      }>
    }

function mcpElicitationToolName(request: Record<string, unknown>): string {
  const serverName =
    typeof request.serverName === 'string' && request.serverName.trim() ? request.serverName.trim() : null
  const message = typeof request.message === 'string' ? request.message : ''
  const messageTool = message.match(/\brun tool "([^"]+)"/i)?.[1]?.trim()
  if (serverName && messageTool) return `${serverName}.${messageTool}`
  return messageTool || serverName || 'mcp'
}

function parseMcpElicitation(params: unknown): ParsedMcpElicitation | null {
  const request = asRecord(params)
  const schema = asRecord(request?.requestedSchema)
  const properties = asRecord(schema?.properties)
  if (request?.mode !== 'form' || !properties) return null

  if (Object.keys(properties).length === 0) {
    return {
      kind: 'confirm',
      message: typeof request.message === 'string' ? request.message : 'Allow MCP tool call?',
      toolName: mcpElicitationToolName(request),
      policyToolName: 'mcp_tool',
    }
  }

  const fields: McpElicitationField[] = []
  const questions = Object.entries(properties).flatMap(([id, value]) => {
    const property = asRecord(value)
    if (!property) return []
    const type = property.type
    if (type !== 'string' && type !== 'boolean' && type !== 'number' && type !== 'integer' && type !== 'array') {
      return []
    }

    fields.push({ id, type })
    const enumValues = type === 'array' ? asRecord(property.items)?.enum : property.enum
    const labels = Array.isArray(enumValues) ? enumValues.map(String) : type === 'boolean' ? ['Yes', 'No'] : []

    return [
      {
        id,
        header: typeof property.title === 'string' ? property.title : id,
        question:
          typeof property.description === 'string'
            ? property.description
            : typeof request.message === 'string'
              ? request.message
              : id,
        options: labels.map((label) => ({ label })),
        multiSelect: type === 'array',
      },
    ]
  })

  return fields.length > 0 ? { kind: 'form', fields, questions } : null
}

function mcpFormContent(fields: McpElicitationField[], answers: string[][]): Record<string, unknown> {
  return Object.fromEntries(
    fields.map((field, index) => {
      const values = answers[index] ?? []
      const first = values[0] ?? ''
      if (field.type === 'boolean') return [field.id, first.toLowerCase() === 'yes' || first === 'true']
      if (field.type === 'number' || field.type === 'integer') return [field.id, Number(first)]
      if (field.type === 'array') return [field.id, values]
      return [field.id, first]
    }),
  )
}

function codexFileEdits(item: Record<string, unknown>): Array<{
  file_path: string
  move_path?: string
  old_string: string
  new_string: string
}> {
  if (!Array.isArray(item.changes)) return []
  return item.changes.flatMap((value) => {
    const change = asRecord(value)
    if (typeof change?.path !== 'string' || typeof change.diff !== 'string') return []
    const filePath = change.path
    const kind = asRecord(change.kind)
    const movePath = typeof kind?.move_path === 'string' ? kind.move_path : undefined
    const hunks: Array<{ oldLines: string[]; newLines: string[] }> = []
    let hunk: { oldLines: string[]; newLines: string[] } | null = null
    for (const line of change.diff.split('\n')) {
      if (line.startsWith('@@')) {
        hunk = { oldLines: [], newLines: [] }
        hunks.push(hunk)
        continue
      }
      if (!hunk || line === '\\ No newline at end of file') continue
      if (line.startsWith('-')) hunk.oldLines.push(line.slice(1))
      else if (line.startsWith('+')) hunk.newLines.push(line.slice(1))
      else if (line.startsWith(' ')) {
        hunk.oldLines.push(line.slice(1))
        hunk.newLines.push(line.slice(1))
      }
    }
    const edits = hunks.map(({ oldLines, newLines }) => ({
      file_path: filePath,
      ...(movePath ? { move_path: movePath } : {}),
      old_string: oldLines.join('\n'),
      new_string: newLines.join('\n'),
    }))
    if (edits.length > 0 || !movePath) return edits
    return [{ file_path: filePath, move_path: movePath, old_string: '', new_string: '' }]
  })
}

function codexFileChangeOutput(status: unknown): string {
  if (status === 'completed') return 'Applied'
  if (status === 'declined') return 'Declined'
  if (status === 'failed') return 'Failed'
  return 'Finished'
}

export function parseCodexModels(input: unknown): ModelOption[] {
  const root = asRecord(input)
  const entries = Array.isArray(root?.data) ? root.data : []
  return entries.flatMap((entry) => {
    const model = asRecord(entry)
    const id = typeof model?.id === 'string' ? model.id : typeof model?.model === 'string' ? model.model : null
    if (!id || model?.hidden === true) return []
    return [
      {
        id,
        label: typeof model?.displayName === 'string' ? model.displayName : id,
        tier: inferModelTier(id),
        ...(Array.isArray(model?.supportedReasoningEfforts)
          ? { effortLevels: parseEffortLevels(model.supportedReasoningEfforts) }
          : {}),
        ...(isReasoningEffort(model?.defaultReasoningEffort) ? { defaultEffort: model.defaultReasoningEffort } : {}),
      },
    ]
  })
}

function codexToolName(item: Record<string, unknown>): string | null {
  const type = typeof item.type === 'string' ? item.type : ''
  if (type === 'commandExecution') return 'Bash'
  if (type === 'fileChange') return 'Edit'
  if (type === 'mcpToolCall') {
    const server = typeof item.server === 'string' ? item.server : 'MCP'
    const tool = typeof item.tool === 'string' ? item.tool : 'tool'
    return `${server}:${tool}`
  }
  if (type === 'dynamicToolCall') {
    return typeof item.tool === 'string' ? item.tool : 'Tool'
  }
  if (type === 'collabAgentToolCall') {
    return typeof item.tool === 'string' ? item.tool : 'Agent'
  }
  if (type === 'webSearch') return 'WebSearch'
  if (type === 'imageView') return 'Read'
  if (type === 'imageGeneration') return 'ImageGeneration'
  return null
}

function codexToolInput(item: Record<string, unknown>): unknown {
  const type = typeof item.type === 'string' ? item.type : ''
  if (type === 'commandExecution') {
    return {
      command: typeof item.command === 'string' ? item.command : '',
      ...(typeof item.cwd === 'string' ? { cwd: item.cwd } : {}),
    }
  }
  if (type === 'fileChange') {
    return { changes: item.changes ?? [] }
  }
  if (type === 'mcpToolCall' || type === 'dynamicToolCall') {
    return {
      ...(item.arguments !== undefined ? { arguments: item.arguments } : {}),
      ...(typeof item.namespace === 'string' ? { namespace: item.namespace } : {}),
      ...(typeof item.server === 'string' ? { server: item.server } : {}),
      ...(typeof item.tool === 'string' ? { tool: item.tool } : {}),
    }
  }
  if (type === 'collabAgentToolCall') {
    return {
      ...(typeof item.tool === 'string' ? { tool: item.tool } : {}),
      ...(typeof item.prompt === 'string' ? { prompt: item.prompt } : {}),
      ...(typeof item.model === 'string' ? { model: item.model } : {}),
    }
  }
  if (type === 'webSearch') {
    return { query: typeof item.query === 'string' ? item.query : '' }
  }
  if (type === 'imageView') {
    return { file_path: typeof item.path === 'string' ? item.path : '' }
  }
  return item
}

function codexToolOutput(item: Record<string, unknown>): string | undefined {
  const type = typeof item.type === 'string' ? item.type : ''
  if (type === 'commandExecution') return stringifyMaybe(item.aggregatedOutput)
  if (type === 'fileChange') return stringifyMaybe(item.changes)
  if (type === 'mcpToolCall') return stringifyMaybe(item.result ?? item.error)
  if (type === 'dynamicToolCall') return stringifyMaybe(item.contentItems)
  if (type === 'collabAgentToolCall') return stringifyMaybe(item.agentsStates)
  if (type === 'webSearch') return stringifyMaybe(item.action)
  if (type === 'imageGeneration') return stringifyMaybe(item.savedPath ?? item.result)
  return undefined
}

/**
 * Normalize Codex's `skills/list` response into ProviderSkill shape.
 * Codex's wire shape (per app-server v2): `{ skills: [{ name, description? }] }`.
 * Be defensive - accept top-level array too in case the schema shifts.
 */
export function parseCodexSkills(input: unknown): ProviderSkill[] {
  const root = asRecord(input)
  const grouped = Array.isArray(root?.data) ? root.data : null
  const arr = grouped
    ? grouped.flatMap((entry) => {
        const group = asRecord(entry)
        return Array.isArray(group?.skills) ? group.skills : []
      })
    : Array.isArray(input)
      ? input
      : Array.isArray(root?.skills)
        ? root.skills
        : []
  const out: ProviderSkill[] = []
  for (const entry of arr) {
    if (!entry || typeof entry !== 'object') continue
    const obj = entry as Record<string, unknown>
    const rawName = typeof obj.name === 'string' ? obj.name : null
    if (!rawName) continue
    if (obj.enabled === false) continue
    const name = rawName.replace(/^\$/, '').replace(/^\//, '').trim()
    if (!name) continue
    const description = typeof obj.description === 'string' ? obj.description : undefined
    const argumentHint =
      typeof obj.argumentHint === 'string'
        ? obj.argumentHint
        : typeof obj.argument_hint === 'string'
          ? obj.argument_hint
          : undefined
    out.push({
      name,
      ...(description ? { description } : {}),
      ...(argumentHint ? { argumentHint } : {}),
      ...(typeof obj.path === 'string' ? { path: obj.path } : {}),
      source: 'codex',
    })
  }
  const seen = new Set<string>()
  return out.filter((s) => {
    const k = s.name.toLowerCase()
    if (seen.has(k)) return false
    seen.add(k)
    return true
  })
}

/** Install dirs searched after the PATH dirs; on a version tie this order wins. */
function codexFallbackDirs(home: string): string[] {
  return ['/opt/homebrew/bin', '/usr/local/bin', `${home}/.npm-global/bin`]
}

/**
 * The user's newest `codex` (`findUserCli`: login-shell PATH, Switchboard's
 * PATH, the install dirs). Switchboard ships none, so null means not
 * installed; a copy an older Switchboard left on a remote is never run.
 */
export function findCodexPath(): string | null {
  return findUserCli('codex', codexFallbackDirs(process.env.HOME || ''), buildCodexCliEnv())?.path ?? null
}

/**
 * Finder-launched Electron apps miss shell-profile PATH additions, and the
 * remote backend's non-interactive ssh PATH omits ~/.local/bin altogether.
 * Build a CLI-friendly env with the managed bin dir FIRST so discovery and
 * spawn agree on which codex wins.
 */
export function buildCodexCliEnv(): Record<string, string> {
  const raw = { ...process.env }
  delete raw.ELECTRON_RUN_AS_NODE
  const home = raw.HOME || ''
  withManagedPath(raw, [...codexFallbackDirs(home), ...loginShellPathDirs()])
  const env: Record<string, string> = {}
  for (const [k, v] of Object.entries(raw)) {
    if (v !== undefined) env[k] = v
  }
  // Ambient CODEX_HOME is the launching shell's, not this instance's. Replace
  // it with the canonical default up front so the only way a session gets a
  // non-default credential dir is its own oauth_dir/env overlay.
  env.CODEX_HOME = canonicalCodexHome()
  return env
}

/**
 * PATH entries from the user's login shell, which a Finder-launched Electron
 * app never inherits.
 *
 * `peekShellEnv`, never the blocking `loadShellEnv`: this runs on session
 * start, the Settings "Test" probe and the usage probe, and starting an
 * interactive login shell there froze the whole app behind the user's dotfile
 * chain. Cold, it returns nothing and schedules the process-wide warmup - the
 * managed bin dir and the fallback dirs still resolve the common installs
 * immediately, and `codexExecutable` revalidates, so a shell-only codex is
 * picked up on a later lookup once the warmup lands.
 *
 * Only its PATH is ever taken, never its CODEX_HOME, which would put the
 * launching shell's account back in charge of the session.
 */
function loginShellPathDirs(): string[] {
  const shellPath = peekShellEnv()?.PATH
  if (!shellPath) return []
  return shellPath.split(process.platform === 'win32' ? ';' : ':').filter(Boolean)
}

/**
 * Revalidating resolution cache.
 *
 * The previous `let cachedCodexPath: string | null | undefined` latched a MISS
 * forever: a remote backend that booted before provisioning installed codex
 * reported the provider permanently unavailable, and the only cure was
 * restarting a process that might have been up for days. A hit is also
 * revalidated, so an upgraded CLI is picked up in place.
 */
const codexExecutable = createExecutableCache({
  resolve: findCodexPath,
  identify: executableIdentity,
})

export class CodexAdapter implements ProviderAdapter {
  readonly provider = 'codex' as const
  private sessions = new Map<string, ActiveSession>()
  /** A new app-server starting for a session whose old one died, by thread. */
  private restarts = new Map<string, Promise<ActiveSession>>()

  async isAvailable(): Promise<boolean> {
    return codexExecutable.refresh() !== null
  }

  async startSession(opts: SessionStartOpts, onEvent: (event: RuntimeEvent) => void): Promise<ProviderSession> {
    return this.launch(opts, onEvent)
  }

  /** A defined `knownThreadId` (null: none) skips the lookup: a restart already did it. */
  private async launch(
    opts: SessionStartOpts,
    onEvent: (event: RuntimeEvent) => void,
    knownThreadId?: string | null,
  ): Promise<ProviderSession> {
    const executable = codexExecutable.refresh()
    if (!executable) {
      throw new Error('Codex CLI not found. Install with: npm install -g @openai/codex')
    }

    const session: ProviderSession = {
      threadId: opts.threadId,
      provider: 'codex',
      status: 'connecting',
      model: opts.model,
      runtimeMode: opts.runtimeMode ?? 'sandbox',
      cwd: opts.cwd,
      createdAt: Date.now(),
      reasoningEffort: opts.reasoningEffort,
      instanceId: opts.instanceId,
    }
    const resumeThreadId = knownThreadId === undefined ? await this.resolveResumeThreadId(opts) : knownThreadId
    if (resumeThreadId) session.sessionId = resumeThreadId

    const active: ActiveSession = {
      session,
      startOpts: opts,
      child: null,
      onEvent,
      portableHistory: opts.portableHistory,
      nextRpcId: 1,
      pendingRpcs: new Map(),
      pendingApprovals: new Map(),
      assistantMessageText: new Map(),
      toolOutputText: new Map(),
      threadId: resumeThreadId,
      switchboardMcp: !!opts.switchboardMcp,
      skills: null,
      models: opts.knownModels?.length
        ? { models: opts.knownModels, identity: codexExecutable.current()?.identity ?? null }
        : null,
      turnStartedAt: null,
      queuedTurns: [],
      queueHeld: false,
      activeTurnId: null,
      turnStartPromise: null,
      stoppedTurnIds: new Set(),
      openItems: new Set(),
      agentThreads: new Set(),
    }

    this.sessions.set(opts.threadId, active)

    // CODEX_HOME points at a per-instance dir when auth_mode='oauth_dir',
    // letting each instance be `codex login`'d under a separate account, and
    // at the canonical ~/.codex otherwise - shared with the Test/usage probes
    // via applyCodexHome so no path can resolve a different account.
    const baseEnv = buildCodexCliEnv()
    applyEnvOverlay(baseEnv, opts.resolvedEnv)
    applyCodexHome(baseEnv, opts.resolvedOauthDir)
    // Marked last, like Claude's, so an instance overlay cannot unset it.
    const codexEnv = markAgentSpawnEnv(baseEnv)

    // Spawn codex app-server. One per chat, so the Switchboard MCP server's
    // per-chat token can ride config overrides; the user's own servers in
    // config.toml load as before.
    const appServerArgs = [
      'app-server',
      ...(opts.switchboardMcp ? codexSwitchboardMcpArgs(opts.switchboardMcp) : []),
      ...codexSecretsDirArgs(opts.resolvedEnv?.[SECRETS_DIR_ENV]),
      ...codexCliPathRepairArgs(codexEnv.CODEX_HOME, executable.path),
    ]
    const child = spawn(
      ...crossLaunch(executable.path, appServerArgs, {
        cwd: opts.cwd,
        stdio: ['pipe', 'pipe', 'pipe'] as const,
        env: codexEnv,
      }),
    )

    active.child = child

    // Parse stdout as newline-delimited JSON
    const rl = createInterface({ input: child.stdout })
    rl.on('line', (line) => {
      if (!line.trim()) return
      if (WIRE_LOG) log.debug(`codex -> ${truncateLogPayload(line)}`)
      try {
        const parsed = JSON.parse(line)
        this.handleMessage(opts.threadId, active, parsed)
      } catch {
        log.warn(`invalid JSON from codex: ${maskLog(line).slice(0, 200)}`)
      }
    })

    // Capture early stderr so init failures can include codex's own
    // complaints (e.g. "please run `codex login`") in the user-facing
    // error message. Switched off once initialize() succeeds.
    let initStderrBuf = ''
    let captureInitStderr = true
    const stderrLines = new LogLines((text) => log.warn(`codex stderr: ${truncateLogPayload(text)}`))
    child.stderr?.on('data', (data: Buffer) => {
      const chunk = data.toString()
      stderrLines.push(chunk)
      if (captureInitStderr && initStderrBuf.length < INIT_STDERR_CAPTURE_LIMIT) {
        initStderrBuf = (initStderrBuf + chunk).slice(0, INIT_STDERR_CAPTURE_LIMIT)
      }
    })

    child.on('close', (code) => {
      stderrLines.end()
      log.info(`codex process exited: code=${code}`)
      active.child = null
      active.session.status = code === 0 ? 'stopped' : 'error'
      // Reject any in-flight RPCs so their awaiting callers don't hang forever
      // (and their promise/closure entries don't leak). Mirrors stopSession.
      for (const [, pending] of active.pendingRpcs) {
        pending.reject(new Error('Codex process exited'))
      }
      active.pendingRpcs.clear()
      if (active.replaced) return
      this.dropQueuedOnExit(opts.threadId, active)
      onEvent({ type: 'status', threadId: opts.threadId, status: active.session.status })
    })

    child.on('error', (err) => {
      active.child = null
      active.session.status = 'error'
      onEvent({ type: 'error', threadId: opts.threadId, message: err.message })
      onEvent({ type: 'status', threadId: opts.threadId, status: 'error' })
    })

    // Send initialize RPC, bounded by INIT_TIMEOUT_MS. Without the bound, a
    // hung codex (wrong binary, waiting on stdin auth, etc.) would leave
    // this promise pending forever - the caller's `await startSession(...)`
    // would never return, the user would see no error, and a later
    // stopSession would finally reject the RPC with "Session stopped"
    // surfacing as a misleading "Init failed" much later. See CHANGELOG.
    try {
      await withTimeout(
        this.sendRpc(active, 'initialize', {
          clientInfo: SWITCHBOARD_CLIENT_INFO,
          capabilities: {
            experimentalApi: true,
          },
        }),
        INIT_TIMEOUT_MS,
        'initialize',
      )
      captureInitStderr = false
      this.sendNotification(active, 'initialized')
      if (resumeThreadId) {
        const approvalPolicy = RUNTIME_MODE_TO_CODEX_POLICY[session.runtimeMode] ?? 'on-request'
        const sandbox = RUNTIME_MODE_TO_CODEX_THREAD_SANDBOX[session.runtimeMode] ?? 'read-only'
        try {
          const resumed = await this.sendRpc(active, 'thread/resume', {
            threadId: resumeThreadId,
            cwd: session.cwd,
            approvalPolicy,
            sandbox,
            developerInstructions: AGENT_DIGEST_PROMPT_RULE,
            ...codexReviewer(session.runtimeMode),
            ...(session.model ? { model: session.model } : {}),
          })
          const result = resumed as { thread?: { id?: string } } | null
          const resumedId = result?.thread?.id ?? resumeThreadId
          active.threadId = resumedId
          active.resumed = true
          session.sessionId = resumedId
          onEvent({ type: 'session', threadId: opts.threadId, sessionId: resumedId })
        } catch (err) {
          if (!isMissingThreadError(err)) throw err
          active.threadId = null
          session.sessionId = undefined
          active.needsVisibleHistory = true
          onEvent({
            type: 'error',
            threadId: opts.threadId,
            message: `Could not resume Codex thread ${resumeThreadId}; the next turn starts a new thread with the visible conversation as context. ${err instanceof Error ? err.message : String(err)}`,
          })
        }
      }
      active.session.status = 'idle'
      onEvent({ type: 'status', threadId: opts.threadId, status: 'idle' })
    } catch (err) {
      captureInitStderr = false
      active.session.status = 'error'
      const baseMessage = err instanceof Error ? err.message : String(err)
      const stderrTrail = initStderrBuf.trim()
      const message = stderrTrail
        ? `Init failed: ${baseMessage}\n\nCodex stderr:\n${stderrTrail}`
        : `Init failed: ${baseMessage}`
      // Tear down the child + registry entry so the next sendTurn doesn't
      // race on a half-initialized session.
      if (active.child) {
        try {
          active.child.kill('SIGTERM')
        } catch (killErr) {
          log.debug(`SIGTERM on codex child failed during init cleanup, likely already dead`, {
            threadId: opts.threadId,
            killErr,
          })
        }
        active.child = null
      }
      this.sessions.delete(opts.threadId)
      onEvent({ type: 'error', threadId: opts.threadId, message })
      onEvent({ type: 'status', threadId: opts.threadId, status: 'error' })
      // Reject the caller's promise so ChatPanel.handleSend's catch fires
      // and clears its providerStartedRef - otherwise the ref stays in
      // the "started" set and subsequent sends silently no-op on the
      // session-init path.
      throw new Error(message)
    }

    log.info(`session started: ${opts.threadId}`)
    return session
  }

  /**
   * The app-server exited (killed or crashed) under a session nobody stopped.
   * Start a new one on the same Codex thread. One attempt per send: a failed
   * start rejects that send and leaves the dead session for the next one.
   */
  private restartAppServer(threadId: string, dead: ActiveSession): Promise<ActiveSession> {
    // Started on the next microtask, so the map holds it before the body runs.
    const restart = Promise.resolve().then(async () => {
      log.warn('codex app-server is gone, starting a new one for this send', {
        threadId,
        codexThreadId: dead.threadId,
      })
      const { session } = dead
      try {
        const resumeThreadId = dead.threadId ?? (await this.resolveResumeThreadId(dead.startOpts))
        if (!this.restarts.has(threadId)) throw new Error(`Session ${threadId} not found or not connected`)
        await this.launch(
          {
            ...dead.startOpts,
            cwd: session.cwd,
            model: session.model,
            runtimeMode: session.runtimeMode,
            reasoningEffort: session.reasoningEffort,
          },
          dead.onEvent,
          resumeThreadId,
        )
        const next = this.sessions.get(threadId)!
        if (dead.needsVisibleHistory) next.needsVisibleHistory = true
        next.skills ??= dead.skills
        next.models ??= dead.models
        next.signedOut = dead.signedOut
        if (dead.replaced) {
          next.queuedTurns = dead.queuedTurns
          next.queueHeld = dead.queueHeld
        }
        return next
      } catch (err) {
        // Not after stopSession, which drops the pending restart.
        if (this.restarts.has(threadId) && !this.sessions.get(threadId)?.child) {
          this.sessions.set(threadId, dead)
        }
        throw err
      } finally {
        this.restarts.delete(threadId)
      }
    })
    this.restarts.set(threadId, restart)
    return restart
  }

  /** A running app-server keeps the login it started with, so a turn kept by a sign-out needs a new one. */
  private restartForLogin(threadId: string, active: ActiveSession): Promise<ActiveSession> {
    active.replaced = true
    active.child?.kill('SIGTERM')
    active.child = null
    return this.restartAppServer(threadId, active)
  }

  private async resolveResumeThreadId(opts: SessionStartOpts): Promise<string | null> {
    try {
      const typed = resolveResumeSegment(opts.threadId, 'codex', opts.instanceId)
      if (typed) return typed.provider_session_id
    } catch (err) {
      // Legacy databases or startup failures still have the old lineage path.
      log.debug('resolveResumeSegment failed - falling back to legacy lineage path', { threadId: opts.threadId, err })
    }
    try {
      const candidates = [
        ...conversationSessionHints(opts.threadId).reverse(),
        ...(opts.resumeSessionId && opts.resumeSessionId !== opts.threadId ? [opts.resumeSessionId] : []),
      ]
      if (candidates.length === 0) return null
      const copies = await scanCodexSessionCopies(new Set(candidates), codexCandidateDirs())
      const available = new Set(copies.map((copy) => copy.id))
      return candidates.find((candidate) => available.has(candidate)) ?? null
    } catch {
      return null
    }
  }

  async sendTurn(
    threadId: string,
    message: string,
    runtimeMode?: RuntimeMode,
    images?: Array<{ url: string; mimeType?: string }>,
    delivery?: TurnDelivery,
    queuedId?: string,
  ): Promise<void> {
    return this.deliverTurn(threadId, message, runtimeMode, images, delivery, queuedId, false)
  }

  private async deliverTurn(
    threadId: string,
    message: string,
    runtimeMode: RuntimeMode | undefined,
    images: Array<{ url: string; mimeType?: string }> | undefined,
    delivery: TurnDelivery | undefined,
    queuedId: string | undefined,
    /** Set only by drainQueued, which owns the next drain step itself. */
    fromQueue: boolean,
  ): Promise<void> {
    // A send during a restart waits for its initialize and thread/resume.
    const restarting = this.restarts.get(threadId)
    let active = restarting ? await restarting : this.sessions.get(threadId)
    if (active?.signedOut && active.child && !active.activeTurnId && !active.turnStartPromise)
      active = await this.restartForLogin(threadId, active)
    if (active && !active.child) active = await this.restartAppServer(threadId, active)
    if (!active?.child) throw new Error(`Session ${threadId} not found or not connected`)

    // Queued behind a running (or starting) turn: kept with its own runtime
    // mode, which must not reach the running turn, and started as its own
    // turn once that one completes (see drainQueued).
    if (delivery === 'queue' && (active.activeTurnId || active.turnStartPromise)) {
      // A message joining an empty queue starts a new one, not held.
      if (active.queuedTurns.length === 0) active.queueHeld = false
      active.queuedTurns.push({ id: queuedId, message, runtimeMode, images })
      if (queuedId) active.onEvent({ type: 'turn.queued', threadId, messageId: queuedId })
      return
    }

    // Pick up mode override (same semantics as claude-adapter)
    if (runtimeMode && runtimeMode !== active.session.runtimeMode) {
      active.session.runtimeMode = runtimeMode
    }
    // The message a sign-out kept goes first, in the same turn.
    const kept = active.signedOut && joinTurnInput(active.signedOut, { message, images })
    if (kept) {
      active.signedOut = undefined
      message = kept.message
      images = kept.images
    }
    const input: TurnInput = { message, images }
    message = await withVisibleHistory(active, threadId, message)

    // A model chosen before the live catalog existed - a persisted picker
    // value, or the static list's default - must not go on being sent once
    // codex's own catalog no longer offers it (see model-catalog.ts). Checked
    // on every turn rather than once, since `active.models` only gets a live
    // catalog after the renderer's first listModels() call.
    const reconciledModel = reconcileSelectedModel(active.session.model, active.models)
    if (active.session.model && !reconciledModel) {
      log.warn(
        `codex model ${active.session.model} is no longer in the live catalog for ${threadId} - clearing it so the CLI default takes over`,
      )
      active.onEvent({ type: 'model.unavailable', threadId, model: active.session.model })
    }
    active.session.model = reconciledModel

    // Build current Codex app-server v2 user input blocks.
    const buildContent = (text: string): Array<Record<string, unknown>> => {
      const blocks: Array<Record<string, unknown>> = []
      if (text) {
        const skillMention = text.match(/^\s*\$([A-Za-z][\w-]*)(?:\s+([\s\S]*))?$/)
        const skill = skillMention
          ? active.skills?.find((candidate) => candidate.name.toLowerCase() === skillMention[1].toLowerCase())
          : undefined
        if (skill?.path) {
          blocks.push({ type: 'skill', name: skill.name, path: skill.path })
          const instruction = skillMention?.[2]?.trim()
          if (instruction) blocks.push({ type: 'text', text: instruction })
        } else {
          blocks.push({ type: 'text', text })
        }
      }
      if (images && images.length > 0) {
        for (const img of images) {
          // Codex accepts data URLs directly - no need to strip the prefix.
          blocks.push({ type: 'image', url: img.url })
        }
      }
      return blocks
    }
    let content = buildContent(message)

    // A follow-up can arrive after turn/start was sent but before its response
    // provides activeTurnId. Wait through that narrow gap, then take the steer
    // path below instead of accidentally opening a concurrent Codex turn.
    if (active.turnStartPromise) await active.turnStartPromise

    // Mid-turn send with a live turn id → steer it (inject into the running
    // turn) rather than starting a concurrent one. Only a fresh turn resets
    // status/timestamp; steering leaves the in-flight turn's clock alone.
    const activeTurnId = active.activeTurnId
    if (activeTurnId) {
      const noteSteer = () => {
        active.turnInput = (active.turnInput && joinTurnInput(active.turnInput, input)) ?? active.turnInput
      }
      const steer = (expectedTurnId: string) =>
        this.sendRpc(active, 'turn/steer', {
          threadId: active.threadId,
          input: content,
          expectedTurnId,
        })
      try {
        const steered = await steer(activeTurnId)
        // Track the (possibly advanced) turn id so a follow-up steer targets
        // the right turn.
        const steeredTurnId = (steered as { turnId?: string } | null)?.turnId
        if (typeof steeredTurnId === 'string') active.activeTurnId = steeredTurnId
        noteSteer()
        return
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err)
        const liveTurnId = msg.match(/\bfound\s+([\w-]+)/i)?.[1]
        if (!liveTurnId) throw err

        log.warn(`codex turn id changed; retrying steer against ${liveTurnId}`)
        active.activeTurnId = liveTurnId
        const steered = await steer(liveTurnId)
        const steeredTurnId = (steered as { turnId?: string } | null)?.turnId
        if (typeof steeredTurnId === 'string') active.activeTurnId = steeredTurnId
        noteSteer()
        return
      }
    }

    active.session.status = 'running'
    active.turnStartedAt = Date.now()
    active.turnLimit = null
    active.turnInput = input
    active.onEvent({ type: 'status', threadId, status: 'running' })

    const approvalPolicy = RUNTIME_MODE_TO_CODEX_POLICY[active.session.runtimeMode] ?? 'on-request'
    const reasoningEffort = codexWireEffort(
      active.session.reasoningEffort,
      active.session.model,
      active.models?.models ?? [],
    )
    const sandbox = RUNTIME_MODE_TO_CODEX_THREAD_SANDBOX[active.session.runtimeMode] ?? 'read-only'
    const sandboxPolicy = RUNTIME_MODE_TO_CODEX_TURN_SANDBOX[active.session.runtimeMode] ?? { type: 'readOnly' }

    const ensureThread = async (): Promise<void> => {
      if (!active.threadId) {
        const result = await this.sendRpc(active, 'thread/start', {
          cwd: active.session.cwd,
          approvalPolicy,
          sandbox,
          // `developerInstructions` layers on top of Codex's own base
          // instructions (unlike `baseInstructions`, which replaces them) -
          // the same "append, don't replace" contract as Claude's
          // `systemPrompt` preset `append` above.
          developerInstructions: AGENT_DIGEST_PROMPT_RULE,
          ...codexReviewer(active.session.runtimeMode),
          ...(active.session.model ? { model: active.session.model } : {}),
        })
        const r = result as { thread?: { id?: string }; threadId?: string } | null | undefined
        active.threadId = r?.thread?.id ?? r?.threadId ?? null
        if (!active.threadId) {
          throw new Error('Codex thread/start did not return a thread id')
        }
        active.session.sessionId = active.threadId
        active.onEvent({ type: 'session', threadId, sessionId: active.threadId })
      }
    }

    // `/compact` is not text for the model: the app-server compacts on request,
    // and reports it as a turn holding a contextCompaction item.
    const compact = message.trim() === COMPACT_COMMAND && !images?.length
    if (compact && !active.threadId) {
      active.session.status = 'idle'
      active.onEvent({ type: 'status', threadId, status: 'idle' })
      throw new Error('Nothing to compact yet.')
    }
    const startTurn = async (): Promise<void> => {
      if (compact) {
        await this.sendRpc(active, 'thread/compact/start', { threadId: active.threadId })
        return
      }
      const started = await this.sendRpc(active, 'turn/start', {
        threadId: active.threadId,
        input: content,
        approvalPolicy,
        sandboxPolicy,
        ...codexReviewer(active.session.runtimeMode),
        cwd: active.session.cwd,
        ...(active.session.model ? { model: active.session.model } : {}),
        ...(reasoningEffort ? { effort: reasoningEffort } : {}),
      })
      const startedTurnId = (started as { turn?: { id?: string } } | null)?.turn?.id
      if (typeof startedTurnId === 'string') active.activeTurnId = startedTurnId
    }

    const startPromise = (async () => {
      try {
        await ensureThread()
        try {
          await startTurn()
        } catch (err) {
          if (!isMissingThreadError(err)) throw err
          log.warn(
            `codex thread disappeared, retrying turn on a fresh thread: ${err instanceof Error ? err.message : String(err)}`,
          )
          active.threadId = null
          active.session.sessionId = undefined
          if (active.resumed) {
            // The thread this session natively resumed is the one that just
            // went missing. The fresh thread below starts empty, so the
            // retried turn must carry the visible conversation - the same
            // fallback a failed native resume already uses - or everything
            // before this turn is lost to the agent.
            active.resumed = false
            active.needsVisibleHistory = true
            content = buildContent(await withVisibleHistory(active, threadId, message))
          }
          await ensureThread()
          await startTurn()
        }
      } catch (err) {
        active.session.status = 'idle'
        active.activeTurnId = null
        active.turnStartedAt = null
        active.onEvent({ type: 'status', threadId, status: 'idle' })
        throw err
      }
    })()
    active.turnStartPromise = startPromise
    try {
      await startPromise
    } catch (err) {
      // No turn/completed will come for a turn that never started, so the
      // messages queued behind it are drained here instead. Clear the failed
      // start first, or the next send would wait on it and fail too.
      if (active.turnStartPromise === startPromise) active.turnStartPromise = null
      if (!fromQueue) this.drainQueued(threadId, active)
      throw err
    } finally {
      if (active.turnStartPromise === startPromise) active.turnStartPromise = null
    }
  }

  async listSkills(threadId: string): Promise<ProviderSkill[]> {
    const active = this.sessions.get(threadId)
    if (!active?.child) return []
    if (active.skills) return active.skills
    try {
      const result = await this.sendRpc(active, 'skills/list', {})
      const parsed = parseCodexSkills(result)
      active.skills = parsed
      log.info(`captured ${parsed.length} codex skills`)
      return parsed
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      // Only cache [] when the method is genuinely unsupported. Transient
      // startup/transport errors should keep retrying so skills can appear
      // once the app-server settles.
      const unsupported = /-32601|method not found|unknown method/i.test(message)
      if (unsupported) {
        log.warn(`skills/list unsupported by this codex build: ${message}`)
        active.skills = []
      } else {
        log.warn(`skills/list failed (will retry): ${message}`)
      }
      return []
    }
  }

  async listModels(threadId: string): Promise<Array<{ id: string; label: string; tier: 'fast' | 'balanced' | 'max' }>> {
    const active = this.sessions.get(threadId)
    if (!active?.child) return []
    // `if (active.models)` used to guard this: `[]` is truthy, so ONE
    // `model/list` that raced a still-booting app-server cached an empty
    // catalog and clients fell back to the static list in shared/models.ts for
    // the session's whole life. shouldRefreshCatalog treats empty as a miss,
    // and re-fetches when the resolved CLI's identity changed under us.
    const identity = codexExecutable.current()?.identity ?? null
    if (!shouldRefreshCatalog(active.models, identity)) return active.models?.models ?? []
    try {
      const result = await this.sendRpc(active, 'model/list', { limit: 100, includeHidden: false })
      active.models = commitCatalog(active.models, parseCodexModels(result), identity)
      return active.models?.models ?? []
    } catch (err) {
      log.warn(`model/list failed: ${err instanceof Error ? err.message : String(err)}`)
      return active.models?.models ?? []
    }
  }

  /**
   * Start the oldest queued message, with the ones behind it that can join it
   * (`takeQueuedBatch`), as one turn. One that cannot
   * start is reported and resolved with a turn.completed, which the registry
   * counts as the end of that accepted turn, and the next one is tried, so a
   * failure never strands the messages behind it.
   */
  private drainQueued(threadId: string, active: ActiveSession): void {
    if (active.queueHeld) return
    const batch = takeQueuedBatch(active.queuedTurns)
    if (!batch) return
    const { turn: next, joined } = batch
    if (next.id) active.onEvent({ type: 'turn.dequeued', threadId, messageId: next.id, reason: 'started' })
    this.deliverTurn(threadId, next.message, next.runtimeMode, next.images, undefined, undefined, true).then(
      () => {
        for (const t of joined)
          if (t.id) active.onEvent({ type: 'turn.dequeued', threadId, messageId: t.id, reason: 'promoted' })
      },
      (err: unknown) => {
        active.queuedTurns.unshift(...joined)
        const reason = err instanceof Error ? err.message : String(err)
        log.warn(`queued codex turn failed to start for ${threadId}: ${reason}`)
        active.onEvent({ type: 'error', threadId, message: `A queued message could not be sent: ${reason}` })
        if (next.id)
          active.onEvent({ type: 'turn.dequeued', threadId, messageId: next.id, reason: 'failed', error: reason })
        active.onEvent({ type: 'turn.completed', threadId })
        // The next one would most likely fail the same way.
        this.holdQueue(threadId, active, 'A queued message could not be sent.')
      },
    )
  }

  /**
   * Stop starting queued messages after a failed turn: the next one would
   * run straight into the same failure (a usage limit, a broken model). The
   * user resumes or cancels them.
   */
  private holdQueue(threadId: string, active: ActiveSession, reason: string): void {
    if (active.queueHeld || active.queuedTurns.length === 0) return
    active.queueHeld = true
    log.info(`holding ${active.queuedTurns.length} queued message(s) on ${threadId}: ${reason}`)
    active.onEvent({ type: 'turn.queue-held', threadId, held: true, reason })
  }

  /** Sends the turn a sign-out kept, on an app-server that reads the new login. The queue behind it follows. */
  private async sendSignedOutTurn(threadId: string, dead: ActiveSession): Promise<void> {
    const active = await this.restartForLogin(threadId, dead)
    const kept = active.signedOut
    // A message sent meanwhile took it along.
    if (!kept) return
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
  }

  async resumeQueuedTurns(threadId: string): Promise<boolean> {
    const active = this.sessions.get(threadId)
    if (active?.signedOut && !active.activeTurnId && !active.turnStartPromise && !this.restarts.has(threadId)) {
      await this.sendSignedOutTurn(threadId, active)
      return true
    }
    if (!active?.queueHeld) return false
    active.queueHeld = false
    active.onEvent({ type: 'turn.queue-held', threadId, held: false })
    if (!active.activeTurnId && !active.turnStartPromise) this.drainQueued(threadId, active)
    return true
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

  async cancelQueuedTurn(threadId: string, queuedId: string): Promise<boolean> {
    const active = this.sessions.get(threadId)
    const index = active?.queuedTurns.findIndex((turn) => turn.id === queuedId) ?? -1
    if (!active || index < 0) return false
    active.queuedTurns.splice(index, 1)
    active.onEvent({ type: 'turn.dequeued', threadId, messageId: queuedId, reason: 'cancelled' })
    return true
  }

  /**
   * Steer a queued message into the running turn. Only while a turn is live:
   * with none, the message would start a turn of its own, which is what the
   * queue is about to do anyway. A steer that fails puts the message back
   * where it was, so it still runs after the turn.
   */
  async promoteQueuedTurn(threadId: string, queuedId: string): Promise<boolean> {
    const active = this.sessions.get(threadId)
    if (!active) return false
    if (active.turnStartPromise) {
      await active.turnStartPromise.catch((err: unknown) => {
        log.debug(`turn start ahead of a promote failed on ${threadId}; its own caller reports it`, err)
      })
    }
    const index = active.queuedTurns.findIndex((turn) => turn.id === queuedId)
    if (index < 0 || !active.activeTurnId) return false
    const [turn] = active.queuedTurns.splice(index, 1)
    try {
      // No runtime mode: the steer joins the running turn, whose mode stands.
      await this.deliverTurn(threadId, turn.message, undefined, turn.images, 'steer', undefined, true)
    } catch (err) {
      log.warn(
        `could not steer queued message into ${threadId}, keeping it queued: ${err instanceof Error ? err.message : String(err)}`,
      )
      active.queuedTurns.splice(Math.min(index, active.queuedTurns.length), 0, turn)
      if (!active.activeTurnId && !active.turnStartPromise) this.drainQueued(threadId, active)
      throw err
    }
    active.onEvent({ type: 'turn.dequeued', threadId, messageId: queuedId, reason: 'promoted' })
    return true
  }

  async setModel(threadId: string, model: string): Promise<void> {
    const active = this.sessions.get(threadId)
    if (!active) return
    active.session.model = model
  }

  async setReasoningEffort(threadId: string, effort: ReasoningEffort): Promise<void> {
    const active = this.sessions.get(threadId)
    if (!active) return
    active.session.reasoningEffort = effort
  }

  async interruptTurn(threadId: string): Promise<void> {
    const active = this.sessions.get(threadId)
    if (!active?.child || !active.threadId) return

    const turnId = active.activeTurnId
    if (!turnId) {
      active.session.status = 'idle'
      active.onEvent({ type: 'status', threadId, status: 'idle' })
      return
    }

    // Stop means stop: the queued messages wait for Resume or Cancel instead
    // of starting when the interrupted turn reports its end.
    this.holdQueue(threadId, active, 'Stopped.')
    active.stoppedTurnIds.add(turnId)
    await withTimeout(
      this.sendRpc(active, 'turn/interrupt', { threadId: active.threadId, turnId }),
      5_000,
      'Codex turn interrupt',
    )
    active.activeTurnId = null
    active.turnStartedAt = null
    active.session.status = 'idle'
    active.onEvent({ type: 'status', threadId, status: 'idle' })
  }

  async respondToRequest(threadId: string, requestId: string, decision: ApprovalDecision): Promise<void> {
    const active = this.sessions.get(threadId)
    if (!active?.child) return

    const pending = active.pendingApprovals.get(requestId)
    if (!pending) return

    active.pendingApprovals.delete(requestId)

    if (pending.mcpConfirm) {
      const approved = decision === 'approve'
      this.writeMessage(active, {
        jsonrpc: '2.0',
        id: pending.jsonRpcId,
        result: approved
          ? { action: 'accept', content: {}, _meta: null }
          : { action: 'decline', content: null, _meta: null },
      })

      active.onEvent({
        type: 'request.closed',
        threadId,
        requestId,
        decision,
      })
      return
    }

    const approved = decision === 'approve'
    this.writeMessage(active, {
      jsonrpc: '2.0',
      id: pending.jsonRpcId,
      result: pending.approvalResult?.(approved) ?? { decision: approved ? 'accept' : 'decline' },
    })

    active.onEvent({
      type: 'request.closed',
      threadId,
      requestId,
      decision,
    })
  }

  runtimeModeOf(threadId: string): RuntimeMode | undefined {
    return this.sessions.get(threadId)?.session.runtimeMode
  }

  resumedNativeSession(threadId: string): boolean {
    return this.sessions.get(threadId)?.resumed === true
  }

  async setRuntimeMode(threadId: string, mode: import('../types').RuntimeMode): Promise<void> {
    const active = this.sessions.get(threadId)
    if (!active) return
    active.session.runtimeMode = mode
    // Codex app-server takes permission policy per turn; mid-turn updates are not supported.
    // The new value will apply on the next turn/start.
    log.info(`runtime mode stored for next turn: ${threadId} → ${mode}`)
  }

  async answerQuestion(threadId: string, requestId: string, answers: string[][]): Promise<void> {
    const active = this.sessions.get(threadId)
    if (!active?.child) return

    const pending = active.pendingApprovals.get(requestId)
    if (!pending) return
    active.pendingApprovals.delete(requestId)

    const result = pending.mcpFields
      ? {
          action: 'accept',
          content: mcpFormContent(pending.mcpFields, answers),
          _meta: null,
        }
      : pending.questionIds
        ? {
            answers: Object.fromEntries(
              pending.questionIds.map((id, index) => [id, { answers: answers[index] ?? [] }]),
            ),
          }
        : { answers }
    // Respond to the server's original userInput request with the answers.
    this.writeMessage(active, {
      jsonrpc: '2.0',
      id: pending.jsonRpcId,
      result,
    })

    active.onEvent({ type: 'question.answered', threadId, requestId, answers })
  }

  async idleHolds(threadId: string): Promise<string[] | null> {
    const active = this.sessions.get(threadId)
    if (!active || this.restarts.has(threadId)) return null
    const holds: Array<[boolean, string]> = [
      [!active.child, 'no_process'],
      [!active.threadId, 'no_resume'],
      [active.turnStartedAt != null || !!active.activeTurnId || !!active.turnStartPromise, 'turn'],
      [active.queuedTurns.length > 0, 'queued'],
      [!!active.signedOut, 'signed_out'],
      [active.pendingApprovals.size > 0, 'card'],
      [active.openItems.size > 0, 'background_command'],
    ]
    const found = holds.filter(([held]) => held).map(([, why]) => why)
    if (found.length > 0) return found
    try {
      if (await this.hasBackgroundTerminal(active)) return ['background_command']
      for (const agent of active.agentThreads) if (await this.agentThreadActive(active, agent)) return ['subagent']
    } catch (err) {
      log.debug(`could not read what still runs on ${threadId}`, err)
      return null
    }
    return []
  }

  private async hasBackgroundTerminal(active: ActiveSession): Promise<boolean> {
    const answer = asRecord(
      await this.sendRpc(active, 'thread/backgroundTerminals/list', { threadId: active.threadId }),
    )
    if (!Array.isArray(answer?.data)) throw new Error('unexpected background terminal list')
    return answer.data.length > 0
  }

  private async agentThreadActive(active: ActiveSession, agent: string): Promise<boolean> {
    try {
      const answer = asRecord(await this.sendRpc(active, 'thread/read', { threadId: agent }))
      const type = asRecord(asRecord(answer?.thread)?.status)?.type
      if (typeof type !== 'string') throw new Error('unexpected agent thread status')
      return type === 'active'
    } catch (err) {
      // A closed agent's thread is gone, and its work with it.
      if (isMissingThreadError(err)) return false
      throw err
    }
  }

  async stopSession(threadId: string): Promise<void> {
    this.restarts.delete(threadId)
    const active = this.sessions.get(threadId)
    if (!active) return

    if (active.child) {
      active.child.kill('SIGTERM')
      active.child = null
    }

    // Reject pending RPCs
    for (const [, pending] of active.pendingRpcs) {
      pending.reject(new Error('Session stopped'))
    }

    for (const turn of active.queuedTurns.splice(0)) {
      if (turn.id) active.onEvent({ type: 'turn.dequeued', threadId, messageId: turn.id, reason: 'dropped' })
    }
    this.sessions.delete(threadId)
    log.info(`session stopped: ${threadId}`)
  }

  // ── JSON-RPC Helpers ─────────────────────────────────────────

  private sendRpc(active: ActiveSession, method: string, params: unknown): Promise<unknown> {
    return new Promise((resolve, reject) => {
      if (!active.child?.stdin?.writable) {
        reject(new Error('Process not connected'))
        return
      }

      const id = active.nextRpcId++
      active.pendingRpcs.set(id, { resolve, reject })

      this.writeMessage(active, {
        jsonrpc: '2.0',
        id,
        method,
        params,
      })
    })
  }

  private writeMessage(active: ActiveSession, msg: unknown): void {
    if (!active.child?.stdin?.writable) return
    const line = JSON.stringify(msg)
    if (WIRE_LOG) log.debug(`codex <- ${truncateLogPayload(line)}`)
    active.child.stdin.write(line + '\n')
  }

  private sendNotification(active: ActiveSession, method: string, params?: unknown): void {
    this.writeMessage(active, {
      jsonrpc: '2.0',
      method,
      ...(params !== undefined ? { params } : {}),
    })
  }

  private handleItemLifecycle(
    threadId: string,
    active: ActiveSession,
    notification: { method: string; params?: unknown },
  ): void {
    const params = asRecord(notification.params)
    const item = asRecord(params?.item)
    if (!item) return
    noteCodexWork(active, notification.method, item)

    const itemId = typeof item.id === 'string' ? item.id : typeof params?.itemId === 'string' ? params.itemId : null
    if (!itemId) return

    const itemType = typeof item.type === 'string' ? item.type : ''
    if (itemType === 'agentMessage') {
      const text = typeof item.text === 'string' ? item.text : ''
      if (text) {
        active.onEvent({
          type: 'content',
          threadId,
          messageId: itemId,
          text,
          streamKind: 'assistant',
        })
      }
      return
    }

    if (itemType === 'reasoning') {
      const summary = Array.isArray(item.summary) ? item.summary.filter((s): s is string => typeof s === 'string') : []
      const content = Array.isArray(item.content) ? item.content.filter((s): s is string => typeof s === 'string') : []
      const text = [...summary, ...content].join('\n').trim()
      if (text) {
        active.onEvent({
          type: 'content',
          threadId,
          messageId: itemId,
          text,
          streamKind: 'reasoning',
        })
      }
      return
    }

    // The same checklist arriving as a thread item, so it renders as one too.
    if (itemType === 'plan' && notification.method === 'item/completed') {
      // This shape carries the checklist as markdown text, not a plan array.
      const text = typeof item.text === 'string' ? item.text : ''
      const items = parseCodexTodoMarkdown(text)
      if (items.length > 0) {
        active.onEvent({ type: 'todo.updated', threadId, todoId: itemId, items })
      }
      return
    }

    if (itemType === 'contextCompaction') {
      // One status row, updated in place, as Claude's: "Compacting..." then "Context compacted".
      const done = notification.method === 'item/completed'
      active.onEvent({ type: 'status', threadId, status: 'running', compacting: !done })
      active.onEvent({
        type: 'content',
        threadId,
        messageId: compactingStatusId(itemId),
        text: compactionStatusText({ id: itemId, ...(done ? { done, result: 'success' as const } : {}) }),
        streamKind: 'reasoning',
      })
      return
    }

    if (itemType === 'fileChange') {
      const edits = codexFileEdits(item)
      for (const [index, input] of edits.entries()) {
        const toolId = `${itemId}:${index}`
        if (notification.method === 'item/started' || notification.method === 'item/completed') {
          active.onEvent({ type: 'tool.started', threadId, toolId, toolName: 'Edit', input })
        }
        if (notification.method === 'item/completed') {
          active.onEvent({
            type: 'tool.completed',
            threadId,
            toolId,
            output: codexFileChangeOutput(item.status),
          })
        }
      }
      return
    }

    const toolName = codexToolName(item)
    if (!toolName) return

    if (notification.method === 'item/started') {
      active.onEvent({
        type: 'tool.started',
        threadId,
        toolId: itemId,
        toolName,
        input: codexToolInput(item),
      })
      return
    }

    if (notification.method === 'item/completed') {
      const completeOutput = codexToolOutput(item)
      const output =
        completeOutput !== undefined
          ? boundedToolOutput(completeOutput)
          : accumulatedToolOutput(active.toolOutputText.get(itemId))
      active.onEvent({
        type: 'tool.completed',
        threadId,
        toolId: itemId,
        output,
      })
    }
  }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- raw JSON-RPC payload from codex app-server stdio; structure varies by message kind (response/request/notification) and is narrowed below
  private handleMessage(threadId: string, active: ActiveSession, parsed: any): void {
    // JSON-RPC response (has id + result/error)
    if (parsed.id !== undefined && (parsed.result !== undefined || parsed.error !== undefined)) {
      log.debug(`codex response id=${parsed.id} ${parsed.error ? `error=${parsed.error.message}` : 'ok'}`)
      const pending = active.pendingRpcs.get(parsed.id)
      if (pending) {
        active.pendingRpcs.delete(parsed.id)
        if (parsed.error) {
          pending.reject(new Error(parsed.error.message || 'RPC error'))
        } else {
          pending.resolve(parsed.result)
        }
      }
      if (!pending) {
        log.debug(`codex response had no pending RPC: id=${parsed.id}`)
      }
      return
    }

    // JSON-RPC request from server (approval requests)
    if (parsed.id !== undefined && parsed.method) {
      log.debug(`codex server request: ${parsed.method} id=${parsed.id}`)
      this.handleServerRequest(threadId, active, parsed)
      return
    }

    // JSON-RPC notification (stream events)
    if (parsed.method) {
      if (WIRE_LOG) log.debug(`codex notification: ${parsed.method}`)
      this.handleNotification(threadId, active, parsed)
      return
    }

    log.debug(`codex ignored message without id/method: ${truncateLogPayload(JSON.stringify(parsed))}`)
  }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- raw JSON-RPC server request from codex app-server; loosely typed third-party wire format
  private handleServerRequest(threadId: string, active: ActiveSession, request: any): void {
    const method = request.method as string

    if (method === 'mcpServer/elicitation/request') {
      const elicitation = parseMcpElicitation(request.params)
      if (!elicitation) {
        const message =
          'Unsupported Codex MCP elicitation request. The tool call was cancelled because Switchboard cannot render this request shape.'
        // Shape only: the message and field values can carry user data.
        const params = asRecord(request.params)
        const fieldNames = Object.keys(asRecord(asRecord(params?.requestedSchema)?.properties) ?? {})
        log.warn(message, { mode: params?.mode, serverName: params?.serverName, fieldNames })
        active.onEvent({
          type: 'error',
          threadId,
          message,
        })
        this.writeMessage(active, {
          jsonrpc: '2.0',
          id: request.id,
          result: { action: 'cancel', content: null, _meta: null },
        })
        return
      }

      // Our own server opens its own card (and enforces plan mode), so its
      // yes/no confirm is answered here rather than asked twice.
      if (elicitation.kind === 'confirm' && active.switchboardMcp && isSwitchboardCodexElicitation(request.params)) {
        this.writeMessage(active, {
          jsonrpc: '2.0',
          id: request.id,
          result: { action: 'accept', content: {}, _meta: null },
        })
        return
      }

      if (elicitation.kind === 'confirm') {
        const currentMode = active.session.runtimeMode
        const policy = decidePermission(currentMode, elicitation.policyToolName)

        if (policy === 'allow') {
          this.writeMessage(active, {
            jsonrpc: '2.0',
            id: request.id,
            result: { action: 'accept', content: {}, _meta: null },
          })
          return
        }

        if (policy === 'deny') {
          active.onEvent({
            type: 'tool.denied',
            threadId,
            toolName: elicitation.toolName,
            reason: denialMessage(currentMode, elicitation.toolName),
            mode: currentMode,
          })
          this.writeMessage(active, {
            jsonrpc: '2.0',
            id: request.id,
            result: { action: 'decline', content: null, _meta: null },
          })
          return
        }

        const requestId = `mcp_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`
        active.pendingApprovals.set(requestId, {
          jsonRpcId: request.id,
          requestId,
          mcpConfirm: true,
        })
        active.onEvent({
          type: 'request.opened',
          threadId,
          requestId,
          requestType: 'tool',
          toolName: elicitation.toolName,
          detail: elicitation.message,
        })
        return
      }

      const requestId = `mcp_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`
      active.pendingApprovals.set(requestId, {
        jsonRpcId: request.id,
        requestId,
        mcpFields: elicitation.fields,
      })
      active.onEvent({
        type: 'question.asked',
        threadId,
        requestId,
        questions: elicitation.questions,
      })
      return
    }

    if (method.includes('requestApproval')) {
      // Derive a tool name from the approval request shape so our policy
      // can evaluate it against the active runtime mode.
      const permissionsRequest = method === PERMISSIONS_APPROVAL
      const toolName: string = method.includes('commandExecution')
        ? 'shell'
        : permissionsRequest
          ? 'permissions'
          : (request.params?.toolName ?? request.params?.path ?? 'tool')
      const requestType = method.includes('commandExecution') ? ('command' as const) : ('file' as const)
      const currentMode = active.session.runtimeMode
      const policy = decidePermission(currentMode, toolName)
      const approvalResult = (approved: boolean) => codexApprovalResult(method, request.params, approved)

      // Fast-path: policy has a definitive answer - respond immediately
      // without bothering the user. This is how plan mode's hard-deny,
      // accept-edits' auto-allow, and full-access work on the Codex side.
      if (policy === 'allow') {
        this.writeMessage(active, {
          jsonrpc: '2.0',
          id: request.id,
          result: approvalResult(true),
        })
        return
      }
      if (policy === 'deny') {
        // Emit tool.denied so the UI pill renders (parity with Claude).
        active.onEvent({
          type: 'tool.denied',
          threadId,
          toolName,
          reason: denialMessage(currentMode, toolName),
          mode: currentMode,
        })
        this.writeMessage(active, {
          jsonrpc: '2.0',
          id: request.id,
          result: approvalResult(false),
        })
        return
      }

      // policy === 'prompt' - bubble the approval UI up to the user. A
      // permissions request the card cannot list in full is refused here: an
      // approval would grant paths the user never saw.
      const permissions = permissionsRequest ? readCodexPermissionRequest(request.params) : null
      if (permissions && !permissions.ok) {
        log.warn('refused a Codex permissions request the card cannot show', { threadId })
        active.onEvent({ type: 'tool.denied', threadId, toolName, reason: permissions.reason, mode: currentMode })
        this.writeMessage(active, { jsonrpc: '2.0', id: request.id, result: approvalResult(false) })
        return
      }
      const requestId = `req_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`
      active.pendingApprovals.set(requestId, {
        jsonRpcId: request.id,
        requestId,
        approvalResult,
      })

      active.onEvent({
        type: 'request.opened',
        threadId,
        requestId,
        requestType,
        toolName,
        ...(permissions?.ok
          ? { detail: permissions.detail, permissions: permissions.view }
          : { detail: approvalDetail(request.params ?? {}) }),
      })
      return
    }

    // AskUserQuestion equivalent - Codex may surface interactive questions
    // under a different method name. If observed, route through the same
    // question.asked flow so QuestionCard renders for Codex too.
    if (
      method === 'item/tool/requestUserInput' ||
      method === 'item/userInput/request' ||
      method === 'askUserQuestion'
    ) {
      const requestId = `q_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`
      const params = request.params ?? {}
      const questions = Array.isArray(params.questions)
        ? params.questions
        : [{ question: params.prompt ?? params.question ?? 'Choose one', options: params.options ?? [] }]

      active.pendingApprovals.set(requestId, {
        jsonRpcId: request.id,
        requestId,
        ...(method === 'item/tool/requestUserInput'
          ? {
              questionIds: questions.map((q: Record<string, unknown>, idx: number) =>
                typeof q.id === 'string' ? q.id : `q_${idx}`,
              ),
            }
          : {}),
      })

      active.onEvent({
        type: 'question.asked',
        threadId,
        requestId,
        questions: questions.map((q: Record<string, unknown>, idx: number) => ({
          id: (q.id as string) ?? `q_${idx}`,
          header: (q.header as string) ?? `Question ${idx + 1}`,
          question: (q.question as string) ?? '',
          options: Array.isArray(q.options)
            ? q.options.map((o: Record<string, unknown>) => ({
                label: (o.label as string) ?? String(o),
                description: o.description as string | undefined,
              }))
            : [],
          multiSelect: Boolean(q.multiSelect),
        })),
      })
    }
  }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- raw JSON-RPC notification from codex app-server; method-dependent payload shape
  private handleNotification(threadId: string, active: ActiveSession, notification: any): void {
    const method = notification.method as string
    if (WIRE_LOG)
      log.debug(
        `handling codex notification ${method}: ${truncateLogPayload(JSON.stringify(notification.params ?? {}))}`,
      )

    // App-server multiplexes foreground and delegated threads over one stdio
    // connection. A notification carrying a different native thread belongs
    // to a worker and must never mutate or render inside the logical parent.
    // Foreground identity is established only by correlated start/resume RPCs.
    const notificationParams = asRecord(notification.params) ?? {}
    const notificationThread = asRecord(notificationParams.thread) ?? {}
    const nativeThreadId =
      typeof notificationParams.threadId === 'string'
        ? notificationParams.threadId
        : typeof notificationThread.id === 'string'
          ? notificationThread.id
          : null
    if (method === 'thread/started' || (nativeThreadId && active.threadId && nativeThreadId !== active.threadId)) {
      return
    }

    if (method === 'item/reasoning/summaryTextDelta' || method === 'item/reasoning/textDelta') {
      const text = notification.params?.delta ?? notification.params?.text ?? ''
      const messageId = notification.params?.itemId ?? `reason_${Date.now()}`
      if (text) {
        // Kept so a closing snapshot could be sent, and because the codex
        // wire mixes delta and whole-body forms for the same message id.
        active.assistantMessageText.set(messageId, `${active.assistantMessageText.get(messageId) ?? ''}${text}`)
        active.onEvent({
          type: 'content',
          threadId,
          messageId,
          text,
          append: true,
          streamKind: 'reasoning',
        })
      }
    } else if (method === 'item/plan/delta') {
      const text = notification.params?.delta ?? ''
      const messageId = notification.params?.itemId ?? `plan_${Date.now()}`
      if (text) {
        active.assistantMessageText.set(messageId, `${active.assistantMessageText.get(messageId) ?? ''}${text}`)
        active.onEvent({
          type: 'content',
          threadId,
          messageId,
          text,
          append: true,
          streamKind: 'plan',
        })
      }
    } else if (method === 'item/agentMessage/delta') {
      const text = notification.params?.delta || notification.params?.text || notification.params?.content || ''
      if (text) {
        const messageId = notification.params?.itemId ?? `msg_${Date.now()}`
        // `delta` is an increment; `text`/`content` are whole-body forms that
        // must still replace, so the wire mode follows which one arrived.
        const isDelta = Boolean(notification.params?.delta)
        active.assistantMessageText.set(
          messageId,
          isDelta ? `${active.assistantMessageText.get(messageId) ?? ''}${text}` : text,
        )

        active.onEvent({
          type: 'content',
          threadId,
          messageId,
          text,
          append: isDelta || undefined,
          streamKind: 'assistant',
        })
      }
    } else if (method === 'error') {
      const signedOut = !notification.params?.willRetry && isSignedOut(active, notification.params?.error)
      const message = signedOut
        ? signedOutMessage(active)
        : (notification.params?.error?.message ?? notification.params?.message ?? 'Codex reported an error')
      const turnId = typeof notification.params?.turnId === 'string' ? notification.params.turnId : active.activeTurnId
      if (notification.params?.willRetry) {
        log.warn(`codex retry notification: ${message}`, notification.params ?? {})
        active.onEvent({
          type: 'turn.retrying',
          threadId,
          turnId: turnId ?? 'active',
          message,
        })
      } else {
        log.error(`codex error notification: ${message}`, notification.params ?? {})
        // A late error of a turn Stop interrupted must not mark the turn after it.
        const stoppedTurn = typeof turnId === 'string' && active.stoppedTurnIds.has(turnId)
        const limit = codexErrorLimit(notification.params?.error)
        if (!stoppedTurn && (!active.activeTurnId || turnId === active.activeTurnId))
          active.turnLimit = mergeTurnLimit(active.turnLimit, limit)
        // A usage limit with a reset becomes the friendly limit row ("Codex usage limit reached. Resets in 3h.").
        const resetAt = limit?.limitClass === 'usage_limit' ? limit.resetAt : null
        active.onEvent({
          type: 'error',
          threadId,
          message,
          ...(turnId ? { turnId } : {}),
          ...(resetAt !== null ? { usageLimitRow: { agent: 'Codex', resetAt } } : {}),
          ...(signedOut && !stoppedTurn ? { signedOut: true as const } : {}),
        })
        active.session.status = 'error'
        active.onEvent({ type: 'status', threadId, status: 'error' })
      }
    } else if (method === 'turn/completed') {
      const completedTurnId: unknown = notification.params?.turn?.id
      const wasStopped = typeof completedTurnId === 'string' && active.stoppedTurnIds.delete(completedTurnId)
      // The end of a turn Stop interrupted can arrive after the next send
      // started a new turn. That turn is not over: ending it here would mark
      // the chat idle mid-turn and start a queued message on top of it. The
      // registry counted the new send as a steer of the stopped turn, so the
      // new turn's own turn/completed settles that one count.
      const otherTurnLive = active.activeTurnId
        ? typeof completedTurnId === 'string' && completedTurnId !== active.activeTurnId
        : wasStopped && active.turnStartPromise !== null
      if (otherTurnLive) {
        log.info(`ignoring turn/completed for ${String(completedTurnId)} on ${threadId}: a newer turn is running`)
        return
      }
      const turnStatus = notification.params?.turn?.status
      const turnUsage = takeCodexTurnUsage(active, completedTurnId)
      if (turnStatus === 'failed') {
        const signedOut = isSignedOut(active, notification.params?.turn?.error)
        if (signedOut) active.signedOut = active.turnInput
        const message = signedOut
          ? signedOutMessage(active)
          : (notification.params?.turn?.error?.message ?? 'Codex turn failed')
        const turnId = notification.params?.turn?.id
        log.error(`codex turn failed: ${message}`, notification.params ?? {})
        active.session.status = 'error'
        const limit = mergeTurnLimit(active.turnLimit, codexErrorLimit(notification.params?.turn?.error))
        // A usage limit is reported after the turn end, once the backend has
        // armed (or not) the auto-resume whose band may already say it.
        const usageLimit = limit?.limitClass === 'usage_limit'
        const error = {
          type: 'error' as const,
          threadId,
          message,
          ...(typeof turnId === 'string' ? { turnId } : {}),
          ...(usageLimit ? { usageLimit: true as const } : {}),
          ...(signedOut ? { signedOut: true as const } : {}),
        }
        if (!usageLimit) active.onEvent(error)
        // A failed turn still ends: the registry counts it as outstanding
        // until turn.completed. The queue behind it is held, not started.
        this.holdQueue(threadId, active, message)
        const durationMs = takeTurnDuration(active)
        active.onEvent({
          type: 'turn.completed',
          threadId,
          ...(typeof turnId === 'string' ? { turnId } : {}),
          ...(durationMs !== undefined ? { durationMs } : {}),
          ...(limit ? { limit } : {}),
          ...(turnUsage ? { turnUsage, ...turnTokenCounts(turnUsage) } : {}),
        })
        if (usageLimit) active.onEvent(error)
        active.onEvent({ type: 'status', threadId, status: 'error' })
      } else {
        active.session.status = 'idle'
        const durationMs = takeTurnDuration(active)
        active.onEvent({
          type: 'turn.completed',
          threadId,
          ...(typeof notification.params?.turn?.id === 'string' ? { turnId: notification.params.turn.id } : {}),
          costUsd: notification.params?.totalCostUsd,
          numTurns: notification.params?.numTurns,
          ...(durationMs !== undefined ? { durationMs } : {}),
          turnUsage: turnUsage ?? NO_TOKENS,
          ...turnTokenCounts(turnUsage),
        })
        active.onEvent({ type: 'status', threadId, status: 'idle' })
      }
      active.turnLimit = null
      // Per-turn accumulators - all content is flushed to the renderer by now,
      // so drop it instead of growing these maps for the whole session (mirrors
      // the Claude/OpenCode adapters).
      active.assistantMessageText.clear()
      active.toolOutputText.clear()
      active.activeTurnId = null
      this.drainQueued(threadId, active)
    } else if (method === 'turn/started') {
      active.session.status = 'running'
      if (active.turnStartedAt == null) active.turnStartedAt = Date.now()
      const startedTurnId = notification.params?.turnId ?? notification.params?.turn?.id
      if (typeof startedTurnId === 'string') active.activeTurnId = startedTurnId
      active.onEvent({ type: 'status', threadId, status: 'running' })
    } else if (method === 'thread/status/changed') {
      const statusType = notification.params?.status?.type
      if (statusType === 'active') {
        active.session.status = 'running'
        active.onEvent({ type: 'status', threadId, status: 'running' })
      } else if (statusType === 'idle') {
        active.session.status = 'idle'
        active.onEvent({ type: 'status', threadId, status: 'idle' })
      } else if (statusType === 'error') {
        active.session.status = 'error'
        active.onEvent({ type: 'status', threadId, status: 'error' })
      }
    } else if (method === 'item/started' || method === 'item/completed') {
      this.handleItemLifecycle(threadId, active, notification)
    } else if (method === 'item/commandExecution/outputDelta') {
      const output = notification.params?.delta
      const toolId = notification.params?.itemId
      if (typeof toolId === 'string' && typeof output === 'string' && output) {
        active.toolOutputText.set(toolId, appendToolOutput(active.toolOutputText.get(toolId), output))
      }
    } else if (method === 'item/fileChange/patchUpdated') {
      const params = asRecord(notification.params)
      const itemId = typeof params?.itemId === 'string' ? params.itemId : null
      if (!itemId) return
      const edits = codexFileEdits({ changes: params?.changes })
      for (const [index, input] of edits.entries()) {
        active.onEvent({
          type: 'tool.started',
          threadId,
          toolId: `${itemId}:${index}`,
          toolName: 'Edit',
          input,
        })
      }
    } else if (method === 'item/fileChange/outputDelta' || method === 'turn/diff/updated') {
      return
    } else if (method === 'turn/plan/updated') {
      // `update_plan` is the model's own checklist, not a plan awaiting
      // approval: emitting `plan.proposed` drew Implement / Iterate buttons for
      // a decision nobody asked for. A real Codex plan is `exit_plan_mode`.
      const params = asRecord(notification.params)
      const items = parseCodexTodoItems(params)
      if (items.length > 0) {
        active.onEvent({
          type: 'todo.updated',
          threadId,
          todoId: typeof params?.turnId === 'string' ? params.turnId : `todo_${threadId}`,
          items,
        })
      }
    } else if (method === 'thread/tokenUsage/updated') {
      const tokenUsage = notification.params?.tokenUsage
      noteCodexTurnTokens(active, notification.params?.turnId, tokenUsage)
      const totalTokens = tokenUsage?.last?.totalTokens ?? tokenUsage?.total?.totalTokens
      const modelContextWindow = tokenUsage?.modelContextWindow
      if (typeof totalTokens === 'number') {
        active.onEvent({
          type: 'context_window',
          threadId,
          usedTokens: totalTokens,
          maxTokens: typeof modelContextWindow === 'number' ? modelContextWindow : null,
        })
      }
    } else if (method === 'thread/prediction/updated') {
      // The guessed next prompt. Codex 0.178 sends it only for an experimental
      // prediction fork, which this adapter never starts, so this stays quiet today.
      const result = asRecord(notification.params?.result)
      const text = result?.type === 'completed' ? cleanPromptSuggestion(result.text) : null
      if (text) active.onEvent({ type: 'prompt.suggestion', threadId, text })
    } else if (
      method === 'account/rateLimits/updated' ||
      method === 'remoteControl/status/changed' ||
      method === 'mcpServer/startupStatus/updated'
    ) {
      // Telemetry-only notifications from newer codex builds.
      // Keep them out of "unhandled" logs to reduce noise.
      return
    } else {
      log.debug(`unhandled codex notification: ${method}`)
    }
  }
}

function isBreakdown(value: unknown): value is CodexTokenBreakdown {
  const v = value as Partial<CodexTokenBreakdown> | null
  return (
    typeof v?.inputTokens === 'number' && typeof v.cachedInputTokens === 'number' && typeof v.outputTokens === 'number'
  )
}

function noteCodexTurnTokens(
  active: Pick<ActiveSession, 'turnTokens'>,
  turnId: unknown,
  usage: { total?: unknown; last?: unknown } | undefined,
): void {
  if (typeof turnId !== 'string' || !isBreakdown(usage?.total) || !isBreakdown(usage?.last)) return
  if (active.turnTokens?.turnId === turnId) active.turnTokens.end = { total: usage.total }
  else active.turnTokens = { turnId, first: { total: usage.total, last: usage.last }, end: { total: usage.total } }
}

function takeCodexTurnUsage(
  active: Pick<ActiveSession, 'turnTokens' | 'session'>,
  completedTurnId: unknown,
): TurnUsage | undefined {
  const tokens = active.turnTokens
  active.turnTokens = undefined
  if (!tokens || (typeof completedTurnId === 'string' && completedTurnId !== tokens.turnId)) return undefined
  const usage = codexTurnTokens(tokens.first, tokens.end)
  return active.session.model ? { ...usage, model: active.session.model } : usage
}
