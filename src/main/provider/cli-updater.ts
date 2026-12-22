/**
 * Opt-in daily update of the agent CLIs the user installed (Settings >
 * Accounts). Off unless `cliAutoUpdate.<agent>` is `'true'`. Runs an agent's
 * update only while no session of that agent is live, at most once a day, and
 * stores the outcome for Settings. While it runs the agent is marked updating
 * (`cli-update-gate.ts`), so a session that starts meanwhile waits for it, and
 * the live-session check is made again right before the command. Every command
 * is an argument array run with execFile, never a shell string.
 */
import { execFile } from 'node:child_process'
import { realpathSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, posix } from 'node:path'
import {
  AUTO_UPDATE_AGENTS,
  cliAutoUpdateKey,
  cliAutoUpdateLastKey,
  parseCliUpdateResult,
  type AutoUpdateAgent,
  type CliUpdateResult,
} from '@shared/cli-auto-update'
import { providerKindFor } from '@shared/types'
import type { ProviderKind } from '@shared/provider-events'
import { compareVersions, cliVersion } from './cli-resolve'
import { beginCliUpdate, CLI_UPDATE_RUN_TIMEOUT_MS } from './cli-update-gate'
import { withManagedPath } from './managed-bin'
import { crossLaunch, lookupOnPath } from './platform-exec'
import { getSetting, setSetting } from '../db/database'
import { agentCliInfo } from '../ipc/provider-instances'
import { createMainLogger } from '../logger'

const log = createMainLogger('provider:cli-updater')

const DAY_MS = 24 * 60 * 60 * 1000
const TICK_MS = 60 * 60 * 1000

export type InstallMethod = 'brew' | 'npm' | 'local' | 'other'

/** How a CLI was installed, read from the real path of its binary. */
export function installMethod(realPath: string, home = homedir()): InstallMethod {
  if (/[\\/](Cellar|Caskroom)[\\/]/.test(realPath)) return 'brew'
  if (/[\\/]node_modules[\\/]/.test(realPath)) return 'npm'
  const slashed = (p: string) => p.replace(/\\/g, '/')
  const real = slashed(realPath)
  if (['.local', '.opencode', '.claude'].some((d) => real.startsWith(slashed(join(home, d)) + '/'))) return 'local'
  return 'other'
}

export interface UpdateCommand {
  file: string
  args: string[]
}

/** `brew` of the prefix the binary sits in: `<prefix>/Cellar/...` → `<prefix>/bin/brew` (Homebrew paths are always POSIX). */
export function brewFor(realPath: string): string {
  return posix.join(realPath.replace(/[\\/](Cellar|Caskroom)[\\/].*$/, ''), 'bin', 'brew')
}

export interface PlatformLookup {
  platform?: NodeJS.Platform
  lookup?: (name: string) => string | null
}

/**
 * `npm` of the prefix the package sits in: `<prefix>/lib/node_modules/...` →
 * `<prefix>/bin/npm`. A Windows global prefix has no `lib` or `bin` and npm
 * lives with node, so there it is `npm.cmd` from PATH (`lookupOnPath`).
 */
export function npmFor(realPath: string, os: PlatformLookup = {}): string | null {
  const platform = os.platform ?? process.platform
  if (platform === 'win32') return (os.lookup ?? ((name) => lookupOnPath(name, process.env, platform)))('npm')
  return posix.join(realPath.replace(/[\\/]lib[\\/]node_modules[\\/].*$/, ''), 'bin', 'npm')
}

/**
 * The update for one agent, or a reason it is not run. `opencodeTarget` is the
 * newest release in the installed major, since the 1.x and 2.x adapters differ.
 */
export function updateCommand(
  agent: AutoUpdateAgent,
  cliPath: string,
  realPath: string,
  opencodeTarget?: string,
  os: PlatformLookup = {},
): UpdateCommand | { skip: string } {
  const method = installMethod(realPath)
  if (agent === 'claude-code') {
    return method === 'brew'
      ? { file: brewFor(realPath), args: ['upgrade', '--cask', 'claude-code'] }
      : { file: cliPath, args: ['update'] }
  }
  if (agent === 'codex') {
    if (method === 'brew') return { file: brewFor(realPath), args: ['upgrade', 'codex'] }
    if (method === 'npm') {
      const npm = npmFor(realPath, os)
      if (!npm) return { skip: 'Codex was installed with npm, but npm is not on PATH.' }
      return { file: npm, args: ['install', '-g', '@openai/codex@latest'] }
    }
    return { skip: 'Codex was not installed with Homebrew or npm, so it is left alone.' }
  }
  // Homebrew upgrades to whatever its formula holds, which may be a new major.
  if (method === 'brew') return { skip: 'OpenCode from Homebrew is left alone, so it never moves to a new major.' }
  if (!opencodeTarget) return { skip: 'No OpenCode release found for the installed major version.' }
  return { file: cliPath, args: ['upgrade', opencodeTarget] }
}

/** Newest stable version in `major` from an npm registry document's `versions`. */
export function newestInMajor(versions: readonly string[], major: number): string | null {
  const same = versions.filter((v) => /^\d+\.\d+\.\d+$/.test(v) && Number(v.split('.')[0]) === major)
  return same.reduce<string | null>((best, v) => (!best || compareVersions(v, best) > 0 ? v : best), null)
}

async function opencodeReleases(): Promise<string[]> {
  const res = await fetch('https://registry.npmjs.org/opencode-ai', {
    headers: { accept: 'application/vnd.npm.install-v1+json' },
    signal: AbortSignal.timeout(20_000),
  })
  if (!res.ok) throw new Error(`npm registry answered ${res.status}`)
  const doc = (await res.json()) as { versions?: Record<string, unknown> }
  return Object.keys(doc.versions ?? {})
}

function run(cmd: UpdateCommand): Promise<string> {
  // The npm and brew scripts find node and git on PATH; put the tool's own bin near the front.
  const env = withManagedPath({ ...process.env }, [dirname(cmd.file)])
  // crossLaunch: Node refuses a Windows `.cmd` (npm, an npm-installed CLI) without a shell.
  const [file, args, options] = crossLaunch(cmd.file, cmd.args, {
    env,
    timeout: CLI_UPDATE_RUN_TIMEOUT_MS,
    maxBuffer: 4 * 1024 * 1024,
    windowsHide: true,
  })
  return new Promise((resolve, reject) => {
    execFile(file, args, options, (err, stdout, stderr) => {
      if (err)
        reject(
          new Error(
            String(stderr || err.message)
              .trim()
              .split('\n')
              .slice(-3)
              .join(' '),
          ),
        )
      else resolve(String(stdout))
    })
  })
}

export interface CliUpdaterDeps {
  getSetting: (key: string) => string | null
  setSetting: (key: string, value: string) => void
  /** True while any session of the agent is live; the update waits for the next tick. */
  agentBusy: (agent: AutoUpdateAgent) => boolean
  findCli: (agent: AutoUpdateAgent) => string | null
  now?: () => number
  versionOf?: (path: string) => string | null
  runCommand?: (cmd: UpdateCommand) => Promise<string>
  releases?: () => Promise<string[]>
}

/**
 * One attempt for one agent. Null when a session of the agent went live
 * before the command could run: nothing ran, nothing is recorded, and the next
 * tick tries again. Exported for tests.
 */
export async function updateAgentCli(agent: AutoUpdateAgent, deps: CliUpdaterDeps): Promise<CliUpdateResult | null> {
  const at = (deps.now ?? Date.now)()
  const versionOf = deps.versionOf ?? cliVersion
  const cliPath = deps.findCli(agent)
  if (!cliPath) return { at, ok: false, message: 'Not installed.' }
  const realPath = realpathSync(cliPath)
  const before = versionOf(cliPath)
  let target: string | undefined
  if (agent === 'opencode') {
    const major = before ? Number(before.split('.')[0]) : NaN
    if (!Number.isFinite(major)) return { at, ok: false, message: 'Could not read the OpenCode version.' }
    target = newestInMajor(await (deps.releases ?? opencodeReleases)(), major) ?? undefined
    if (target && before && compareVersions(target, before) <= 0) {
      return { at, ok: true, message: `Up to date (${before}).` }
    }
  }
  const cmd = updateCommand(agent, cliPath, realPath, target)
  if ('skip' in cmd) return { at, ok: false, message: cmd.skip }
  // A session may have started during the registry read or before this agent was marked updating.
  if (deps.agentBusy(agent)) return null
  await (deps.runCommand ?? run)(cmd)
  const after = versionOf(cliPath)
  if (agent === 'opencode' && before && after && after.split('.')[0] !== before.split('.')[0]) {
    return { at, ok: false, message: `OpenCode moved from ${before} to ${after}, a new major version.` }
  }
  return {
    at,
    ok: true,
    message:
      before && after && before !== after
        ? `Updated ${before} to ${after}.`
        : `Up to date (${after ?? before ?? 'version unknown'}).`,
  }
}

/** One pass over every opted-in agent. Exported for tests. */
export async function runCliUpdates(deps: CliUpdaterDeps): Promise<void> {
  const now = (deps.now ?? Date.now)()
  for (const agent of AUTO_UPDATE_AGENTS) {
    if (deps.getSetting(cliAutoUpdateKey(agent)) !== 'true') continue
    const last = parseCliUpdateResult(deps.getSetting(cliAutoUpdateLastKey(agent)))
    if (last && now - last.at < DAY_MS) continue
    if (deps.agentBusy(agent)) {
      log.info('cli update waits, a session is running', { agent })
      continue
    }
    const finish = beginCliUpdate(agent)
    if (!finish) continue
    let result: CliUpdateResult | null
    try {
      result = await updateAgentCli(agent, deps)
    } catch (err) {
      result = { at: now, ok: false, message: err instanceof Error ? err.message : String(err) }
    } finally {
      finish()
    }
    if (!result) {
      log.info('cli update waits, a session started', { agent })
      continue
    }
    log.info('cli update', { agent, ok: result.ok, message: result.message })
    deps.setSetting(cliAutoUpdateLastKey(agent), JSON.stringify(result))
  }
}

/** Checks hourly (first after a minute); each agent still runs at most daily. */
export function startCliAutoUpdater(deps: CliUpdaterDeps): () => void {
  let running = false
  const tick = () => {
    if (running) return
    running = true
    void runCliUpdates(deps)
      .catch((err: unknown) => log.warn('cli update pass failed', err))
      .finally(() => {
        running = false
      })
  }
  const first = setTimeout(tick, 60_000)
  const every = setInterval(tick, TICK_MS)
  first.unref?.()
  every.unref?.()
  return () => {
    clearTimeout(first)
    clearInterval(every)
  }
}

/** Wires the updater to this backend's settings, CLI lookup and live sessions. */
export function startBackendCliAutoUpdater(registry: {
  hasLiveSessionOf: (kind: ProviderKind) => boolean
}): () => void {
  return startCliAutoUpdater({
    getSetting,
    setSetting,
    agentBusy: (agent) => registry.hasLiveSessionOf(providerKindFor(agent)),
    findCli: (agent) => agentCliInfo(agent).path ?? null,
  })
}
