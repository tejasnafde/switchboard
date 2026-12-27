/**
 * Which copy of an agent CLI runs, the same way for every agent: Switchboard
 * ships none, so it is always one the user installed. Every copy on the
 * login-shell PATH, Switchboard's own PATH and the agent's known install dirs
 * is a candidate; with several, the newest version wins (an older one left
 * installed would otherwise shadow the user's upgrade). Ties keep search order.
 */
import { accessSync, constants } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { delimiter, dirname } from 'node:path'
import { crossLaunch, lookupOnPath } from './platform-exec'
import { executableIdentity, managedBinDir, withManagedPath } from './managed-bin'
import { peekShellEnv } from '../shell-env'
import { createMainLogger } from '../logger'

const log = createMainLogger('provider:cli-resolve')

export interface FoundCli {
  path: string
  /** `x.y.z` from `--version`, or null when it could not be read. */
  version: string | null
}

/** Numeric compare of the first three dotted parts; `1.10.0` > `1.9.0`. */
export function compareVersions(a: string, b: string): number {
  const pa = a.split(/[.+-]/).map(Number)
  const pb = b.split(/[.+-]/).map(Number)
  for (let i = 0; i < 3; i++) {
    const d = (pa[i] || 0) - (pb[i] || 0)
    if (d !== 0) return d
  }
  return 0
}

/** The newest of `found` with a known version, or null when none has one. */
export function newestCli<T extends FoundCli>(found: readonly T[]): T | null {
  return found.reduce<T | null>((best, c) => {
    if (!c.version) return best
    if (!best?.version) return c
    return compareVersions(c.version, best.version) > 0 ? c : best
  }, null)
}

/**
 * A copy an older Switchboard put on a remote (the server archive's SDK
 * `claude`, its pinned `codex`, or the `~/.local/bin` links to them). Never a
 * user's install, so never run, even while the old release dir still exists.
 */
export function isSwitchboardServerCopy(realPath: string): boolean {
  return /[\\/]\.switchboard-server[\\/]/.test(realPath)
}

export interface CliLookup {
  /** Candidate paths in search order, deduped by the caller or here. */
  candidates: string[]
  isExecutable: (path: string) => boolean
  versionOf: (path: string) => string | null
  /** Only these versions may run; when none qualifies the newest of all is returned so a gate can name it. */
  accept?: (version: string) => boolean
  /** Paths that must never run (see isSwitchboardServerCopy). */
  skip?: (path: string) => boolean
}

/** Pure: the copy to run, or null when none is installed. */
export function chooseCli(name: string, lookup: CliLookup): FoundCli | null {
  const paths = [...new Set(lookup.candidates)].filter((p) => lookup.isExecutable(p) && !lookup.skip?.(p))
  if (paths.length === 0) return null
  if (paths.length === 1) return { path: paths[0], version: lookup.versionOf(paths[0]) }
  const ranked = paths.map((path) => ({ path, version: lookup.versionOf(path) }))
  const accept = lookup.accept
  const chosen =
    (accept ? newestCli(ranked.filter((c) => c.version && accept(c.version))) : null) ?? newestCli(ranked) ?? ranked[0]
  log.info(`using ${name} ${chosen.version ?? '(unknown version)'} at ${chosen.path}`, {
    others: ranked.filter((c) => c !== chosen).map((c) => `${c.path} ${c.version ?? '?'}`),
  })
  return chosen
}

export function isExecutableFile(path: string): boolean {
  try {
    accessSync(path, constants.X_OK)
    return true
  } catch {
    return false
  }
}

/** First `x.y.z` in a `--version` output (`2.1.351 (Claude Code)`, `codex-cli 0.153.2`). */
export function parseCliVersion(out: string): string | null {
  return /(\d+\.\d+\.\d+)/.exec(out)?.[1] ?? null
}

// ponytail: keyed by path + identity, never evicted; a machine has a handful of CLIs.
const versionCache = new Map<string, string | null>()

/** `<path> --version`, once per binary identity (a replaced binary is read again). */
export function cliVersion(path: string): string | null {
  const key = `${path}|${executableIdentity(path) ?? ''}`
  if (versionCache.has(key)) return versionCache.get(key)!
  // An npm copy is a `#!/usr/bin/env node` script: its node sits beside it (nvm) or on the
  // login shell's PATH, and an app opened from the Finder has neither on its own PATH.
  const env = withManagedPath({ ...process.env }, [dirname(path), ...(peekShellEnv()?.PATH ?? '').split(delimiter)])
  const out = spawnSync(...crossLaunch(path, ['--version'], { encoding: 'utf-8' as const, timeout: 5000, env }))
  const version = out.error || out.status !== 0 ? null : parseCliVersion(String(out.stdout))
  if (version === null) log.warn(`${path} --version gave no version`, { status: out.status })
  versionCache.set(key, version)
  return version
}

/**
 * Where to look for `name`, in order: the login-shell PATH (what the user's
 * terminal runs), Switchboard's PATH, `~/.local/bin`, then `extraDirs`. On
 * Windows the `.cmd`/`.exe` logic of `lookupOnPath` finds the PATH copy.
 */
export function cliCandidates(name: string, extraDirs: string[], env: NodeJS.ProcessEnv = process.env): string[] {
  if (process.platform === 'win32') {
    const onPath = lookupOnPath(name, env)
    return onPath ? [onPath] : []
  }
  const dirs = [
    ...(peekShellEnv()?.PATH ?? '').split(':'),
    ...(env.PATH ?? '').split(':'),
    managedBinDir(env) ?? '',
    ...extraDirs,
  ].filter(Boolean)
  return [...new Set(dirs)].map((d) => `${d}/${name}`)
}

/** The user's newest install of `name`, never a copy an older Switchboard left on a remote. */
export function findUserCli(name: string, extraDirs: string[], env: NodeJS.ProcessEnv = process.env): FoundCli | null {
  return chooseCli(name, {
    candidates: cliCandidates(name, extraDirs, env),
    isExecutable: isExecutableFile,
    versionOf: cliVersion,
    skip: (p) => {
      const id = executableIdentity(p)
      return id !== null && isSwitchboardServerCopy(id)
    },
  })
}
