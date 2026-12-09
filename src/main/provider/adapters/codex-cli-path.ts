import { existsSync, readFileSync } from 'node:fs'
import { isAbsolute, join } from 'node:path'
import { createMainLogger } from '../../logger'

const log = createMainLogger('provider:codex')

const ENV_TABLE = /^\s*\[\s*mcp_servers\.([A-Za-z0-9_-]+)\.env\s*\]/
const SERVER_TABLE = /^\s*\[\s*mcp_servers\.([A-Za-z0-9_-]+)\s*\]/
const VALUE = `(?:("(?:[^"\\\\]|\\\\.)*")|'([^']*)')`
const CLI_PATH_KEY = new RegExp(`^\\s*CODEX_CLI_PATH\\s*=\\s*${VALUE}`)
const INLINE_ENV = new RegExp(`^\\s*env\\s*=\\s*\\{.*\\bCODEX_CLI_PATH\\s*=\\s*${VALUE}`)

/** A TOML basic string (JSON's escapes are the ones a path uses) or a literal one. */
function tomlValue(m: RegExpExecArray | null): string | undefined {
  if (!m) return undefined
  if (m[2] !== undefined) return m[2]
  try {
    return JSON.parse(m[1]!) as string
  } catch {
    log.warn('a CODEX_CLI_PATH value in the Codex config could not be read')
    return undefined
  }
}

/**
 * `-c` overrides for the MCP servers of a Codex `config.toml` whose
 * `CODEX_CLI_PATH` names a file that is gone, pointing them at `codexPath`.
 *
 * The ChatGPT app writes its browser and computer-use server (`node_repl`)
 * into config.toml with `CODEX_CLI_PATH` set to the codex it bundles. An app
 * update moves that binary but rewrites only the config of the home it runs
 * on, so another account's home keeps the old path. In full access the server
 * runs its kernel directly and never reads it; in every sandboxed mode it runs
 * it through that codex and fails with "Managed execution requires a usable
 * CODEX_CLI_PATH". A path that exists is never touched.
 *
 * ponytail: a line scan, not a TOML parser. It reads `[mcp_servers.<name>.env]`
 * tables and a one-line `env = { ... }`; a quoted server name or a multi-line
 * value is not seen. Add a TOML parser if a config needs one.
 */
export function staleCodexCliPathArgs(
  configToml: string,
  codexPath: string,
  exists: (path: string) => boolean = existsSync,
): string[] {
  const stale = new Set<string>()
  let envOf: string | null = null
  let serverOf: string | null = null
  for (const line of configToml.split(/\r?\n/)) {
    if (/^\s*\[/.test(line)) {
      envOf = ENV_TABLE.exec(line)?.[1] ?? null
      serverOf = envOf ? null : (SERVER_TABLE.exec(line)?.[1] ?? null)
      continue
    }
    const server = envOf ?? serverOf
    const m = envOf ? CLI_PATH_KEY.exec(line) : serverOf ? INLINE_ENV.exec(line) : null
    const value = tomlValue(m)
    // A relative path is the server's own business: it would be checked against our cwd.
    if (server && value && isAbsolute(value) && !exists(value)) stale.add(server)
  }
  return [...stale].flatMap((name) => ['-c', `mcp_servers.${name}.env.CODEX_CLI_PATH=${JSON.stringify(codexPath)}`])
}

/** The overrides for the config.toml under `codexHome` (the session's CODEX_HOME). */
export function codexCliPathRepairArgs(codexHome: string | undefined, codexPath: string): string[] {
  // A .cmd shim cannot be spawned without a shell, so it is no repair.
  if (!codexHome || /\.cmd$/i.test(codexPath)) return []
  const file = join(codexHome, 'config.toml')
  if (!existsSync(file)) return []
  let text: string
  try {
    text = readFileSync(file, 'utf8')
  } catch (err) {
    log.warn('could not read the Codex config to check CODEX_CLI_PATH', err)
    return []
  }
  const args = staleCodexCliPathArgs(text, codexPath)
  if (args.length > 0)
    log.warn('a Codex MCP server names a CODEX_CLI_PATH that is gone; using the session codex', {
      servers: args.length / 2,
    })
  return args
}
