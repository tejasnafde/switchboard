/**
 * The AGENTS.md and CLAUDE.md files of a chat's folder. Our servers run with
 * the project's OpenCode config off, and that switch turns these off too, so
 * they are named one by one. The same files as OpenCode 2.6.7 finds itself.
 */
import { accessSync, constants, existsSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { createMainLogger } from '../../../../logger'
import { isInsideFolder, realish } from '../../acp/fs-access'

const log = createMainLogger('provider:opencode:instructions')

/** OpenCode skips a larger one, and takes the folder's next. */
const MAX_BYTES = 512 * 1024

/** Nearest folder first, one file for each. */
export function projectInstructions(env: Record<string, string | undefined>, cwd: string): string[] {
  const noClaude = [env.OPENCODE_DISABLE_CLAUDE_CODE, env.OPENCODE_DISABLE_CLAUDE_CODE_PROMPT].some((value) =>
    /^(1|true)$/i.test(value ?? ''),
  )
  const names = noClaude ? ['AGENTS.md'] : ['AGENTS.md', 'CLAUDE.md']
  return searched(realish(cwd), realish(env.HOME || homedir()))
    .flatMap((dir) => names.map((name) => join(dir, name)).find(isReadable) ?? [])
    .filter((file) => {
      // OpenCode fills these in anywhere in its config, a path included.
      const literal = !/\{(env|file):/.test(file)
      if (!literal) log.warn('an instruction file is left out: OpenCode would change its path', { file })
      return literal
    })
}

/** Up to the user's home when the chat is in it, else to the top of its repository, else only its own folder. */
function searched(start: string, home: string): string[] {
  const above = [start]
  while (dirname(above[above.length - 1]) !== above[above.length - 1]) above.push(dirname(above[above.length - 1]))
  const last = isInsideFolder(start, home)
    ? above.indexOf(home)
    : above.findIndex((dir) => ['.git', '.hg'].some((name) => existsSync(join(dir, name))))
  return above.slice(0, Math.max(last, 0) + 1)
}

function isReadable(file: string): boolean {
  try {
    const info = statSync(file)
    accessSync(file, constants.R_OK)
    return info.isFile() && info.size <= MAX_BYTES
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') log.warn('could not read an instruction file', err)
    return false
  }
}
