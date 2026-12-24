import { execFileSync } from 'node:child_process'
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  realpathSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('../../src/main/launch-config/launch-config-store', () => ({ readLaunchConfig: () => null }))
// No package manager on the PATH: an install that a test reaches fails at once.
vi.mock('../../src/main/shell-env', () => ({ childProcessEnv: () => ({ PATH: '/nonexistent' }) }))

import {
  checkChildDeps,
  depsBriefLine,
  depsRule,
  depsSummary,
  frozenInstallCommand,
  linkedDependencyAt,
  npmTreeMatches,
  packagesKey,
  ownChildDeps,
  planChildDeps,
  prepareChildDeps,
  trackDependencyLinks,
  untrackDependencyLinks,
  type DepsFolderFacts,
} from '../../src/main/hub/hub-deps'
import { readLinkManifest } from '../../src/main/git/dependency-links'
import { removeWorktree } from '../../src/main/worktree'

const facts = (extra: Partial<DepsFolderFacts> = {}): DepsFolderFacts => ({
  setting: 'link',
  platform: 'darwin',
  extra: false,
  installScript: false,
  workspaces: false,
  hasLockfile: true,
  baseMatches: true,
  installedMatches: true,
  donor: null,
  ...extra,
})

describe('depsRule (L1 to L5)', () => {
  it('links a plain npm folder whose base and installed tree match', () => {
    expect(depsRule(facts())).toEqual({ mode: 'link', reason: null })
    expect(depsRule(facts({ platform: 'linux', installedMatches: null }))).toEqual({ mode: 'link', reason: null })
  })

  it('moves down the chain for each rule', () => {
    expect(depsRule(facts({ installScript: true })).mode).toBe('clone')
    expect(depsRule(facts({ workspaces: true })).mode).toBe('clone')
    expect(depsRule(facts({ hasLockfile: false })).mode).toBe('clone')
    expect(depsRule(facts({ installedMatches: false })).mode).toBe('clone')
    expect(depsRule(facts({ baseMatches: false })).mode).toBe('install')
    expect(depsRule(facts({ platform: 'freebsd' })).mode).toBe('install')
  })

  it('clones from another worktree when the main checkout has other packages, never links to it', () => {
    for (const stale of [{ baseMatches: false }, { installedMatches: false }, { baseMatches: false, workspaces: true }])
      expect(depsRule(facts({ ...stale, donor: '/w' }))).toMatchObject({ mode: 'clone', from: '/w' })
    expect(depsRule(facts({ donor: '/w' }))).toEqual({ mode: 'link', reason: null })
    expect(depsRule(facts({ baseMatches: false, donor: '/w', platform: 'win32' })).mode).toBe('install')
    expect(depsRule(facts({ baseMatches: false, donor: '/w', setting: 'install' })).mode).toBe('install')
  })

  it('links on Windows, and installs where it would clone', () => {
    expect(depsRule(facts({ platform: 'win32' }))).toEqual({ mode: 'link', reason: null })
    expect(depsRule(facts({ platform: 'win32', workspaces: true })).mode).toBe('install')
    expect(depsRule(facts({ platform: 'win32', setting: 'clone' })).mode).toBe('install')
  })

  it('never goes above the setting', () => {
    expect(depsRule(facts({ setting: 'clone' })).mode).toBe('clone')
    expect(depsRule(facts({ setting: 'install' })).mode).toBe('install')
    expect(depsRule(facts({ setting: 'none' })).mode).toBe('none')
    expect(depsRule(facts({ setting: 'clone', baseMatches: false })).mode).toBe('install')
  })

  it('links a worktree.link path, or leaves it out', () => {
    expect(depsRule(facts({ extra: true })).mode).toBe('link')
    expect(depsRule(facts({ extra: true, platform: 'win32' })).mode).toBe('link')
    expect(depsRule(facts({ extra: true, platform: 'freebsd' })).mode).toBe('none')
    expect(depsRule(facts({ extra: true, setting: 'none' })).mode).toBe('none')
  })

  it('summarises a child by its heaviest folder', () => {
    expect(depsSummary([])).toBe('none')
    expect(depsSummary(['link', 'clone', 'link'])).toBe('clone')
    expect(depsSummary(['link', 'install'])).toBe('install')
  })
})

describe('frozenInstallCommand', () => {
  it('runs the package manager through a shell only on Windows', () => {
    expect(frozenInstallCommand('package-lock.json', 'darwin')).toEqual({ cmd: 'npm', args: ['ci'], shell: false })
    expect(frozenInstallCommand('pnpm-lock.yaml', 'win32')).toEqual({
      cmd: 'pnpm',
      args: ['install', '--frozen-lockfile'],
      shell: true,
    })
  })
})

describe('packagesKey', () => {
  const pkg = (extra: object) => packagesKey('package.json', JSON.stringify({ name: 'x', version: '1.0.0', ...extra }))
  it('ignores what does not decide the packages', () => {
    expect(pkg({ version: '2.0.0', scripts: { test: 'a' }, main: 'b.js' })).toBe(pkg({ scripts: { test: 'c' } }))
  })

  it('sees dependency fields, overrides, workspaces and install scripts', () => {
    for (const extra of [
      { dependencies: { a: '1' } },
      { devDependencies: { a: '1' } },
      { optionalDependencies: { a: '1' } },
      { peerDependencies: { a: '1' } },
      { overrides: { a: '1' } },
      { resolutions: { a: '1' } },
      { pnpm: { overrides: { a: '1' } } },
      { workspaces: ['p'] },
      { scripts: { postinstall: 'x' } },
    ])
      expect(pkg(extra)).not.toBe(pkg({}))
  })

  it("ignores the project's own version in an npm lockfile, and nothing else", () => {
    const lock = (version: string, a: string) =>
      packagesKey(
        'package-lock.json',
        JSON.stringify({ name: 'x', version, packages: { '': { version }, 'node_modules/a': { version: a } } }),
      )
    expect(lock('1.0.0', '1')).toBe(lock('1.0.1', '1'))
    expect(lock('1.0.0', '1')).not.toBe(lock('1.0.0', '2'))
  })

  it('compares a file it cannot parse, or another lockfile, as text', () => {
    expect(packagesKey('package.json', '{')).toBe('{')
    expect(packagesKey('yarn.lock', 'a@1:')).toBe('a@1:')
  })
})

describe('npmTreeMatches', () => {
  const lock = (pkgs: Record<string, object>) => JSON.stringify({ packages: { '': {}, ...pkgs } })
  it('matches when every installed and every required entry agree', () => {
    const l = lock({ 'node_modules/a': { version: '1.0.0' }, 'node_modules/b': { version: '2.0.0', optional: true } })
    expect(npmTreeMatches(l, lock({ 'node_modules/a': { version: '1.0.0' } }))).toBe(true)
    expect(npmTreeMatches(l, lock({ 'node_modules/a': { version: '1.0.1' } }))).toBe(false)
    expect(npmTreeMatches(l, lock({}))).toBe(false)
    expect(npmTreeMatches(l, '{')).toBe(false)
  })
})

describe('linkedDependencyAt', () => {
  afterEach(() => untrackDependencyLinks('child'))
  it('finds a path inside a tracked link and nothing outside', () => {
    trackDependencyLinks('child', '/repo/.switchboard/worktrees/c', {
      folders: [{ path: 'node_modules', pkgDir: '', mode: 'link', reason: null }],
    })
    expect(linkedDependencyAt('/repo/.switchboard/worktrees/c/node_modules/x/index.js')).toBe(
      resolve('/repo/.switchboard/worktrees/c/node_modules'),
    )
    expect(linkedDependencyAt('/repo/.switchboard/worktrees/c/src/a.ts')).toBeNull()
    expect(linkedDependencyAt('/repo/.switchboard/worktrees/c/node_modules_other')).toBeNull()
  })
})

describe('a child worktree with linked node_modules', () => {
  let main: string
  let wt: string
  let base: string
  const git = (cwd: string, ...args: string[]) =>
    execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
  const lockText = JSON.stringify({ packages: { '': {}, 'node_modules/a': { version: '1.0.0' } } })

  beforeEach(() => {
    main = realpathSync.native(mkdtempSync(join(tmpdir(), 'sb-hub-deps-')))
    git(main, 'init', '-q', '-b', 'main')
    git(main, 'config', 'user.email', 't@example.com')
    git(main, 'config', 'user.name', 'T')
    // A trailing slash pattern, as in this repo's own .gitignore: git does not apply it to a symlink.
    writeFileSync(join(main, '.gitignore'), 'node_modules/\napps/mobile/node_modules/\n.switchboard/\n')
    for (const dir of ['', 'apps/mobile']) {
      mkdirSync(join(main, dir, 'node_modules', 'a'), { recursive: true })
      writeFileSync(join(main, dir, 'package.json'), JSON.stringify({ name: dir || 'root' }))
      writeFileSync(join(main, dir, 'package-lock.json'), lockText)
      writeFileSync(join(main, dir, 'node_modules', '.package-lock.json'), lockText)
      writeFileSync(join(main, dir, 'node_modules', 'a', 'index.js'), 'module.exports = 1\n')
    }
    git(main, 'add', '-A')
    git(main, 'commit', '-q', '-m', 'init')
    base = git(main, 'rev-parse', 'HEAD')
    wt = join(main, '.switchboard', 'worktrees', 'child')
    git(main, 'worktree', 'add', '-q', '-b', 'hub/child', wt, base)
  })

  afterEach(() => {
    rmSync(main, { recursive: true, force: true })
  })

  it('links both folders, keeps git status clean, and the child reads through the link', async () => {
    const plans = await planChildDeps(main, base, 'link', 'darwin')
    expect(plans.map((p) => [p.path, p.mode])).toEqual([
      ['node_modules', 'link'],
      ['apps/mobile/node_modules', 'link'],
    ])
    const state = await prepareChildDeps(main, wt, plans)
    expect(state.folders.every((f) => f.mode === 'link')).toBe(true)
    expect(lstatSync(join(wt, 'apps/mobile/node_modules')).isSymbolicLink()).toBe(true)
    expect(readFileSync(join(wt, 'node_modules/a/index.js'), 'utf8')).toContain('module.exports')
    expect(git(wt, 'status', '--porcelain')).toBe('')
    expect(depsBriefLine(state)).toContain('own_dependencies')
    expect(await checkChildDeps(wt, state)).toEqual([])
  })

  it('reports an install through the link and a changed lockfile', async () => {
    const state = await prepareChildDeps(main, wt, await planChildDeps(main, base, 'link', 'darwin'))
    writeFileSync(join(wt, 'node_modules', '.package-lock.json'), '{"changed":true}')
    writeFileSync(join(wt, 'apps/mobile/package-lock.json'), '{"changed":true}')
    const problems = await checkChildDeps(wt, state)
    expect(problems).toEqual([
      'the packages in node_modules were installed or removed',
      'the lockfile next to apps/mobile/node_modules changed',
    ])
  })

  it('removes the worktree and leaves the main checkout node_modules intact', async () => {
    await prepareChildDeps(main, wt, await planChildDeps(main, base, 'link', 'darwin'))
    await removeWorktree(main, wt)
    expect(existsSync(wt)).toBe(false)
    expect(readFileSync(join(main, 'node_modules/a/index.js'), 'utf8')).toContain('module.exports')
    expect(readFileSync(join(main, 'apps/mobile/node_modules/a/index.js'), 'utf8')).toContain('module.exports')
  })

  it('does not link when the lockfile at the base differs from the main checkout', async () => {
    writeFileSync(join(main, 'package-lock.json'), JSON.stringify({ packages: { '': {}, 'node_modules/b': {} } }))
    const plans = await planChildDeps(main, base, 'link', 'darwin')
    expect(plans.find((p) => p.path === 'node_modules')?.mode).toBe('install')
    expect(plans.find((p) => p.path === 'apps/mobile/node_modules')?.mode).toBe('link')
  })

  it('still links when only a script or the version changed since the base', async () => {
    writeFileSync(join(main, 'package.json'), JSON.stringify({ name: 'root', version: '2.0.0', scripts: { t: 'x' } }))
    writeFileSync(join(main, 'package-lock.json'), JSON.stringify({ version: '2.0.0', ...JSON.parse(lockText) }))
    expect((await planChildDeps(main, base, 'link', 'darwin')).map((p) => p.mode)).toEqual(['link', 'link'])
  })

  describe('when the main checkout has other packages', () => {
    let donor: string
    const rootPlan = async () =>
      (await planChildDeps(main, base, 'link', 'darwin')).find((p) => p.path === 'node_modules')!
    const installTree = (at: string, installed = lockText) => {
      mkdirSync(join(at, 'node_modules', 'a'), { recursive: true })
      writeFileSync(join(at, 'node_modules', '.package-lock.json'), installed)
      writeFileSync(join(at, 'node_modules', 'a', 'package.json'), '{"version":"1.0.0"}')
      writeFileSync(join(at, 'node_modules', 'a', 'index.js'), 'donor')
    }

    beforeEach(() => {
      const other = JSON.stringify({ packages: { '': {}, 'node_modules/a': { version: '2.0.0' } } })
      writeFileSync(join(main, 'package-lock.json'), other)
      writeFileSync(join(main, 'node_modules', '.package-lock.json'), other)
      donor = join(main, '.switchboard', 'worktrees', 'donor')
      git(main, 'worktree', 'add', '-q', '-b', 'hub/donor', donor, base)
    })

    it.runIf(process.platform === 'darwin')('copies from a worktree with exactly the base packages', async () => {
      installTree(donor)
      mkdirSync(join(donor, 'node_modules.sb-clone-dead'))
      const plan = await rootPlan()
      expect(plan).toMatchObject({ mode: 'clone', from: donor })
      const state = await prepareChildDeps(main, wt, [plan])
      expect(state.folders[0]?.mode).toBe('clone')
      expect(depsBriefLine(state)).toContain('Native modules')
      expect(lstatSync(join(wt, 'node_modules')).isSymbolicLink()).toBe(false)
      expect(readdirSync(wt).filter((n) => n.startsWith('node_modules'))).toEqual(['node_modules'])
      await removeWorktree(main, donor, { force: true })
      expect(readFileSync(join(wt, 'node_modules/a/index.js'), 'utf8')).toBe('donor')
    })

    it('copies for a main checkout that pulled and did not install', async () => {
      installTree(donor)
      writeFileSync(join(main, 'package-lock.json'), lockText)
      expect(await rootPlan()).toMatchObject({ mode: 'clone', from: donor })
    })

    it('installs when no worktree has the packages', async () => {
      expect((await rootPlan()).mode).toBe('install') // not installed there
      installTree(donor, JSON.stringify({ packages: { 'node_modules/a': { version: '1.0.1' } } }))
      expect((await rootPlan()).mode).toBe('install') // installed something else
      installTree(donor)
      writeFileSync(join(donor, 'package-lock.json'), JSON.stringify({ packages: { 'node_modules/b': {} } }))
      expect((await rootPlan()).mode).toBe('install') // another lockfile
    })

    it('never copies through a link, or from a worktree git is still making or has locked', async () => {
      symlinkSync(join(main, 'node_modules'), join(donor, 'node_modules'), 'junction')
      writeFileSync(join(main, 'node_modules', '.package-lock.json'), lockText)
      expect((await rootPlan()).mode).toBe('install')
      unlinkSync(join(donor, 'node_modules'))
      installTree(donor)
      git(main, 'worktree', 'lock', '--reason', 'initializing', donor)
      expect((await rootPlan()).mode).toBe('install')
    })

    it.runIf(process.platform === 'darwin')('drops a copy that is not whole, and installs', async () => {
      installTree(donor)
      const plan = await rootPlan()
      rmSync(join(donor, 'node_modules', 'a'), { recursive: true }) // its removal began after the plan
      const state = await prepareChildDeps(main, wt, [plan])
      expect(state.folders[0]).toMatchObject({
        mode: 'none',
        reason: expect.stringContaining('npm ci failed'),
      })
      expect(existsSync(join(wt, 'node_modules'))).toBe(false)
    })
  })

  it('never deletes a real folder to make room for a link', async () => {
    mkdirSync(join(wt, 'node_modules'))
    writeFileSync(join(wt, 'node_modules', 'mine.txt'), 'x')
    const state = await prepareChildDeps(main, wt, [{ path: 'node_modules', pkgDir: null, mode: 'link', reason: null }])
    expect(state.folders[0]?.mode).toBe('none')
    expect(readFileSync(join(wt, 'node_modules', 'mine.txt'), 'utf8')).toBe('x')
  })

  // The fixture's relative symlink needs admin rights on Windows.
  it.skipIf(process.platform === 'win32')('refuses a link whose parent resolves into the main checkout', async () => {
    mkdirSync(join(main, 'packages', 'p'), { recursive: true })
    mkdirSync(join(main, 'node_modules', '@s'))
    symlinkSync('../../packages/p', join(main, 'node_modules', '@s', 'p'))
    const state = await prepareChildDeps(main, wt, [
      { path: 'node_modules', pkgDir: '', mode: 'link', reason: null },
      { path: 'node_modules/@s/p', pkgDir: null, mode: 'link', reason: null },
    ])
    expect(state.folders.map((f) => f.mode)).toEqual(['link', 'none'])
    expect(readlinkSync(join(main, 'node_modules', '@s', 'p'))).toBe('../../packages/p')
  })

  it.runIf(process.platform === 'darwin')('own_dependencies swaps a link for a clone', async () => {
    const state = await prepareChildDeps(main, wt, await planChildDeps(main, base, 'link', 'darwin'))
    const owned = await ownChildDeps(main, wt, state)
    expect(owned.state.folders.map((f) => f.mode)).toEqual(['clone', 'clone'])
    expect(lstatSync(join(wt, 'node_modules')).isSymbolicLink()).toBe(false)
    expect(readFileSync(join(wt, 'node_modules/a/index.js'), 'utf8')).toContain('module.exports')
    expect(await readLinkManifest(wt)).toEqual([])
    writeFileSync(join(wt, 'node_modules/a/index.js'), 'changed')
    expect(readFileSync(join(main, 'node_modules/a/index.js'), 'utf8')).toContain('module.exports')
  })
})
