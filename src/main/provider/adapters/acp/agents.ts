/**
 * Launch configs for the agents the generic ACP adapter drives besides
 * OpenCode. Launch commands checked against each agent's docs on
 * 2026-10-08 (none of these CLIs was installed on the machine that wrote
 * this, so none was run):
 *   - Gemini CLI: `gemini --acp` (docs/cli/acp-mode.md; `--experimental-acp`
 *     is the deprecated older spelling)
 *   - Mistral Vibe: `vibe-acp`, a separate binary of the mistral-vibe package
 *     (docs/acp-setup.md)
 *   - Cline: `cline --acp` (docs.cline.bot/usage/acp)
 *   - GitHub Copilot CLI: `copilot --acp`, stdio by default
 *     (docs.github.com, Copilot CLI ACP server reference; run here on 1.0.129,
 *     2026-12-25, see `copilot.ts`)
 *   - Antigravity: `agy acp` (run here on agy 1.5.19, 2026-12-04)
 *
 * Other generic agents are not known to name Switchboard's MCP tools in a way
 * the adapter could match safely, so their permission requests go through the
 * ordinary policy (a card in sandbox mode). Antigravity matches only its
 * structured server+tool fields against the Switchboard MCP tools registered
 * on this session. Modes come from what `session/new` advertises; models from
 * `models` or a model config option.
 */
import { execFile } from 'child_process'
import { RequestError, type InitializeResponse } from '@agentclientprotocol/sdk'
import type { GenericAcpAgent } from '@shared/acp-agents'
import { ACP_COMMAND_AGENT, GENERIC_ACP_AGENT_INSTALL, GENERIC_ACP_AGENT_LABELS } from '@shared/acp-agents'
import { acpCommandConfig, type AcpCommandConfig } from '@shared/acp-command'
import {
  antigravityErrorLimit,
  antigravityResetAtFromUsage,
  AGY_MIN_RESET_MS,
  type TurnLimit,
} from '@shared/limit-resume'
import { isSwitchboardAntigravityPermissionRequest } from '../../../mcp/agent-registration'
import { expandTilde, getProviderInstanceFull } from '../../../db/provider-instances'
import { fetchAntigravityUsage } from '../../usage/antigravity-usage'
import type { AcpLaunchConfig } from './launch-config'
import { COPILOT_LAUNCH } from './copilot'
import { buildAgentEnv, findAgentBinary, resolveAgentCommand } from './agent-env'
import { crossLaunch } from '../../platform-exec'
import { createMainLogger } from '../../../logger'

const log = createMainLogger('provider:acp-agents')

interface GenericAgentSpec {
  binary: string
  args: string[]
  signInHint: string
  /** What this agent needs on top of plain ACP. */
  launch?: Partial<AcpLaunchConfig>
}

/**
 * Inherited keys that would pick Antigravity's credential source over the
 * user's own Google sign-in, and a BROWSER that would open a sign-in page
 * from a background process. An account overlay can still set them.
 */
const ANTIGRAVITY_STRIPPED_ENV =
  /^(GEMINI_API_KEY|GOOGLE_.*|GCLOUD_PROJECT|CLOUDSDK_CORE_PROJECT|BROWSER|ELECTRON_RUN_AS_NODE)$/i

export function antigravityEnv(overlay: Record<string, string>): Record<string, string> {
  const env = Object.fromEntries(
    Object.entries(buildAgentEnv({})).filter(([key]) => !ANTIGRAVITY_STRIPPED_ENV.test(key)),
  )
  // A session never updates the CLI in place under the user.
  return { ...env, AGY_CLI_DISABLE_AUTO_UPDATE: 'true', ...overlay }
}

const AGY_UPDATE_COMMAND = 'brew upgrade --cask antigravity-cli'

/** Why this `agy --version` output is too old to run, or null. Output it cannot read is let through. */
export function agyVersionProblem(output: string): string | null {
  const match = /(\d+)\.(\d+)(?:\.\d+)?/.exec(output)
  if (!match) return null
  const [major, minor] = [Number(match[1]), Number(match[2])]
  if (major > 1 || (major === 1 && minor >= 5)) return null
  return `Antigravity ${match[0]} is too old: Switchboard needs agy 1.5 or later. Update it with \`${AGY_UPDATE_COMMAND}\`, then try again.`
}

/** Binaries that passed the check; one that failed is checked again, so an update counts at once. */
const agyVersionPassed = new Set<string>()

async function assertSupportedAgy(binPath: string, env: Record<string, string>): Promise<void> {
  if (agyVersionPassed.has(binPath)) return
  const output = await new Promise<string>((resolve) => {
    execFile(...crossLaunch(binPath, ['--version'], { env, timeout: 10_000 }), (err, stdout) => {
      if (err) log.warn(`agy --version failed: ${err.message.split('\n')[0]}`)
      resolve(String(stdout ?? ''))
    })
  })
  const problem = agyVersionProblem(output)
  if (problem) throw new Error(problem)
  agyVersionPassed.add(binPath)
}

/**
 * `agy acp` 1.5.0+ steers a running turn with another `session/prompt`: it
 * ends the running prompt with `end_turn` and carries on under the new one,
 * leaving running tools and subagents intact. Older builds queue instead.
 */
export function antigravitySteersWithPrompt(init: InitializeResponse): boolean {
  const version = init.agentInfo?.version?.trim() ?? ''
  const match = /^(?:v|agy_acp_server_)?(\d+)\.(\d+)(?:\.(\d+))?/.exec(version)
  if (!match) return false
  const major = Number(match[1])
  const minor = Number(match[2])
  return major > 1 || (major === 1 && minor >= 5)
}

function errorTextForLimit(error: unknown, message: string): string {
  if (error instanceof RequestError && error.data !== undefined) {
    try {
      const extra = typeof error.data === 'string' ? error.data : JSON.stringify(error.data)
      return `${message}\n${extra}`
    } catch (err) {
      log.warn(`could not stringify ACP error data: ${err instanceof Error ? err.message : String(err)}`)
      return message
    }
  }
  return message
}

async function classifyAntigravityPromptError(input: {
  error: unknown
  message: string
  instanceId?: string
  model?: string
  binPath: string
  env: Record<string, string>
}): Promise<TurnLimit | null> {
  const now = Date.now()
  const classified = antigravityErrorLimit(errorTextForLimit(input.error, input.message), now)
  if (!classified || classified.limitClass !== 'usage_limit') return classified
  let resetAt = classified.resetAt
  try {
    const usage = await fetchAntigravityUsage(input.instanceId ?? 'antigravity-default', input.binPath, input.env, {
      force: true,
    })
    const fromUsage = antigravityResetAtFromUsage(usage, input.model, Date.now())
    if (fromUsage !== null) resetAt = fromUsage
  } catch (err) {
    log.warn(`could not read agy usage for limit reset time: ${err instanceof Error ? err.message : String(err)}`)
  }
  if (resetAt !== null && resetAt - Date.now() < AGY_MIN_RESET_MS) return null
  return { limitClass: 'usage_limit', resetAt }
}

const SPECS: Record<Exclude<GenericAcpAgent, typeof ACP_COMMAND_AGENT>, GenericAgentSpec> = {
  gemini: {
    binary: 'gemini',
    args: ['--acp'],
    signInHint: 'Run `gemini` in a terminal once and sign in, or set GEMINI_API_KEY on this profile, then try again.',
  },
  antigravity: {
    binary: 'agy',
    // No --gemini-dir: the default account is the user's own ~/.gemini.
    args: ['acp'],
    signInHint: 'Run `agy` in a terminal and sign in, then try again.',
    launch: {
      buildEnv: antigravityEnv,
      // agy edits with its own diffs while the client cannot write files.
      clientFs: { readTextFile: true, writeTextFile: false },
      // A key set on the account picks the key. The Google sign-in needs no
      // `authenticate`: with one stored, `session/new` works; with none,
      // `session/new` answers "authentication required" at once, while
      // `authenticate` waits on an interactive sign-in (agy 1.5.19).
      authMethodId: (env) => (env.GEMINI_API_KEY ? 'gemini-api-key' : undefined),
      // Its legacy `models` ids carry the thinking level; the config options
      // hold the model and the level apart.
      modelsFromConfig: true,
      // The level is the `thought_level` config option, shown as model variants.
      modelVariants: () => null,
      preflight: async (binPath, env) => {
        await assertSupportedAgy(binPath, env)
        return { effortConfigId: 'thought_level' }
      },
      prepareSession: async ({ env, switchboardMcp, switchboardMcpToolNames }) => ({
        env,
        mcpServerNames: [],
        autoAllowSwitchboardTool: (_toolName, _mode, req) =>
          switchboardMcp && isSwitchboardAntigravityPermissionRequest(req, switchboardMcpToolNames),
        displayToolName: (toolName) => toolName,
      }),
      steersWithPrompt: antigravitySteersWithPrompt,
      classifyPromptError: classifyAntigravityPromptError,
    },
  },
  vibe: {
    binary: 'vibe-acp',
    args: [],
    signInHint: 'Set MISTRAL_API_KEY on this profile, or run `vibe` in a terminal once, then try again.',
  },
  cline: {
    binary: 'cline',
    args: ['--acp'],
    signInHint: 'Run `cline auth` in a terminal, then try again.',
  },
  copilot: {
    binary: 'copilot',
    args: ['--acp'],
    signInHint: 'Run `copilot login` in a terminal, then try again.',
    launch: COPILOT_LAUNCH,
  },
}

export function genericAcpLaunchConfig(agent: GenericAcpAgent): AcpLaunchConfig {
  if (agent === ACP_COMMAND_AGENT) return ACP_COMMAND_LAUNCH
  const spec = SPECS[agent]
  const label = GENERIC_ACP_AGENT_LABELS[agent].label
  return {
    provider: agent,
    label,
    notFoundMessage: `${label} not found (looked for \`${spec.binary}\`). Install: ${GENERIC_ACP_AGENT_INSTALL[agent]}`,
    signInHint: spec.signInHint,
    modes: { kind: 'advertised' },
    expectedCapabilities: [],
    findBinary: () => findAgentBinary(spec.binary),
    args: () => [...spec.args],
    buildEnv: buildAgentEnv,
    modelLabel: (model) => model.name || model.modelId,
    ...spec.launch,
  }
}

function accountCommand(instanceId: string | null | undefined): AcpCommandConfig | null {
  if (!instanceId) return null
  return acpCommandConfig(getProviderInstanceFull(instanceId, { withEnv: false })?.configJson)
}

/**
 * A local command: whatever program the account's launch config names,
 * started with its own arguments. Nothing about it is known in advance, so
 * it gets the plain ACP behaviour of the other generic agents. Without an
 * account it is never "installed".
 */
const ACP_COMMAND_LAUNCH: AcpLaunchConfig = {
  provider: ACP_COMMAND_AGENT,
  label: GENERIC_ACP_AGENT_LABELS[ACP_COMMAND_AGENT].label,
  notFoundMessage:
    'The command of this account was not found. Check it in Settings > Accounts, or add the agent again with the right path.',
  signInHint: 'Add the keys the agent needs to this account in Settings > Accounts, then try again.',
  modes: { kind: 'advertised' },
  expectedCapabilities: [],
  findBinary: (instanceId) => {
    const launch = accountCommand(instanceId)
    return launch ? resolveAgentCommand(launch.command) : null
  },
  args: (_cwd, instanceId) => [...(accountCommand(instanceId)?.args ?? [])],
  spawnCwd: (instanceId) => expandTilde(accountCommand(instanceId)?.cwd ?? null),
  buildEnv: buildAgentEnv,
  modelLabel: (model) => model.name || model.modelId,
}
