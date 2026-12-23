/** What Switchboard adds to OpenCode's config so that no tool runs unasked: a policy file, our plugin and flags. */
import { createHash, randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { userDataDir } from '../../../../runtime'
import { parseOpencodeConfigObject } from '../../opencode-acp-adapter'
import { GATE_PLUGIN_FILES, gatePluginDir } from './gate-plugin'
import { projectInstructions } from './instructions'
import { gateConfig } from './permissions'

/** Scripts that start agents or reach other machines, and scripts in place of the tools we know to ask. */
const FLAGS_OFF = ['-full_codemode', '-codemode_agents', '-machines']

/** The config file of the user's own that `OPENCODE_CONFIG` names, if any. */
export function namedConfig(env: Record<string, string>, cwd: string): string | null {
  return env.OPENCODE_CONFIG ? resolve(cwd, env.OPENCODE_CONFIG) : null
}

/**
 * `env` with our three additions. `OPENCODE_CONFIG` names the policy file:
 * OpenCode reads that one first, and the first file to name a policy wins. A
 * file the user names there is carried in ours, or it would be lost.
 * `OPENCODE_CONFIG_CONTENT` loads the plugin: OpenCode reads it after every
 * file, so none of them can take the plugin out. It also names the project's
 * AGENTS.md files.
 * In `OPENCODE_FLAGS` the last word on a flag wins, over every file.
 */
export function withGateConfig(env: Record<string, string>, cwd: string): Record<string, string> {
  const theirs = namedConfig(env, cwd)
  const config = theirs ? parseOpencodeConfigObject(readFileSync(theirs, 'utf8'), 'OPENCODE_CONFIG') : null
  if (theirs && !config) throw new Error('the file named by OPENCODE_CONFIG could not be read')
  const suffix = theirs ? `-${createHash('sha256').update(theirs).digest('hex').slice(0, 12)}` : ''
  const file = join(userDataDir(), 'opencode', `config${suffix}.json`)
  writeWhole(file, JSON.stringify(gateConfig(config)))
  return {
    ...env,
    OPENCODE_CONFIG: file,
    OPENCODE_CONFIG_CONTENT: withOurs(env.OPENCODE_CONFIG_CONTENT, projectInstructions(env, cwd)),
    OPENCODE_FLAGS: [env.OPENCODE_FLAGS, ...FLAGS_OFF].filter(Boolean).join(','),
  }
}

function withOurs(content: string | undefined, instructions: string[]): string {
  const theirs = content ? parseOpencodeConfigObject(content, 'OPENCODE_CONFIG_CONTENT') : null
  if (content && !theirs) throw new Error('OPENCODE_CONFIG_CONTENT could not be read')
  const plugins = Array.isArray(theirs?.plugins) ? theirs.plugins : []
  const files = Array.isArray(theirs?.instructions) ? theirs.instructions : []
  writeGatePlugin()
  return JSON.stringify({
    ...theirs,
    plugins: [...plugins, gatePluginDir()],
    instructions: [...files, ...instructions],
  })
}

export function writeGatePlugin(): void {
  for (const [name, text] of Object.entries(GATE_PLUGIN_FILES)) writeWhole(join(gatePluginDir(), name), text)
}

/** Private, never half written (chats start side by side), and untouched when nothing changed. */
function writeWhole(file: string, text: string): void {
  if (existsSync(file) && readFileSync(file, 'utf8') === text) return
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 })
  const partial = `${file}.${randomUUID()}`
  writeFileSync(partial, text, { mode: 0o600 })
  renameSync(partial, file)
}
