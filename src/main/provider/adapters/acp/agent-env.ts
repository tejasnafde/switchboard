/**
 * Binary lookup and spawn env for the generic ACP agents. OpenCode keeps its
 * own (`../opencode/env.ts`), which also injects API keys from Settings.
 */
import { pathKey } from '../../managed-bin'
import { lookupOnPath } from '../../platform-exec'
import { findUserCli } from '../../cli-resolve'
import { accessSync, constants } from 'fs'
import { delimiter, isAbsolute, join } from 'path'
import { createMainLogger } from '../../../logger'
import { peekShellEnv } from '../../../shell-env'

const log = createMainLogger('provider:acp:env')

/** A miss is re-checked after this long, so a fresh install shows up without a relaunch. */
const MISS_TTL_MS = 30_000

const found = new Map<string, string>()
const missedAt = new Map<string, number>()

/** Directories npm, brew, uv, pipx, volta and bun install agent CLIs into. */
function agentInstallDirs(home: string): string[] {
  return [
    '/opt/homebrew/bin',
    '/usr/local/bin',
    join(home, '.local', 'bin'),
    join(home, '.npm-global', 'bin'),
    join(home, '.volta', 'bin'),
    join(home, '.bun', 'bin'),
  ]
}

function isExecutable(path: string): boolean {
  try {
    accessSync(path, constants.X_OK)
    return true
  } catch (err) {
    log.debug(`no executable at ${path}`, err)
    return false
  }
}

/**
 * Absolute path of `name`: the newest copy on the login shell's PATH (a
 * packaged app's own PATH misses nvm and the like), Switchboard's PATH and
 * the usual install dirs (`findUserCli`, the rule every agent shares). Null
 * when not installed.
 */
export function findAgentBinary(name: string, now = Date.now()): string | null {
  const hit = found.get(name)
  if (hit) return hit
  const missed = missedAt.get(name)
  if (missed !== undefined && now - missed < MISS_TTL_MS) return null

  let path = findUserCli(name, agentInstallDirs(process.env.HOME || ''))?.path ?? null
  if (!path && process.platform === 'win32') {
    // Windows: also the login shell's PATH, which findUserCli reads only on POSIX.
    const shellPath = peekShellEnv()?.PATH
    if (shellPath) path = lookupOnPath(name, { ...process.env, [pathKey(process.env)]: shellPath })
  }
  if (!path) log.debug(`${name} not found on PATH or in install dirs`)
  if (path) {
    found.set(name, path)
    missedAt.delete(name)
  } else {
    missedAt.set(name, now)
  }
  return path
}

/**
 * Absolute path of a local command's executable: a `~/` or absolute path is
 * checked as is, a bare name is looked up like an agent binary. A relative
 * path has no folder to be relative to, so it is never found.
 */
export function resolveAgentCommand(command: string): string | null {
  const home = process.env.HOME || ''
  const path = command.startsWith('~/') ? join(home, command.slice(2)) : command
  if (isAbsolute(path)) return isExecutable(path) ? path : null
  if (/[\\/]/.test(path)) return null
  return findAgentBinary(path)
}

/**
 * Spawn env, later layers winning: login shell env, process env, the instance
 * overlay. PATH is the login shell's first, then the process's, so an agent
 * found through the shell also finds its interpreter (node, python).
 */
export function buildAgentEnv(overlay: Record<string, string>): Record<string, string> {
  const shellEnv = peekShellEnv()
  const PATH = [shellEnv?.PATH, process.env.PATH].filter(Boolean).join(delimiter)
  return {
    ...(shellEnv ?? {}),
    ...(process.env as Record<string, string>),
    ...(PATH ? { PATH } : {}),
    ...overlay,
  }
}

export function _resetAgentBinaryCacheForTests(): void {
  found.clear()
  missedAt.clear()
}
