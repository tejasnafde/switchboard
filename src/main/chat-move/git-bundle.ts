/**
 * The git side of a chat move: pack a working tree into one bundle on the
 * source, unpack it into a fresh worktree on the target.
 *
 * Pack: a snapshot commit of the whole working tree (tracked edits, staged or
 * not, and untracked files `.gitignore` does not exclude) is written through a
 * temporary index, so the real index, HEAD and branches are never touched.
 * The bundle holds that snapshot and every commit the remotes do not have
 * (unpushed work). Git LFS files travel as their pointers.
 *
 * Unpack: verify the size and digest, fetch the snapshot from the bundle,
 * refuse a symlink or submodule the moved commits add, make a worktree on a
 * new branch at the source's HEAD (without a checkout) and write the
 * snapshot's files into it. Every change arrives unstaged; untracked files
 * stay untracked. No setup script runs, and hooks point at a folder that does
 * not exist.
 */
import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { CHAT_MOVE_BUNDLE_MAX_BYTES, isMoveId, isSafeRelativePath } from '@shared/chat-move'
import { scrubGitEnv } from '../git/checkpoint'
import { resolveSessionWorktreePath } from '../git/worktree-paths'

const execFileP = promisify(execFile)

export type GitRun = (args: string[], cwd: string, env?: NodeJS.ProcessEnv) => Promise<string>

const SNAPSHOT_IDENTITY: NodeJS.ProcessEnv = {
  GIT_AUTHOR_NAME: 'Switchboard',
  GIT_AUTHOR_EMAIL: 'move@switchboard.invalid',
  GIT_COMMITTER_NAME: 'Switchboard',
  GIT_COMMITTER_EMAIL: 'move@switchboard.invalid',
}

export const defaultGitRun: GitRun = async (args, cwd, env) => {
  const res = await execFileP('git', args, {
    cwd,
    timeout: 120_000,
    maxBuffer: 64 * 1024 * 1024,
    env: { ...scrubGitEnv(process.env), GIT_TERMINAL_PROMPT: '0', ...env },
    windowsHide: true,
  })
  return res.stdout
}

export class MoveBundleError extends Error {
  constructor(
    readonly code: 'too_large' | 'unsafe_entry' | 'missing_commits' | 'no_commits' | 'digest' | 'invalid',
    message: string,
  ) {
    super(message)
  }
}

export interface PackedBundle {
  bundle: Buffer
  sha256: string
  /** The source's HEAD: the moved worktree's branch starts here. */
  headSha: string
  snapshotSha: string
  /** The branch the source was on, null when detached. */
  sourceBranch: string | null
}

function mib(bytes: number): string {
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
}

/** More moved commits than this is refused rather than scanned in part. */
export const MOVE_MAX_COMMITS = 2000

/** A hooks folder that never exists: no hook of the repository runs during a move. */
function noHooks(dir: string): string[] {
  return ['-c', `core.hooksPath=${join(dir, 'no-hooks')}`]
}

/**
 * The refusal for what the commits `tip` adds over `exclude` (each commit
 * against its parents, merges included), or null. One `git log`, so every
 * commit is read whatever their number.
 */
async function movedCommitsProblem(run: GitRun, cwd: string, tip: string, exclude: string[]): Promise<string | null> {
  const count = Number((await run(['rev-list', '--count', tip, '--not', ...exclude], cwd)).trim())
  if (count > MOVE_MAX_COMMITS) return `The move would carry ${count} commits; push them first.`
  if (count === 0) return null
  const raw = await run(['log', '--raw', '-r', '-z', '-m', '--no-abbrev', '--format=', tip, '--not', ...exclude], cwd)
  const unsafe = unsafeBundleEntries(raw)
  return unsafe.length > 0
    ? `Symlinks and submodules cannot move: ${unsafe.slice(0, 3).join(', ')}${unsafe.length > 3 ? ', ...' : ''}`
    : null
}

/**
 * Entries a moved commit adds that the target must refuse: symlinks (120000),
 * submodules (160000) and paths that leave the tree. Input is
 * raw `-z` output of `git log --raw` or `git diff-tree`.
 */
export function unsafeBundleEntries(raw: string): string[] {
  const parts = raw.split('\0')
  const bad: string[] = []
  for (let i = 0; i < parts.length; i++) {
    const head = parts[i].replace(/^\s+/, '')
    if (!head.startsWith(':')) continue
    const [, newMode] = head.slice(1).split(' ')
    const status = head.split(' ').pop() ?? ''
    const path = parts[i + 1] ?? ''
    // Renames and copies carry two paths.
    const second = /^[RC]/.test(status) ? (parts[i + 2] ?? '') : null
    i += second === null ? 1 : 2
    const target = second ?? path
    if (status.startsWith('D')) continue
    if (newMode === '120000' || newMode === '160000' || !isSafeRelativePath(target)) bad.push(target)
  }
  return bad
}

export async function packWorktree(
  cwd: string,
  moveId: string,
  opts: { capBytes?: number; run?: GitRun } = {},
): Promise<PackedBundle> {
  if (!isMoveId(moveId)) throw new MoveBundleError('invalid', 'invalid move id')
  const run = opts.run ?? defaultGitRun
  const cap = opts.capBytes ?? CHAT_MOVE_BUNDLE_MAX_BYTES
  let headSha: string
  try {
    headSha = (await run(['rev-parse', '--verify', 'HEAD'], cwd)).trim()
  } catch {
    throw new MoveBundleError('no_commits', 'This repository has no commits yet, so its changes cannot move.')
  }
  const sourceBranch = (await run(['symbolic-ref', '--short', '-q', 'HEAD'], cwd).catch(() => '')).trim() || null
  const dir = await mkdtemp(join(tmpdir(), 'sb-move-'))
  const ref = `refs/switchboard/move/${moveId}`
  try {
    const env = { GIT_INDEX_FILE: join(dir, 'index'), ...SNAPSHOT_IDENTITY }
    await run(['read-tree', headSha], cwd, env)
    await run(['add', '-A'], cwd, env)
    const tree = (await run(['write-tree'], cwd, env)).trim()
    const snapshotSha = (
      await run(['commit-tree', tree, '-p', headSha, '-m', `Switchboard move ${moveId}`], cwd, env)
    ).trim()
    const problem = await movedCommitsProblem(run, cwd, snapshotSha, ['--remotes'])
    if (problem) throw new MoveBundleError('unsafe_entry', problem)
    await run(['update-ref', ref, snapshotSha], cwd)
    const file = join(dir, 'move.bundle')
    try {
      await run(['bundle', 'create', file, ref, '--not', '--remotes'], cwd)
    } finally {
      await run(['update-ref', '-d', ref], cwd).catch(() => '')
    }
    const size = (await stat(file)).size
    if (size > cap) {
      throw new MoveBundleError(
        'too_large',
        `The git changes are ${mib(size)}, over the ${mib(cap)} a move carries. Push or commit less, then move again.`,
      )
    }
    const bundle = await readFile(file)
    return {
      bundle,
      sha256: createHash('sha256').update(bundle).digest('hex'),
      headSha,
      snapshotSha,
      sourceBranch,
    }
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

export interface UnpackedWorktree {
  worktreePath: string
  branch: string
}

async function branchExists(run: GitRun, repo: string, branch: string): Promise<boolean> {
  try {
    await run(['rev-parse', '--verify', '-q', `refs/heads/${branch}`], repo)
    return true
  } catch {
    return false
  }
}

export async function unpackIntoWorktree(input: {
  repoRoot: string
  bundle: Buffer
  sha256: string
  moveId: string
  branchHint: string
  userDataDir: string
  run?: GitRun
  capBytes?: number
}): Promise<UnpackedWorktree> {
  const run = input.run ?? defaultGitRun
  const cap = input.capBytes ?? CHAT_MOVE_BUNDLE_MAX_BYTES
  if (!isMoveId(input.moveId)) throw new MoveBundleError('invalid', 'invalid move id')
  if (input.bundle.length > cap) {
    throw new MoveBundleError('too_large', `The bundle is ${mib(input.bundle.length)}, over the ${mib(cap)} limit.`)
  }
  if (createHash('sha256').update(input.bundle).digest('hex') !== input.sha256) {
    throw new MoveBundleError('digest', 'The bundle did not arrive intact.')
  }
  const dir = await mkdtemp(join(tmpdir(), 'sb-move-in-'))
  const file = join(dir, 'move.bundle')
  const incoming = `refs/switchboard/move-in/${input.moveId}`
  try {
    await writeFile(file, input.bundle)
    try {
      await run(['bundle', 'verify', '-q', file], input.repoRoot)
    } catch {
      // The target clone may be behind its remote: fetch once and check again.
      await run(['fetch', '--quiet', '--all'], input.repoRoot).catch(() => '')
      try {
        await run(['bundle', 'verify', '-q', file], input.repoRoot)
      } catch {
        throw new MoveBundleError(
          'missing_commits',
          'This copy of the repository lacks commits the move builds on. Push them on the source, or fetch here, and move again.',
        )
      }
    }
    await run(
      ['fetch', '--quiet', '--no-tags', file, `refs/switchboard/move/${input.moveId}:${incoming}`],
      input.repoRoot,
    )
    try {
      const snapshot = (await run(['rev-parse', '--verify', incoming], input.repoRoot)).trim()
      const parent = (await run(['rev-parse', '--verify', `${snapshot}^1`], input.repoRoot)).trim()
      const problem = await movedCommitsProblem(run, input.repoRoot, snapshot, ['--branches', '--remotes', '--tags'])
      if (problem) throw new MoveBundleError('unsafe_entry', problem)
      const base = `moved/${
        input.branchHint
          .replace(/[^A-Za-z0-9._-]+/g, '-')
          .replace(/^-+|-+$/g, '')
          .slice(0, 40) || 'chat'
      }`
      let branch = base
      for (let n = 2; await branchExists(run, input.repoRoot, branch); n++) branch = `${base}-${n}`
      const worktreePath = resolveSessionWorktreePath({
        userDataDir: input.userDataDir,
        projectPath: input.repoRoot,
        branch,
      })
      // No checkout, so no post-checkout hook: a tracked hooks folder would
      // otherwise run a script the moved commits brought.
      await run(
        [...noHooks(dir), 'worktree', 'add', '--quiet', '--no-checkout', '-b', branch, worktreePath, parent],
        input.repoRoot,
      )
      // Write the snapshot's files, then reset the index to HEAD: every
      // change (deletions included) is left unstaged.
      await run([...noHooks(dir), 'read-tree', '-u', '--reset', snapshot], worktreePath)
      await run([...noHooks(dir), 'reset', '-q'], worktreePath)
      return { worktreePath, branch }
    } finally {
      await run(['update-ref', '-d', incoming], input.repoRoot).catch(() => '')
    }
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}
