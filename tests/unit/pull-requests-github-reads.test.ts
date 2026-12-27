/** GitHub reads that must not cut a long list short without saying so, against a fake gh. */
import { describe, expect, it, vi } from 'vitest'

vi.mock('../../src/main/logger', () => ({
  createMainLogger: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }),
}))
vi.mock('../../src/main/shell-env', () => ({ childProcessEnv: () => ({}) }))

import { GitHubProvider, type GhRunResult } from '../../src/main/pull-requests/github'
import type { RepoRef } from '../../src/shared/pull-requests'

const repo: RepoRef = { host: 'github', owner: 'acme', name: 'web-app' }
const ok = (body: unknown): GhRunResult => ({ stdout: JSON.stringify(body), stderr: '', code: 0 })
const pr = (number: number, login = 'someone') => ({
  number,
  title: `PR ${number}`,
  url: `https://github.com/acme/web-app/pull/${number}`,
  state: 'OPEN',
  isDraft: false,
  createdAt: '2026-12-01T00:00:00Z',
  updatedAt: '2026-12-01T00:00:00Z',
  mergedAt: null,
  mergeable: 'MERGEABLE',
  headRefName: 'topic',
  baseRefName: 'main',
  headRefOid: 'abc',
  isCrossRepository: false,
  additions: 1,
  deletions: 0,
  changedFiles: 1,
  author: { login, avatarUrl: '' },
  baseRef: null,
  reviewRequests: { nodes: [] },
  latestReviews: { nodes: [] },
  reviewThreads: { totalCount: 0, nodes: [] },
  commits: { nodes: [] },
})
const listing = (hasNextPage: boolean) =>
  ok({
    data: {
      viewer: { login: 'me' },
      r0: { open: { pageInfo: { hasNextPage }, nodes: [pr(900), pr(899)] }, merged: { nodes: [] } },
    },
  })

describe('the open pull requests of a busy repository', () => {
  it('asks for your own when the newest ones do not hold them all, each once', async () => {
    const run = vi.fn(async (args: string[]) =>
      args.some((a) => a.includes('involves:@me'))
        ? ok({
            data: {
              involved: { nodes: [pr(12, 'me'), pr(900)] },
              requested: { nodes: [pr(12, 'me')] },
              reviewed: { nodes: [] },
            },
          })
        : listing(true),
    )
    const [result] = await new GitHubProvider(run, 0).list([repo])
    expect(result.error).toBeNull()
    expect(result.prs.map((p) => p.ref.number)).toEqual([900, 899, 12])
    expect(run.mock.calls[1][0]).toContain('involved=repo:acme/web-app is:pr is:open involves:@me')
  })

  it('makes no second request when the first holds them all', async () => {
    const run = vi.fn(async () => listing(false))
    await new GitHubProvider(run, 0).list([repo])
    expect(run).toHaveBeenCalledTimes(1)
  })

  it('reports the repository when that second read fails, and keeps what it has', async () => {
    const run = vi.fn(async (args: string[]) =>
      args.some((a) => a.includes('involves:@me'))
        ? { stdout: '', stderr: 'HTTP 502: Bad Gateway', code: 1 }
        : listing(true),
    )
    const [result] = await new GitHubProvider(run, 0).list([repo])
    expect(result.error).not.toBeNull()
    expect(result.prs).toHaveLength(2)
  })
})

it('reads every page of a pull request with more than 300 files', async () => {
  const run = vi.fn(async (args: string[]) => {
    const page = Number(/[?&]page=(\d+)/.exec(args[1])![1])
    const count = page < 5 ? 100 : 20
    return ok(
      Array.from({ length: count }, (_, i) => ({
        filename: `src/${page}-${i}.ts`,
        status: 'modified',
        additions: 1,
        deletions: 0,
        changes: 1,
      })),
    )
  })
  const files = await new GitHubProvider(run, 0).files({ ...repo, number: 7 })
  expect(files).toHaveLength(420)
})
