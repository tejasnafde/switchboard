/**
 * Switchboard's managed CLI bin directory, and deterministic precedence for it.
 *
 * `$HOME/.local/bin` is where Claude Code's native installer puts `claude`.
 * The tunnel launches a remote backend from a non-interactive ssh shell whose
 * PATH has no ~/.local/bin, so it goes first on every CLI's PATH, deduped out
 * of the inherited PATH. Which copy runs is `cli-resolve.ts`'s choice (newest
 * wins), not this order's.
 *
 * `SWITCHBOARD_MANAGED_BIN` is exported by the remote bootstrap so the server
 * uses the same dir as its shells.
 */
import { realpathSync, statSync } from 'node:fs'

export const MANAGED_BIN_ENV = 'SWITCHBOARD_MANAGED_BIN'

/** The managed bin dir, or null when there is no HOME to derive one from. */
export function managedBinDir(env: NodeJS.ProcessEnv = process.env): string | null {
  const explicit = env[MANAGED_BIN_ENV]?.trim()
  if (explicit) return explicit
  const home = env.HOME?.trim()
  return home ? `${home}/.local/bin` : null
}

/**
 * The env key that holds PATH. Windows env names are case-insensitive and the
 * system spells it `Path`; writing a second `PATH` beside it leaves the child
 * with two entries and no say over which one wins.
 */
export function pathKey(env: NodeJS.ProcessEnv): string {
  return Object.keys(env).find((k) => k.toUpperCase() === 'PATH') ?? 'PATH'
}

/**
 * PATH with the managed bin dir first, then `extraDirs`, then the inherited
 * PATH - each directory appearing exactly once at its highest precedence.
 * On Windows the separator is `;` and POSIX-only dirs (`/opt/homebrew/bin`
 * and the like) are dropped.
 */
export function managedPath(
  env: NodeJS.ProcessEnv = process.env,
  extraDirs: string[] = [],
  platform: NodeJS.Platform = process.platform,
): string {
  const win = platform === 'win32'
  const sep = win ? ';' : ':'
  const inherited = (env[pathKey(env)] || (win ? '' : '/usr/bin:/bin')).split(sep).filter(Boolean)
  const ahead = [managedBinDir(env), ...extraDirs].filter(
    (dir): dir is string => !!dir && !(win && dir.startsWith('/')),
  )
  const seen = new Set<string>()
  return [...ahead, ...inherited].filter((dir) => (seen.has(dir) ? false : (seen.add(dir), true))).join(sep)
}

/** Writes `managedPath` back under the env's own PATH key and returns the env. */
export function withManagedPath<T extends NodeJS.ProcessEnv>(
  env: T,
  extraDirs: string[] = [],
  platform: NodeJS.Platform = process.platform,
): T {
  ;(env as NodeJS.ProcessEnv)[pathKey(env)] = managedPath(env, extraDirs, platform)
  return env
}

/**
 * A cheap fingerprint of what `path` currently resolves to: the real target
 * plus its size and mtime. Changes when provisioning repoints a managed
 * symlink or npm replaces the target in place, which is what lets a
 * long-running server notice a repaired/upgraded CLI. Null when the path does
 * not resolve at all (including a dangling symlink), so a broken managed link
 * reads as absent rather than as an unchanged hit.
 */
export function executableIdentity(path: string): string | null {
  try {
    const real = realpathSync(path)
    const st = statSync(real)
    return `${real}:${st.size}:${st.mtimeMs}`
  } catch {
    return null
  }
}

export interface ExecutableResolution {
  path: string
  identity: string
}

export interface ExecutableCache {
  /** Last resolution, without re-checking the filesystem. */
  current(): ExecutableResolution | null
  /**
   * Re-resolve when nothing is cached, when the cached path no longer resolves,
   * or when its identity changed. A MISS IS NEVER CACHED FOREVER: the remote
   * backend outlives provisioning, so a tool installed after boot has to
   * become visible without restarting the process. It IS remembered for a
   * bounded, short window (see NEGATIVE_CACHE_TTL_MS) so a hot caller
   * (isAvailable(), listModels()) does not re-run a subprocess/filesystem
   * probe on every single invocation while the tool is genuinely absent.
   */
  refresh(): ExecutableResolution | null
}

/**
 * How long a miss is remembered before the next `refresh()` re-probes. Short
 * enough that a tool provisioning just installed becomes visible well within
 * one user-visible retry; long enough that a caller polling in a tight loop
 * does not re-run `which`/execSync/fs stats on every call.
 */
const NEGATIVE_CACHE_TTL_MS = 3_000

export function createExecutableCache(deps: {
  resolve: () => string | null
  identify: (path: string) => string | null
  /** Injectable for tests; defaults to the real clock. */
  now?: () => number
}): ExecutableCache {
  const now = deps.now ?? Date.now
  let cached: ExecutableResolution | null = null
  let missAt: number | null = null

  const resolveFresh = (): ExecutableResolution | null => {
    const path = deps.resolve()
    if (!path) {
      cached = null
      missAt = now()
      return null
    }
    missAt = null
    cached = { path, identity: deps.identify(path) ?? '' }
    return cached
  }

  return {
    current: () => cached,
    refresh() {
      if (!cached) {
        if (missAt !== null && now() - missAt < NEGATIVE_CACHE_TTL_MS) return null
        return resolveFresh()
      }
      const identity = deps.identify(cached.path)
      if (identity === null) return resolveFresh()
      if (identity !== cached.identity) return resolveFresh()
      return cached
    },
  }
}
