#!/usr/bin/env node
// Installs Switchboard's git hooks. Runs automatically on `npm run setup`
// (scripts/install-native.mjs), or by the `prepare` lifecycle when install
// scripts are on.
//
// We copy (not symlink) so the hook works on Windows too, and so accidental
// edits to the installed hook don't silently propagate back to the repo.
//
// Idempotent: re-installing overwrites with the latest scripts/pre-commit.sh.
//
// A global `core.hooksPath` outside the repository belongs to the user (for
// example a guard hook that chains to the repo's own hook), so we never write
// there: the hook goes to `<git-common-dir>/hooks` instead.

import { copyFileSync, existsSync, chmodSync, mkdirSync, realpathSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { resolve, dirname, relative, isAbsolute, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

function isInside(base, target) {
  const rel = relative(base, target)
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel))
}

/**
 * Picks the folder for the repo's hooks. All paths must be absolute and
 * already normalised (realpath) by the caller. Returns the effective hooks
 * folder when it is inside the repo or its git common dir, else
 * `<commonDir>/hooks` with `redirected: true`.
 */
export function chooseHooksDir({ hooksDir, commonDir, repoRoot }) {
  if (isInside(commonDir, hooksDir) || isInside(repoRoot, hooksDir)) {
    return { dir: hooksDir, redirected: false }
  }
  return { dir: join(commonDir, 'hooks'), redirected: true }
}

function realOrSelf(p) {
  try {
    return realpathSync(p)
  } catch {
    // Not created yet (a fresh hooks folder): compare the path as given.
    return p
  }
}

function gitPath(repoRoot, args) {
  return resolve(repoRoot, execFileSync('git', args, { cwd: repoRoot, encoding: 'utf8' }).trim())
}

function main() {
  const here = dirname(fileURLToPath(import.meta.url))
  const repoRoot = realOrSelf(resolve(here, '..'))

  // Skip silently when not inside a git checkout (e.g. installed as a tarball
  // dependency).
  if (!existsSync(resolve(repoRoot, '.git'))) return

  // In a worktree `.git` is a file, and every worktree shares the main
  // checkout's hooks, so ask git where they live instead of assuming `.git/hooks`.
  let hooksDir
  let commonDir
  try {
    hooksDir = realOrSelf(gitPath(repoRoot, ['rev-parse', '--git-path', 'hooks']))
    commonDir = realOrSelf(gitPath(repoRoot, ['rev-parse', '--git-common-dir']))
  } catch (err) {
    console.error(`[install-hooks] could not locate the hooks directory: ${err}`)
    process.exit(1)
  }

  const { dir, redirected } = chooseHooksDir({ hooksDir, commonDir, repoRoot })
  if (redirected) {
    console.log(
      `[install-hooks] core.hooksPath (${hooksDir}) is outside the repo; left it alone, installing into ${dir}`,
    )
  }
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true })

  const src = resolve(here, 'pre-commit.sh')
  const dst = resolve(dir, 'pre-commit')

  if (!existsSync(src)) {
    console.error(`[install-hooks] missing source hook: ${src}`)
    process.exit(1)
  }

  copyFileSync(src, dst)
  chmodSync(dst, 0o755)
  console.log(`[install-hooks] pre-commit installed -> ${dst}`)
}

if (process.argv[1] && import.meta.url === pathToFileURL(realOrSelf(process.argv[1])).href) main()
