/**
 * The Reviews list read: GitHub batches run a few at a time and keep their
 * order, and the service reads both hosts at once. No test reaches a real host.
 */
import { describe, expect, it, vi } from 'vitest'

vi.mock('../../src/main/logger', () => ({
  createMainLogger: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }),
}))
vi.mock('../../src/main/shell-env', () => ({ childProcessEnv: () => ({}) }))

import { GitHubProvider, type GhRunResult } from '../../src/main/pull-requests/github'
import { PrHostError, type PullRequestProvider, type RepoListResult } from '../../src/main/pull-requests/provider'
import { PullRequestService } from '../../src/main/pull-requests/service'
import type { PrHost, RepoRef } from '../../src/shared/pull-requests'

const repos = (count: number): RepoRef[] =>
  Array.from({ length: count }, (_, i) => ({ host: 'github', owner: 'acme', name: `repo-${i}` }))

const SERVER_ERROR: GhRunResult = { stdout: '', stderr: 'gh: HTTP 504', code: 1 }
const SIGNED_OUT: GhRunResult = { stdout: '', stderr: 'To get started with GitHub CLI, run: gh auth login', code: 4 }

const tick = () => new Promise((resolve) => setImmediate(resolve))

/** A gh whose list requests stay open until the test answers them. */
function heldGh() {
  const open: Array<{ names: string[]; answer: (res?: GhRunResult) => void }> = []
  const stats = { started: 0, most: 0 }
  const run = (args: string[]) =>
    new Promise<GhRunResult>((resolve) => {
      const names = [...args.join(' ').matchAll(/name: "([^"]+)"/g)].map((m) => m[1])
      const rows = names.map((_, i) => [`r${i}`, { open: { nodes: [] }, merged: { nodes: [] } }])
      const listed = { data: { viewer: { login: 'dev' }, ...Object.fromEntries(rows) } }
      const request = {
        names,
        answer: (res: GhRunResult = { stdout: JSON.stringify(listed), stderr: '', code: 0 }) => {
          open.splice(open.indexOf(request), 1)
          resolve(res)
        },
      }
      open.push(request)
      stats.started++
      stats.most = Math.max(stats.most, open.length)
    })
  return { provider: new GitHubProvider(run, 0), open, stats }
}

describe('GitHub list batches', () => {
  it('keeps the input order when batches finish out of order', async () => {
    const { provider, open, stats } = heldGh()
    const input = repos(22)
    const listed = provider.list(input)
    while (open.length > 0) {
      open[open.length - 1].answer()
      await tick()
    }
    expect((await listed).map((r) => r.repo)).toEqual(input)
    expect(stats).toEqual({ started: 6, most: 4 })
  })

  it('never has more than 4 requests open while batches split', async () => {
    const { provider, open, stats } = heldGh()
    const input = repos(24)
    const listed = provider.list(input)
    while (open.length > 0) {
      const request = open[0]
      request.answer(request.names.length > 1 ? SERVER_ERROR : undefined)
      await tick()
    }
    expect((await listed).map((r) => r.repo)).toEqual(input)
    expect(stats).toEqual({ started: 6 * 7, most: 4 })
  })

  it('rejects on a host-wide failure and starts no further batch', async () => {
    const { provider, open, stats } = heldGh()
    const listed = provider.list(repos(40))
    const rejected = expect(listed).rejects.toMatchObject({ error: { kind: 'token_rejected', host: 'github' } })
    open[1].answer(SIGNED_OUT)
    await rejected
    // One running batch lists and the others fail too: vitest fails the run on an unhandled rejection.
    open[0].answer()
    while (open.length > 0) open[0].answer(SIGNED_OUT)
    await tick()
    expect(stats.started).toBe(4)
  })
})

describe('listing both hosts', () => {
  const REMOTES: Record<string, string> = {
    '/p/bb': 'origin\tgit@bitbucket.org:acme/web-app.git (fetch)',
    '/p/gh': 'origin\thttps://github.com/acme/api.git (fetch)',
  }

  function heldHosts() {
    const held = {} as Record<PrHost, { resolve: () => void; reject: (err: unknown) => void }>
    const provider = (host: PrHost) =>
      ({
        host,
        list: (asked: RepoRef[]) =>
          new Promise<RepoListResult[]>((resolve, reject) => {
            held[host] = { resolve: () => resolve(asked.map((repo) => ({ repo, prs: [], error: null }))), reject }
          }),
      }) as unknown as PullRequestProvider
    const service = new PullRequestService({
      listProjects: () => Object.keys(REMOTES),
      readRemotes: async (path) => REMOTES[path],
      github: () => provider('github'),
      bitbucket: () => provider('bitbucket'),
      bitbucketState: () => ({ state: 'configured', email: 'dev@example.com' }),
    })
    return { service, held }
  }

  async function sourcesOf(listed: ReturnType<PullRequestService['list']>) {
    const res = await listed
    if (!res.ok) throw new Error(res.error.message)
    return res.data.sources.map((s) => [s.repo.host, s.error?.kind ?? null])
  }

  it('starts both before either finishes, and lists GitHub first', async () => {
    const { service, held } = heldHosts()
    const listed = service.list()
    await tick()
    expect(Object.keys(held).sort()).toEqual(['bitbucket', 'github'])
    held.bitbucket.resolve()
    await tick()
    held.github.resolve()
    expect(await sourcesOf(listed)).toEqual([
      ['github', null],
      ['bitbucket', null],
    ])
  })

  it.each(['github', 'bitbucket'] as const)('keeps the other host when %s fails', async (failing) => {
    const { service, held } = heldHosts()
    const listed = service.list()
    await tick()
    held[failing].reject(new PrHostError({ kind: 'offline', host: failing, message: 'offline' }))
    held[failing === 'github' ? 'bitbucket' : 'github'].resolve()
    expect(await sourcesOf(listed)).toEqual([
      ['github', failing === 'github' ? 'offline' : null],
      ['bitbucket', failing === 'bitbucket' ? 'offline' : null],
    ])
  })
})
