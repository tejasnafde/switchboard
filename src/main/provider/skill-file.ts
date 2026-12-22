import { readFile, realpath, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, dirname, isAbsolute, join, relative } from 'node:path'
import { createMainLogger } from '../logger'

const log = createMainLogger('provider:skill-file')

/** A skill folder name: no separators, no leading dot, so `..` never passes. */
const SKILL_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/
const MAX_SKILL_BYTES = 256 * 1024

/**
 * The folders agents load local skills from: the user's and the project's,
 * for Claude Code, Codex, OpenCode and the shared `.agents` layout. A skill is
 * `<root>/<name>/SKILL.md`. `accountHome` is the chat's own config folder
 * (`CLAUDE_CONFIG_DIR` or `CODEX_HOME` of its account), searched first, since
 * an account other than the default keeps its skills there.
 */
export function skillRoots(
  cwd: string | undefined,
  env: NodeJS.ProcessEnv = process.env,
  home = homedir(),
  accountHome?: string | null,
): string[] {
  const roots = [
    join(env.CLAUDE_CONFIG_DIR || join(home, '.claude'), 'skills'),
    join(env.CODEX_HOME || join(home, '.codex'), 'skills'),
    join(home, '.agents', 'skills'),
    join(home, '.config', 'opencode', 'skills'),
  ]
  if (accountHome && isAbsolute(accountHome)) roots.unshift(join(accountHome, 'skills'))
  if (cwd) {
    for (const dir of ['.claude', '.agents', '.codex', '.opencode']) roots.push(join(cwd, dir, 'skills'))
  }
  return roots
}

function within(root: string, file: string): boolean {
  const rel = relative(root, file)
  return rel !== '' && !rel.startsWith('..') && !isAbsolute(rel)
}

export interface ReadSkillOptions {
  cwd?: string
  /** The SKILL.md path the agent itself reported (Codex `skills/list`). Its folder is a known root. */
  reportedPath?: string
  env?: NodeJS.ProcessEnv
  home?: string
  /** The config folder of the chat's account, when it has one of its own. */
  accountHome?: string | null
}

/**
 * Reads a skill's SKILL.md from a known skill folder only. Both the root and
 * the file are resolved through symlinks first, and a file whose real path
 * leaves its root is refused, so neither `..` nor a symlink reaches outside.
 */
export async function readSkillFile(name: string, opts: ReadSkillOptions = {}): Promise<string> {
  if (!SKILL_NAME.test(name)) throw new Error(`"${name}" is not a skill name.`)
  const candidates: Array<{ root: string; file: string }> = skillRoots(
    opts.cwd,
    opts.env,
    opts.home,
    opts.accountHome,
  ).map((root) => ({
    root,
    file: join(root, name, 'SKILL.md'),
  }))
  const reported = opts.reportedPath
  if (reported && isAbsolute(reported) && basename(reported) === 'SKILL.md') {
    candidates.unshift({ root: dirname(reported), file: reported })
  }
  for (const { root, file } of candidates) {
    let realRoot: string
    let realFile: string
    try {
      realRoot = await realpath(root)
      realFile = await realpath(file)
    } catch (err) {
      // A missing root or skill is the normal case; anything else is worth a line.
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') log.debug('skill folder unreadable', { name, root, err })
      continue
    }
    if (!within(realRoot, realFile)) {
      log.warn('skill file leaves its folder, refused', { name })
      continue
    }
    const info = await stat(realFile)
    if (!info.isFile()) continue
    if (info.size > MAX_SKILL_BYTES) throw new Error(`The skill "${name}" is larger than 256 KB.`)
    return readFile(realFile, 'utf8')
  }
  throw new Error(`No SKILL.md for "${name}" in the known skill folders.`)
}

/**
 * The prompt text of a SKILL.md: everything after its YAML front matter,
 * trimmed. A file with no front matter is used whole.
 */
export function skillBody(markdown: string): string {
  const text = markdown.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n')
  const match = /^---\n[\s\S]*?\n---[ \t]*(?:\n|$)/.exec(text)
  return (match ? text.slice(match[0].length) : text).trim()
}
