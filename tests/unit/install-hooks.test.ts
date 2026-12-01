import { resolve, join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { chooseHooksDir } from '../../scripts/install-hooks.mjs'

const repoRoot = resolve('/work/acme')
const commonDir = join(repoRoot, '.git')

describe('chooseHooksDir', () => {
  it('uses <common-dir>/hooks when core.hooksPath is unset', () => {
    const hooksDir = join(commonDir, 'hooks')
    expect(chooseHooksDir({ hooksDir, commonDir, repoRoot })).toEqual({ dir: hooksDir, redirected: false })
  })

  it('keeps a repo-relative .git/hooks setting', () => {
    const hooksDir = resolve(repoRoot, '.git/hooks')
    expect(chooseHooksDir({ hooksDir, commonDir, repoRoot })).toEqual({ dir: hooksDir, redirected: false })
  })

  it('keeps an absolute hooks path inside the repo', () => {
    const hooksDir = join(repoRoot, '.githooks')
    expect(chooseHooksDir({ hooksDir, commonDir, repoRoot })).toEqual({ dir: hooksDir, redirected: false })
  })

  it('never writes into an external hooks folder', () => {
    const hooksDir = resolve('/home/dev/.config/guard/hooks')
    expect(chooseHooksDir({ hooksDir, commonDir, repoRoot })).toEqual({
      dir: join(commonDir, 'hooks'),
      redirected: true,
    })
  })

  it('does not treat a sibling folder with the same prefix as inside', () => {
    const hooksDir = resolve('/work/acme-hooks')
    expect(chooseHooksDir({ hooksDir, commonDir, repoRoot }).redirected).toBe(true)
  })

  it('uses the main checkout hooks from a worktree whose .git is a file', () => {
    const worktree = join(repoRoot, '.switchboard', 'worktrees', 'demo')
    const hooksDir = join(commonDir, 'hooks')
    expect(chooseHooksDir({ hooksDir, commonDir, repoRoot: worktree })).toEqual({ dir: hooksDir, redirected: false })
  })

  it('redirects an external hooks path from a worktree to the common dir', () => {
    const worktree = resolve('/tmp/demo-worktree')
    const hooksDir = resolve('/home/dev/.config/guard/hooks')
    expect(chooseHooksDir({ hooksDir, commonDir, repoRoot: worktree })).toEqual({
      dir: join(commonDir, 'hooks'),
      redirected: true,
    })
  })
})
