/**
 * Finding and launching agent CLIs the same way on every OS.
 *
 * On Windows an npm-installed CLI is a `.cmd` shim next to an extensionless
 * sh script. `which` and `test -x` do not exist there, and Node's own
 * `spawn`/`execFile` refuse a `.cmd` without a shell (EINVAL). `where` finds
 * the shim, and cross-spawn's parse turns the call into a correctly quoted
 * `cmd.exe /d /s /c` one that `spawn`/`execFile` from `child_process` can run.
 */
import { spawnSync, type SpawnOptions } from 'child_process'
import crossSpawn from 'cross-spawn'
import { existsSync } from 'fs'
import { win32 } from 'path'

/**
 * First usable line of `which`/`where` output. On Windows `where` also lists
 * the extensionless sh script npm installs beside the `.cmd`, which cannot be
 * launched there, so a `.cmd` or `.exe` wins.
 */
export function pickLookupResult(stdout: string, platform: NodeJS.Platform = process.platform): string | null {
  const lines = stdout
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
  if (platform === 'win32') return lines.find((line) => /\.(cmd|exe)$/i.test(line)) ?? lines[0] ?? null
  return lines[0] ?? null
}

/** `name` on the env's PATH (`where` on Windows, `which` elsewhere), or null. */
export function lookupOnPath(
  name: string,
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform = process.platform,
): string | null {
  const out = spawnSync(platform === 'win32' ? 'where' : 'which', [name], {
    env,
    encoding: 'utf-8',
    timeout: 5000,
    windowsHide: true,
  })
  if (out.error || out.status !== 0) return null
  return pickLookupResult(out.stdout, platform)
}

type CrossParse = (
  command: string,
  args: string[],
  options: SpawnOptions,
) => { command: string; args: string[]; options: SpawnOptions }

/**
 * `[command, args, options]` for `spawn`/`execFile` that also runs a Windows
 * `.cmd` shim. Unchanged on other platforms.
 */
// ponytail: cross-spawn's `_parse` (exported since v6) keeps the callers on
// child_process, so execFile's timeout and maxBuffer and the tests' mocks stay.
// cross-spawn reads process.platform itself: `platform` only picks the pass-through.
export function crossLaunch<O extends SpawnOptions>(
  command: string,
  args: string[],
  options: O,
  platform: NodeJS.Platform = process.platform,
): [string, string[], O] {
  if (platform !== 'win32') return [command, args, options]
  const parsed = (crossSpawn as unknown as { _parse: CrossParse })._parse(command, args, options)
  return [parsed.command, parsed.args, parsed.options as O]
}

/**
 * execFile cannot start a Windows `.cmd`/`.bat`/`.ps1` shim without a shell,
 * and a shell would re-parse the arguments (the empty `--tools` value among
 * them). npm's shim for Claude Code only forwards to the package's native
 * `bin/claude.exe`, so launch that directly. Null when the shim has no such
 * target, rather than falling back to a shell.
 */
export function claudeLaunchPath(
  bin: string,
  platform: NodeJS.Platform = process.platform,
  exists: (path: string) => boolean = existsSync,
): string | null {
  if (platform !== 'win32' || !/\.(cmd|bat|ps1)$/i.test(bin)) return bin
  const exe = win32.join(win32.dirname(bin), 'node_modules', '@anthropic-ai', 'claude-code', 'bin', 'claude.exe')
  return exists(exe) ? exe : null
}
