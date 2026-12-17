/**
 * Shared helpers for the OpenCode adapters (legacy shell-out + ACP).
 *
 * These were originally lived inline in `opencode-adapter.ts`. The ACP
 * rewrite still needs binary discovery, login-shell env probing, and
 * settings-DB key injection - but neither adapter should own the helpers
 * exclusively while both are in-tree behind the feature flag.
 */

import { accessSync, constants } from 'fs'
import { spawnSync } from 'child_process'
import { crossLaunch, lookupOnPath } from '../../platform-exec'
import { opencodeV2AcpEnabled, parseOpencodeVersion, type OpencodeVersion } from './version'
import { createMainLogger as createLogger } from '../../../logger'
import { readOpencodeKey } from '../../../db/opencode-keys'
import { _resetShellEnvCacheForTests, peekShellEnv } from '../../../shell-env'

const log = createLogger('provider:opencode:env')

/**
 * API keys persisted in the settings table (sealed, see `db/opencode-keys.ts`) and injected at spawn time.
 * Matches `{env:VAR}` keys users put in their opencode.json. Settings DB
 * wins over shell env so users can override without editing shell profiles.
 */
export const OPENCODE_API_KEYS = [
  'NVIDIA_API_KEY',
  'GEMINI_API_KEY',
  'GOOGLE_GENERATIVE_AI_API_KEY',
  'ANTHROPIC_API_KEY',
  'OPENAI_API_KEY',
  'GROQ_API_KEY',
  'MISTRAL_API_KEY',
  'DEEPSEEK_API_KEY',
  'OPENROUTER_API_KEY',
  'OPENCODE_API_KEY',
] as const

let cachedPath: { key: string; path: string | null } | undefined

/** Install locations probed after the PATH dirs, in order. */
export function opencodeCandidatePaths(home: string): string[] {
  return [
    '/opt/homebrew/bin/opencode',
    '/usr/local/bin/opencode',
    `${home}/.local/bin/opencode`,
    `${home}/.npm-global/bin/opencode`,
    `${home}/node_modules/.bin/opencode`,
    // Where the curl installers (v1 and v2) put it. Last, so an npm or brew
    // 1.x install wins a version tie over a curl-installed one.
    `${home}/.opencode/bin/opencode`,
  ]
}

export interface OpencodeLookup {
  home: string
  /** Login-shell PATH dirs first, then Switchboard's own PATH dirs. */
  pathDirs: string[]
  isExecutable: (path: string) => boolean
  versionOf: (path: string) => OpencodeVersion | null
  /** Highest major this build runs (1, or 2 behind `opencode_v2_acp`). */
  maxMajor: number
}

function compareVersions(a: string, b: string): number {
  const pa = a.split(/[.+-]/).map(Number)
  const pb = b.split(/[.+-]/).map(Number)
  for (let i = 0; i < 3; i++) {
    const d = (pa[i] || 0) - (pb[i] || 0)
    if (d !== 0) return d
  }
  return 0
}

/**
 * Every opencode on the user's PATH and in the install dirs; when there are
 * several, the newest one this build runs wins (an older one stays installed
 * and would shadow the user's upgrade otherwise). Ties keep PATH order. With
 * no supported one, the newest of all, so the version gate names it.
 */
export function resolveOpencodePath(lookup: OpencodeLookup): string | null {
  const found = [
    ...new Set([...lookup.pathDirs.map((dir) => `${dir}/opencode`), ...opencodeCandidatePaths(lookup.home)]),
  ].filter(lookup.isExecutable)
  if (found.length <= 1) return found[0] ?? null
  const ranked = found.map((path) => ({ path, version: lookup.versionOf(path) }))
  const newest = (list: typeof ranked) =>
    list.reduce<(typeof ranked)[number] | null>((best, c) => {
      if (!c.version) return best
      if (!best?.version) return c
      return compareVersions(c.version.raw, best.version.raw) > 0 ? c : best
    }, null)
  const chosen =
    newest(ranked.filter((c) => c.version && c.version.major <= lookup.maxMajor)) ?? newest(ranked) ?? ranked[0]
  log.info(`using opencode ${chosen.version?.raw ?? '(unknown version)'} at ${chosen.path}`, {
    others: ranked.filter((c) => c !== chosen).map((c) => `${c.path} ${c.version?.raw ?? '?'}`),
  })
  return chosen.path
}

function isExecutable(path: string): boolean {
  try {
    accessSync(path, constants.X_OK)
    return true
  } catch {
    return false
  }
}

function syncOpencodeVersion(path: string): OpencodeVersion | null {
  const out = spawnSync(...crossLaunch(path, ['--version'], { encoding: 'utf-8' as const, timeout: 5000 }))
  if (out.error || out.status !== 0) {
    log.warn(`opencode --version failed for ${path}`, {
      status: out.status,
      code: (out.error as { code?: string })?.code,
    })
    return null
  }
  return parseOpencodeVersion(String(out.stdout))
}

/** The opencode Switchboard runs; see resolveOpencodePath. */
export function findOpencodePath(): string | null {
  // Recomputed once when the login-shell PATH arrives, so an early call never pins the app's own PATH.
  const shellPath = peekShellEnv()?.PATH ?? ''
  if (cachedPath && cachedPath.key === shellPath) return cachedPath.path
  // Windows: PATH dirs hold npm's extensionless sh shim too; lookupOnPath picks the .cmd.
  const pathDirs =
    process.platform === 'win32'
      ? []
      : [...shellPath.split(':'), ...(process.env.PATH ?? '').split(':')].filter(Boolean)
  const path =
    resolveOpencodePath({
      home: process.env.HOME || '',
      pathDirs,
      isExecutable,
      versionOf: syncOpencodeVersion,
      maxMajor: opencodeV2AcpEnabled() ? 2 : 1,
    }) ?? lookupOnPath('opencode', process.env)
  if (!path) log.debug('opencode not found on PATH or in install dirs')
  cachedPath = { key: shellPath, path }
  return path
}

/**
 * Build the merged env Record for spawning opencode children.
 * Layering (later wins):
 *   shell-env  <  process.env  <  settings-DB keys
 */
export function buildOpencodeEnv(extra?: Record<string, string>): Record<string, string> {
  // Non-blocking: this builds the env for the Settings "Test" probe and for
  // opencode spawns, both on the main event loop. Cold, the shell PATH is
  // simply absent for that first call (process.env still applies) and the
  // warmup it schedules serves every later one.
  const shellEnv = peekShellEnv()
  const merged: Record<string, string> = shellEnv
    ? { ...shellEnv, ...(process.env as Record<string, string>) }
    : { ...(process.env as Record<string, string>) }
  const injected: string[] = []
  for (const key of OPENCODE_API_KEYS) {
    try {
      const val = readOpencodeKey(key)
      if (val && val.length > 0) {
        merged[key] = val
        injected.push(key)
      }
    } catch (err) {
      log.debug(`settings lookup for opencode.env.${key} failed - settings table optional`, err)
    }
  }
  if (extra) {
    for (const [k, v] of Object.entries(extra)) merged[k] = v
  }
  if (injected.length > 0) {
    log.info(`injecting ${injected.length} API key(s) from settings: ${injected.join(', ')}`)
  }
  return merged
}

/**
 * Test-only: reset all caches. Lets unit tests probe behavior under
 * different `process.env`, settings DB, or filesystem states without
 * spawning a fresh process.
 */
export function _resetOpencodeEnvCachesForTests(): void {
  cachedPath = undefined
  _resetShellEnvCacheForTests()
}
