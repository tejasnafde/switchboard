/**
 * OpenCode major-version gate.
 *
 * OpenCode 2.x ships under the same `opencode` binary name but breaks the
 * ACP surface we drive: `opencode acp --cwd` is rejected, `session/set_model`
 * is gone, and `opencode models` attaches to a shared background service
 * (see AGENTS.md, OpenCode section). Every spawn site refuses a 2.x binary
 * with one clear message instead of a CLI usage error, unless a staged flag is
 * on: `opencode_v2_server` runs a 2.x through its own HTTP server, and
 * `opencode_v2_acp` over ACP (see `cli-args.ts` and the ACP adapter's effort
 * config option).
 */
import { execFile } from 'node:child_process'
import { crossLaunch } from '../../platform-exec'
import { createHash } from 'node:crypto'
import { existsSync, realpathSync, statSync } from 'node:fs'
import { dirname, join, sep } from 'node:path'
import { createMainLogger } from '../../../logger'
import { getSetting } from '../../../db/database'
import { labsFlagOn } from '@shared/labs'
import type { SettingReader } from '@shared/limit-resume'

const log = createMainLogger('provider:opencode:version')

const VERSION_TIMEOUT_MS = 10_000

export const OPENCODE_FIRST_UNSUPPORTED_MAJOR = 2

/**
 * Staged flag `opencode_v2_acp`: OpenCode 2.x through the ACP adapter. Off
 * until the v2 path is verified with a signed-in provider. `SB_OPENCODE_V2_ACP=1`
 * in Switchboard's own env, or the labs setting, turns it on for testing.
 * Read at each spawn, so a change reaches the next session.
 */
export const OPENCODE_V2_ACP_ENABLED = false

/** A settings read that fails leaves the flag off rather than failing the spawn. */
function storedSetting(key: string): string | null {
  try {
    return getSetting(key)
  } catch (err) {
    log.warn(`reading ${key} failed; treating it as off`, err)
    return null
  }
}

export function opencodeV2AcpEnabled(
  env: NodeJS.ProcessEnv = process.env,
  readSetting: SettingReader = storedSetting,
): boolean {
  return OPENCODE_V2_ACP_ENABLED || labsFlagOn('opencode_v2_acp', env, readSetting)
}

/**
 * Staged flag `opencode_v2_server`: OpenCode 2.x through its own local HTTP
 * server (`opencode/server/`). It wins over `opencode_v2_acp`.
 */
export function opencodeV2ServerEnabled(
  env: NodeJS.ProcessEnv = process.env,
  readSetting: SettingReader = storedSetting,
): boolean {
  return labsFlagOn('opencode_v2_server', env, readSetting)
}

/** Whether a 2.x binary may run at all. */
export function opencodeV2Allowed(): boolean {
  return opencodeV2ServerEnabled() || opencodeV2AcpEnabled()
}

/** Which OpenCode command line a binary speaks: 1.x, or 2.x behind the flag. */
export type OpencodeGeneration = 1 | 2

export interface OpencodeVersion {
  raw: string
  major: number
}

/**
 * The version `opencode --version` printed, or null when nothing in it looks
 * like one. Accepts `1.18.33`, `v2.0.19` and `opencode 2.0.19`.
 */
export function parseOpencodeVersion(output: string): OpencodeVersion | null {
  const match = /(?:^|[\s(])v?((\d+)\.\d+(?:\.\d+)?(?:[-+][\w.-]*)?)(?=$|[\s),])/m.exec(output)
  if (!match) return null
  const major = Number(match[2])
  if (!Number.isSafeInteger(major)) return null
  return { raw: match[1], major }
}

export class OpencodeUnsupportedVersionError extends Error {
  readonly code = 'SWITCHBOARD_OPENCODE_UNSUPPORTED'
  constructor(
    public readonly version: string,
    public readonly binPath: string,
    v2Allowed = false,
  ) {
    super(
      `OpenCode ${version} is not supported yet (found at ${binPath}). ` +
        `Switchboard works with OpenCode ${v2Allowed ? '1.x and 2.x' : '1.x only'} for now. ` +
        (v2Allowed
          ? `Install OpenCode 1.x (npm i -g opencode-ai@1) or 2.x, then try again.`
          : `If you ran \`opencode upgrade --major\`, put 1.x back with npm i -g opencode-ai@1 ` +
            `or curl -fsSL https://opencode.ai/install | bash, then try again. ` +
            `2.x moved your sign-ins into its database, so run \`opencode auth login\` again if 1.x asks.`),
    )
    this.name = 'OpencodeUnsupportedVersionError'
  }
}

export type VersionRunner = (bin: string, env: Record<string, string>, cwd?: string) => Promise<string>

/**
 * Why `bin` is an OpenCode 2.x install, judged from the files alone (nothing
 * is run), or null. Only consulted when `--version` gave no answer, so a 2.x
 * binary that cannot report its version is still refused before it can
 * migrate opencode.db forward. v1 has none of these:
 * - an `opencode2` shim beside it: the v2 curl installer writes one, and
 *   `@opencode/cli` declares it as a second npm bin;
 * - a real path inside the `@opencode/cli` npm package or brew's
 *   `opencode-v2` formula.
 */
export function opencodeV2InstallSignal(bin: string): string | null {
  let real = bin
  try {
    real = realpathSync(bin)
  } catch (err) {
    log.debug(`cannot resolve opencode binary ${bin}`, err)
  }
  const inside = (part: string) => real.includes(`${sep}${part}${sep}`)
  if (inside(join('node_modules', '@opencode', 'cli'))) return 'installed from the @opencode/cli package'
  if (inside(join('Cellar', 'opencode-v2'))) return 'installed from the opencode-v2 Homebrew formula'
  for (const dir of new Set([dirname(bin), dirname(real)])) {
    if (existsSync(join(dir, 'opencode2'))) return `has an opencode2 shim beside it in ${dir}`
  }
  return null
}

const runVersion: VersionRunner = (bin, env, cwd) =>
  new Promise((resolve, reject) => {
    // stdout only: a Node wrapper's stderr warnings can carry Node's own version.
    // The spawn's own cwd, so a per-directory version shim picks what the session will run.
    const child = execFile(
      ...crossLaunch(bin, ['--version'], { env, cwd, timeout: VERSION_TIMEOUT_MS, maxBuffer: 64 * 1024 }),
      (err, stdout) => {
        if (err) return reject(err)
        resolve(stdout)
      },
    )
    // Nothing to read from us; a CLI that waits on stdin must not hang the check.
    child.stdin?.end()
  })

/** Env keys a wrapper or version manager can use to pick which binary runs. */
const BINARY_SELECTING_ENV =
  /^(PATH|HOME|OPENCODE_.*|XDG_.*|MISE_.*|ASDF_.*|VOLTA_.*|NVM_.*|NODE_.*|NPM_CONFIG_.*|BUN_.*)$/

/**
 * A hash of the binary-selecting env, so two instances whose env can resolve
 * a wrapper differently never share a cached answer. Only the hash is kept;
 * values are never logged.
 */
export function opencodeEnvFingerprint(env: Record<string, string>): string {
  const hash = createHash('sha256')
  for (const key of Object.keys(env)
    .filter((k) => BINARY_SELECTING_ENV.test(k))
    .sort()) {
    hash.update(`${key}\0${env[key]}\0`)
  }
  return hash.digest('hex').slice(0, 16)
}

/**
 * Keyed by path + mtime + size, so an in-place upgrade or downgrade is re-read,
 * by cwd, since a version shim can resolve differently per project, and by the
 * env fingerprint, since a wrapper can pick its install from the env.
 */
const cache = new Map<string, Promise<OpencodeVersion | null>>()

function cacheKey(bin: string, env: Record<string, string>, cwd: string | undefined): string | null {
  try {
    const st = statSync(bin)
    return `${bin}\0${st.mtimeMs}\0${st.size}\0${cwd ?? ''}\0${opencodeEnvFingerprint(env)}`
  } catch (err) {
    log.warn(`cannot stat opencode binary ${bin}; version not cached`, err)
    return null
  }
}

/**
 * The binary's version, read once per binary. A failed read resolves null and
 * is not cached, so a transient failure is retried on the next spawn.
 */
export function readOpencodeVersion(
  bin: string,
  env: Record<string, string>,
  cwd?: string,
  run: VersionRunner = runVersion,
): Promise<OpencodeVersion | null> {
  const key = cacheKey(bin, env, cwd)
  const hit = key ? cache.get(key) : undefined
  if (hit) return hit
  const read = run(bin, env, cwd).then(
    (output) => {
      const version = parseOpencodeVersion(output)
      // Its size only: a wrapper's stdout can carry anything it inherited, keys included.
      if (!version)
        log.warn(`could not parse opencode --version output from ${bin}`, { bytes: Buffer.byteLength(output) })
      else log.info(`opencode ${version.raw} at ${bin}`)
      return version
    },
    (err: unknown) => {
      // Not the error itself: execFile puts the child's stderr in its message.
      const { code, signal, killed } = (err ?? {}) as { code?: unknown; signal?: unknown; killed?: unknown }
      log.warn(`opencode --version failed for ${bin}`, { code, signal, killed })
      return null
    },
  )
  if (key) {
    cache.set(key, read)
    void read.then((version) => {
      if (!version) cache.delete(key)
    })
  }
  return read
}

/**
 * The generation `bin` speaks, or throws OpencodeUnsupportedVersionError: for
 * a 2.x binary while `v2Allowed` (either 2.x flag) is off, and for
 * a 3.x or later always. When `--version` gives no answer, the install's
 * files decide (`opencodeV2InstallSignal`); with neither, the binary is let
 * through as 1.x, since refusing on a failed read would lock out a working
 * 1.x install. That last case can still run an unrecognised 2.x.
 */
export async function assertSupportedOpencode(
  bin: string,
  env: Record<string, string>,
  cwd?: string,
  run?: VersionRunner,
  v2Allowed = opencodeV2Allowed(),
): Promise<OpencodeGeneration> {
  const firstUnsupported = v2Allowed ? OPENCODE_FIRST_UNSUPPORTED_MAJOR + 1 : OPENCODE_FIRST_UNSUPPORTED_MAJOR
  const version = await readOpencodeVersion(bin, env, cwd, run)
  if (version) {
    if (version.major >= firstUnsupported) throw new OpencodeUnsupportedVersionError(version.raw, bin, v2Allowed)
    return version.major >= OPENCODE_FIRST_UNSUPPORTED_MAJOR ? 2 : 1
  }
  const signal = opencodeV2InstallSignal(bin)
  if (signal) {
    if (v2Allowed) {
      log.warn(`opencode at ${bin} gave no version but ${signal}; running it as 2.x`)
      return 2
    }
    log.warn(`opencode at ${bin} gave no version but ${signal}; refusing it as 2.x`)
    throw new OpencodeUnsupportedVersionError('2.x', bin)
  }
  log.warn(`opencode at ${bin} gave no version and looks like 1.x; letting it run`)
  return 1
}

export function _resetOpencodeVersionCacheForTests(): void {
  cache.clear()
}
