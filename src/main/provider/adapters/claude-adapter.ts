/**
 * Claude Agent SDK adapter - streaming input mode.
 *
 * Uses @anthropic-ai/claude-agent-sdk's query() with an AsyncIterable prompt
 * so the session stays alive across turns. sendTurn pushes a new user message
 * into the queue; the SDK picks it up when the current turn completes (or
 * immediately if idle). Approval flow via canUseTool callback blocks on a
 * Promise until the user decides.
 */

import { approvalDetail } from '../approval-detail'
import { costDelta, NO_TOKENS, turnTokenCounts, type TurnUsage } from '@shared/spend'
import { cleanPromptSuggestion } from '@shared/prompt-suggestion'
import type { TurnDelivery } from '@shared/turn-delivery'
import { takeTurnDuration } from '../turn-duration'
import {
  canRetryAfterCompact,
  COMPACT_COMMAND,
  COMPACT_FIRST_MESSAGE,
  COMPACTED_NOT_RESENT_MESSAGE,
  COMPACTING_NOTICE,
  compactingNoticeId,
  compactingStatusId,
  compactionStatusText,
  type CompactionState,
  isPromptTooLongResult,
  isPromptTooLongText,
  PROMPT_TOO_LONG_MESSAGE,
  userMessageText,
} from '../claude-prompt-too-long'
import { parseImageDataUrl } from '@shared/provider-events'
import { withHandoffPreamble } from '@shared/handoff'
import { randomUUID } from 'crypto'
import { attachedPdfBlocks } from '../../attachments'
import type { ModelOption, ReasoningEffort } from '@shared/models'
import { claudeQueryEffort } from '@shared/effort'
import { claudeModelOptions } from '../claude-models'
import { existsSync, readdirSync } from 'fs'
import { homedir } from 'os'
import { join } from 'path'
import { createMainLogger as createLogger } from '../../logger'
import { LogLines, maskLog } from '../../secrets/log-redaction'
import {
  recordThreadSession,
  listSessionIdsForThread,
  resolveResumeSegment,
  resolveRootThreadId,
} from '../../db/database'

/**
 * Claude Code CLI only accepts UUID session ids (or exact titles) for
 * --resume. Switchboard-native threads use `agent_<timestamp>` ids that
 * the CLI rejects. This regex lets us filter: if our stored resume id
 * looks like a UUID, pass it through; otherwise, fall back to looking up
 * Claude's assigned child session ids via thread_sessions.
 */
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/**
 * Resolve a valid Claude session id to resume against.
 *
 * Priority:
 *   1. If `hint` is already a UUID, use it.
 *   2. Otherwise, look up children of `threadId` recorded in
 *      `thread_sessions` (Claude SDK emits a `session` event on every
 *      new session_id it assigns - we persist those as children) and
 *      pick the most recent UUID.
 *   3. If nothing matches, return undefined → SDK starts a fresh session.
 */
export function selectClaudeResumeId(
  typedId: string | undefined,
  hint: string | undefined,
  familyIds: readonly string[],
  transcriptExists: (id: string) => boolean,
): string | undefined {
  for (const id of [typedId, hint]) {
    if (id && UUID_RE.test(id) && transcriptExists(id)) return id
  }
  for (let i = familyIds.length - 1; i >= 0; i--) {
    const id = familyIds[i]
    if (UUID_RE.test(id) && transcriptExists(id)) return id
  }
  return undefined
}

/**
 * Consecutive turns a sibling's io-error is tolerated before this helper
 * gives up on it. Small and fixed rather than configurable - this exists
 * purely to stop a *persistent* alternate error (e.g. a permanently full
 * disk) from being retried forever; any bound that isn't "immediately" or
 * "forever" satisfies that.
 */
const MAX_ALTERNATE_IO_RETRIES = 3

/** Falls back to a sibling session id when the held one has no transcript. */
export function resolveResumePlacement(
  currentId: string,
  preflight: (id: string) => MigrateResult,
  resolveAlternate: () => string | undefined,
  alternateIoErrorStreak = 0,
): { sessionId: string; placed: MigrateResult; alternateIoErrorStreak: number } {
  const placed = preflight(currentId)
  if (placed.ok || placed.reason !== 'source-missing') {
    return { sessionId: currentId, placed, alternateIoErrorStreak: 0 }
  }
  const alternate = resolveAlternate()
  if (!alternate || alternate === currentId) {
    return { sessionId: currentId, placed, alternateIoErrorStreak: 0 }
  }
  const retry = preflight(alternate)
  if (retry.ok) return { sessionId: alternate, placed: retry, alternateIoErrorStreak: 0 }
  // A sibling io-error can be transient (ENOSPC clears, a lock releases), so
  // report it and keep the resume id alive for a few turns - without ever
  // adopting the still-unverified alternate, which would both mask the real
  // "source-missing" diagnosis and leave a bad id parked in session state.
  // Once the budget is spent, fall back to the original diagnosis so the
  // caller can give up for good instead of retrying forever.
  if (retry.reason === 'io-error' && alternateIoErrorStreak + 1 < MAX_ALTERNATE_IO_RETRIES) {
    return { sessionId: currentId, placed: retry, alternateIoErrorStreak: alternateIoErrorStreak + 1 }
  }
  return { sessionId: currentId, placed, alternateIoErrorStreak: 0 }
}

/**
 * The Claude session this chat is committed to, and whether its transcript is
 * gone: the CLI deletes a session JSONL after `cleanupPeriodDays` (30 by
 * default), and Switchboard's own rows are then the only copy left.
 * Undefined when the chat holds no Claude session id.
 *
 * Only the typed `claude-code` segment: an id the chat holds for another agent
 * must never have a Claude transcript written under it.
 *
 * "`resolveClaudeResumeId` found nothing" is NOT the same question. Its dirs
 * come from `claudeCandidateDirs`, which lists only ENABLED accounts, so a
 * transcript under a disabled account is merely out of reach. Rebuilding one
 * there would put a second file under the same session id, and
 * `ensureClaudeSessionResumable` ranks copies by size, so the chat could flip
 * between the real lineage and the rebuilt one once the account is on again.
 * Every known dir is checked here, disabled accounts included, plus `home`
 * (the credential home the query runs under, which for an env-overlay
 * account is in no `oauth_dir` column). A dir that cannot be read is not
 * proof of absence: `expired` is then false and nothing is rebuilt.
 */
export function committedClaudeSession(threadId: string, home?: string): { id: string; expired: boolean } | undefined {
  try {
    const id = resolveResumeSegment(resolveRootThreadId(threadId), 'claude-code')?.provider_session_id
    if (!id || !UUID_RE.test(id)) return undefined
    const dirs = new Set([
      ...claudeCandidateDirs(),
      ...listOauthDirsForAgent('claude-code', { includeDisabled: true }),
      ...(home ? [home] : []),
    ])
    for (const dir of dirs) {
      if (!projectsScannable(dir) || listClaudeSessionCopies(dir, id).length > 0) return { id, expired: false }
    }
    return { id, expired: true }
  } catch (err) {
    log.debug('committedClaudeSession failed - DB might not be ready yet', err)
  }
  return undefined
}

/** False when `dir/projects` exists but cannot be listed (EACCES, EPERM): a copy may hide there. */
function projectsScannable(dir: string): boolean {
  try {
    readdirSync(join(dir, 'projects'))
    return true
  } catch (err) {
    const code = (err as { code?: string }).code
    if (code === 'ENOENT') return true
    log.warn(`cannot scan ${dir}/projects: ${code ?? String(err)}`)
    return false
  }
}

/**
 * `threadId` may be a fork/alias - a rotated Claude UUID the renderer handed
 * back as the thread to resume (see `resolveSessionSelectTarget` in App.tsx).
 * Resolve to the root before walking `thread_sessions`, or a family member
 * recorded under the true root goes missing: `listSessionIdsForThread` only
 * walks down from exactly the id it's given.
 */
export function resolveClaudeResumeId(threadId: string, hint?: string): string | undefined {
  try {
    const rootId = resolveRootThreadId(threadId)
    const typedId = resolveResumeSegment(rootId, 'claude-code')?.provider_session_id
    const ids = listSessionIdsForThread(rootId)
    return selectClaudeResumeId(typedId, hint, ids, (id) =>
      claudeCandidateDirs().some((dir) => listClaudeSessionCopies(dir, id).length > 0),
    )
  } catch (err) {
    log.debug('resolveClaudeResumeId failed - DB might not be ready yet, starting fresh', err)
  }
  return undefined
}
import type {
  ProviderAdapter,
  ProviderSession,
  SessionStartOpts,
  RuntimeEvent,
  RuntimeMode,
  ApprovalDecision,
} from '../types'
import type { ClaudeCliSource, ProviderSkill } from '@shared/types'
import { formatClaudeAuthStatus, loginShellFor, oauthLoginCommand } from '@shared/provider-auth-format'
import { runProbe } from '../run-probe'
import {
  buildRateLimitMessage,
  classifyOverageScope,
  isOverageRejection,
  reportedModel,
  SYNTHETIC_MODEL,
} from '@shared/claude-rate-limit'
import { claudeRejectionLimit, mergeTurnLimit, type TurnLimit } from '@shared/limit-resume'
import { unixSecondsToMs } from '@shared/provider-usage'

const log = createLogger('provider:claude')

// SDK types - dynamic import at runtime
type SDKQuery = import('@anthropic-ai/claude-agent-sdk').Query
/**
 * `cancelAsyncMessage` (control request `cancel_async_message`) is on the
 * SDK's query object but not in its public typings: it drops a `later`
 * message from the CLI's command queue by uuid, and resolves false once the
 * message has left that queue to run.
 */
type CancellableQuery = SDKQuery & { cancelAsyncMessage?: (messageUuid: string) => Promise<boolean> }

/** A message sent with `priority: 'later'`, waiting for the running turn to end. */
interface QueuedClaudeTurn {
  /** The registry's id for it (its chat row); absent on callers that pass none. */
  id?: string
  /** The SDK message uuid, which is what the CLI can cancel it by. */
  uuid: string
  message: string
  runtimeMode?: RuntimeMode
  images?: Array<{ url: string; mimeType?: string }>
  /** The pushed message itself, to take it back while the SDK has not read it. */
  sdkMessage: SDKUserMessage
  /** A cancel is in flight; a turn end waits for its result before starting anything. */
  withdrawing?: boolean
  /** Taken out of the CLI's queue while the queue is held; pushed back on resume. */
  held?: boolean
}
type SDKMessage = import('@anthropic-ai/claude-agent-sdk').SDKMessage
type SDKUserMessage = import('@anthropic-ai/claude-agent-sdk').SDKUserMessage
type SDKTaskNotificationMessage = import('@anthropic-ai/claude-agent-sdk').SDKTaskNotificationMessage
type SDKCompactBoundaryMessage = import('@anthropic-ai/claude-agent-sdk').SDKCompactBoundaryMessage
type SDKOptions = import('@anthropic-ai/claude-agent-sdk').Options
type CanUseTool = import('@anthropic-ai/claude-agent-sdk').CanUseTool
type PermissionMode = import('@anthropic-ai/claude-agent-sdk').PermissionMode
type PermissionResult = import('@anthropic-ai/claude-agent-sdk').PermissionResult
/** The SDK also passes `decisionReasonType` (e.g. `safetyCheck`, `rule`, `mode`), which its types leave out. */
type CanUseToolOptions = Parameters<CanUseTool>[2] & { decisionReasonType?: string }

/**
 * Build the env passed to the Claude SDK query, applying the per-instance
 * overlay and then resolving CLAUDE_CONFIG_DIR. Exported for tests.
 *
 * Shares `applyClaudeHome` with `resolveInstanceEnv`, so a session, the
 * Settings "Test" probe and the usage probe cannot resolve different
 * accounts for one instance. Precedence (see credential-home.ts): the
 * instance's oauth_dir, else its own overlay value, else the canonical
 * `~/.claude` that `buildClaudeCliEnv` already put in `base`.
 */
export function buildClaudeQueryEnv(
  base: Record<string, string>,
  instanceEnv: Record<string, string>,
  instanceOauthDir: string | null,
): Record<string, string> {
  const env = { ...base }
  applyEnvOverlay(env, instanceEnv)
  applyClaudeHome(env, instanceOauthDir)
  return markAgentSpawnEnv(env)
}

/**
 * Enrich an opaque "exited with code N" spawn failure with a sign-in hint.
 * Pure - the caller decides whether credentials are known-present (env API
 * key or an OAuth credentials file). When they are, the raw message stands:
 * a wrong hint ("not signed in") on a logged-in user's unrelated failure
 * would be worse than an opaque one. macOS Keychain-stored OAuth can't be
 * detected cheaply, hence the hedged "if you haven't signed in" phrasing.
 */
export function formatClaudeStartFailure(raw: string, credsKnownPresent: boolean): string {
  if (credsKnownPresent || !/exited with code/i.test(raw)) return raw
  return `${raw}. If you haven't signed in to Claude Code yet, run \`claude login\` in a terminal (or set ANTHROPIC_API_KEY on the provider instance), then retry.`
}

/**
 * True when credentials are provably present: an API key in the resolved
 * env, or an OAuth credentials file in the config dir. False means
 * "unknown" (macOS Keychain OAuth is invisible here), not "absent".
 */
function claudeCredsKnownPresent(env: Record<string, string>): boolean {
  if (env.ANTHROPIC_API_KEY) return true
  const configDir = env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude')
  try {
    return existsSync(join(configDir, '.credentials.json'))
  } catch {
    return false
  }
}

/** Marks the session's config folder signed out, unless a key in the env did the signing in. */
function noteRefusedLogin(active: ActiveSession): void {
  const env = buildClaudeQueryEnv(buildClaudeCliEnv(), active.instanceEnv, active.instanceOauthDir)
  if (env.ANTHROPIC_API_KEY || env.CLAUDE_CODE_OAUTH_TOKEN) return
  noteClaudeAuthFailure(env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude'))
}

/** Keys that sign the CLI in without a stored login, so `claude auth status` does not decide. */
const OWN_CREDENTIAL_KEYS = [
  'ANTHROPIC_API_KEY',
  'ANTHROPIC_AUTH_TOKEN',
  'CLAUDE_CODE_OAUTH_TOKEN',
  'CLAUDE_CODE_USE_BEDROCK',
  'CLAUDE_CODE_USE_VERTEX',
]

function signedOutMessage(oauthDir: string | null): string {
  const command = oauthLoginCommand('claude-code', oauthDir || '~/.claude', loginShellFor())
  return `This Claude account is signed out. Your message is kept and is sent when you sign in. In a terminal: \`${command}\``
}

type TextOrBlocks = SDKUserMessage['message']['content']
const asBlocks = (content: TextOrBlocks) =>
  typeof content === 'string' ? [{ type: 'text' as const, text: content }] : content

/**
 * Preflight login state under the resolved CLAUDE_CONFIG_DIR before spawning a
 * session. `claude auth status` is a local credential read that prints JSON
 * (`loggedIn:false` when the profile is logged out). Spawning the real query
 * against a logged-out config dir hangs with no `system/init` and no error
 * (confirmed 2026-07-26), so we fail fast with the re-login command instead.
 * Fails OPEN: any probe error/timeout returns ok, so a possibly-valid session
 * is never blocked (a generic startup hang is a separate concern).
 */
async function probeClaudeLogin(
  bin: string,
  env: Record<string, string>,
  oauthDir: string | null,
): Promise<{ ok: boolean; message: string }> {
  if (OWN_CREDENTIAL_KEYS.some((key) => env[key])) return { ok: true, message: '' }
  // A signed-out CLI exits 1 and still prints its JSON answer, so the exit status is not an error here.
  const { stdout, error } = await runProbe(bin, ['auth', 'status'], env, 7000)
  if (error) {
    log.warn(`auth preflight probe failed, proceeding: ${error.message}`)
    return { ok: true, message: '' }
  }
  return formatClaudeAuthStatus(stdout, oauthDir, loginShellFor())
}

/** Directories added to the CLI's PATH after Switchboard's managed bin dir. */
function claudeFallbackDirs(home: string): string[] {
  return ['/opt/homebrew/bin', '/usr/local/bin', `${home}/.npm-global/bin`]
}

/**
 * Install dirs searched for the `claude` BINARY after the PATH dirs. The
 * newest version wins; on a tie this order does, so `${home}/.claude/local`
 * (the native installer's own copy) outranks `${home}/.npm-global/bin`, a
 * likelier stale shim. Kept separate from `claudeFallbackDirs`, which only
 * feeds PATH construction (`buildClaudeCliEnv`).
 */
export function claudeResolutionFallbackDirs(home: string): string[] {
  return ['/opt/homebrew/bin', '/usr/local/bin', `${home}/.claude/local`, `${home}/.npm-global/bin`]
}

/**
 * Build a clean env for Claude CLI/SDK (Electron strips PATH; the remote
 * backend's non-interactive ssh PATH omits ~/.local/bin entirely).
 *
 * Switchboard's managed bin dir (`~/.local/bin`, where the native installer
 * puts `claude`) goes first, so a remote shell without it still finds it.
 */
export function buildClaudeCliEnv(): Record<string, string> {
  const raw = { ...process.env }
  delete raw.ELECTRON_RUN_AS_NODE
  const home = raw.HOME || ''
  withManagedPath(raw, claudeFallbackDirs(home))
  // Strip undefined values - SDK expects Record<string, string>
  const env: Record<string, string> = {}
  for (const [k, v] of Object.entries(raw)) {
    if (v !== undefined) env[k] = v
  }
  // Ambient CLAUDE_CONFIG_DIR is the launching shell's, not this instance's.
  // Replace it with the canonical default up front, exactly as
  // buildCodexCliEnv does for CODEX_HOME, so the only way a session reaches a
  // non-default credential dir is its own oauth_dir/env overlay.
  env.CLAUDE_CONFIG_DIR = canonicalClaudeHome()
  return env
}

/**
 * The user's Claude Code: the newest copy on the login-shell PATH, Switchboard's
 * PATH (managed dir `~/.local/bin`, the native installer's, first) and the
 * fallback dirs. Switchboard ships no `claude` of its own (the SDK's
 * per-platform binary packages are left out of every package), so null means
 * not installed. The SDK spawns without a shell, so an npm `.cmd` shim
 * becomes its `claude.exe`.
 */
function resolveClaudeBin(): string | null {
  const found = findUserCli('claude', claudeResolutionFallbackDirs(process.env.HOME || ''), buildClaudeCliEnv())
  return found ? claudeLaunchPath(found.path) : null
}

/**
 * Cached, but revalidating: a miss is never cached and a repointed executable
 * invalidates the hit, so a `claude` installed while the app or a remote
 * backend runs becomes visible without a restart.
 */
const claudeExecutable = createExecutableCache({
  resolve: resolveClaudeBin,
  identify: executableIdentity,
})

export function findClaudeBin(): string | undefined {
  return claudeExecutable.refresh()?.path ?? undefined
}

/** Whether chats can run Claude Code here (`provider-instances:claude-cli`, kept for older desktops). */
export function claudeCliSource(): ClaudeCliSource {
  // The demo runs no Claude CLI; pin the answer so screenshots do not depend on the machine.
  if (process.env.SB_DEMO_ADAPTER === '1') return 'installed'
  return findClaudeBin() ? 'installed' : 'missing'
}

/** Identity of the CLI a session is talking to; keys the model catalog. */
export function claudeExecutableIdentity(): string | null {
  return claudeExecutable.current()?.identity ?? null
}

/**
 * The SDK sends MCP servers in `initialize` by default since 0.3.333, which a
 * Claude Code before 2.1.326 cannot read; such a CLI gets them on argv.
 */
export function claudeMcpDelivery(version: string | null): 'argv' | undefined {
  return version && compareVersions(version, '2.1.326') < 0 ? 'argv' : undefined
}

/** Inline settings go in `initialize` (not readable on the command line) from Claude Code 2.1.327; an older or unknown CLI keeps argv. */
export function claudeSettingsDelivery(version: string | null): 'argv' | 'initialize' {
  return version && compareVersions(version, '2.1.327') >= 0 ? 'initialize' : 'argv'
}

const RUNTIME_MODE_TO_PERMISSION: Record<RuntimeMode, PermissionMode> = {
  plan: 'plan',
  sandbox: 'default',
  'accept-edits': 'acceptEdits',
  auto: 'auto',
  'full-access': 'bypassPermissions',
}

// Policy moved to `src/main/provider/policy.ts` so both adapters share it.
import { decidePermission, CUSTOM_UI_TOOLS, denialMessage, notebookWriteRedirect } from '../policy'
import { notebookManager } from '../../notebooks/manager'
import { AGENT_DIGEST_PROMPT_RULE } from '@shared/agent-digest'
import { markAgentSpawnEnv } from '../agent-spawn-env'
import { noteClaudeChildStarted } from '../claude-orphans'
import { applyEnvOverlay } from '../env-overlay'
import { applyClaudeHome, canonicalClaudeHome } from '../claude-home'
import { createExecutableCache, executableIdentity, withManagedPath } from '../managed-bin'
import { cliVersion, compareVersions, findUserCli } from '../cli-resolve'
import { notInstalledText } from '@shared/agent-cli'
import { noteClaudeRateLimit } from '../usage/cache'
import { claudeLaunchPath } from '../platform-exec'
import { noteClaudeAuthFailure } from '../remote-gate'
import { commitCatalog, shouldRefreshCatalog, type CatalogCache } from '../model-catalog'
import { claudeRowCovers, reconcileSelectedModel } from '@shared/model-reconcile'
import {
  ensureClaudeSessionResumable,
  locateResumeTranscript,
  describeResumeFailure,
  defaultClaudeDir,
  claudeCandidateDirs,
  listClaudeSessionCopies,
} from '../claude-session-migrate'
import type { MigrateResult } from '../claude-session-migrate'
import { resolvedCredentialHome } from '../credential-home'
import { listOauthDirsForAgent } from '../../db/provider-instances'
import { accountCompaction, claudeCompactionSettings } from '../idle-compactor'
import { promptSuggestionsEnabled } from '../prompt-suggestions'
import { stripHandoffPreamble } from '@shared/handoff'
import { stripSenderLine } from '@shared/sender-line'
import { shapeQuestionAnswers } from './question-answers'
import { ClaudeTaskBook } from './claude-task-book'
import { TurnWatchdog, StderrTail, countToolBrackets } from '../turn-watchdog'
import { SWITCHBOARD_MCP_SERVER_NAME, type SwitchboardMcpLaunch } from '../../mcp/switchboard-mcp-server'

/**
 * Silence this long inside a turn is reported to the UI. Generous because
 * long tool runs are legitimately quiet, but a spinner that never explains
 * itself is worse than a false alarm.
 */
const TURN_STALL_MS = 180_000
const STALL_CHECK_INTERVAL_MS = 20_000
const STDERR_TAIL_CHARS = 2_000

// ─── Prompt queue - push new SDKUserMessages into a running query ──

class PromptQueue implements AsyncIterable<SDKUserMessage> {
  private buffer: SDKUserMessage[] = []
  private waiting: Array<(result: IteratorResult<SDKUserMessage>) => void> = []
  private closed = false
  /** Pushed and not yet answered by a `result`, so a retried query can be given them again. */
  private unanswered: SDKUserMessage[] = []

  /** Take back a message the SDK has not read yet. */
  remove(message: SDKUserMessage): boolean {
    const index = this.buffer.indexOf(message)
    if (index < 0) return false
    this.buffer.splice(index, 1)
    this.unanswered = this.unanswered.filter((m) => m !== message)
    return true
  }

  /** The CLI cancelled a message it had read: a retried query must not send it again. */
  forget(message: SDKUserMessage): void {
    this.unanswered = this.unanswered.filter((m) => m !== message)
  }

  /** A turn ended: everything sent so far is answered, except messages still waiting their own turn. */
  answered(stillWaiting: ReadonlySet<SDKUserMessage>): void {
    this.unanswered = this.unanswered.filter((m) => stillWaiting.has(m))
  }

  pendingMessages(): SDKUserMessage[] {
    return [...this.unanswered]
  }

  push(message: SDKUserMessage): void {
    if (this.closed) return
    this.unanswered.push(message)
    const waiter = this.waiting.shift()
    if (waiter) {
      waiter({ value: message, done: false })
    } else {
      this.buffer.push(message)
    }
  }

  close(): void {
    if (this.closed) return
    this.closed = true
    while (this.waiting.length > 0) {
      const waiter = this.waiting.shift()!
      waiter({ value: undefined as never, done: true })
    }
  }

  [Symbol.asyncIterator](): AsyncIterator<SDKUserMessage> {
    return {
      next: (): Promise<IteratorResult<SDKUserMessage>> => {
        const next = this.buffer.shift()
        if (next) return Promise.resolve({ value: next, done: false })
        if (this.closed) return Promise.resolve({ value: undefined as never, done: true })
        return new Promise((resolve) => {
          this.waiting.push(resolve)
        })
      },
      return: (): Promise<IteratorResult<SDKUserMessage>> => {
        this.closed = true
        return Promise.resolve({ value: undefined as never, done: true })
      },
    }
  }
}

// ─── Slash-command parsing ──────────────────────────────────────────

/**
 * Normalize the SDK's slash-command announcement into our ProviderSkill
 * shape. Accepts either:
 *   - string[]                       (older builds: `slash_commands`)
 *   - { name, description?, argumentHint? }[]  (newer: `commands`)
 *
 * Anything else is filtered out. Names with leading "/" get stripped so
 * the menu can render them uniformly.
 */
/**
 * Tool results out of an SDK `user` message.
 *
 * The SDK reports a finished tool as a tool_result block on a synthetic user
 * message. Nothing consumed those, so `tool.completed` was never emitted for
 * Claude at all - Codex and OpenCode both emit it - and any client keying a
 * spinner on completion span every tool card until the whole turn ended.
 *
 * `content` is a string for simple results and a block array for rich ones.
 */
export function extractToolResults(message: unknown): Array<{ toolId: string; output: string; isError: boolean }> {
  const blocks = (message as { message?: { content?: unknown } } | null)?.message?.content
  if (!Array.isArray(blocks)) return []
  const out: Array<{ toolId: string; output: string; isError: boolean }> = []
  for (const raw of blocks) {
    const block = raw as {
      type?: string
      tool_use_id?: string
      is_error?: boolean
      content?: unknown
    }
    if (block.type !== 'tool_result' || !block.tool_use_id) continue
    let text = ''
    if (typeof block.content === 'string') {
      text = block.content
    } else if (Array.isArray(block.content)) {
      text = block.content
        .map((c) => (c as { type?: string; text?: string }).text ?? '')
        .filter(Boolean)
        .join('\n')
    }
    out.push({ toolId: block.tool_use_id, output: text, isError: block.is_error === true })
  }
  return out
}

export function parseClaudeSlashCommands(input: unknown): ProviderSkill[] {
  if (!Array.isArray(input)) return []
  const out: ProviderSkill[] = []
  for (const entry of input) {
    if (typeof entry === 'string') {
      const name = entry.replace(/^\//, '').trim()
      if (name) out.push({ name, source: 'claude-code' })
      continue
    }
    if (entry && typeof entry === 'object') {
      const obj = entry as Record<string, unknown>
      const rawName = typeof obj.name === 'string' ? obj.name : null
      if (!rawName) continue
      const name = rawName.replace(/^\//, '').trim()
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
        source: 'claude-code',
      })
    }
  }
  // Dedupe by name (case-insensitive); keep first
  const seen = new Set<string>()
  return out.filter((s) => {
    const k = s.name.toLowerCase()
    if (seen.has(k)) return false
    seen.add(k)
    return true
  })
}

// ─── Pending approval + session state ───────────────────────────────

interface PendingApproval {
  requestId: string
  resolve: (answer: { decision: ApprovalDecision; reason?: string }) => void
}

interface PendingQuestion {
  requestId: string
  resolve: (answers: string[][]) => void
}

interface ActiveSession {
  session: ProviderSession
  query: SDKQuery | null
  prompt: PromptQueue
  onEvent: (event: RuntimeEvent) => void
  abortController: AbortController
  pendingApprovals: Map<string, PendingApproval>
  pendingQuestions: Map<string, PendingQuestion>
  currentMessageId: string | null
  currentReasoningMessageId: string | null
  partialMessageText: Map<string, string>
  /** Whether the SDK is already draining the query iterator (only set once) */
  draining: boolean
  /**
   * Wall-clock timestamp (ms) when the most recent user message was pushed.
   * Read on `turn.completed` to compute `durationMs`. Reset to null after
   * each completion so a stale value can't leak into a follow-up turn that
   * the user hasn't sent yet.
   */
  turnStartedAt: number | null
  /** Subagents and background tasks of this session, from the SDK's task events. */
  taskBook: ClaudeTaskBook
  /** Timers that will wake this agent (CronCreate, ScheduleWakeup, /loop), as the last Stop hook listed them. */
  timers: number
  /** A timer tool ran since the last Stop hook that listed the timers: one may be pending. */
  timerToolUsed: boolean
  /**
   * The messages of a turn a missing login refused, kept until the account is
   * signed in. `read`: the CLI already has them in its transcript.
   */
  signedOut?: { messages: SDKUserMessage[]; read: boolean }
  /** Messages sent with `priority: 'later'`, oldest first; one per queued turn. */
  queuedTurns: QueuedClaudeTurn[]
  /** A turn ended while the head of the queue was being cancelled; start the next once that settles. */
  startAfterWithdraw?: boolean
  /** Nothing queued starts until the user resumes: a turn failed or was stopped (see holdQueuedTurns). */
  queueHeld?: boolean
  /** A steer was sent while this turn ran. One that missed the turn's last tool step runs next, ahead of the queue. */
  steeredThisTurn?: boolean
  /**
   * A turn ended with a steer and a queued message both possibly waiting in
   * the CLI. The next turn's first frame says which one runs (see noteTurnStart).
   */
  awaitingNextTurn?: boolean
  /**
   * Effective model id from the last `getContextUsage()` poll, e.g.
   * `claude-fable-5`. The rejection payload never carries the model, yet the
   * model is usually the cause - see docs/notes/rate-limit-debugging.md.
   */
  lastKnownModel: string | null
  /** The context limit the CLI last reported, so a compaction can move the meter at once. */
  contextMax?: number | null
  /** Prompt size of the last main-thread model call, cached tokens included: the context at a turn end. */
  contextTokens?: number
  /**
   * Slash commands the SDK exposes for this session - captured from the
   * `system/init` event's `slash_commands` field. Surfaced to the renderer
   * via `listSkills()` so the chat-input slash menu can include
   * Claude-defined commands (`/commit`, `/explain`, user-defined `.claude/commands/*`).
   */
  skills: ProviderSkill[]
  /**
   * Models the SDK reports as available - fetched from the live query's
   * `supportedModels()` in `listModels()` and cached here so callers get the
   * last-known list even while no query is running. Keyed on the resolved CLI's
   * identity and never populated with an empty list; see model-catalog.ts.
   */
  models: CatalogCache | null
  /** Per-instance env overlay resolved by the registry, merged on top of `buildClaudeCliEnv()`. */
  instanceEnv: Record<string, string>
  /** Per-instance CLAUDE_CONFIG_DIR (set when auth_mode='oauth_dir'). */
  instanceOauthDir: string | null
  /** How the SDK spawns the Switchboard MCP server; null when the backend could not open one. */
  switchboardMcp: SwitchboardMcpLaunch | null
  /** Every known CLAUDE_CONFIG_DIR, for locating a transcript to resume. */
  candidateOauthDirs: string[]
  /** Reports turns that go silent with no terminal event (see TURN_STALL_MS). */
  watchdog: TurnWatchdog
  /** Rolling tail of the claude subprocess's stderr, attached to stall/error messages. */
  stderrTail: StderrTail
  /** The subprocess's stderr, logged by whole lines so a saved secret split across chunks is masked. */
  stderrLog: LogLines
  /** Consecutive turns `resolveResumePlacement` has tolerated a sibling io-error for; see MAX_ALTERNATE_IO_RETRIES. */
  resumeAlternateIoErrorStreak: number
  /** The visible conversation, for a session whose resume failed (see SessionStartOpts). */
  portableHistory?: () => Promise<string | null>
  /** Started on this chat's earlier native session; false once a resume falls back to a fresh one. */
  resumedNative: boolean
  /** The session's running cost total from the last result that carried one. */
  costTotalUsd?: number
  /** The expired transcript could not be rebuilt: the next message carries the visible conversation. */
  needsVisibleHistory?: boolean
  /** One-time chat note about an expired transcript, said when the query runs. */
  expiredTranscriptNotice?: string
  /** The CLI said "Prompt is too long" for the running turn; its `result` decides what follows. */
  promptTooLongSeen?: boolean
  /** The limit the current turn ended on. Kept until the next turn starts, so a late empty `result` carries it too. */
  turnLimit?: TurnLimit | null
  /** A usage rejection ended the running turn, so its late `result` must not end it again. */
  endedByRejection?: boolean
  /**
   * The running turn hit the context window: `/compact` was sent, and the
   * turn's own messages go again once it ends (see recoverPromptTooLong).
   */
  promptTooLongRecovery?: { stage: 'compacting' | 'retrying'; messages: SDKUserMessage[] }
  /** The latest compaction: its one status row, updated in place until it ends. */
  compaction?: CompactionState
}

/** Put `preamble` in front of the text of a user message the CLI has not read yet. */
export function prefixUserMessage(message: SDKUserMessage, preamble: string): void {
  const content = message.message.content
  if (typeof content === 'string') {
    message.message.content = withHandoffPreamble(content, preamble)
    return
  }
  const text = content.find((block) => block.type === 'text')
  if (text && text.type === 'text') text.text = withHandoffPreamble(text.text, preamble)
  else content.push({ type: 'text', text: preamble })
}

/** A rebuild that throws is a rebuild that did not happen: fall back, never fail the start. */
async function rebuildExpiredTranscript(opts: SessionStartOpts, sessionId: string, dir: string): Promise<boolean> {
  if (!opts.rebuildTranscript) return false
  try {
    return await opts.rebuildTranscript(sessionId, dir)
  } catch (err) {
    log.warn(`could not rebuild the expired transcript for ${opts.threadId}`, err)
    return false
  }
}

const TIMER_TOOLS = new Set(['ScheduleWakeup', 'CronCreate'])

function usesTimerTool(msg: SDKMessage): boolean {
  if (msg.type !== 'assistant') return false
  const content = msg.message.content as Array<{ type: string; name?: string }> | string
  return Array.isArray(content) && content.some((b) => b.type === 'tool_use' && TIMER_TOOLS.has(b.name ?? ''))
}

/** The Stop hook lists every pending timer. An older CLI leaves the field out, and the tool call seen stands. */
function noteStopHook(active: ActiveSession, input: { session_crons?: unknown[] } | object): Record<string, never> {
  const crons = (input as { session_crons?: unknown }).session_crons
  if (Array.isArray(crons)) {
    active.timers = crons.length
    active.timerToolUsed = false
  }
  return {}
}

export class ClaudeAdapter implements ProviderAdapter {
  /** Drives every session's TurnWatchdog; unref'd so it never holds the process open. */
  private stallTimer: ReturnType<typeof setInterval> | null = null

  private ensureStallTimer(): void {
    if (this.stallTimer) return
    this.stallTimer = setInterval(() => {
      for (const active of this.sessions.values()) {
        active.watchdog.check(Date.now())
      }
    }, STALL_CHECK_INTERVAL_MS)
    this.stallTimer.unref?.()
  }

  readonly provider = 'claude' as const
  private sessions = new Map<string, ActiveSession>()
  /** Unread signed-out messages of a stopped session, for the one an account switch starts next. */
  private signedOutAtStop = new Map<string, SDKUserMessage[]>()

  runtimeModeOf(threadId: string): RuntimeMode | undefined {
    return this.sessions.get(threadId)?.session.runtimeMode
  }

  resumedNativeSession(threadId: string): boolean {
    return this.sessions.get(threadId)?.resumedNative === true
  }

  /** The resume failed and the CLI starts fresh: `message` carries the visible conversation. */
  private async handOverVisibleHistory(
    threadId: string,
    active: ActiveSession,
    message: SDKUserMessage | undefined,
  ): Promise<boolean> {
    if (!active.portableHistory) return true
    if (!message) return false
    try {
      const preamble = await active.portableHistory()
      if (preamble) prefixUserMessage(message, preamble)
      return true
    } catch (err) {
      log.warn(`could not load the visible conversation for ${threadId}; the new session starts without it`, err)
      return false
    }
  }

  async isAvailable(): Promise<boolean> {
    return claudeCliSource() === 'installed'
  }

  async startSession(opts: SessionStartOpts, onEvent: (event: RuntimeEvent) => void): Promise<ProviderSession> {
    // Resolve to a Claude-valid UUID (or undefined → fresh session).
    // Switchboard-native thread ids like `agent_<timestamp>` fail `--resume`
    // with "not a UUID and does not match any session title." Children
    // recorded in `thread_sessions` (Claude SDK-assigned UUIDs) are the
    // right resume target for any thread that's had at least one turn.
    let resumeId = resolveClaudeResumeId(opts.threadId, opts.resumeSessionId)
    if (opts.resumeSessionId && !resumeId) {
      log.info(`resume: no valid UUID for thread ${opts.threadId} (hint=${opts.resumeSessionId}) - starting fresh`)
    }

    // The CLI deletes a session JSONL after `cleanupPeriodDays`, so a chat
    // older than that has a session id and no transcript. Switchboard's own
    // history is then the only copy: write it back out and resume the same
    // id, or carry it into a new session as context.
    // The home the query will run under, which is what `--resume` reads: the
    // instance's oauth_dir, else a CLAUDE_CONFIG_DIR in its own env overlay,
    // else `~/.claude`. `resolvedOauthDir` alone misses the overlay case.
    const claudeHome = resolvedCredentialHome('claude-code', opts.resolvedOauthDir, opts.resolvedEnv)
    // Checked even when `resumeId` found a sibling: that sibling is an older
    // session of the family, and the committed one's rows are newer.
    const committed = committedClaudeSession(opts.threadId, claudeHome)
    const expiredId = committed?.expired ? committed.id : undefined
    let expiredTranscriptNotice: string | undefined
    if (expiredId) {
      const rebuilt = await rebuildExpiredTranscript(opts, expiredId, claudeHome)
      if (rebuilt) resumeId = expiredId
      if (rebuilt || !resumeId) {
        expiredTranscriptNotice = rebuilt
          ? "(The agent's own transcript had expired; Switchboard rebuilt it from its history.)"
          : "(The agent's own transcript had expired; this chat continues in a new session with its history as context.)"
      }
      log.info(`expired transcript for ${opts.threadId} session=${expiredId} rebuilt=${rebuilt}`)
    }

    // Transcript placement happens per query in `runQuery`, not here: the path
    // depends on cwd and profile, both of which change without a restart.

    const session: ProviderSession = {
      threadId: opts.threadId,
      provider: 'claude',
      status: 'idle',
      model: opts.model,
      runtimeMode: opts.runtimeMode ?? 'sandbox',
      cwd: opts.cwd,
      sessionId: resumeId,
      reasoningEffort: opts.reasoningEffort,
      createdAt: Date.now(),
      instanceId: opts.instanceId,
    }

    const stderrTail = new StderrTail(STDERR_TAIL_CHARS)
    const watchdog = new TurnWatchdog(TURN_STALL_MS, (idleMs) => {
      const idleMin = Math.round(idleMs / 60_000)
      const tail = stderrTail.tail().trim()
      log.warn(`turn stalled: ${opts.threadId} no SDK events for ${Math.round(idleMs / 1000)}s`)
      onEvent({
        type: 'error',
        threadId: opts.threadId,
        message:
          `No response from Claude for ${idleMin} minute${idleMin === 1 ? '' : 's'}. ` +
          'It may still be working on a long operation. If it seems stuck, press Stop and resend.' +
          (tail ? `\n\nRecent claude stderr:\n${tail}` : ''),
      })
    })

    const active: ActiveSession = {
      session,
      query: null,
      prompt: new PromptQueue(),
      onEvent,
      abortController: new AbortController(),
      pendingApprovals: new Map(),
      pendingQuestions: new Map(),
      currentMessageId: null,
      currentReasoningMessageId: null,
      partialMessageText: new Map(),
      taskBook: new ClaudeTaskBook(),
      timers: 0,
      timerToolUsed: false,
      draining: false,
      skills: [],
      models: opts.knownModels?.length ? { models: opts.knownModels, identity: claudeExecutableIdentity() } : null,
      turnStartedAt: null,
      queuedTurns: [],
      lastKnownModel: null,
      instanceEnv: opts.resolvedEnv ?? {},
      instanceOauthDir: opts.resolvedOauthDir ?? null,
      switchboardMcp: opts.switchboardMcp ?? null,
      // `claudeHome` too: a rebuilt transcript lands there, and for an
      // env-overlay home that dir is in no instance's `oauth_dir` column.
      candidateOauthDirs: Array.from(new Set([...(opts.candidateOauthDirs ?? [defaultClaudeDir()]), claudeHome])),
      watchdog,
      stderrTail,
      stderrLog: new LogLines((text) => log.warn(`claude stderr: ${maskLog(text).slice(0, 500)}`)),
      resumeAlternateIoErrorStreak: 0,
      portableHistory: opts.portableHistory,
      resumedNative: Boolean(resumeId),
      // Also when the committed transcript exists but is out of reach (a
      // disabled account, an unreadable dir): the new session still needs it.
      ...(committed && !resumeId ? { needsVisibleHistory: true } : {}),
      ...(expiredTranscriptNotice ? { expiredTranscriptNotice } : {}),
    }

    const kept = this.signedOutAtStop.get(opts.threadId)
    this.signedOutAtStop.delete(opts.threadId)
    if (kept) active.signedOut = { messages: kept, read: false }

    this.sessions.set(opts.threadId, active)
    this.ensureStallTimer()
    onEvent({ type: 'status', threadId: opts.threadId, status: 'idle' })
    log.info(`session started: ${opts.threadId} cwd=${opts.cwd}`)
    return session
  }

  async sendTurn(
    threadId: string,
    message: string,
    runtimeMode?: RuntimeMode,
    images?: Array<{ url: string; mimeType?: string }>,
    delivery?: TurnDelivery,
    queuedId?: string,
  ): Promise<void> {
    const active = this.sessions.get(threadId)
    if (!active) throw new Error(`Session ${threadId} not found`)
    // Queued behind a running turn: its runtime mode must not touch that turn
    // (a queued full-access message would otherwise let a plan turn run a
    // shell). The mode travels with the message and applies when it starts.
    const turnLive = active.turnStartedAt != null || active.awaitingNextTurn === true
    const queued = delivery === 'queue' && turnLive
    const steer = !queued && turnLive
    // Reserve the turn before any await, so a queued send that arrives while
    // this one applies its mode still sees a turn in progress.
    if (!queued) {
      active.turnStartedAt = Date.now()
      active.turnLimit = null
      active.endedByRejection = false
      active.watchdog.turnStarted(Date.now())
    }

    // Update session mode if overridden
    if (!queued && runtimeMode && runtimeMode !== active.session.runtimeMode) {
      active.session.runtimeMode = runtimeMode
      if (active.query) {
        try {
          await active.query.setPermissionMode(RUNTIME_MODE_TO_PERMISSION[runtimeMode])
        } catch (err) {
          log.warn(`failed to apply runtime mode ${runtimeMode} to live query`, { threadId, err })
        }
      }
    }

    // Immediately show "running" in UI - don't wait for SDK import + query startup
    if (active.session.status !== 'running') {
      active.session.status = 'running'
      active.onEvent({ type: 'status', threadId, status: 'running' })
    }

    // Build SDK content - text + optional image and attached-PDF blocks
    type ContentBlock = {
      type: string
      text?: string
      title?: string
      source?: { type: string; media_type: string; data: string }
    }
    let content: string | ContentBlock[]
    const pdfBlocks = attachedPdfBlocks(message)
    if ((images && images.length > 0) || pdfBlocks.length > 0) {
      const blocks: ContentBlock[] = [...pdfBlocks]
      for (const img of images ?? []) {
        const parsed = parseImageDataUrl(img.url)
        if (parsed) {
          blocks.push({
            type: 'image',
            source: { type: 'base64', media_type: parsed.mimeType, data: parsed.data },
          })
        } else {
          log.warn(`dropping an image that is not a base64 data URL on ${threadId}`)
        }
      }
      if (message) {
        blocks.push({ type: 'text', text: message })
      }
      content = blocks.length > 0 ? blocks : message
    } else {
      content = message
    }

    // A message a missing login kept back goes with this one, or the agent never sees it.
    // A slash command must stay alone in its message, so the kept one waits for the next.
    const kept = active.signedOut
    const waits = kept && !kept.read && message.startsWith('/')
    if (!waits) active.signedOut = undefined
    // A handoff in front of the turn already holds the kept message.
    const body = stripSenderLine(message)
    const replayed = stripHandoffPreamble(body) !== body
    if (kept && !kept.read && !waits && !replayed) {
      // A slash command does not run from inside another message.
      const texts = kept.messages
        .map((m) => m.message.content)
        .filter((c) => typeof c !== 'string' || !c.startsWith('/'))
      content = [...texts, content as TextOrBlocks].flatMap(asBlocks) as ContentBlock[]
    }

    // Push the message into the prompt queue - must match SDKUserMessage shape:
    // { type: 'user', message: MessageParam, parent_tool_use_id: string | null }
    // Mid-turn, the SDK reads a message at the next tool boundary (a steer).
    // `later` holds it until the running turn ends: measured, a separate turn.
    // A queued message carries a uuid, which is what lets it be cancelled.
    // A steer carries one too: the turn it ends up running in is stamped
    // with it (see noteTurnStart).
    const uuid = queued || steer ? randomUUID() : undefined
    const userMsg: SDKUserMessage = {
      type: 'user',
      message: { role: 'user', content },
      parent_tool_use_id: null,
      ...(queued ? { priority: 'later' as const } : {}),
      ...(uuid ? { uuid } : {}),
    } as SDKUserMessage
    if (steer) active.steeredThisTurn = true
    // A message joining an empty queue starts a new one, not held. One joining
    // a held queue waits behind it, out of the CLI's queue, as on Codex and OpenCode.
    if (queued && active.queuedTurns.length === 0) active.queueHeld = false
    const holdNow = queued && active.queueHeld === true
    if (!holdNow) active.prompt.push(userMsg)
    // A queued message leaves the running turn's clock and watchdog alone
    // (it may be suspended on an approval). Its own turn starts when that
    // one ends, in startQueuedTurn.
    if (queued && uuid) {
      active.queuedTurns.push({
        id: queuedId,
        uuid,
        message,
        runtimeMode,
        images,
        sdkMessage: userMsg,
        ...(holdNow ? { held: true } : {}),
      })
      if (queuedId) active.onEvent({ type: 'turn.queued', threadId, messageId: queuedId })
    }

    // If we haven't started the SDK query yet, kick it off now
    if (!active.draining) {
      active.draining = true
      this.startDraining(threadId, active).catch((err) => {
        log.error(`drain failed: ${threadId}`, err)
      })
    }
  }

  /**
   * Start the long-running query + drain its message stream.
   * Runs once per session - subsequent sendTurn calls just push to the queue.
   */
  private async startDraining(threadId: string, active: ActiveSession): Promise<void> {
    const sdk = await import('@anthropic-ai/claude-agent-sdk')
    const mode = active.session.runtimeMode
    const permissionMode = RUNTIME_MODE_TO_PERMISSION[mode]

    const canUseTool: CanUseTool = async (toolName, toolInput, options: CanUseToolOptions) => {
      // ── Special: ExitPlanMode ────────────────────────────────
      // The agent produced a plan while in Plan mode and wants to exit.
      // We capture the plan and surface it as a proposed plan for user review.
      // Then deny the tool so the agent stops here and waits for user feedback.
      if (toolName === 'ExitPlanMode') {
        const planMarkdown = extractPlanMarkdown(toolInput)
        if (planMarkdown) {
          const planId = `plan_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`
          active.onEvent({
            type: 'plan.proposed',
            threadId,
            planId,
            planMarkdown,
          })
          log.info(`plan proposed: ${threadId} planId=${planId} length=${planMarkdown.length}`)
        }
        return {
          behavior: 'deny',
          message:
            "The client captured your proposed plan. Stop here and wait for the user's feedback or implementation request in a later turn.",
        } as PermissionResult
      }

      // ── Special: AskUserQuestion ─────────────────────────────
      // The agent wants the user to pick from options. We emit a question
      // event, block until the user answers, then return the answers as
      // the tool's input so the SDK's own tool shortcircuits with those
      // values (rather than trying to prompt interactively itself).
      //
      // Previous bug: we set `__user_answers` on updatedInput - the SDK's
      // AskUserQuestion tool doesn't know that field, so it fell back to
      // its default (first option). The fix: return `allow` +
      // updatedInput that contains a top-level `answers` object keyed by
      // question id. The SDK tool picks that
      // up and returns it as-is.
      if (toolName === 'AskUserQuestion') {
        const questions = parseQuestions(toolInput)
        if (questions.length > 0) {
          const requestId = `q_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`
          log.info(`question asked: ${threadId} requestId=${requestId} count=${questions.length}`)
          active.onEvent({
            type: 'question.asked',
            threadId,
            requestId,
            questions,
          })
          // Waiting on the user - expected silence, hold stall reports.
          active.watchdog.suspend()
          const userAnswers = await new Promise<string[][]>((resolve) => {
            active.pendingQuestions.set(requestId, { requestId, resolve })
          })
          active.watchdog.resume(Date.now())
          active.onEvent({ type: 'question.answered', threadId, requestId, answers: userAnswers })

          // Shape into the SDK's wire contract: answers keyed by question
          // *text* (not header/id), multi-select joined as comma-space string.
          // See `question-answers.ts` for the regression that motivated the
          // helper - keying by header silently dropped every answer.
          const shaped = shapeQuestionAnswers(questions, userAnswers)

          log.info(
            `question answered: ${threadId} requestId=${requestId} answers=${maskLog(JSON.stringify(shaped.answers)).slice(0, 300)}`,
          )
          return {
            behavior: 'allow',
            updatedInput: {
              ...toolInput,
              ...shaped,
            },
          } as PermissionResult
        }
        log.warn(`AskUserQuestion: parseQuestions returned 0 - falling through to regular approval`)
      }

      // ── Special: the Switchboard MCP server's own tools ──────
      // The server is the gate for these: it denies in plan mode and opens
      // its own approval card for every write (the peer send, and each pull
      // request write even in full access). Prompting here as well would ask
      // the user twice for one action.
      if (active.switchboardMcp && toolName.startsWith(`mcp__${SWITCHBOARD_MCP_SERVER_NAME}__`)) {
        return { behavior: 'allow', updatedInput: toolInput } as PermissionResult
      }

      const currentMode = active.session.runtimeMode
      const policy = decidePermission(currentMode, toolName)

      if (policy === 'deny') {
        const reason = denialMessage(currentMode, toolName)
        // Emit a UI-facing event so the renderer can show a denial pill in
        // the chat stream. Without this, the user only sees the agent's next
        // prose reaction to the denial - no visible policy-level signal.
        active.onEvent({
          type: 'tool.denied',
          threadId,
          toolName,
          reason,
          mode: currentMode,
        })
        return {
          behavior: 'deny',
          message: reason,
        } as PermissionResult
      }
      // ── Notebook guardrail ───────────────────────────────────
      // Writes that would otherwise proceed (allow or prompt) never touch
      // .ipynb JSON - the denial names the .py mirror so the agent
      // self-corrects, and the mirror is created on demand so the very next
      // tool call can succeed. Runs after the mode policy so plan mode's
      // blanket denial keeps precedence. Paths resolve against the repo
      // root the notebook manager attached at (the git toplevel), not the
      // session cwd, so subdir-rooted sessions get correct mirror paths.
      const notebookRoot = notebookManager.rootFor(threadId) ?? active.session.cwd
      const redirect = notebookWriteRedirect(toolName, toolInput, notebookRoot)
      if (redirect) {
        if (redirect.notebookRelPath) notebookManager.ensureMirrorFor(threadId, redirect.notebookRelPath)
        active.onEvent({
          type: 'tool.denied',
          threadId,
          toolName,
          reason: redirect.message,
          mode: currentMode,
        })
        return { behavior: 'deny', message: redirect.message } as PermissionResult
      }

      // In full access, and for an edit tool in accept-edits, an ask that a
      // safety check or the user's ask rule forced gets a card, not an allow.
      // Plan keeps its read-only allows; sandbox and auto prompt anyway.
      const forcedAsk =
        (currentMode === 'full-access' || currentMode === 'accept-edits') &&
        (Boolean(options.matchedAskRule) ||
          options.decisionReasonType === 'safetyCheck' ||
          // canUseTool runs only for an ask, so a rule here is an ask rule. CLI 2.1.301
          // sends only this, with no matchedAskRule.
          options.decisionReasonType === 'rule')
      if (policy === 'allow' && !forcedAsk) {
        return { behavior: 'allow', updatedInput: toolInput } as PermissionResult
      }
      // 'prompt' - fall through to approval request flow below

      const requestId = `req_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`
      const detail = approvalDetail(toolInput)
      const askReason = claudeApprovalReason(currentMode, options)

      active.onEvent({
        type: 'request.opened',
        threadId,
        requestId,
        requestType: classifyTool(toolName),
        toolName,
        detail,
        ...(askReason ? { reason: askReason } : {}),
      })

      // Waiting on the user - expected silence, hold stall reports.
      active.watchdog.suspend()
      const { decision, reason } = await new Promise<{ decision: ApprovalDecision; reason?: string }>((resolve) => {
        active.pendingApprovals.set(requestId, { requestId, resolve })
      })
      active.watchdog.resume(Date.now())

      active.onEvent({ type: 'request.closed', threadId, requestId, decision })

      return decision === 'approve'
        ? ({ behavior: 'allow', updatedInput: toolInput } as PermissionResult)
        : ({ behavior: 'deny', message: reason ?? 'User denied permission' } as PermissionResult)
    }

    const claudeBin = findClaudeBin()
    const env = buildClaudeQueryEnv(buildClaudeCliEnv(), active.instanceEnv, active.instanceOauthDir)

    // Resume pre-flight. Runs before each query rather than once per session,
    // because cwd and profile both change without a restart.
    if (active.session.sessionId) {
      const preflight = (sessionId: string) =>
        ensureClaudeSessionResumable({
          sessionId,
          cwd: active.session.cwd,
          toDir: active.instanceOauthDir ?? defaultClaudeDir(),
          candidates: active.candidateOauthDirs,
        })
      const placement = resolveResumePlacement(
        active.session.sessionId,
        preflight,
        () => resolveClaudeResumeId(threadId),
        active.resumeAlternateIoErrorStreak,
      )
      active.resumeAlternateIoErrorStreak = placement.alternateIoErrorStreak
      if (placement.sessionId !== active.session.sessionId) {
        log.info(`resume recovered for ${threadId}: ${active.session.sessionId} -> ${placement.sessionId}`)
        active.session.sessionId = placement.sessionId
      }
      const placed = placement.placed
      if (!placed.ok) {
        log.warn(`resume pre-flight failed for ${threadId}: ${placed.reason}`)
        active.onEvent({
          type: 'content',
          threadId,
          messageId: `sys_migrate_${Date.now()}`,
          text:
            placed.reason === 'source-missing'
              ? '(No Claude transcript found for this conversation in any known profile. Starting a fresh session with the visible conversation as context.)'
              : `(Couldn't move session history into place: ${placed.detail}. Retrying may fix it.)`,
          streamKind: 'reasoning',
        })
        // io-error is transient (ENOSPC, TCC); clearing the id is permanent.
        if (placed.reason === 'source-missing') {
          active.session.sessionId = undefined
          active.resumedNative = false
          await this.handOverVisibleHistory(threadId, active, active.prompt.pendingMessages()[0])
          if (this.sessions.get(threadId) !== active) return
        }
      }
    }

    if (active.expiredTranscriptNotice) {
      const text = active.expiredTranscriptNotice
      active.expiredTranscriptNotice = undefined
      active.onEvent({
        type: 'content',
        threadId,
        messageId: `sys_expired_${Date.now()}`,
        text,
        streamKind: 'reasoning',
      })
    }
    if (active.needsVisibleHistory) {
      // Cleared only once handed over, so a failed read retries on the next query.
      const handedOver = await this.handOverVisibleHistory(threadId, active, active.prompt.pendingMessages()[0])
      if (this.sessions.get(threadId) !== active) return
      if (handedOver) active.needsVisibleHistory = false
    }

    // Auth preflight - see probeClaudeLogin. Spawning against a logged-out
    // profile otherwise hangs indefinitely with no events and no error.
    {
      const auth = claudeBin
        ? await probeClaudeLogin(claudeBin, env, active.instanceOauthDir)
        : { ok: false, message: notInstalledText('claude-code') }
      if (!auth.ok) {
        // Out of the prompt queue: a later send would otherwise start it as a turn nobody counts.
        if (claudeBin) this.keepSignedOutMessages(active, false)
        active.prompt = new PromptQueue()
        active.onEvent(
          claudeBin
            ? { type: 'error', threadId, message: signedOutMessage(active.instanceOauthDir), signedOut: true }
            : { type: 'error', threadId, message: auth.message },
        )
        const durationMs = takeTurnDuration(active)
        active.watchdog.turnEnded()
        active.currentMessageId = null
        active.currentReasoningMessageId = null
        active.partialMessageText.clear()
        active.onEvent({
          type: 'turn.completed',
          threadId,
          ...(durationMs !== undefined ? { durationMs } : {}),
        })
        active.onEvent({ type: 'status', threadId, status: 'error' })
        this.dropQueuedTurns(threadId, active)
        // Let a later send re-drain (e.g. after the user re-logs in).
        active.draining = false
        return
      }
    }

    // Notebook workspaces get the mirror-format guidance. The SDK default for
    // an unset systemPrompt is the EMPTY string (verified against sdk.mjs), so
    // passing a plain string adds exactly this text and nothing else.
    const notebookPrompt = notebookManager.systemPromptFor(threadId)
    // Agent digest rule, appended the same way. Deliberately NOT using
    // `{ type: 'preset', preset: 'claude_code', append: ... }` - that would
    // pull in the whole Claude Code preset prompt, which is not what users
    // get today when there is no notebook guidance. Concatenating plain
    // strings keeps today's "no systemPrompt at all" baseline intact and
    // only adds this one rule.
    const systemPrompt = [notebookPrompt, AGENT_DIGEST_PROMPT_RULE].filter(Boolean).join('\n\n')

    await this.dropUnavailableModel(threadId, active)
    const effort = claudeQueryEffort(active.session.reasoningEffort, active.session.model, active.models?.models ?? [])
    const queryOptions: SDKOptions = {
      cwd: active.session.cwd,
      ...(active.session.model ? { model: active.session.model } : {}),
      ...(effort ? { effort } : {}),
      ...(systemPrompt ? { systemPrompt } : {}),
      // Added to the user's own MCP servers, which the CLI still loads. The
      // token in its env is what binds the server's tools to this thread.
      ...(active.switchboardMcp
        ? {
            mcpServers: {
              [SWITCHBOARD_MCP_SERVER_NAME]: {
                type: 'stdio' as const,
                command: active.switchboardMcp.command,
                args: active.switchboardMcp.args,
                env: active.switchboardMcp.env,
              },
            },
          }
        : {}),
      permissionMode,
      // Always enable the dangerously-skip-permissions CLI flag so the user
      // can toggle to Full Access mid-session. Our `canUseTool` is the
      // authoritative gate - the SDK-level checks become advisory. Without
      // this flag, setPermissionMode('bypassPermissions') mid-turn throws
      // "session was not launched with --dangerously-skip-permissions".
      allowDangerouslySkipPermissions: true,
      canUseTool,
      abortController: active.abortController,
      ...(active.session.sessionId ? { resume: active.session.sessionId } : {}),
      // Electron doesn't inherit full shell PATH - pass explicit binary + env
      ...(claudeBin ? { pathToClaudeCodeExecutable: claudeBin } : {}),
      ...(claudeMcpDelivery(claudeBin ? cliVersion(claudeBin) : null) ? { mcpServersDelivery: 'argv' as const } : {}),
      env,
      // Flag-tier settings: the account's auto-compact window and background
      // summaries, and Claude Code's own idle compaction off (Switchboard runs it).
      settings: claudeCompactionSettings(accountCompaction('claude-code', active.session.instanceId)),
      settingsDelivery: claudeSettingsDelivery(claudeBin ? cliVersion(claudeBin) : null),
      // A `prompt_suggestion` after each result; it reuses the turn's prompt cache.
      promptSuggestions: promptSuggestionsEnabled(),
      // Reads only, and runs beside the user's own Stop hooks.
      hooks: { Stop: [{ hooks: [async (input) => noteStopHook(active, input)] }] },
      includePartialMessages: true,
      // Buffered as well as logged, so a stall message can quote what the
      // subprocess actually said instead of leaving it in the dev log.
      stderr: (data: string) => {
        active.stderrLog.push(data)
        active.stderrTail.push(data)
      },
    }

    log.info(
      `starting query: cwd=${active.session.cwd} model=${active.session.model ?? 'default'} effort=${effort ?? 'default'} mode=${permissionMode} claudeBin=${claudeBin ?? 'auto'} resume=${active.session.sessionId ?? 'none'} CLAUDE_CONFIG_DIR=${env.CLAUDE_CONFIG_DIR ?? '(default ~/.claude)'} PATH=${env.PATH?.slice(0, 200)}`,
    )

    active.session.status = 'running'
    active.onEvent({ type: 'status', threadId, status: 'running' })

    try {
      const q = sdk.query({ prompt: active.prompt, options: queryOptions })
      active.query = q

      for await (const msg of q) {
        this.handleSDKMessage(threadId, active, msg)
      }

      // A Stop can end the query before its `result`. The turn still ends,
      // or its diff cards never come. Not for a torn-down session: a later
      // session on this thread owns the turn count now.
      if (this.sessions.get(threadId) === active) this.endTurnWithoutResult(threadId, active)
      active.session.status = 'idle'
      active.onEvent({ type: 'status', threadId, status: 'idle' })
    } catch (err) {
      // Session was torn down (stop/archive/rotate) - the subprocess exit is
      // expected. Bail before the retry branch, which would otherwise read
      // "exited with code" and respawn a fresh query, re-leaking a process.
      if (this.sessions.get(threadId) !== active) return

      const e = err as { message?: string; stack?: string; cause?: unknown; name?: string }
      log.error(`query failed: ${threadId}`, e?.message ?? err, e?.stack ?? '', e?.cause ?? '')

      // Keep sessionId: starting fresh abandons the resume id even once the
      // transcript is reachable again. Locate it before blaming the profile.
      if (active.session.sessionId && /no conversation found/i.test(e?.message ?? '')) {
        const where = locateResumeTranscript({
          sessionId: active.session.sessionId,
          cwd: active.session.cwd,
          activeDir: active.instanceOauthDir ?? defaultClaudeDir(),
          candidateDirs: active.candidateOauthDirs,
        })
        log.warn(`resume failed for ${threadId}: transcript ${where.kind} - preserving resume id`)
        this.endTurnWithoutResult(threadId, active)
        active.session.status = 'idle'
        active.onEvent({ type: 'error', threadId, message: describeResumeFailure(where) })
        active.onEvent({ type: 'status', threadId, status: 'idle' })
      } else if (active.session.sessionId && /exited with code/i.test(e?.message ?? '')) {
        // Resume failed with a subprocess crash (or an imported conversation
        // that never had a Claude transcript) - retry without --resume.
        log.warn(`retrying without --resume for ${threadId}`)
        active.session.sessionId = undefined
        active.resumedNative = false
        const retryOptions: Record<string, unknown> = { ...queryOptions }
        delete retryOptions.resume

        // The failed query consumed the old queue. Every message it did not
        // answer (this turn's, a steer, a queued one) goes to the new session,
        // or it is stored as sent and the agent never reads it.
        const unanswered = active.prompt.pendingMessages()
        await this.handOverVisibleHistory(threadId, active, unanswered[0])
        if (this.sessions.get(threadId) !== active) return
        active.prompt = new PromptQueue()
        for (const message of unanswered) active.prompt.push(message)
        active.onEvent({
          type: 'content',
          threadId,
          messageId: `sys_retry_${Date.now()}`,
          text: '(Could not resume the earlier session. Retrying as a new session with the visible conversation as context.)',
          streamKind: 'reasoning',
        })

        try {
          const q2 = sdk.query({ prompt: active.prompt, options: retryOptions as typeof queryOptions })
          active.query = q2
          for await (const msg of q2) {
            this.handleSDKMessage(threadId, active, msg)
          }
          active.session.status = 'idle'
          active.onEvent({ type: 'status', threadId, status: 'idle' })
        } catch (retryErr) {
          const re = retryErr as { message?: string }
          log.error(`retry also failed: ${threadId}`, re?.message ?? retryErr)
          this.endTurnWithoutResult(threadId, active)
          active.session.status = 'error'
          active.onEvent({
            type: 'error',
            threadId,
            message: formatClaudeStartFailure(re?.message ?? 'Unknown error', claudeCredsKnownPresent(env)),
          })
          active.onEvent({ type: 'status', threadId, status: 'error' })
        }
      } else if (e?.name === 'AbortError' || /abort/i.test(e?.message ?? '')) {
        this.endTurnWithoutResult(threadId, active)
        active.session.status = 'idle'
        active.onEvent({ type: 'status', threadId, status: 'idle' })
      } else {
        this.endTurnWithoutResult(threadId, active)
        active.session.status = 'error'
        active.onEvent({
          type: 'error',
          threadId,
          message: formatClaudeStartFailure(e?.message ?? 'Unknown error', claudeCredsKnownPresent(env)),
        })
        active.onEvent({ type: 'status', threadId, status: 'error' })
      }
    } finally {
      active.query = null
      // The background level is per CLI process: nothing of this one runs on.
      if (active.taskBook.processEnded(Date.now())) this.publishTasks(threadId, active)
      active.timers = 0
      active.timerToolUsed = false
      active.promptTooLongSeen = false
      active.promptTooLongRecovery = undefined
      active.steeredThisTurn = false
      active.awaitingNextTurn = false
      active.currentMessageId = null
      active.currentReasoningMessageId = null
      active.partialMessageText.clear()
      active.draining = false
      // The query loop is gone, so nothing can arrive for this turn - stop
      // the stall clock even on the paths that never reached `result`.
      active.watchdog.turnEnded()
      this.dropQueuedTurns(threadId, active)
    }
  }

  async listSkills(threadId: string): Promise<ProviderSkill[]> {
    const active = this.sessions.get(threadId)
    if (!active) return []
    // Prefer the live SDK source-of-truth - `supportedCommands()` reflects
    // both built-ins and any user-defined commands in `.claude/commands/*`.
    // If the query hasn't started yet, fall back to whatever we captured
    // from the system/init event (or empty if neither has happened yet).
    const queryWithCommands = active.query as
      | (typeof active.query & { supportedCommands?: () => Promise<unknown> })
      | null
    if (queryWithCommands && typeof queryWithCommands.supportedCommands === 'function') {
      try {
        const cmds = await queryWithCommands.supportedCommands()
        const parsed = parseClaudeSlashCommands(cmds)
        if (parsed.length > 0) {
          active.skills = parsed
          return parsed
        }
      } catch (err) {
        log.warn(`supportedCommands() failed, using cached: ${err}`)
      }
    }
    return active.skills
  }

  async listModels(threadId: string): Promise<ModelOption[]> {
    const active = this.sessions.get(threadId)
    if (!active) return []
    // The live SDK list is the source of truth - `supportedModels()` reflects
    // the account's actual availability, including models newer than the static
    // catalog in shared/models.ts. On a remote whose CLI provisioning repaired
    // or upgraded under this (long-lived) process, `identity` changes and the
    // cached list is re-fetched rather than served indefinitely.
    const identity = claudeExecutableIdentity()
    if (active.query && shouldRefreshCatalog(active.models, identity)) {
      try {
        const mapped = claudeModelOptions(await active.query.supportedModels())
        // Empty is never committed, so a probe that raced session startup does
        // not pin this session to the static catalog for its whole life.
        active.models = commitCatalog(active.models, mapped, identity)
        await this.dropUnavailableModel(threadId, active)
      } catch (err) {
        log.warn(`supportedModels() failed, using cached: ${err}`)
      }
    }
    return active.models?.models ?? []
  }

  /**
   * A turn's `result` while its prompt does not fit the context window. The
   * first time, send `/compact` and keep the turn running; once that ends,
   * send the turn's messages again. Each step runs as a CLI turn of its own,
   * so its `result` is absorbed here and the registry sees one turn. True
   * when the turn goes on. Only when nothing is queued: the CLI starts a
   * queued message the moment a turn ends, ahead of anything sent after.
   * Every other ending gets a clear message instead of the CLI's text.
   */
  private recoverPromptTooLong(
    threadId: string,
    active: ActiveSession,
    result: { is_error?: boolean },
    tooLong: boolean,
    unanswered: SDKUserMessage[],
  ): boolean {
    const recovery = active.promptTooLongRecovery
    active.promptTooLongRecovery = undefined
    if (recovery?.stage === 'compacting') {
      if (tooLong || result.is_error) {
        log.warn(`compacting ${threadId} did not succeed`)
        active.onEvent({ type: 'error', threadId, message: PROMPT_TOO_LONG_MESSAGE })
        return false
      }
      if (active.queuedTurns.length > 0) {
        log.warn(
          `compacted ${threadId}; not sending the turn again ahead of ${active.queuedTurns.length} queued message(s)`,
        )
        active.onEvent({ type: 'error', threadId, message: COMPACTED_NOT_RESENT_MESSAGE })
        return false
      }
      active.promptTooLongRecovery = { stage: 'retrying', messages: recovery.messages }
      log.info(`compacted ${threadId}; sending ${recovery.messages.length} message(s) again`)
      // Fresh objects with no uuid: the CLI has already answered these ones.
      for (const message of recovery.messages) {
        const { uuid: _uuid, priority: _priority, ...rest } = message as SDKUserMessage & { priority?: string }
        active.prompt.push({ ...rest, message: { ...message.message } } as SDKUserMessage)
      }
      return true
    }
    if (!tooLong) return false
    if (recovery) {
      log.warn(`prompt too long on ${threadId} after compacting`)
      active.onEvent({ type: 'error', threadId, message: PROMPT_TOO_LONG_MESSAGE })
      return false
    }
    const queued = new Set(active.queuedTurns.map((turn) => turn.sdkMessage))
    const messages = unanswered.filter((message) => !queued.has(message))
    if (!canRetryAfterCompact(messages.map((m) => userMessageText(m.message.content)))) {
      log.warn(`prompt too long on ${threadId}, and the turn cannot be compacted`)
      active.onEvent({ type: 'error', threadId, message: PROMPT_TOO_LONG_MESSAGE })
      return false
    }
    if (queued.size > 0) {
      log.warn(`prompt too long on ${threadId}; ${queued.size} queued message(s) wait, so it is not compacted here`)
      active.onEvent({ type: 'error', threadId, message: COMPACT_FIRST_MESSAGE })
      return false
    }
    log.warn(`prompt too long on ${threadId}: compacting and sending the turn again`)
    active.promptTooLongRecovery = { stage: 'compacting', messages }
    active.onEvent({
      type: 'content',
      threadId,
      messageId: compactingNoticeId(Date.now()),
      text: COMPACTING_NOTICE,
      streamKind: 'reasoning',
    })
    active.prompt.push({
      type: 'user',
      message: { role: 'user', content: COMPACT_COMMAND },
      parent_tool_use_id: null,
    } as SDKUserMessage)
    return true
  }

  /**
   * The query failed mid-turn, so no `result` will end the running turn. End
   * it here, or the registry counts it as running until the next turn ends.
   */
  private endTurnWithoutResult(threadId: string, active: ActiveSession): void {
    if (active.turnStartedAt == null) return
    const durationMs = takeTurnDuration(active)
    active.onEvent({ type: 'turn.completed', threadId, ...(durationMs !== undefined ? { durationMs } : {}) })
  }

  /**
   * The first frame of a reply. The SDK stamps it with the uuids of the
   * messages that turn answers, which settles what runs after a turn whose
   * steer may have missed it (`awaitingNextTurn`): the queued message the
   * stamp names, or the steer, as a turn of its own. Without a stamp (an
   * older CLI) the head of the queue is assumed, as before. A reply nobody
   * started (that late steer, or the agent's own follow-up) gets a turn too.
   */
  private noteTurnStart(threadId: string, active: ActiveSession, msg: SDKMessage): void {
    const frame = msg as {
      event?: { type?: string }
      parent_tool_use_id?: string | null
      user_message_uuid?: string
      user_message_uuids?: string[]
    }
    if (frame.event?.type !== 'message_start' || frame.parent_tool_use_id) return
    if (active.awaitingNextTurn) {
      active.awaitingNextTurn = false
      const stamped = frame.user_message_uuids ?? (frame.user_message_uuid ? [frame.user_message_uuid] : [])
      const named = active.queuedTurns.find((turn) => !turn.held && stamped.includes(turn.uuid))
      if (named) {
        this.beginQueuedTurn(active, named)
        return
      }
      if (stamped.length === 0) {
        this.startQueuedTurn(active)
        return
      }
      // The steer's turn. A send made meanwhile may have started its clock,
      // but no send counted this turn, so it is announced either way.
    } else if (active.turnStartedAt != null || active.startAfterWithdraw) {
      return
    }
    active.turnStartedAt = Date.now()
    active.turnLimit = null
    active.endedByRejection = false
    active.watchdog.turnStarted(Date.now())
    active.session.status = 'running'
    active.onEvent({ type: 'status', threadId, status: 'running', newTurn: true })
  }

  /**
   * The CLI answers every message that waited in one turn. The head started
   * that turn; the others it names joined it, and no result of their own
   * comes. Any frame of the turn can name them, its result at the latest.
   */
  private joinQueuedTurns(threadId: string, active: ActiveSession, msg: SDKMessage): void {
    const frame = msg as { parent_tool_use_id?: string | null; user_message_uuids?: string[] }
    const stamped = frame.user_message_uuids
    if (!stamped || frame.parent_tool_use_id) return
    // Which message started this turn is not settled yet.
    if (active.turnStartedAt == null || active.awaitingNextTurn || active.startAfterWithdraw) return
    const joined = active.queuedTurns.filter((turn) => !turn.held && stamped.includes(turn.uuid))
    if (joined.length === 0) return
    active.queuedTurns = active.queuedTurns.filter((turn) => !joined.includes(turn))
    log.info(`${joined.length} more queued message(s) joined the turn on ${threadId}`)
    for (const turn of joined)
      if (turn.id) active.onEvent({ type: 'turn.dequeued', threadId, messageId: turn.id, reason: 'promoted' })
  }

  /**
   * The query cannot run the queued messages any more. Discard them and end
   * each accepted turn, so the registry does not wait for them forever. A
   * later send starts a fresh prompt queue.
   */
  private dropQueuedTurns(threadId: string, active: ActiveSession): void {
    // Nothing is left to start once a withdrawal settles.
    active.startAfterWithdraw = false
    active.queueHeld = false
    if (active.queuedTurns.length === 0) return
    const dropped = active.queuedTurns
    const count = dropped.length
    active.queuedTurns = []
    active.prompt = new PromptQueue()
    for (const turn of dropped) {
      if (turn.id) active.onEvent({ type: 'turn.dequeued', threadId, messageId: turn.id, reason: 'dropped' })
    }
    log.warn(`dropping ${count} queued message(s): the query stopped before they ran`, { threadId })
    active.onEvent({
      type: 'error',
      threadId,
      message: `${count === 1 ? 'A queued message was' : `${count} queued messages were`} not sent because the session stopped. Send again.`,
    })
    for (let i = 0; i < count; i++) active.onEvent({ type: 'turn.completed', threadId })
  }

  async cancelQueuedTurn(threadId: string, queuedId: string): Promise<boolean> {
    const active = this.sessions.get(threadId)
    const turn = active?.queuedTurns.find((t) => t.id === queuedId)
    if (!active || !turn || !(await this.withdrawQueuedTurn(threadId, active, turn))) return false
    active.onEvent({ type: 'turn.dequeued', threadId, messageId: queuedId, reason: 'cancelled' })
    return true
  }

  /**
   * Withdraw the `later` message and send the same content as a steer, which
   * the SDK reads at the running turn's next tool boundary. If the turn ended
   * meanwhile the steer simply starts a turn, as any send to an idle session.
   */
  async promoteQueuedTurn(threadId: string, queuedId: string): Promise<boolean> {
    const active = this.sessions.get(threadId)
    const turn = active?.queuedTurns.find((t) => t.id === queuedId)
    if (!active || !turn || !(await this.withdrawQueuedTurn(threadId, active, turn))) return false
    try {
      // No runtime mode: the steer joins the running turn, whose mode stands.
      await this.sendTurn(threadId, turn.message, undefined, turn.images)
    } catch (err) {
      // Withdrawn from both queues and not sent: say so, and end its turn.
      active.onEvent({ type: 'error', threadId, message: 'A queued message could not be sent now. Send it again.' })
      active.onEvent({ type: 'turn.dequeued', threadId, messageId: queuedId, reason: 'dropped' })
      active.onEvent({ type: 'turn.completed', threadId })
      throw err
    }
    active.onEvent({ type: 'turn.dequeued', threadId, messageId: queuedId, reason: 'promoted' })
    return true
  }

  /**
   * Take a queued message out of both queues it can be in: ours, when the SDK
   * has not read it yet, or the CLI's command queue. False when it already
   * left to run as a turn.
   */
  private async withdrawQueuedTurn(threadId: string, active: ActiveSession, turn: QueuedClaudeTurn): Promise<boolean> {
    // A held message is in neither queue: it is ours alone.
    const withdrawn = turn.held || (await this.withdrawFromCli(threadId, active, turn))
    if (withdrawn) {
      const index = active.queuedTurns.indexOf(turn)
      if (index >= 0) active.queuedTurns.splice(index, 1)
    }
    if (active.startAfterWithdraw) {
      active.startAfterWithdraw = false
      this.startQueuedTurn(active)
    }
    return withdrawn
  }

  /** Take a queued message out of the SDK's prompt queue or the CLI's command queue. */
  private async withdrawFromCli(threadId: string, active: ActiveSession, turn: QueuedClaudeTurn): Promise<boolean> {
    let withdrawn = active.prompt.remove(turn.sdkMessage)
    if (!withdrawn) {
      const query = active.query as CancellableQuery | null
      if (!query?.cancelAsyncMessage) {
        log.warn(`cannot withdraw a queued message on ${threadId}: the query offers no cancelAsyncMessage`)
        return false
      }
      turn.withdrawing = true
      try {
        withdrawn = await query.cancelAsyncMessage(turn.uuid)
      } catch (err) {
        // Unknown outcome: the CLI keeps what it could not cancel, so the
        // message still runs, and a turn end waiting on this starts it.
        log.warn(`cancelAsyncMessage failed on ${threadId}; treating the message as not withdrawn`, err)
        withdrawn = false
      } finally {
        turn.withdrawing = false
      }
      // The CLI dropped it, so a retried query must not send it again.
      if (withdrawn) active.prompt.forget(turn.sdkMessage)
    }
    return withdrawn
  }

  /**
   * A turn failed or hit a usage limit: the CLI would run the queued messages
   * straight into the same failure. Take each one back out of its queue and
   * keep it here, held, until the user resumes or cancels. One the CLI has
   * already taken runs, so it starts as a turn of its own as before.
   */
  private holdQueuedTurns(active: ActiveSession, reason: string): void {
    const threadId = active.session.threadId
    if (active.queueHeld || active.queuedTurns.length === 0) return
    active.queueHeld = true
    log.info(`holding ${active.queuedTurns.length} queued message(s) on ${threadId}: ${reason}`)
    active.onEvent({ type: 'turn.queue-held', threadId, held: true, reason })
    void (async () => {
      for (const turn of [...active.queuedTurns]) {
        if (turn.held || !active.queuedTurns.includes(turn)) continue
        if (await this.withdrawFromCli(threadId, active, turn)) turn.held = true
        else if (active.queuedTurns.includes(turn)) this.beginQueuedTurn(active, turn)
      }
      if (active.startAfterWithdraw) {
        active.startAfterWithdraw = false
        this.startQueuedTurn(active)
      }
    })().catch((err: unknown) => log.warn(`holding the queue on ${threadId} failed`, err))
  }

  forgetKeptMessages(threadId: string): void {
    this.signedOutAtStop.delete(threadId)
  }

  private keepSignedOutMessages(active: ActiveSession, read: boolean): void {
    const queued = new Set(active.queuedTurns.map((turn) => turn.sdkMessage))
    const earlier = active.signedOut?.read === false ? active.signedOut.messages : []
    const messages = [...earlier, ...active.prompt.pendingMessages().filter((message) => !queued.has(message))]
    active.signedOut = messages.length > 0 ? { messages, read: read && earlier.length === 0 } : undefined
  }

  /** Sends the message a missing login kept back, as a turn the registry counts. */
  private sendSignedOutMessages(threadId: string, active: ActiveSession, messages: SDKUserMessage[]): void {
    active.signedOut = undefined
    active.turnStartedAt = Date.now()
    active.turnLimit = null
    active.endedByRejection = false
    active.watchdog.turnStarted(Date.now())
    active.session.status = 'running'
    active.onEvent({ type: 'status', threadId, status: 'running', newTurn: true })
    for (const message of messages) {
      const { uuid: _uuid, priority: _priority, ...rest } = message as SDKUserMessage & { priority?: string }
      active.prompt.push(rest as SDKUserMessage)
    }
    if (active.draining) return
    active.draining = true
    this.startDraining(threadId, active).catch((err) => log.error(`drain failed: ${threadId}`, err))
  }

  async resumeQueuedTurns(threadId: string): Promise<boolean> {
    const active = this.sessions.get(threadId)
    if (active?.signedOut && active.turnStartedAt == null) {
      this.sendSignedOutMessages(threadId, active, active.signedOut.messages)
      return true
    }
    if (!active?.queueHeld) return false
    active.queueHeld = false
    active.onEvent({ type: 'turn.queue-held', threadId, held: false })
    const held = active.queuedTurns.filter((turn) => turn.held)
    for (const turn of held) {
      turn.held = false
      // A fresh uuid: the CLI already cancelled the old one.
      turn.uuid = randomUUID()
      turn.sdkMessage = { ...turn.sdkMessage, uuid: turn.uuid } as SDKUserMessage
      active.prompt.push(turn.sdkMessage)
    }
    // Idle: the CLI runs the first one now, as a turn of its own.
    if (held.length > 0 && active.turnStartedAt == null) {
      active.session.status = 'running'
      active.onEvent({ type: 'status', threadId, status: 'running' })
      this.startQueuedTurn(active)
    }
    return true
  }

  /**
   * The running turn ended. A message queued with `priority: 'later'` now
   * starts as its own turn: give it a clock and a watchdog, and apply the
   * runtime mode it was sent with. Called from every path that ends a turn.
   */
  private startQueuedTurn(active: ActiveSession): void {
    // The CLI runs the head of its queue. If that one is being cancelled,
    // only the cancel result says which message runs now, so wait for it.
    const head = active.queuedTurns.find((turn) => !turn.held)
    if (!head) return
    if (head.withdrawing) {
      active.startAfterWithdraw = true
      return
    }
    this.beginQueuedTurn(active, head)
  }

  private beginQueuedTurn(active: ActiveSession, next: QueuedClaudeTurn): void {
    active.queuedTurns.splice(active.queuedTurns.indexOf(next), 1)
    const mode = next.runtimeMode
    if (next.id)
      active.onEvent({
        type: 'turn.dequeued',
        threadId: active.session.threadId,
        messageId: next.id,
        reason: 'started',
      })
    active.turnStartedAt = Date.now()
    active.turnLimit = null
    active.endedByRejection = false
    active.watchdog.turnStarted(Date.now())
    active.session.status = 'running'
    active.onEvent({ type: 'status', threadId: active.session.threadId, status: 'running' })
    if (mode && mode !== active.session.runtimeMode) {
      active.session.runtimeMode = mode
      active.query?.setPermissionMode(RUNTIME_MODE_TO_PERMISSION[mode]).catch((err: unknown) => {
        log.warn(`could not apply the queued turn's runtime mode ${mode}: ${err}`)
      })
    }
  }

  /**
   * A pick the live catalog no longer covers would fail every turn. Fall back
   * to the provider default, and tell the clients so the fallback is not
   * silent. No catalog yet means no evidence, so nothing is dropped.
   */
  private async dropUnavailableModel(threadId: string, active: ActiveSession): Promise<void> {
    const picked = active.session.model
    if (!picked || reconcileSelectedModel(picked, active.models, claudeRowCovers)) return
    // Reset the live query first: announcing a default that is not in effect
    // would leave clients and the query disagreeing. On failure nothing
    // changes, and the next turn fails loudly on the retired model.
    if (active.query) {
      try {
        await active.query.setModel(undefined)
      } catch (err) {
        log.warn(`could not reset ${threadId} to the default model, keeping ${picked}: ${err}`)
        return
      }
    }
    log.warn(`claude model ${picked} is no longer in the live catalog for ${threadId} - using the default`)
    active.session.model = undefined
    active.onEvent({ type: 'model.unavailable', threadId, model: picked })
  }

  async setModel(threadId: string, model: string): Promise<void> {
    const active = this.sessions.get(threadId)
    if (!active) return
    // Recorded even with no live query - `startDraining` reads it, so the next
    // query picks the new model up by itself.
    active.session.model = model
    // Keep the rate-limit attribution honest: a rejection right after a switch
    // would otherwise name the model the user just moved AWAY from.
    active.lastKnownModel = model
    try {
      await active.query?.setModel(model)
      log.info(`model updated: ${threadId} → ${model}`)
    } catch (err) {
      log.warn(`failed to set model mid-session for ${threadId}: ${err}`)
    }
  }

  /**
   * Recorded for the next query start, and applied to a running query
   * through the SDK's flag-settings layer, which takes effect from the next
   * request. `max` is session-scoped there, which suits a per-chat choice.
   */
  async setReasoningEffort(threadId: string, effort: ReasoningEffort): Promise<void> {
    const active = this.sessions.get(threadId)
    if (!active) return
    active.session.reasoningEffort = effort
    try {
      await active.query?.applyFlagSettings({ effortLevel: effort })
    } catch (err) {
      log.warn(`failed to set effort mid-session for ${threadId}, it applies at the next query start: ${err}`)
    }
  }

  private showCompaction(threadId: string, active: ActiveSession, c: CompactionState): void {
    active.compaction = c
    active.onEvent({
      type: 'content',
      threadId,
      messageId: c.id,
      text: compactionStatusText(c),
      streamKind: 'reasoning',
    })
  }

  async interruptTurn(threadId: string): Promise<void> {
    const active = this.sessions.get(threadId)
    if (!active?.query) return
    // Stop means stop: the queued messages wait for Resume or Cancel, and a
    // turn being compacted is not sent again.
    this.holdQueuedTurns(active, 'Stopped.')
    active.promptTooLongRecovery = undefined
    try {
      await active.query.interrupt()
    } catch (err) {
      // Interrupt may fail if already finished - not worth more than a debug line.
      log.debug(`interrupt failed for ${threadId}, turn was likely already finished`, err)
    }
    log.info(`interrupted: ${threadId}`)
  }

  async setRuntimeMode(threadId: string, mode: RuntimeMode): Promise<void> {
    const active = this.sessions.get(threadId)
    if (!active) return
    active.session.runtimeMode = mode

    if (active.query) {
      try {
        await active.query.setPermissionMode(RUNTIME_MODE_TO_PERMISSION[mode])
        log.info(`runtime mode updated live: ${threadId} → ${mode}`)
      } catch (err) {
        log.warn(`failed to set permission mode mid-turn: ${err}`)
      }
    }
  }

  async answerQuestion(threadId: string, requestId: string, answers: string[][]): Promise<void> {
    const active = this.sessions.get(threadId)
    if (!active) return
    const pending = active.pendingQuestions.get(requestId)
    if (!pending) {
      log.warn(`no pending question: ${requestId}`)
      return
    }
    active.pendingQuestions.delete(requestId)
    pending.resolve(answers)
    log.info(`question answered: ${requestId}`)
  }

  async respondToRequest(
    threadId: string,
    requestId: string,
    decision: ApprovalDecision,
    reason?: string,
  ): Promise<void> {
    const active = this.sessions.get(threadId)
    if (!active) return

    const pending = active.pendingApprovals.get(requestId)
    if (!pending) {
      log.warn(`no pending approval: ${requestId}`)
      return
    }

    active.pendingApprovals.delete(requestId)
    pending.resolve({ decision, reason })
    log.info(`approval responded: ${requestId} → ${decision}`)
  }

  private publishTasks(threadId: string, active: ActiveSession): void {
    active.onEvent({ type: 'subagent.tasks', threadId, tasks: active.taskBook.list() })
  }

  async idleHolds(threadId: string): Promise<string[] | null> {
    const active = this.sessions.get(threadId)
    if (!active) return null
    const holds: Array<[boolean, string]> = [
      // Nothing to free: the CLI starts with the next message.
      [!active.query, 'no_process'],
      [!active.session.sessionId, 'no_resume'],
      [active.turnStartedAt != null || !!active.awaitingNextTurn || !!active.promptTooLongRecovery, 'turn'],
      [active.queuedTurns.length > 0, 'queued'],
      [!!active.signedOut, 'signed_out'],
      [active.pendingApprovals.size > 0 || active.pendingQuestions.size > 0, 'card'],
      [!!active.compaction && !active.compaction.done, 'compacting'],
      [active.timers > 0 || active.timerToolUsed, 'timer'],
      [active.taskBook.runningIds().length > 0, 'background_task'],
      [active.taskBook.hasWatcher, 'watcher'],
    ]
    return holds.filter(([held]) => held).map(([, why]) => why)
  }

  async stopSession(threadId: string): Promise<void> {
    const active = this.sessions.get(threadId)
    if (!active) return
    active.startAfterWithdraw = false

    // Reap the spawned `claude` CLI subprocess - closing the queue + aborting
    // doesn't kill it, so each stopped session would leak an OS process.
    if (active.query) {
      try {
        active.query.close()
      } catch (err) {
        log.warn(`query.close() failed for ${threadId}`, err)
      }
      active.query = null
    }

    active.watchdog.turnEnded()
    active.stderrLog.end()

    // Close the prompt queue so the SDK generator finishes naturally
    active.prompt.close()

    // Abort any outstanding network work
    active.abortController.abort()

    // Reject pending approvals
    for (const [, pending] of active.pendingApprovals) {
      pending.resolve({ decision: 'deny' })
    }
    active.pendingApprovals.clear()

    // Resolve pending questions with empty answers so the SDK doesn't hang
    for (const [, pending] of active.pendingQuestions) {
      pending.resolve([])
    }
    active.pendingQuestions.clear()

    if (active.signedOut?.read === false) this.signedOutAtStop.set(threadId, active.signedOut.messages)
    this.sessions.delete(threadId)
    log.info(`session stopped: ${threadId}`)
  }

  /**
   * A subagent's message, stamped with the Agent/Task call that started it.
   * Its text is a message of its own (the SDK forwards it only when asked to),
   * and nothing here touches the parent's open message: a background subagent
   * runs while the parent streams.
   */
  private emitSubagentBlocks(
    threadId: string,
    active: ActiveSession,
    msg: SDKMessage,
    content: Array<{ type: string; text?: string; id?: string; name?: string; input?: unknown }>,
    parentToolCallId: string,
  ): void {
    const text = content
      .filter((block) => block.type === 'text' && block.text)
      .map((block) => block.text)
      .join('\n')
    const uuid = (msg as { uuid?: string }).uuid
    if (text && uuid) {
      active.onEvent({
        type: 'content',
        threadId,
        messageId: `sub_${uuid}`,
        text,
        streamKind: 'assistant',
        parentToolCallId,
      })
    }
    for (const block of content) {
      if (block.type !== 'tool_use' || !block.id || (block.name && CUSTOM_UI_TOOLS.has(block.name))) continue
      active.onEvent({
        type: 'tool.started',
        threadId,
        toolId: block.id,
        toolName: block.name || 'Unknown',
        input: block.input,
        parentToolCallId,
      })
    }
    // A background subagent goes on after the parent's turn ended. The chat is
    // not running then: no `result` would set it idle again.
    if (active.turnStartedAt == null && !active.awaitingNextTurn) return
    active.session.status = 'running'
    active.onEvent({ type: 'status', threadId, status: 'running' })
  }

  // ── SDK Message Handler ──────────────────────────────────────

  private handleSDKMessage(threadId: string, active: ActiveSession, msg: SDKMessage): void {
    // Any message counts as life, including types this switch ignores.
    active.watchdog.activity(Date.now())
    active.stderrTail.clear()
    // Auto-approved tools never hit the pendingApprovals path, so this is
    // the only place their (legitimately silent) run gets bracketed.
    countToolBrackets(msg, active.watchdog, Date.now())
    if (usesTimerTool(msg)) active.timerToolUsed = true
    if (msg.type === 'stream_event') this.noteTurnStart(threadId, active, msg)
    this.joinQueuedTurns(threadId, active, msg)
    switch (msg.type) {
      case 'system': {
        const sys = msg as SDKMessage & Record<string, unknown>

        // Capture slash commands the SDK announces in `system/init`.
        // The SDK ships them in `slash_commands` (string[]) on subtype 'init',
        // and on newer builds adds a richer `commands` (SlashCommand[]) field.
        // We accept either shape - the slash menu will render whichever
        // arrived. Cached on the active session so listSkills() can return
        // it without re-asking the SDK.
        if (sys.subtype === 'init') {
          noteClaudeChildStarted()
          const parsed = parseClaudeSlashCommands(sys.commands ?? sys.slash_commands)
          if (parsed.length > 0) {
            active.skills = parsed
            log.info(`captured ${parsed.length} claude slash commands`)
          }
          // Seed real context usage at init - resumed sessions otherwise
          // show the renderer's rough estimate until the next turn ends.
          if (active.query) {
            active.query
              .getContextUsage()
              .then((ctx) => {
                if (reportedModel(ctx.model)) active.lastKnownModel = ctx.model
                active.contextMax = ctx.maxTokens
                active.onEvent({
                  type: 'context_window',
                  threadId,
                  usedTokens: ctx.totalTokens,
                  maxTokens: ctx.maxTokens,
                  ...(reportedModel(ctx.model) ? { model: ctx.model } : {}),
                })
              })
              .catch((err) => {
                log.warn(
                  `getContextUsage at init failed for ${threadId}: ${err instanceof Error ? err.message : String(err)}`,
                )
              })
          }
        }

        if (sys.session_id) {
          const newId = sys.session_id as string
          const previousId = active.session.sessionId
          // Only record ancestry when the SDK actually ROTATED the
          // session_id mid-turn (i.e. we asked to resume X and got Y back).
          // Previously we recorded on every system event, which incorrectly
          // linked unrelated chats the user just happened to open into some
          // other thread's ancestry chain - and hid them from the sidebar.
          const rotated = previousId && previousId !== newId && newId !== threadId
          active.session.sessionId = newId
          if (rotated) {
            try {
              recordThreadSession(newId, threadId)
            } catch (err) {
              log.warn('failed to record rotated thread session lineage - best-effort, turn continues', {
                threadId,
                newId,
                err,
              })
            }
          }
          active.onEvent({
            type: 'session',
            threadId,
            sessionId: newId,
          })
        }

        // The CLI repeats `status: compacting` while one compaction runs, then
        // reports how it ended (`compact_result`) and its `compact_boundary`,
        // in either order. All of them update one status row.
        const open = active.compaction && !active.compaction.done ? active.compaction : undefined
        // The opening message's uuid keeps two compactions apart.
        const openOrNew = (): CompactionState => open ?? { id: compactingStatusId(String(sys.uuid ?? Date.now())) }

        if (sys.subtype === 'status' && sys.status === 'compacting' && !sys.compact_result && !open) {
          active.onEvent({ type: 'status', threadId, status: 'running', compacting: true })
          this.showCompaction(threadId, active, openOrNew())
        }

        if (sys.subtype === 'compact_boundary') {
          const meta = (sys as unknown as SDKCompactBoundaryMessage).compact_metadata
          // A boundary after the result belongs to that compaction; one with no row opens its own.
          const prev = active.compaction
          const c = !open && prev?.result === 'success' && prev.preTokens === undefined ? prev : openOrNew()
          this.showCompaction(threadId, active, {
            ...c,
            result: 'success',
            ...(meta?.pre_tokens !== undefined ? { preTokens: meta.pre_tokens } : {}),
            ...(meta?.post_tokens !== undefined ? { postTokens: meta.post_tokens } : {}),
          })
          active.contextTokens = meta?.post_tokens
          // The size after compaction is known now; the CLI's own usage read can wait for the turn to end.
          if (meta?.post_tokens !== undefined && active.contextMax !== undefined) {
            active.onEvent({
              type: 'context_window',
              threadId,
              usedTokens: meta.post_tokens,
              maxTokens: active.contextMax,
            })
          }
        }

        if (sys.subtype === 'status' && sys.compact_result === 'failed') {
          log.warn(`compaction failed: ${threadId}`)
          active.onEvent({ type: 'status', threadId, status: 'running', compacting: false })
          this.showCompaction(threadId, active, {
            ...openOrNew(),
            done: true,
            result: 'failed',
            ...(typeof sys.compact_error === 'string' ? { error: sys.compact_error } : {}),
          })
        }

        // Compaction event - context window shrank, refresh usage
        if (sys.subtype === 'status' && sys.compact_result === 'success') {
          log.info(`compaction completed: ${threadId}`)
          active.onEvent({ type: 'status', threadId, status: 'running', compacting: false })
          this.showCompaction(threadId, active, { ...openOrNew(), done: true, result: 'success' })
          if (active.query) {
            active.query
              .getContextUsage()
              .then((ctx) => {
                // Mid-turn this read can still hold the old size; the boundary's own number wins.
                if (active.compaction?.postTokens !== undefined) return
                if (reportedModel(ctx.model)) active.lastKnownModel = ctx.model
                active.contextMax = ctx.maxTokens
                active.onEvent({
                  type: 'context_window',
                  threadId,
                  usedTokens: ctx.totalTokens,
                  maxTokens: ctx.maxTokens,
                  ...(reportedModel(ctx.model) ? { model: ctx.model } : {}),
                })
              })
              .catch((err) => {
                log.warn(
                  `getContextUsage after compaction failed for ${threadId}: ${err instanceof Error ? err.message : String(err)}`,
                )
              })
          }
        }

        if (active.taskBook.observe(sys, Date.now())) this.publishTasks(threadId, active)

        // A background task settled. skip_transcript tasks never reach the
        // transcript, so showing them live would leave a row a reload drops.
        if (sys.subtype === 'task_notification' && !sys.skip_transcript) {
          const note = sys as unknown as SDKTaskNotificationMessage
          active.onEvent({
            type: 'task.notification',
            threadId,
            messageId: `task_${note.uuid}`,
            taskId: note.task_id,
            status: note.status,
            summary: note.summary,
            ...(note.output_file ? { outputFile: note.output_file } : {}),
            ...(note.tool_use_id ? { toolUseId: note.tool_use_id } : {}),
            at: Date.now(),
          })
        }

        break
      }

      case 'stream_event': {
        // SDKPartialAssistantMessage (includePartialMessages:true)
        type StreamMsg = SDKMessage & {
          event?: {
            type?: string
            delta?: { type?: string; text?: string; thinking?: string }
          }
        }
        const streamMsg = msg as StreamMsg & { parent_tool_use_id?: string | null }
        const ev = streamMsg.event
        // A subagent's stream would land in the parent's open message. Its
        // complete messages follow as `assistant` frames, handled there.
        if (!ev || streamMsg.parent_tool_use_id) break

        if (ev.type === 'content_block_delta') {
          const delta = ev.delta
          if (delta?.type === 'text_delta' && delta.text) {
            if (!active.currentMessageId) {
              active.currentMessageId = `msg_${threadId.slice(-6)}_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`
            }
            const msgId = active.currentMessageId
            // The accumulated copy is what the closing snapshot below sends,
            // so a client that joined mid-message can still be made whole.
            active.partialMessageText.set(msgId, (active.partialMessageText.get(msgId) ?? '') + delta.text)
            active.onEvent({
              type: 'content',
              threadId,
              messageId: msgId,
              text: delta.text,
              append: true,
              streamKind: 'assistant',
            })
          } else if (delta?.type === 'thinking_delta' && delta.thinking) {
            if (!active.currentReasoningMessageId) {
              active.currentReasoningMessageId = `think_${threadId.slice(-6)}_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`
            }
            const reasonId = active.currentReasoningMessageId
            active.partialMessageText.set(reasonId, (active.partialMessageText.get(reasonId) ?? '') + delta.thinking)
            active.onEvent({
              type: 'content',
              threadId,
              messageId: reasonId,
              text: delta.thinking,
              append: true,
              streamKind: 'reasoning',
            })
          }
        } else if (ev.type === 'content_block_stop') {
          // Close the message with a SNAPSHOT of the accumulated body.
          //
          // Deltas only reconstruct the whole message for a client that saw
          // every one of them. A client that attached mid-turn, or re-seeded
          // after a replay gap, holds a fragment starting from wherever it
          // joined and nothing would ever repair it - under the old cumulative
          // shape the next event self-healed that. One extra frame per message
          // costs nothing next to the per-token traffic it replaced.
          for (const id of [active.currentMessageId, active.currentReasoningMessageId]) {
            if (!id) continue
            const full = active.partialMessageText.get(id)
            if (full === undefined) continue
            active.onEvent({
              type: 'content',
              threadId,
              messageId: id,
              text: full,
              streamKind: id === active.currentReasoningMessageId ? 'reasoning' : 'assistant',
            })
          }
          active.currentReasoningMessageId = null
        }
        break
      }

      case 'assistant': {
        type ContentBlock = {
          type: string
          text?: string
          id?: string
          name?: string
          input?: unknown
          thinking?: string
        }
        const errMsg = msg as SDKMessage & {
          error?: string
          parent_tool_use_id?: string | null
          message?: { model?: string; content?: ContentBlock[]; usage?: ClaudeUsage }
        }
        // The CLI writes API errors as a synthetic assistant message. Keyed on
        // the error CODE, not on whether we have already emitted a card: this
        // message arrives BEFORE the matching `rate_limit_event` (measured
        // across 12 production pairs, 1-78 ms), so a "did we card it yet" flag
        // reads false every time and double-reports every rate limit - 807 of
        // the 948 API errors on this machine. `rate_limit` is the one code with
        // another messenger; a 529 has none, and dropping it left a spinner
        // with no reply and no error at all (captured 2026-08-05).
        // Sidechain errors stay out: a subagent's transient 529 is not the
        // parent turn's failure, and the parent often recovers from it.
        if (errMsg.error || errMsg.message?.model === SYNTHETIC_MODEL) {
          const refused = errMsg.error === 'authentication_failed' && !errMsg.parent_tool_use_id
          if (refused) {
            noteRefusedLogin(active)
            this.keepSignedOutMessages(active, true)
          }
          if (errMsg.error && errMsg.error !== 'rate_limit' && !errMsg.parent_tool_use_id) {
            const text = (errMsg.message?.content ?? [])
              .filter((b) => b.type === 'text' && b.text)
              .map((b) => b.text)
              .join('\n')
              .trim()
            // Answered at the turn's `result`, by compacting or a clear message.
            if (isPromptTooLongText(text)) {
              active.promptTooLongSeen = true
              break
            }
            active.onEvent({
              type: 'error',
              threadId,
              message: text || `Claude Code reported an API error (${errMsg.error}).`,
              ...(refused ? { signedOut: true as const } : {}),
            })
          }
          break
        }
        const callUsage = errMsg.message?.usage
        if (callUsage && !errMsg.parent_tool_use_id) active.contextTokens = promptTokens(callUsage)
        const content = (msg as SDKMessage & { message?: { content?: ContentBlock[] } }).message?.content
        if (!content || !Array.isArray(content)) break
        const parentToolCallId = errMsg.parent_tool_use_id ?? undefined

        if (parentToolCallId) {
          this.emitSubagentBlocks(threadId, active, msg, content, parentToolCallId)
          break
        }

        // Skip text/thinking if already streamed via stream_event deltas.
        const wasStreaming = active.partialMessageText.size > 0

        if (!wasStreaming) {
          const textParts: string[] = []
          for (const block of content) {
            if (block.type === 'text' && block.text) {
              textParts.push(block.text)
            }
          }

          if (textParts.length > 0) {
            const msgId = active.currentMessageId ?? `msg_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`
            active.currentMessageId = msgId
            active.onEvent({
              type: 'content',
              threadId,
              messageId: msgId,
              text: textParts.join('\n'),
              streamKind: 'assistant',
            })
          }

          for (const block of content) {
            if (block.type === 'thinking' && block.thinking) {
              active.onEvent({
                type: 'content',
                threadId,
                messageId: `think_${Date.now()}`,
                text: block.thinking,
                streamKind: 'reasoning',
              })
            }
          }
        }

        for (const block of content) {
          if (block.type === 'tool_use' && block.id) {
            // Skip tools we render with custom UI (QuestionCard / PlanCard).
            // The canUseTool handler intercepts these and emits question.asked /
            // plan.proposed events instead - showing the raw JSON tool call
            // alongside the custom UI would be duplicate + ugly.
            if (block.name && CUSTOM_UI_TOOLS.has(block.name)) continue
            active.currentMessageId = null
            active.onEvent({
              type: 'tool.started',
              threadId,
              toolId: block.id,
              toolName: block.name || 'Unknown',
              input: block.input,
            })
          }
        }

        active.session.status = 'running'
        active.onEvent({ type: 'status', threadId, status: 'running' })
        break
      }

      case 'user': {
        // Tool results ride a synthetic user message. Without this the only
        // thing settling a tool card was the end of the entire turn.
        const parentToolCallId = (msg as { parent_tool_use_id?: string | null }).parent_tool_use_id ?? undefined
        for (const result of extractToolResults(msg)) {
          active.onEvent({
            type: 'tool.completed',
            threadId,
            toolId: result.toolId,
            output: result.output,
            ...(result.isError ? { isError: true } : {}),
            ...(parentToolCallId ? { parentToolCallId } : {}),
          })
        }
        break
      }

      case 'result': {
        // A turn that ends mid-compaction (Stop, or no compact_result) must not leave its row open.
        const compaction = active.compaction
        if (compaction && !compaction.done)
          this.showCompaction(threadId, active, {
            ...compaction,
            done: true,
            ...(compaction.result ? {} : { result: 'failed', error: 'the turn ended before it finished' }),
          })
        type ResultMsg = SDKMessage & {
          total_cost_usd?: number
          num_turns?: number
          usage?: ClaudeUsage
          session_id?: string
        }
        const result = msg as ResultMsg
        active.currentMessageId = null
        active.currentReasoningMessageId = null
        active.partialMessageText.clear()

        const tooLong =
          active.promptTooLongSeen === true ||
          isPromptTooLongResult(result as Parameters<typeof isPromptTooLongResult>[0])
        active.promptTooLongSeen = false
        // Read before `answered`: they are the messages a retry sends again.
        const unanswered = tooLong ? active.prompt.pendingMessages() : []
        active.prompt.answered(new Set(active.queuedTurns.map((turn) => turn.sdkMessage)))
        if (this.recoverPromptTooLong(threadId, active, result as { is_error?: boolean }, tooLong, unanswered)) break
        const limit = mergeTurnLimit(active.turnLimit, tooLong ? { limitClass: 'context_full', resetAt: null } : null)
        // Each turn end settles one outstanding turn in the registry; this one was settled by the rejection.
        const alreadyEnded = active.endedByRejection && active.turnStartedAt == null
        active.endedByRejection = false

        const durationMs = takeTurnDuration(active)
        active.watchdog.turnEnded()
        // A failed turn holds the queue rather than running it into the failure.
        // A held queue (Stop) starts nothing here: the hold itself starts any
        // message the CLI already took.
        if ((result as { is_error?: boolean }).is_error) {
          this.holdQueuedTurns(active, 'The last turn failed.')
        } else if (!active.queueHeld) {
          // A steer that missed this turn's last tool step runs ahead of the
          // queue, so the queued message cannot be marked started (and its
          // mode applied) until the next turn shows which one it is.
          if (active.steeredThisTurn && active.queuedTurns.length > 0) active.awaitingNextTurn = true
          else this.startQueuedTurn(active)
        }
        active.steeredThisTurn = false
        const turnUsage = claudeTurnUsage(active, result.total_cost_usd, result.usage)
        if (!alreadyEnded)
          active.onEvent({
            type: 'turn.completed',
            threadId,
            costUsd: result.total_cost_usd,
            numTurns: result.num_turns,
            // Not `result.usage`: that adds up every model call of the turn.
            usedTokens: active.contextTokens,
            turnUsage,
            ...turnTokenCounts(turnUsage),
            ...(durationMs !== undefined ? { durationMs } : {}),
            ...(limit ? { limit } : {}),
          })

        if (result.session_id) {
          active.session.sessionId = result.session_id
        }

        // Poll real context window usage from SDK after turn completes
        if (active.query) {
          active.query
            .getContextUsage()
            .then((ctx) => {
              if (reportedModel(ctx.model)) active.lastKnownModel = ctx.model
              active.contextMax = ctx.maxTokens
              active.onEvent({
                type: 'context_window',
                threadId,
                usedTokens: ctx.totalTokens,
                maxTokens: ctx.maxTokens,
                ...(reportedModel(ctx.model) ? { model: ctx.model } : {}),
              })
              log.info(
                `context: ${ctx.totalTokens}/${ctx.maxTokens} (${Math.round(ctx.percentage)}%) model=${ctx.model}`,
              )
            })
            .catch((err) => {
              log.warn(
                `getContextUsage post-turn failed for ${threadId}: ${err instanceof Error ? err.message : String(err)}`,
              )
            })
        }

        // A queued message (or a late steer) is already the next turn.
        const next = active.turnStartedAt != null || active.awaitingNextTurn ? 'running' : 'idle'
        active.session.status = next
        active.onEvent({ type: 'status', threadId, status: next })
        break
      }

      case 'prompt_suggestion': {
        const text = cleanPromptSuggestion((msg as { suggestion?: unknown }).suggestion)
        if (text) active.onEvent({ type: 'prompt.suggestion', threadId, text })
        break
      }

      case 'rate_limit_event': {
        // Keep the shape aligned with SDKRateLimitInfo (sdk.d.ts). We log the
        // WHOLE object below, so include the overage fields - an empty
        // {rateLimitType,resetsAt} rejection is usually an overage/credit block,
        // not a five-hour window. See docs/notes/rate-limit-debugging.md.
        type RateLimitMsg = SDKMessage & {
          rate_limit_info?: {
            status?: string
            rateLimitType?: string
            resetsAt?: number
            utilization?: number
            overageStatus?: string
            overageDisabledReason?: string
            isUsingOverage?: boolean
          }
        }
        const rl = (msg as RateLimitMsg).rate_limit_info
        if (rl) noteClaudeRateLimit(active.session.instanceId, rl)
        if (rl?.status === 'rejected') {
          // Copy branches in shared/claude-rate-limit.ts: an overage rejection
          // is a spend cap, not a window. Built now, sent after the turn end
          // below so the backend has armed (or not) the auto-resume by then.
          const limitMessage = buildRateLimitMessage(rl, Date.now(), active.lastKnownModel)
          // Spend blocks only: a real window is not model-specific, so
          // recording one would warn about a model that is fine after it rolls.
          if (isOverageRejection(rl) && active.lastKnownModel) {
            const scope = classifyOverageScope(rl.overageDisabledReason)
            if (scope === 'org' || scope === 'account') {
              active.onEvent({
                type: 'spend.blocked',
                threadId,
                instanceId: active.session.instanceId ?? null,
                model: active.lastKnownModel,
                reason: rl.overageDisabledReason ?? null,
                scope,
                resetsAtMs: unixSecondsToMs(rl.resetsAt),
              })
            }
          }
          // A rejection produces no `result` message, so without an explicit
          // turn end the panel stays stuck on 'running' with no duration badge -
          // this is the "no response, nothing" symptom from the 2026-07-25
          // investigation. Mirror the `result` case: clear turn state and emit
          // turn.completed, then flag the error status.
          // An explicit overage block can clear before its resetsAt, so it arms no
          // resume. An untyped rejection keeps its reset (the limit-classification cases).
          if (active.turnStartedAt != null || active.awaitingNextTurn) active.endedByRejection = true
          // A rejection that no turn of ours was running for still blocks the
          // chat: the CLI refused the work and the queue is held, so it carries
          // the limit too. Without it the end read as a plain failure, the chat
          // showed "Error: Claude Code rate limit reached ..." and nothing armed.
          // The newest rejection's reset is the one that holds: a second one
          // with no turn between them must not publish the first one's reset.
          active.turnLimit = claudeRejectionLimit(rl.rateLimitType === 'overage' ? null : rl.resetsAt)
          const durationMs = takeTurnDuration(active)
          active.watchdog.turnEnded()
          this.holdQueuedTurns(active, 'The usage limit was reached.')
          active.currentMessageId = null
          active.currentReasoningMessageId = null
          active.partialMessageText.clear()
          active.onEvent({
            type: 'turn.completed',
            threadId,
            ...(durationMs !== undefined ? { durationMs } : {}),
            ...(active.turnLimit ? { limit: active.turnLimit } : {}),
          })
          active.onEvent({ type: 'error', threadId, message: limitMessage, usageLimit: true })
          active.onEvent({ type: 'status', threadId, status: 'error' })
          // Log the FULL rate_limit_info. The old line dropped everything except
          // rateLimitType/resetsAt, so an empty-payload rejection logged as `{}`
          // and hid whether it was overage vs a real window - see the doc above.
          log.warn(`rate_limit rejected for ${threadId}`, rl)
        }
        break
      }
    }
  }
}

// ── Helpers ────────────────────────────────────────────────────

function extractPlanMarkdown(input: unknown): string | undefined {
  if (!input || typeof input !== 'object') return undefined
  const plan = (input as { plan?: unknown }).plan
  if (typeof plan === 'string' && plan.trim().length > 0) return plan.trim()
  return undefined
}

function parseQuestions(input: unknown): import('../types').Question[] {
  if (!input || typeof input !== 'object') return []
  const raw = (input as { questions?: unknown }).questions
  if (!Array.isArray(raw)) return []
  return raw.map((q: Record<string, unknown>, idx: number) => ({
    id: typeof q.header === 'string' ? q.header : `q_${idx}`,
    header: typeof q.header === 'string' ? q.header : `Question ${idx + 1}`,
    question: typeof q.question === 'string' ? q.question : '',
    options: Array.isArray(q.options)
      ? q.options.map((opt: Record<string, unknown>) => ({
          label: typeof opt.label === 'string' ? opt.label : '',
          description: typeof opt.description === 'string' ? opt.description : undefined,
        }))
      : [],
    multiSelect: typeof q.multiSelect === 'boolean' ? q.multiSelect : false,
  }))
}

/**
 * Why Claude asked, from the ask rule it matched and the SDK's own reason. The
 * rule goes first: Android cuts the Reason line at four lines.
 */
function claudeApprovalReason(mode: RuntimeMode, options: CanUseToolOptions): string | undefined {
  const rule = options.matchedAskRule
  const parts = [
    rule &&
      `Your ask rule ${rule.ruleContent ? `${rule.toolName}(${rule.ruleContent})` : rule.toolName} from ${rule.source} matched.`,
    !rule && options.decisionReasonType === 'rule' && 'An ask rule in your settings matched.',
    options.decisionReason?.trim(),
  ].filter((part): part is string => Boolean(part))
  if (mode === 'full-access') parts.unshift('A safety check or your ask rule stopped this action.')
  return parts.length > 0 ? parts.join(' ') : undefined
}

function classifyTool(toolName: string): 'command' | 'file' | 'tool' {
  const commandTools = ['Bash', 'bash', 'shell', 'terminal']
  const fileTools = ['Edit', 'Write', 'Read', 'Glob', 'Grep']

  if (commandTools.some((t) => toolName.toLowerCase().includes(t.toLowerCase()))) {
    return 'command'
  }
  if (fileTools.some((t) => toolName.includes(t))) {
    return 'file'
  }
  return 'tool'
}

interface ClaudeUsage {
  input_tokens?: number
  output_tokens?: number
  cache_read_input_tokens?: number
  cache_creation_input_tokens?: number
}

/** `input_tokens` leaves out what came from or went to the cache, which in a long chat is nearly all of it. */
function promptTokens(usage: ClaudeUsage): number {
  return (usage.input_tokens ?? 0) + (usage.cache_read_input_tokens ?? 0) + (usage.cache_creation_input_tokens ?? 0)
}

/**
 * This turn's usage for Usage > Spend & tokens. `usage` is the main loop's
 * for this turn; the cost is the growth of the session's running total, so it
 * is unknown on the first turn of a resumed session.
 * ponytail: subagent tokens are left out (they are only in the cumulative modelUsage).
 */
function claudeTurnUsage(
  active: Pick<ActiveSession, 'costTotalUsd' | 'resumedNative' | 'lastKnownModel'>,
  totalCostUsd: number | undefined,
  usage: ClaudeUsage | undefined,
): TurnUsage {
  const costUsd = costDelta(active.costTotalUsd ?? (active.resumedNative ? null : 0), totalCostUsd)
  if (typeof totalCostUsd === 'number' && totalCostUsd > 0) active.costTotalUsd = totalCostUsd
  const tokens = usage
    ? {
        inputTokens: usage.input_tokens ?? 0,
        outputTokens: usage.output_tokens ?? 0,
        cacheReadTokens: usage.cache_read_input_tokens ?? 0,
        cacheWriteTokens: usage.cache_creation_input_tokens ?? 0,
      }
    : NO_TOKENS
  return {
    ...tokens,
    ...(costUsd !== undefined ? { costUsd } : {}),
    ...(active.lastKnownModel ? { model: active.lastKnownModel } : {}),
  }
}
