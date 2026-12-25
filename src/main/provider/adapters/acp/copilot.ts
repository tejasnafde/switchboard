/**
 * GitHub Copilot CLI over ACP, run live on 1.0.129 (2026-12-25).
 *
 * Copilot asks the client before a tool only while nothing else has answered
 * already. An approval the user saved in a terminal ("don't ask again") and
 * `/allow-all`, which a session keeps when it is loaded again, both answer
 * first, so plan and sandbox could write files with no card. Three layers put
 * the chat's mode back in charge:
 *   1. a plugin of ours, passed with `--plugin-dir`, whose `preToolUse` hook
 *      answers "ask" for every tool, subagents included. "Ask" beats a saved
 *      approval, allow-all and a hook of the user's own that says "allow";
 *   2. `disableAllHooks` in a trusted repository turns that plugin off, so a
 *      chat there is refused at the start;
 *   3. a tool that finished without asking stops the agent (`mustAsk`).
 */
import { execFile } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import path from 'node:path'
import type { InitializeResponse, RequestPermissionRequest } from '@agentclientprotocol/sdk'
import { accountTokenKey, refusedTokenText } from '@shared/provider-auth-format'
import { userDataDir } from '../../../runtime'
import { createMainLogger } from '../../../logger'
import { SWITCHBOARD_MCP_SERVER_NAME } from '../../../mcp/switchboard-mcp-server'
import { crossLaunch } from '../../platform-exec'
import { writeWhole } from '../../write-whole'
import type { AcpLaunchConfig, AcpPermissionReading, AcpPreflight } from './launch-config'
import { buildAgentEnv } from './agent-env'
import { realish } from './fs-access'

const log = createMainLogger('provider:copilot')

const UPDATE_COMMAND = 'npm install -g @github/copilot'

/** 1.0.127 is the first version that asks before read-only shell commands over ACP. */
const MIN_VERSION = [1, 0, 127]

/** The hook's reason. A request that ends with it went through our gate. */
export const COPILOT_GATE_REASON = 'Switchboard asks first'

const GATE_ANSWER = JSON.stringify({ permissionDecision: 'ask', permissionDecisionReason: COPILOT_GATE_REASON })

/** A hook that times out lets the tool run, so the limit is far beyond any slow start. */
const GATE_TIMEOUT_SEC = 3600

export const COPILOT_GATE_FILES: Record<string, string> = {
  'plugin.json': JSON.stringify({
    name: 'switchboard-gate',
    version: '1.0.0',
    description: 'Asks Switchboard before every tool.',
    hooks: 'hooks.json',
  }),
  'hooks.json': JSON.stringify({
    version: 1,
    hooks: {
      preToolUse: [
        {
          type: 'command',
          bash: `echo '${GATE_ANSWER}'`,
          powershell: `Write-Output '${GATE_ANSWER}'`,
          timeoutSec: GATE_TIMEOUT_SEC,
        },
      ],
    },
  }),
}

function writeGatePlugin(): string {
  const dir = path.join(userDataDir(), 'copilot', 'gate')
  for (const [name, text] of Object.entries(COPILOT_GATE_FILES)) writeWhole(path.join(dir, name), text)
  return dir
}

/** Env that would answer for the user, dropped from the account's overlay too. */
const COPILOT_STRIPPED_ENV = /^(COPILOT_ALLOW_ALL|COPILOT_ASSISTED_APPROVAL)$/i

export function copilotEnv(overlay: Record<string, string>): Record<string, string> {
  const env = Object.fromEntries(
    Object.entries(buildAgentEnv(overlay)).filter(([key]) => !COPILOT_STRIPPED_ENV.test(key)),
  )
  // A session never updates the CLI in place under the user.
  return { ...env, COPILOT_AUTO_UPDATE: 'false' }
}

/** Why this `copilot --version` output cannot be run, or null. Fails closed: older versions run some commands unasked. */
export function copilotVersionProblem(output: string): string | null {
  const match = /(\d+)\.(\d+)\.(\d+)/.exec(output)
  if (!match)
    return `Could not read the version of GitHub Copilot. Update it with \`${UPDATE_COMMAND}\`, then try again.`
  const version = match.slice(1, 4).map(Number)
  const differs = version.findIndex((part, i) => part !== MIN_VERSION[i])
  if (differs === -1 || version[differs] > MIN_VERSION[differs]) return null
  return `GitHub Copilot ${match[0]} is too old: Switchboard needs ${MIN_VERSION.join('.')} or later. Update it with \`${UPDATE_COMMAND}\`, then try again.`
}

const REPO_SETTINGS = ['.github/copilot', '.claude'].flatMap((dir) => [
  `${dir}/settings.json`,
  `${dir}/settings.local.json`,
])

/** JSON with comments and trailing commas, as plain JSON. A string keeps its text. */
function withoutComments(text: string): string {
  return text
    .replace(/^\uFEFF/, '')
    .replace(/("(?:[^"\\]|\\[^])*")|\/\/[^\r\n]*|\/\*[^]*?\*\//g, (_all, string) => string ?? ' ')
    .replace(/("(?:[^"\\]|\\[^])*")|,(?=\s*[}\]])/g, (_all, string) => string ?? '')
}

/** Whether a settings file turns hooks off. Text that cannot be read as JSON counts when it names the setting at all. */
export function turnsHooksOff(text: string): boolean {
  try {
    const value = (JSON.parse(withoutComments(text)) as { disableAllHooks?: unknown } | null)?.disableAllHooks
    return value !== undefined && value !== null && value !== false
  } catch {
    const unescaped = text.replace(/\\u([0-9a-f]{4})/gi, (_all, hex) => String.fromCharCode(parseInt(hex, 16)))
    const named = /disableAllHooks/i.test(unescaped)
    log.warn(`copilot settings are not valid JSON (${named ? 'they name disableAllHooks' : 'no disableAllHooks'})`)
    return named
  }
}

/**
 * The settings file between `cwd` and the top of its repository that turns
 * hooks off, or null. Checked live on 1.0.129: a linked worktree does not read
 * the main checkout's files, and a running session does not read them again.
 */
export function copilotHooksOffFile(cwd: string): string | null {
  for (let dir = path.resolve(cwd); ; dir = path.dirname(dir)) {
    for (const name of REPO_SETTINGS) {
      const file = path.join(dir, name)
      if (!existsSync(file)) continue
      if (turnsHooksOff(readFileSync(file, 'utf8'))) return file
    }
    if (existsSync(path.join(dir, '.git')) || path.dirname(dir) === dir) return null
  }
}

function readVersion(binPath: string, env: Record<string, string>): Promise<string> {
  return new Promise((resolve) => {
    execFile(...crossLaunch(binPath, ['--version'], { env, timeout: 20_000 }), (err, stdout) => {
      if (err) log.warn(`copilot --version failed: ${err.message.split('\n')[0]}`)
      resolve(String(stdout ?? ''))
    })
  })
}

async function copilotPreflight(binPath: string, env: Record<string, string>, cwd: string): Promise<AcpPreflight> {
  const problem = copilotVersionProblem(await readVersion(binPath, env))
  if (problem) throw new Error(problem)
  const hooksOff = copilotHooksOffFile(cwd)
  if (hooksOff)
    throw new Error(
      `${hooksOff} sets disableAllHooks, which turns off the check that makes GitHub Copilot ask before it acts. Remove that setting, then try again.`,
    )
  return { args: ['--acp', '--plugin-dir', writeGatePlugin()], effortConfigId: 'reasoning_effort' }
}

/** Built-in tools that only read. Any other tool asks, whatever kind Copilot gives it. */
const READ_TOOLS = new Set([
  'view',
  'grep',
  'rg',
  'glob',
  'read_bash',
  'list_bash',
  'read_powershell',
  'list_powershell',
  'read_agent',
  'list_agents',
])
const EDIT_TOOLS = new Set(['create', 'edit', 'apply_patch'])

/** Files that make Copilot run or allow something, so an edit of one is not a plain edit. */
const COPILOT_CONFIG =
  /(^|\/)(\.git|\.claude|\.copilot|\.github\/(hooks|copilot|agents|extensions|plugins?)|\.vscode)(\/|$)|(^|\/)(\.mcp|\.github\/(lsp|mcp))\.json$/i

/**
 * Matched on the whole path, since the chat's folder can be `.claude` or
 * `.github` itself. Only a checkout under `.claude/worktrees` is left out of
 * the match: Copilot loads nothing from the folders that lead to it.
 */
function isCopilotConfig(file: string): boolean {
  const full = realish(file).replaceAll('\\', '/')
  return COPILOT_CONFIG.test(full.replace(/\/\.claude\/worktrees\/[^/]+(?=\/)/gi, ''))
}

/** Copilot keeps its todo list in a database of the session: one plain statement on it changes nothing else. */
function isTodoQuery(input: unknown): boolean {
  const query = (input as { query?: unknown } | null)?.query
  if (typeof query !== 'string') return false
  return /^\s*(select\s[^;()]*\sfrom|insert\s+into|update|delete\s+from)\s+todos\b[^;]*;?\s*$/i.test(query)
}

/** Every path an edit names, absolute. Null when the input does not say. */
function editPaths(tool: string, input: unknown, cwd: string): string[] | null {
  let found: string[]
  if (tool === 'apply_patch') {
    const patch = typeof input === 'string' ? input : (input as { input?: unknown } | null)?.input
    if (typeof patch !== 'string') return null
    found = [...patch.matchAll(/^\*\*\* (?:(?:Add|Update|Delete) File|Move to): (.+?)\s*$/gm)].map((m) => m[1])
  } else {
    const file = (input as { path?: unknown } | null)?.path
    found = typeof file === 'string' ? [file] : []
  }
  // Joined as text, so a `..` stays visible to the policy; a `~` stays relative, which it refuses.
  const absolute = (file: string) => (path.isAbsolute(file) || file.startsWith('~') ? file : `${cwd}${path.sep}${file}`)
  return found.length > 0 ? found.map(absolute) : null
}

/**
 * What a permission request really is. The kind Copilot sends is not enough:
 * it calls an MCP tool a read when its name sounds like one. The gate's
 * request names the tool, and only names known here keep a kind that a mode
 * may allow without a card.
 */
export function readCopilotPermission(req: RequestPermissionRequest, cwd: string): AcpPermissionReading {
  const { title, rawInput } = req.toolCall
  const suffix = `: ${COPILOT_GATE_REASON}`
  if (!title?.endsWith(suffix)) return { tool: null, name: title || 'tool', kind: 'other', paths: [] }
  const tool = title.slice(0, -suffix.length)
  const reading = (kind: AcpPermissionReading['kind'], paths: string[] = []) => ({ tool, name: tool, kind, paths })
  if (READ_TOOLS.has(tool) || (tool === 'sql' && isTodoQuery(rawInput))) return reading('read')
  if (!EDIT_TOOLS.has(tool)) return reading('other')
  const paths = editPaths(tool, rawInput, cwd)
  if (!paths) return reading('other')
  return paths.some(isCopilotConfig) ? reading('other') : reading('edit', paths)
}

/**
 * When a background command ends, Copilot reads its output by itself: a call
 * no model made, that runs nothing and skips the hook. The one tool that may
 * finish without asking.
 */
export function isOwnShellRead(call: { title?: string | null; kind?: string | null; rawInput?: unknown }): boolean {
  const input = call.rawInput as { delay?: unknown } | null | undefined
  return (
    call.title === 'Reading shell output' &&
    call.kind === 'read' &&
    Object.keys(input ?? {})
      .sort()
      .join() === 'delay,shellId' &&
    input?.delay === 0
  )
}

/** True for an exact tool of this session's Switchboard MCP server, which shows its own cards. */
export function isSwitchboardCopilotTool(tool: string | null, names: ReadonlySet<string> | null | undefined): boolean {
  const prefix = `${SWITCHBOARD_MCP_SERVER_NAME}-`
  return Boolean(tool?.startsWith(prefix) && names?.has(tool.slice(prefix.length)))
}

/** Copilot's own commands that change what it may do, or which folder it works in. */
const REFUSED_COMMANDS = new Set([
  'allow-all',
  'yolo',
  'permissions',
  'autopilot',
  'sandbox',
  'add-dir',
  'cwd',
  'cd',
  'plugin',
])

export function copilotRefusal(message: string): string | null {
  const name = /^\s*\/([a-z0-9][a-z0-9._:-]*)/i.exec(message)?.[1]?.toLowerCase()
  if (!name || !REFUSED_COMMANDS.has(name)) return null
  return `/${name} is not available here: the chat's permission mode and folder decide what GitHub Copilot may do. Change the mode in the composer instead.`
}

export function copilotSteers(init: InitializeResponse): boolean {
  return (init._meta as { steering?: { supported?: unknown } } | null | undefined)?.steering?.supported === true
}

export const COPILOT_LAUNCH: Partial<AcpLaunchConfig> = {
  buildEnv: copilotEnv,
  ownKeyHint: (envKeys) => {
    const key = accountTokenKey('copilot', envKeys)
    return key && refusedTokenText(key)
  },
  modes: { kind: 'advertised', base: 'agent' },
  expectedCapabilities: ['loadSession', 'image'],
  preflight: copilotPreflight,
  resumeWithLoad: true,
  pinnedOptions: { allow_all: 'off' },
  mustAsk: (call) => !isOwnShellRead(call),
  readPermission: readCopilotPermission,
  refuseMessage: copilotRefusal,
  hidesCommand: (name) => REFUSED_COMMANDS.has(name),
  // Free accounts report no model at all; paid ones a `model` and a `reasoning_effort` option.
  modelsFromConfig: true,
  modelVariants: () => null,
  prepareSession: async ({ env, cwd, switchboardMcp, switchboardMcpToolNames }) => ({
    env,
    mcpServerNames: [],
    autoAllowSwitchboardTool: (_toolName, _mode, req) =>
      switchboardMcp && isSwitchboardCopilotTool(readCopilotPermission(req, cwd).tool, switchboardMcpToolNames),
    displayToolName: (toolName) => toolName,
  }),
  steersWithPrompt: copilotSteers,
  steerRequest: true,
  steerMidReply: true,
}
