/**
 * The live model catalog of a provider instance, without a chat. A running
 * session already answers `listModels`; this is for everything before one
 * exists (a new chat, a fresh instance, the phone's New Session screen), so
 * models a provider launches after our release show up everywhere.
 *
 * Each probe starts the provider's own process with the instance's
 * credentials, asks for its model list and exits. No turn is sent, so no
 * usage is spent. Results are cached per instance for an hour; a live
 * session's own list stays authoritative inside that chat.
 *
 * The cache is also kept on disk, so a launch answers at once instead of
 * starting every provider's CLI (over a second each). An entry older than the
 * hour is still answered, and a probe refreshes it behind the reply.
 */
import { isGenericAcpAgent, type GenericAcpAgent } from '@shared/acp-agents'
import { execFile } from 'child_process'
import { crossLaunch } from './platform-exec'
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'fs'
import { homedir } from 'os'
import { dirname, join } from 'path'
import { formatOpencodeModelLabel, inferModelTier, modelsForAgent, type ModelOption } from '@shared/models'
import type { AgentProvider } from '@shared/types'
import { resolveProviderInstance } from '../db/provider-instances'
import { createMainLogger } from '../logger'
import { buildClaudeCliEnv, findClaudeBin } from './adapters/claude-adapter'
import { claudeModelOptions } from './claude-models'
import { buildCodexCliEnv, findCodexPath, parseCodexModels } from './adapters/codex-adapter'
import { buildOpencodeEnv, findOpencodePath } from './adapters/opencode/env'
import { assertSupportedOpencode, OpencodeUnsupportedVersionError } from './adapters/opencode/version'
import { opencodeModelsArgs } from './adapters/opencode/cli-args'
import { opencodeCommandEnv } from './adapters/opencode/server/database'
import { genericAcpLaunchConfig } from './adapters/acp/agents'
import { probeAcpCatalog } from './adapters/acp/acp-catalog'
import { applyCredentialHome } from './credential-home'
import { applyEnvOverlay } from './env-overlay'
import { resolveInstanceEnv } from './instance-env'
import { remoteProviderConfigDir } from './remote-gate'
import { userDataDir } from '../runtime'
import { CodexProbeSession } from './usage/codex-usage'

const log = createMainLogger('provider:catalog-probe')

const TTL_MS = 60 * 60_000
const PROBE_TIMEOUT_MS = 20_000
/**
 * An ACP agent is probed by starting it and opening one session, which on a
 * first run can mean a node or uv cold start, so it gets longer than the
 * one-request probes.
 */
const ACP_PROBE_TIMEOUT_MS = 45_000
/**
 * A probe that fails or lists nothing is tried again this many times, this
 * far apart: an agent can exit on its first start while it finishes signing
 * in (Antigravity does), and a second start a few seconds later lists its
 * models.
 */
const PROBE_RETRIES = 2
let probeRetryDelayMs = 3_000

type CacheEntry = { models: ModelOption[]; at: number }
let cache: Map<string, CacheEntry> | null = null
const inFlight = new Map<string, Promise<ModelOption[]>>()
// Bumped by invalidateCatalog, so a probe started before it stores nothing.
let generation = 0

function cacheFile(): string {
  return join(userDataDir(), 'data', 'model-catalog.json')
}

function loadedCache(): Map<string, CacheEntry> {
  if (cache) return cache
  cache = new Map()
  try {
    const stored = JSON.parse(readFileSync(cacheFile(), 'utf8')) as Record<string, CacheEntry>
    for (const [key, entry] of Object.entries(stored)) {
      const valid =
        Array.isArray(entry?.models) &&
        entry.models.every((m) => typeof m?.id === 'string' && typeof m.label === 'string') &&
        typeof entry.at === 'number' &&
        entry.at <= Date.now()
      if (valid) cache.set(key, entry)
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') log.warn('catalog cache unreadable, starting empty', err)
  }
  return cache
}

function saveCache(): void {
  const file = cacheFile()
  try {
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(`${file}.tmp`, JSON.stringify(Object.fromEntries(loadedCache())))
    renameSync(`${file}.tmp`, file)
  } catch (err) {
    log.warn('catalog cache not saved', err)
  }
}

function storeProbe(key: string, models: ModelOption[]): void {
  loadedCache().set(key, { models, at: Date.now() })
  saveCache()
}

/**
 * A probe that failed or listed nothing never replaces the last list it did
 * report: that list is kept, marked stale, so the next ask probes again.
 * Answers the kept list, or [] when there is none.
 */
function keepLastGood(key: string): ModelOption[] {
  const entries = loadedCache()
  const kept = entries.get(key)
  if (!kept) return []
  const staleAt = Date.now() - TTL_MS
  if (kept.at > staleAt) {
    entries.set(key, { models: kept.models, at: staleAt })
    saveCache()
  }
  return kept.models
}

/** Test-only: no wait between probe attempts. */
export function _setProbeRetryDelayForTests(ms: number): void {
  probeRetryDelayMs = ms
}

function withTimeout<T>(promise: Promise<T>, what: string): Promise<T> {
  return Promise.race([
    promise,
    new Promise<T>((_, reject) => setTimeout(() => reject(new Error(`${what} timed out`)), PROBE_TIMEOUT_MS)),
  ])
}

async function probeClaude(env: Record<string, string>): Promise<ModelOption[]> {
  const sdk = await import('@anthropic-ai/claude-agent-sdk')
  const claudeBin = findClaudeBin()
  // A prompt that never yields: the CLI starts and answers control requests,
  // but no user turn is ever sent.
  const prompt = (async function* () {
    await new Promise<never>(() => {})
  })()
  const query = sdk.query({
    prompt,
    options: { cwd: homedir(), env, ...(claudeBin ? { pathToClaudeCodeExecutable: claudeBin } : {}) },
  })
  try {
    const models = await withTimeout(query.supportedModels(), 'claude supportedModels')
    return claudeModelOptions(models)
  } finally {
    query.close()
  }
}

async function probeCodex(env: Record<string, string>): Promise<ModelOption[]> {
  const bin = findCodexPath()
  if (!bin) throw new Error('codex binary not found')
  const probe = new CodexProbeSession(bin, env)
  try {
    await probe.send(
      'initialize',
      { clientInfo: { name: 'switchboard', title: 'Switchboard', version: '0.1.0' } },
      PROBE_TIMEOUT_MS,
    )
    probe.notify('initialized')
    return parseCodexModels(await probe.send('model/list', { limit: 100, includeHidden: false }, PROBE_TIMEOUT_MS))
  } finally {
    probe.dispose()
  }
}

async function probeOpencode(instanceEnv: Record<string, string>): Promise<ModelOption[]> {
  const bin = findOpencodePath()
  if (!bin) throw new Error('opencode binary not found')
  const overlay: Record<string, string> = {}
  applyEnvOverlay(overlay, instanceEnv)
  const baseEnv = buildOpencodeEnv(overlay)
  const generation = await assertSupportedOpencode(bin, baseEnv)
  const env = await opencodeCommandEnv(bin, baseEnv, generation)
  return new Promise((resolve, reject) => {
    execFile(
      ...crossLaunch(bin, opencodeModelsArgs(generation), { env, timeout: PROBE_TIMEOUT_MS, maxBuffer: 1024 * 1024 }),
      (err, stdout) => {
        if (err) return reject(err)
        const ids = stdout
          .split('\n')
          .map((line) => line.trim())
          .filter((line) => /^[\w.-]+\/\S+$/.test(line))
        resolve(ids.map((id) => ({ id, label: formatOpencodeModelLabel(id), tier: inferModelTier(id) })))
      },
    )
  })
}

/**
 * A generic ACP agent names its models only in a `session/new` reply, so the
 * probe opens one session with the account's own launch config and
 * credentials and reads the catalog out of it.
 */
async function probeGenericAcp(agentType: GenericAcpAgent, target: ProbeTarget): Promise<ModelOption[]> {
  const overlay: Record<string, string> = {}
  applyEnvOverlay(overlay, target.instanceEnv)
  return probeAcpCatalog(genericAcpLaunchConfig(agentType), {
    instanceId: target.instanceId,
    overlay,
    timeoutMs: ACP_PROBE_TIMEOUT_MS,
  })
}

interface ProbeTarget {
  key: string
  env: Record<string, string>
  instanceEnv: Record<string, string>
  /** The account the probe runs as, null when the agent has no row here. */
  instanceId: string | null
}

/**
 * Which credentials to probe with. A remote backend has no desktop profile
 * rows, so the desktop forwards the profile's config-dir basename, exactly as
 * startSession does, and the probe uses that dir's credential home.
 */
function probeTarget(
  agentType: AgentProvider,
  instanceId: string | null | undefined,
  remoteConfigDir?: string,
): ProbeTarget {
  if (remoteConfigDir && (agentType === 'claude-code' || agentType === 'codex')) {
    const dir = remoteProviderConfigDir(agentType, remoteConfigDir)
    const env = agentType === 'claude-code' ? buildClaudeCliEnv() : buildCodexCliEnv()
    applyCredentialHome(env, agentType, dir)
    return { key: `${agentType}:dir:${dir}`, env, instanceEnv: {}, instanceId: null }
  }
  let instance: ReturnType<typeof resolveProviderInstance> = null
  try {
    instance = resolveProviderInstance(agentType, instanceId ?? null)
  } catch (err) {
    // Another agent's account: the caller paired the wrong two. Probing the
    // default here would show that account's models under this one.
    if ((err as { code?: unknown }).code === 'WRONG_INSTANCE_KIND') throw err
    log.warn(`catalog probe: instance ${instanceId} unknown here, probing the default`, err)
    instance = resolveProviderInstance(agentType, null)
  }
  const env = instance
    ? resolveInstanceEnv(instance)
    : agentType === 'codex'
      ? buildCodexCliEnv()
      : agentType === 'claude-code'
        ? buildClaudeCliEnv()
        : { ...(process.env as Record<string, string>) }
  return {
    key: `${agentType}:${instance?.id ?? 'default'}`,
    env,
    instanceEnv: instance?.env ?? {},
    instanceId: instance?.id ?? null,
  }
}

/**
 * The account a chat's catalog ask runs as: the chat's stored one while the
 * chat is on this agent, else the client's. A client can pair a new agent
 * with the old agent's account for a moment during a switch; the probe then
 * refuses that pair instead of trusting it.
 */
export function catalogInstanceId(
  agentType: string,
  requested: string | null | undefined,
  thread: { agentType: string | null; instanceId: string | null } | null,
): string | null | undefined {
  return thread?.instanceId && thread.agentType === agentType ? thread.instanceId : requested
}

/**
 * A cached catalog if one is fresh; never spawns. Seeds a session's first
 * turn. `stale` takes an older entry too, for a reader that only labels what
 * is already picked and would otherwise fall back to the shipped list.
 */
export function peekCatalog(
  agentType: AgentProvider,
  instanceId?: string | null,
  remoteConfigDir?: string,
  opts?: { stale?: boolean },
): ModelOption[] | undefined {
  try {
    const hit = loadedCache().get(probeTarget(agentType, instanceId, remoteConfigDir).key)
    if (!hit) return undefined
    return opts?.stale || Date.now() - hit.at < TTL_MS ? hit.models : undefined
  } catch (err) {
    log.warn('catalog peek failed', err)
    return undefined
  }
}

/**
 * Live catalog for an instance, or [] when it cannot be probed (no binary,
 * signed out). A stale cached catalog is answered at once while a probe
 * refreshes it. `force` is the picker's Refresh: it ignores the cached
 * answer and waits for the agent itself, so a model added minutes ago shows
 * up without waiting out the hour.
 */
export function probeCatalog(
  agentType: AgentProvider,
  instanceId?: string | null,
  remoteConfigDir?: string,
  opts?: { force?: boolean },
): Promise<ModelOption[]> {
  let target: ProbeTarget
  try {
    target = probeTarget(agentType, instanceId, remoteConfigDir)
  } catch (err) {
    log.warn(`catalog probe refused for ${agentType}`, err)
    return Promise.resolve([])
  }
  const key = target.key
  // A probe already running IS a live read, so a forced refresh joins it
  // rather than starting the agent a second time.
  const hit = opts?.force ? undefined : loadedCache().get(key)
  if (hit && Date.now() - hit.at < TTL_MS) return Promise.resolve(hit.models)
  const running = inFlight.get(key)
  if (running) return hit ? Promise.resolve(hit.models) : running

  const started = generation
  const probeOnce = (): Promise<ModelOption[]> =>
    agentType === 'claude-code'
      ? probeClaude(target.env)
      : agentType === 'codex'
        ? probeCodex(target.env)
        : isGenericAcpAgent(agentType)
          ? probeGenericAcp(agentType, target)
          : probeOpencode(target.instanceEnv)
  const task = (async () => {
    try {
      for (let attempt = 0; ; attempt++) {
        let models: ModelOption[] = []
        let permanent = false
        try {
          models = await probeOnce()
        } catch (err) {
          // A refused OpenCode version answers the same way every time.
          permanent = err instanceof OpencodeUnsupportedVersionError
          log.warn(`catalog probe failed for ${key}: ${err instanceof Error ? err.message : String(err)}`)
        }
        if (started !== generation) return models
        if (models.length > 0) {
          storeProbe(key, models)
          return models
        }
        if (permanent || attempt >= PROBE_RETRIES) break
        log.info(`catalog probe for ${key} listed no models, retrying`, { attempt: attempt + 1 })
        await new Promise((resolve) => setTimeout(resolve, probeRetryDelayMs))
        if (started !== generation) return []
      }
      // Neither a failure nor an empty list proves the account lost its
      // models (the agent was signing in, busy, offline), so the last list
      // stays. One bad moment used to drop the picker to the shipped list
      // for an hour.
      return keepLastGood(key)
    } finally {
      if (started === generation) inFlight.delete(key)
    }
  })()
  inFlight.set(key, task)
  return hit ? Promise.resolve(hit.models) : task
}

/**
 * The models to offer where nothing may block and there is no chat (the
 * bridge's agent list, a hub machine description): the last catalog this
 * machine read, however old, else the shipped fallback.
 *
 * It never starts an agent. These callers answer a tool call, and a cold
 * cache would make them wait on several CLIs booting. Every picker that
 * opens (`LIST_CATALOG`) fills the same cache, so the answer here follows
 * the live list by one read.
 *
 * A caller that refuses a model against this list follows the agent by one
 * read, never more: the first picker or phone that asks makes it live.
 */
export function knownModels(
  agentType: AgentProvider,
  instanceId?: string | null,
  remoteConfigDir?: string,
): ModelOption[] {
  let cached: CacheEntry | undefined
  try {
    cached = loadedCache().get(probeTarget(agentType, instanceId, remoteConfigDir).key)
  } catch (err) {
    log.warn('catalog lookup failed, answering the shipped list', err)
    return modelsForAgent(agentType)
  }
  return cached && cached.models.length > 0 ? cached.models : modelsForAgent(agentType)
}

/** Forget every cached catalog, e.g. after an instance's credentials change. */
export function invalidateCatalog(): void {
  generation++
  cache = new Map()
  lastWarm.clear()
  inFlight.clear()
  try {
    rmSync(cacheFile(), { force: true })
  } catch (err) {
    log.warn('catalog cache not removed', err)
  }
}

/** A background probe that left no catalog (signed out, no binary) is not started again for this long. */
const WARM_RETRY_MS = 10 * 60_000
const lastWarm = new Map<string, number>()

/**
 * `knownModels` for one account, for the same non-blocking callers. An
 * account with no cached catalog at all (never probed here) answers the
 * shipped list now and starts one probe behind the answer, so the next read
 * has the account's own list. It never waits on that probe, and starts it at
 * most once per `WARM_RETRY_MS` for an account whose probe answers nothing.
 */
export function accountModels(agentType: AgentProvider, instanceId: string | null): ModelOption[] {
  const models = knownModels(agentType, instanceId)
  const key = `${agentType}:${instanceId ?? ''}`
  const now = Date.now()
  if (
    shouldWarmCatalog() &&
    now - (lastWarm.get(key) ?? -Infinity) >= WARM_RETRY_MS &&
    peekCatalog(agentType, instanceId, undefined, { stale: true }) === undefined
  ) {
    lastWarm.set(key, now)
    // probeCatalog never rejects: a failed probe logs and answers [].
    void probeCatalog(agentType, instanceId)
  }
  return models
}

/** The same limit `provider:list-catalog` keeps: no probe for the demo adapter. */
function shouldWarmCatalog(): boolean {
  return process.env.SB_DEMO_ADAPTER !== '1'
}

/** Model ids merged in order: the first list's order, then each id a later list adds. */
export function unionModels<T extends { id: string }>(lists: ReadonlyArray<readonly T[]>): T[] {
  const seen = new Set<string>()
  const out: T[] = []
  for (const list of lists)
    for (const m of list) {
      if (seen.has(m.id)) continue
      seen.add(m.id)
      out.push(m)
    }
  return out
}

/** The agent's default account (`<agent>-default`) first, then the rest in their order. */
export function defaultAccountFirst<T extends { account_id: string }>(
  agent: AgentProvider,
  accounts: readonly T[],
): T[] {
  const id = `${agent}-default`
  return [...accounts.filter((a) => a.account_id === id), ...accounts.filter((a) => a.account_id !== id)]
}
