/**
 * The model catalog of an ACP agent BEFORE any chat exists.
 *
 * ACP has no "list models" request: an agent reports its catalog on
 * `session/new`, either as the unstable `models` field or as a config option
 * of category `model`. So the probe does the cheapest thing that answers -
 * `initialize`, one `session/new` in the user's home folder, read the
 * catalog, kill the child. No prompt is ever sent, so no usage is spent and
 * the agent writes no turn anywhere.
 *
 * `acpCatalogModels` is the pure half (a recorded `session/new` reply in,
 * picker rows out); `probeAcpCatalog` is the half that starts the agent.
 */
import type { NewSessionResponse, SessionConfigOption } from '@agentclientprotocol/sdk'
import type { ChildProcessWithoutNullStreams } from 'child_process'
import spawn from 'cross-spawn'
import { homedir } from 'os'
import { parseEffortLevels } from '@shared/effort'
import { inferModelTier, type ModelOption, type ReasoningEffort } from '@shared/models'
import { withTimeout } from '@shared/promise-timeout'
import { createMainLogger } from '../../../logger'
import { markAgentSpawnEnv } from '../../agent-spawn-env'
import { AcpConnection, type AcpClientHandlers } from './connection'
import { acpInitializeRequest, type AcpLaunchConfig } from './launch-config'
import {
  CONFIG_EFFORT_DEFAULT,
  effortFromConfigOptions,
  legacyModelCatalog,
  modelsFromConfigOptions,
} from './session-config'

const log = createMainLogger('provider:acp-catalog')

/** How long a probe's child has to leave on SIGTERM before it is killed. */
const SIGKILL_AFTER_MS = 2000

/** The parts of a `session/new` reply a catalog is read from. */
export type AcpCatalogSource = Pick<NewSessionResponse, 'configOptions'> & { models?: unknown }

/**
 * Picker rows for what an agent reported on `session/new`. The agent's own
 * order is kept: it lists its newest model first, and nothing here knows
 * better. An agent that reports no catalog answers an empty list, which
 * leaves the caller on its shipped fallback.
 */
export function acpCatalogModels(
  response: AcpCatalogSource | null | undefined,
  config: AcpLaunchConfig,
): ModelOption[] {
  // An agent that sends `models` with nothing in it has still not named a
  // model, so the config option is read in that case too.
  const named = config.modelsFromConfig ? null : legacyModelCatalog(response)
  const listed = named?.length ? named : (modelsFromConfigOptions(response?.configOptions)?.models ?? [])
  const seen = new Set<string>()
  return listed.flatMap((model) => {
    if (seen.has(model.modelId)) return []
    seen.add(model.modelId)
    return [{ id: model.modelId, label: config.modelLabel(model), tier: inferModelTier(model.modelId) }]
  })
}

/** The levels of the effort option in `options`; none when the model has no such option. */
export function acpEffortLevels(
  options: readonly SessionConfigOption[] | null | undefined,
  effortConfigId: string,
): ReasoningEffort[] {
  const effort = effortFromConfigOptions(options, effortConfigId)
  return effort ? parseEffortLevels(effort.values.filter((v) => v !== CONFIG_EFFORT_DEFAULT)) : []
}

/**
 * Each model with the levels the agent reports once it is selected
 * (`select(id)` answers the config options after the switch). The default
 * model is not the only one with levels, and another model's can differ, so
 * every model is selected in turn. A model the agent refuses keeps no levels.
 */
export async function withEffortLevels(
  models: ModelOption[],
  effortConfigId: string,
  select: (modelId: string) => Promise<readonly SessionConfigOption[] | null | undefined>,
): Promise<ModelOption[]> {
  const rows: ModelOption[] = []
  for (const model of models) {
    try {
      rows.push({ ...model, effortLevels: acpEffortLevels(await select(model.id), effortConfigId) })
    } catch (err) {
      log.debug(`effort levels of ${model.id} not read`, err)
      rows.push(model)
    }
  }
  return rows
}

/**
 * End the probe's child. The probe runs unattended, so an agent that ignores
 * SIGTERM is killed rather than left behind; the timer does not hold the
 * process open and is dropped as soon as the child is gone.
 */
function stopChild(child: ChildProcessWithoutNullStreams, provider: string): void {
  try {
    child.kill('SIGTERM')
  } catch (err) {
    log.debug(`SIGTERM on the ${provider} probe child failed`, err)
    return
  }
  const kill = setTimeout(() => {
    try {
      child.kill('SIGKILL')
    } catch (err) {
      log.debug(`SIGKILL on the ${provider} probe child failed`, err)
    }
  }, SIGKILL_AFTER_MS)
  kill.unref()
  child.once('close', () => clearTimeout(kill))
}

/** A client that answers nothing: the probe never prompts, so nothing calls back. */
function silentClient(label: string): AcpClientHandlers {
  const refuse = (what: string) => () => Promise.reject(new Error(`${label} asked to ${what} during a model probe`))
  return {
    sessionUpdate: () => Promise.resolve(),
    requestPermission: () => Promise.resolve({ outcome: { outcome: 'cancelled' as const } }),
    readTextFile: refuse('read a file'),
    writeTextFile: refuse('write a file'),
  }
}

export interface AcpProbeOpts {
  /** The account whose launch config and credentials to probe with. */
  instanceId?: string | null
  /** Provider-instance env overlay (empty values already dropped). */
  overlay: Record<string, string>
  timeoutMs: number
}

/**
 * Start the agent, ask it for one session, and return its catalog. Throws
 * when the binary is missing or the handshake fails, so the caller can fall
 * back to the shipped list.
 */
export async function probeAcpCatalog(config: AcpLaunchConfig, opts: AcpProbeOpts): Promise<ModelOption[]> {
  const binPath = config.findBinary(opts.instanceId)
  if (!binPath) throw new Error(config.notFoundMessage)
  const cwd = config.spawnCwd?.(opts.instanceId) ?? homedir()
  const env = config.buildEnv(opts.overlay)
  const preflight = await config.preflight?.(binPath, env, cwd)

  const child = spawn(binPath, preflight?.args ?? config.args(cwd, opts.instanceId), {
    cwd,
    stdio: ['pipe', 'pipe', 'pipe'],
    env: markAgentSpawnEnv(env),
  }) as ChildProcessWithoutNullStreams
  // Read and drop: an unread stderr pipe fills and stalls the child.
  child.stderr.resume()
  // A child that cannot start, or that exits during the handshake, ends the
  // probe now instead of holding the caller until the timeout.
  const died = new Promise<never>((_, reject) => {
    child.on('error', (err) => reject(new Error(`${config.label} could not start: ${err.message}`)))
    child.on('close', (code) => reject(new Error(`${config.label} exited (code ${code}) before listing its models`)))
  })
  // Nothing awaits it once the handshake wins, and the exit after that is the
  // probe's own kill, so this only keeps the rejection from going unhandled.
  died.catch((err: unknown) => log.debug(`${config.provider} probe child ended`, err))
  try {
    const connection = new AcpConnection(silentClient(config.label), child.stdin, child.stdout)
    const created = await withTimeout(
      Promise.race([
        (async () => {
          // The probe answers no file request (it never prompts), so it does
          // not claim it can: an agent told otherwise could wait on one.
          await connection.initialize(acpInitializeRequest(config, false))
          return connection.newSession({ cwd, mcpServers: [] })
        })(),
        died,
      ]),
      opts.timeoutMs,
      `${config.label} model probe`,
    )
    let models = acpCatalogModels(created, config)
    const modelConfigId = modelsFromConfigOptions(created.configOptions)?.configId
    const effortConfigId = preflight?.effortConfigId
    // Only an agent whose effort is its own config option (Antigravity) is walked.
    if (config.modelsFromConfig && modelConfigId && effortConfigId) {
      models = await withTimeout(
        Promise.race([
          withEffortLevels(models, effortConfigId, async (value) => {
            const res = await connection.setSessionConfigOption({
              sessionId: created.sessionId,
              configId: modelConfigId,
              value,
            })
            return res?.configOptions
          }),
          died,
        ]),
        opts.timeoutMs,
        `${config.label} effort probe`,
      )
    }
    log.info(`${config.provider} catalog probe: ${models.length} models`)
    return models
  } finally {
    stopChild(child, config.provider)
  }
}
