import { describe, expect, it } from 'vitest'
import { desktopAffected } from '../../scripts/ci-scope.mjs'
import {
  newChangelogEntries,
  nextPatchVersion,
  planContinuousRelease,
  unreleasedSection,
} from '../../scripts/desktop-release.mjs'

const sha = 'a'.repeat(40)

describe('next patch version', () => {
  it('raises the patch of the latest release', () => {
    expect(nextPatchVersion('v0.9.139', [])).toBe('0.9.140')
    expect(nextPatchVersion('v1.0.0', [])).toBe('1.0.1')
    expect(nextPatchVersion('v0.9.9', [])).toBe('0.9.10')
  })
  // A release that failed after its tag, or a tag pushed by hand, must not be
  // overwritten by the next merge.
  it('steps over a tag that already exists', () => {
    expect(nextPatchVersion('v0.9.139', ['v0.9.140', 'v0.9.141'])).toBe('0.9.142')
    expect(nextPatchVersion('v0.9.139', ['v0.9.141'])).toBe('0.9.140')
    expect(nextPatchVersion('v0.9.139', ['v0.10.0', 'v1.0.0'])).toBe('0.9.140')
  })
  it.each(['0.9.139', 'v0.9', 'v0.9.139-rc1', 'latest', 'v01.2.3'])('refuses %j as the latest tag', (tag) => {
    expect(() => nextPatchVersion(tag, [])).toThrow('desktop version')
  })
})

const changelog = (unreleased: string) =>
  ['# Changelog', '', '## Unreleased', '', unreleased, '', '## 0.9.1 - 2026-01-01', '', '- older entry'].join('\n')

describe('release notes from the changelog', () => {
  it('reads the Unreleased section only', () => {
    expect(unreleasedSection(changelog('### Fixed\n- **A thing.** Detail.'))).toBe('### Fixed\n- **A thing.** Detail.')
    expect(unreleasedSection('# Changelog\n\n## 0.9.1\n\n- shipped')).toBe('')
  })

  // main keeps one Unreleased section for ever, because branch protection
  // refuses a commit from a workflow. Printing it whole would repeat every
  // older entry in every release.
  it('keeps only what the section gained since the released tag', () => {
    const before = changelog('### Fixed\n- **Old.** Shipped already.')
    const after = changelog('### Fixed\n- **New.** Lands now.\n- **Old.** Shipped already.')
    expect(newChangelogEntries(before, after)).toBe('### Fixed\n- **New.** Lands now.')
  })

  it('drops a heading whose entries all shipped', () => {
    const before = changelog('### Fixed\n- **Old.** Shipped already.\n\n### Added\n- **Also old.** Shipped.')
    const after = changelog('### Fixed\n- **Old.** Shipped already.\n\n### Added\n- **Fresh.** New.')
    expect(newChangelogEntries(before, after)).toBe('### Added\n- **Fresh.** New.')
  })

  it('is empty when nothing was added', () => {
    const same = changelog('### Fixed\n- **Old.** Shipped already.')
    expect(newChangelogEntries(same, same)).toBe('')
  })

  // A wrapped entry compared line by line loses its subject and publishes the
  // continuation on its own.
  it('compares whole entries, not single lines', () => {
    const before = changelog('### Fixed\n- **Old.** First line.\n  Second line.')
    const after = changelog('### Fixed\n- **Old.** First line.\n  Second line, rewritten.')
    expect(newChangelogEntries(before, after)).toBe('### Fixed\n- **Old.** First line.\n  Second line, rewritten.')
  })

  it('leaves a wrapped entry out when nothing in it changed', () => {
    const same = changelog('### Fixed\n- **Old.** First line.\n  Second line.')
    expect(newChangelogEntries(same, same)).toBe('')
  })

  it('keeps entries written before any heading', () => {
    expect(newChangelogEntries(changelog(''), changelog('- **Loose.** No heading.'))).toBe('- **Loose.** No heading.')
  })
})

describe('what deserves a desktop release', () => {
  it.each([
    ['src/main/index.ts'],
    ['resources/icons/switchboard-logo-1024.png'],
    ['package-lock.json'],
    ['electron-builder.signed.yml'],
    ['build/afterPack.js'],
    ['scripts/build-server.mjs'],
    ['LICENSE'],
    ['THIRD_PARTY_NOTICES.md'],
  ])('releases for %s', (path) => {
    expect(desktopAffected([path])).toBe(true)
  })

  it.each([
    ['CHANGELOG.md'],
    ['docs/releasing.md'],
    ['.github/workflows/ci.yml'],
    ['tests/unit/a.test.ts'],
    ['e2e/visual-regressions.e2e.mjs'],
    ['apps/mobile/app.json'],
    ['apps/android/build.gradle.kts'],
    ['scripts/ci-scope.mjs'],
    ['vitest.config.ts'],
    ['tsconfig.main.json'],
  ])('releases nothing for %s', (path) => {
    expect(desktopAffected([path])).toBe(false)
  })

  it('releases when one file in a documentation merge touches the app', () => {
    expect(desktopAffected(['docs/releasing.md', 'src/main/index.ts'])).toBe(true)
  })

  // The deny-list shape: a kind of file nobody listed costs a release rather
  // than being skipped by one.
  it('releases for a path it has never seen', () => {
    expect(desktopAffected(['newthing.conf'])).toBe(true)
  })
})

function github({
  latest = 'v0.9.139',
  tags = [] as string[],
  files = [] as string[],
  changelogs = {} as Record<string, string>,
}) {
  const calls: string[] = []
  return {
    calls,
    api: async (path: string) => {
      calls.push(path)
      if (path === 'releases/latest') return { tag_name: latest }
      if (path.startsWith('git/matching-refs/')) return tags.map((tag) => ({ ref: `refs/tags/${tag}` }))
      if (path.startsWith('compare/')) return { files: files.map((filename) => ({ filename })) }
      throw new Error(`Unexpected API request: ${path}`)
    },
    readChangelog: async (ref: string) => changelogs[ref] ?? changelog(''),
  }
}

describe('the plan a merge earns', () => {
  it('takes the next patch and the entries since the last tag', async () => {
    const gh = github({
      files: ['src/main/index.ts'],
      changelogs: {
        'v0.9.139': changelog('### Fixed\n- **Old.** Shipped.'),
        [sha]: changelog('### Fixed\n- **New.** Lands now.\n- **Old.** Shipped.'),
      },
    })
    expect(await planContinuousRelease({ api: gh.api, sha, readChangelog: gh.readChangelog })).toEqual({
      sha,
      version: '0.9.140',
      tag: 'v0.9.140',
      release: true,
      notes: '### Fixed\n- **New.** Lands now.',
      since: 'v0.9.139',
    })
    expect(gh.calls).toContain(`compare/v0.9.139...${sha}`)
  })

  it('releases nothing when no merged file can change the app', async () => {
    const gh = github({ files: ['docs/releasing.md', 'CHANGELOG.md', '.github/workflows/ci.yml'] })
    const plan = await planContinuousRelease({ api: gh.api, sha, readChangelog: gh.readChangelog })
    expect(plan.release).toBe(false)
    expect(plan.notes).toBe('')
    // Still names the version it would have taken, for the run summary.
    expect(plan.tag).toBe('v0.9.140')
  })

  // The compare API stops listing at 300 files.
  it('releases when the comparison is too long to read', async () => {
    const files = Array.from({ length: 300 }, (_, index) => `docs/${index}.md`)
    const gh = github({ files })
    expect((await planContinuousRelease({ api: gh.api, sha, readChangelog: gh.readChangelog })).release).toBe(true)
  })

  // Only the destination of a rename is listed as `filename`, so a packaged
  // file moved into docs/ would read as a documentation-only merge.
  it('reads both ends of a rename', async () => {
    const gh = github({})
    const api = async (path: string) =>
      path.startsWith('compare/')
        ? { files: [{ filename: 'docs/shell.md', previous_filename: 'resources/shell/profile.sh' }] }
        : gh.api(path)
    expect((await planContinuousRelease({ api, sha, readChangelog: gh.readChangelog })).release).toBe(true)
  })

  it('counts comparison entries, not the paths a rename doubles', async () => {
    const files = Array.from({ length: 299 }, (_, index) => ({
      filename: `docs/${index}.md`,
      previous_filename: `docs/old-${index}.md`,
    }))
    const gh = github({})
    const api = async (path: string) => (path.startsWith('compare/') ? { files } : gh.api(path))
    expect((await planContinuousRelease({ api, sha, readChangelog: gh.readChangelog })).release).toBe(false)
  })

  it('never reuses a tag left by an abandoned release', async () => {
    const gh = github({ tags: ['v0.9.139', 'v0.9.140'], files: ['src/main/index.ts'] })
    expect((await planContinuousRelease({ api: gh.api, sha, readChangelog: gh.readChangelog })).tag).toBe('v0.9.141')
  })

  it('trims notes that would not fit in a release body', async () => {
    const long = `- ${'x'.repeat(70_000)}`
    const gh = github({
      files: ['src/main/index.ts'],
      changelogs: { 'v0.9.139': changelog(''), [sha]: changelog(long) },
    })
    const plan = await planContinuousRelease({ api: gh.api, sha, readChangelog: gh.readChangelog })
    expect(plan.notes.length).toBeLessThan(61_000)
    expect(plan.notes).toContain('CHANGELOG.md has every entry')
  })
})
