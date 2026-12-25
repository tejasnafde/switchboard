import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import * as childProcess from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { readProjectIdentity, writeProjectAnchorFile } from '../../src/main/projects/project-identity'

vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>()
  const { promisify } = await import('node:util')
  const execFile = Object.assign(vi.fn(), { [promisify.custom]: vi.fn(promisify(actual.execFile)) })
  return { ...actual, execFile }
})

const gitReads = vi.mocked(promisify(childProcess.execFile))
const START = 1_800_000_000_000

describe('readProjectIdentity with useCache', () => {
  let root: string
  let project: string

  const git = (...args: string[]) => childProcess.execFileSync('git', ['-C', project, ...args], { stdio: 'pipe' })
  const read = () => readProjectIdentity(project, { useCache: true })

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'sb-project-identity-'))
    project = join(root, 'app')
    childProcess.execFileSync('git', ['init', '-q', project])
    vi.useFakeTimers({ toFake: ['Date'], now: START })
    gitReads.mockClear()
  })

  afterEach(() => {
    vi.useRealTimers()
    rmSync(root, { recursive: true, force: true })
  })

  it('spawns no git while the config file is unchanged, up to 5 minutes', async () => {
    git('remote', 'add', 'origin', 'https://github.com/acme/app.git')
    const first = await read()
    expect(first.originKey).toBe('github.com/acme/app')

    vi.setSystemTime(START + 5 * 60_000 - 1)
    expect(await read()).toEqual(first)
    expect(gitReads).toHaveBeenCalledTimes(1)

    vi.setSystemTime(START + 5 * 60_000)
    expect(await read()).toEqual(first)
    expect(gitReads).toHaveBeenCalledTimes(2)
  })

  it('shows an added and a removed remote on the next read', async () => {
    expect((await read()).originKey).toBeNull()
    git('remote', 'add', 'origin', 'https://github.com/acme/app.git')
    expect((await read()).originKey).toBe('github.com/acme/app')
    git('remote', 'remove', 'origin')
    expect((await read()).originKey).toBeNull()
  })

  it('shows an anchor file and then git init in a plain folder', async () => {
    rmSync(join(project, '.git'), { recursive: true })
    expect(await read()).toEqual({ canonicalKey: null, originKey: null, anchorId: null, isGit: false })
    const anchorId = await writeProjectAnchorFile(project)
    expect((await read()).anchorId).toBe(anchorId)
    git('init', '-q')
    expect(await read()).toEqual({ canonicalKey: null, originKey: null, anchorId: null, isGit: true })
  })

  it('retries a failed read after 10 seconds', async () => {
    git('remote', 'add', 'origin', 'https://github.com/acme/app.git')
    gitReads.mockRejectedValueOnce(new Error('timed out'))
    expect((await read()).originKey).toBeNull()

    vi.setSystemTime(START + 9_999)
    expect((await read()).originKey).toBeNull()
    expect(gitReads).toHaveBeenCalledTimes(1)

    vi.setSystemTime(START + 10_000)
    expect((await read()).originKey).toBe('github.com/acme/app')
  })

  it('keeps remotes for 10 seconds when .git is a file', async () => {
    git('init', '-q', '--separate-git-dir', join(root, 'app.git'))
    expect((await read()).originKey).toBeNull()
    git('remote', 'add', 'origin', 'https://github.com/acme/app.git')

    vi.setSystemTime(START + 9_999)
    expect((await read()).originKey).toBeNull()
    expect(gitReads).toHaveBeenCalledTimes(1)

    vi.setSystemTime(START + 10_000)
    expect((await read()).originKey).toBe('github.com/acme/app')
  })
})
