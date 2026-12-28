import { execFileSync } from 'node:child_process'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
  unlinkSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  MoveBundleError,
  packWorktree,
  unpackIntoWorktree,
  unsafeBundleEntries,
} from '../../src/main/chat-move/git-bundle'
import { scrubGitEnv } from '../../src/main/git/checkpoint'

const env = {
  ...scrubGitEnv(process.env),
  GIT_AUTHOR_NAME: 't',
  GIT_AUTHOR_EMAIL: 't@example.com',
  GIT_COMMITTER_NAME: 't',
  GIT_COMMITTER_EMAIL: 't@example.com',
}

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
}

/** File text with CRLF read as LF: the target's own core.autocrlf decides the line endings (Windows). */
function text(path: string): string {
  return readFileSync(path, 'utf8').replace(/\r\n/g, '\n')
}

let root: string
let source: string
let target: string
let userData: string

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'sb-move-test-'))
  const remote = join(root, 'remote.git')
  source = join(root, 'source')
  target = join(root, 'target')
  userData = join(root, 'userdata')
  git(root, 'init', '-q', '--bare', '-b', 'main', remote)
  git(root, 'clone', '-q', remote, source)
  writeFileSync(join(source, 'a.txt'), 'one\n')
  writeFileSync(join(source, 'gone.txt'), 'bye\n')
  writeFileSync(join(source, '.gitignore'), 'secret.env\n')
  git(source, 'add', '-A')
  git(source, 'commit', '-q', '-m', 'base')
  git(source, 'push', '-q', 'origin', 'HEAD:main')
  git(root, 'clone', '-q', remote, target)
})

afterEach(() => {
  // Git can still be tidying a repository in the background, so a folder may refill mid-delete.
  rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
})

// Real git: each test runs a dozen git commands, which takes over 5 s on Windows.
describe('packWorktree and unpackIntoWorktree', { timeout: 60_000 }, () => {
  it('carries unpushed commits, edits, deletions and untracked files, never ignored ones', async () => {
    writeFileSync(join(source, 'b.txt'), 'committed but unpushed\n')
    git(source, 'add', 'b.txt')
    git(source, 'commit', '-q', '-m', 'local')
    writeFileSync(join(source, 'a.txt'), 'one\ntwo\n')
    git(source, 'add', 'a.txt')
    writeFileSync(join(source, 'new.txt'), 'untracked\n')
    unlinkSync(join(source, 'gone.txt'))
    writeFileSync(join(source, 'secret.env'), 'TOKEN=x\n')
    const statusBefore = git(source, 'status', '--porcelain')

    const packed = await packWorktree(source, 'mv_test0001')
    // The source's index, HEAD and refs are untouched.
    expect(git(source, 'status', '--porcelain')).toBe(statusBefore)
    expect(git(source, 'for-each-ref', 'refs/switchboard')).toBe('')

    const out = await unpackIntoWorktree({
      repoRoot: target,
      bundle: packed.bundle,
      sha256: packed.sha256,
      moveId: 'mv_test0001',
      branchHint: 'feature x',
      userDataDir: userData,
    })
    expect(out.branch).toBe('moved/feature-x')
    expect(text(join(out.worktreePath, 'a.txt'))).toBe('one\ntwo\n')
    expect(text(join(out.worktreePath, 'b.txt'))).toBe('committed but unpushed\n')
    expect(text(join(out.worktreePath, 'new.txt'))).toBe('untracked\n')
    expect(existsSync(join(out.worktreePath, 'gone.txt'))).toBe(false)
    expect(existsSync(join(out.worktreePath, 'secret.env'))).toBe(false)
    expect(git(out.worktreePath, 'rev-parse', 'HEAD').trim()).toBe(packed.headSha)
    const status = git(out.worktreePath, 'status', '--porcelain').split('\n').filter(Boolean).sort()
    expect(status).toEqual([' D gone.txt', ' M a.txt', '?? new.txt'])
    expect(git(target, 'for-each-ref', 'refs/switchboard')).toBe('')

    // A second move of the same branch name gets its own branch.
    const again = await packWorktree(source, 'mv_test0002')
    const second = await unpackIntoWorktree({
      repoRoot: target,
      bundle: again.bundle,
      sha256: again.sha256,
      moveId: 'mv_test0002',
      branchHint: 'feature x',
      userDataDir: userData,
    })
    expect(second.branch).toBe('moved/feature-x-2')
  })

  it('refuses a bundle over the cap on both ends', async () => {
    writeFileSync(join(source, 'big.bin'), Buffer.alloc(4096, 7))
    await expect(packWorktree(source, 'mv_test0003', { capBytes: 100 })).rejects.toMatchObject({ code: 'too_large' })
    const packed = await packWorktree(source, 'mv_test0003')
    await expect(
      unpackIntoWorktree({
        repoRoot: target,
        bundle: packed.bundle,
        sha256: packed.sha256,
        moveId: 'mv_test0003',
        branchHint: 'x',
        userDataDir: userData,
        capBytes: 100,
      }),
    ).rejects.toBeInstanceOf(MoveBundleError)
  })

  it('refuses a damaged bundle', async () => {
    writeFileSync(join(source, 'c.txt'), 'c\n')
    const packed = await packWorktree(source, 'mv_test0004')
    await expect(
      unpackIntoWorktree({
        repoRoot: target,
        bundle: packed.bundle,
        sha256: '0'.repeat(64),
        moveId: 'mv_test0004',
        branchHint: 'x',
        userDataDir: userData,
      }),
    ).rejects.toMatchObject({ code: 'digest' })
  })

  it.skipIf(process.platform === 'win32')('refuses a symlink the move adds', async () => {
    symlinkSync('/etc/passwd', join(source, 'link'))
    await expect(packWorktree(source, 'mv_test0005')).rejects.toMatchObject({ code: 'unsafe_entry' })
  })

  it.skipIf(process.platform === 'win32')(
    'refuses a symlink an unpushed commit added, even when a later one removed it',
    async () => {
      writeFileSync(join(source, 'one.txt'), '1\n')
      git(source, 'add', '-A')
      git(source, 'commit', '-q', '-m', 'one')
      symlinkSync('/etc/passwd', join(source, 'evil'))
      git(source, 'add', '-A')
      git(source, 'commit', '-q', '-m', 'link')
      git(source, 'rm', '-q', 'evil')
      git(source, 'commit', '-q', '-m', 'unlink')
      await expect(packWorktree(source, 'mv_test0007')).rejects.toMatchObject({ code: 'unsafe_entry' })
    },
  )

  it.skipIf(process.platform === 'win32')(
    'runs no hook of the target repository, even one the move brings',
    async () => {
      const marker = join(root, 'hook-ran')
      mkdirSync(join(source, '.githooks'))
      writeFileSync(join(source, '.githooks', 'post-checkout'), `#!/bin/sh\ntouch "${marker}"\n`)
      chmodSync(join(source, '.githooks', 'post-checkout'), 0o755)
      git(source, 'add', '-A')
      git(source, 'commit', '-q', '-m', 'hooks')
      git(target, 'config', 'core.hooksPath', '.githooks')
      const packed = await packWorktree(source, 'mv_test0008')
      const out = await unpackIntoWorktree({
        repoRoot: target,
        bundle: packed.bundle,
        sha256: packed.sha256,
        moveId: 'mv_test0008',
        branchHint: 'hooks',
        userDataDir: userData,
      })
      expect(existsSync(join(out.worktreePath, '.githooks', 'post-checkout'))).toBe(true)
      expect(existsSync(marker)).toBe(false)
    },
  )

  it('refuses a repository with no commits', async () => {
    const empty = join(root, 'empty')
    git(root, 'init', '-q', empty)
    await expect(packWorktree(empty, 'mv_test0006')).rejects.toMatchObject({ code: 'no_commits' })
  })
})

describe('unsafeBundleEntries', () => {
  it('flags symlinks, submodules and escaping paths, not deletions', () => {
    const raw = [
      ':000000 120000 0000000 1111111 A',
      'link',
      ':000000 160000 0000000 2222222 A',
      'sub',
      ':100644 000000 3333333 0000000 D',
      'was-link',
      ':100644 100644 4444444 5555555 R100',
      'old',
      '../escape',
      ':000000 100644 0000000 6666666 A',
      'ok.txt',
      '',
    ].join('\0')
    expect(unsafeBundleEntries(raw)).toEqual(['link', 'sub', '../escape'])
  })
})
