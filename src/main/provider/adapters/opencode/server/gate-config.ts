/** The policy file that keeps OpenCode from running a tool on a saved "always allow". */
import { createHash, randomUUID } from 'node:crypto'
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { userDataDir } from '../../../../runtime'
import { parseOpencodeConfigObject } from '../../opencode-acp-adapter'
import { gateConfig } from './permissions'

/**
 * `env` with `OPENCODE_CONFIG` naming our file. OpenCode reads that one first,
 * and the first file to name a policy wins. A file the user names there is
 * carried in ours, or it would be lost.
 */
export function withGateConfig(env: Record<string, string>, cwd: string): Record<string, string> {
  const theirs = env.OPENCODE_CONFIG ? resolve(cwd, env.OPENCODE_CONFIG) : null
  const config = theirs ? parseOpencodeConfigObject(readFileSync(theirs, 'utf8'), 'OPENCODE_CONFIG') : null
  if (theirs && !config) throw new Error('the file named by OPENCODE_CONFIG could not be read')
  const suffix = theirs ? `-${createHash('sha256').update(theirs).digest('hex').slice(0, 12)}` : ''
  const file = join(userDataDir(), 'opencode', `config${suffix}.json`)
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 })
  // Chats start side by side, and each must read a whole file.
  const partial = `${file}.${randomUUID()}`
  writeFileSync(partial, JSON.stringify(gateConfig(config)), { mode: 0o600 })
  renameSync(partial, file)
  return { ...env, OPENCODE_CONFIG: file }
}
