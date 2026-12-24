import { describe, expect, it } from 'vitest'
import { serverArchiveAffected, ciScope, testPlatforms } from '../../scripts/ci-scope.mjs'

describe('ciScope', () => {
  it('skips everything for a docs-only change', () => {
    expect(ciScope(['docs/plans/x.md', 'AGENTS.md', 'docs/mocks/landing.html'])).toEqual({
      code: false,
      visual: false,
      desktop: false,
    })
  })

  it('runs tests but not screenshots for Android, mobile and script changes', () => {
    expect(ciScope(['apps/android/app/build.gradle.kts'])).toEqual({ code: true, visual: false, desktop: false })
    expect(ciScope(['apps/mobile/src/lib/composer.ts'])).toEqual({ code: true, visual: false, desktop: false })
    expect(ciScope(['scripts/ci-scope.mjs'])).toEqual({ code: true, visual: false, desktop: false })
  })

  it('runs everything for a desktop source change, even beside docs', () => {
    expect(ciScope(['README.md', 'src/renderer/App.tsx'])).toEqual({ code: true, visual: true, desktop: true })
  })

  it('treats workflow files as code, since unit tests read them', () => {
    expect(ciScope(['.github/workflows/android-native-ci.yml']).code).toBe(true)
  })

  it('treats an unknown kind of file as code', () => {
    expect(ciScope(['some-new-config.toml']).code).toBe(true)
  })
})

describe('serverArchiveAffected', () => {
  it('builds the Windows server archive only for paths that can break it', () => {
    expect(serverArchiveAffected(['scripts/build-server-archive.mjs'])).toBe(true)
    expect(serverArchiveAffected(['package-lock.json'])).toBe(true)
    expect(serverArchiveAffected(['src/server/index.ts'])).toBe(true)
    expect(serverArchiveAffected(['src/main/machines/windows-remote.ts'])).toBe(true)
    expect(serverArchiveAffected(['src/renderer/App.tsx', 'docs/x.md'])).toBe(false)
  })
})

describe('testPlatforms', () => {
  const summary = (event: string, labels: string[] | null, callPlatforms = '') => {
    const { visual, matrix } = testPlatforms({ event, labels, callPlatforms })
    return { visual, oses: [...new Set(matrix.include.map((r: { os: string }) => r.os))] }
  }
  const all = ['ubuntu-latest', 'macos-15', 'windows-latest']

  it('runs every platform and no visual jobs on a pull request and a push to main', () => {
    expect(summary('pull_request', ['bug'])).toEqual({ visual: false, oses: all })
    expect(summary('push', null)).toEqual({ visual: false, oses: all })
  })

  it('runs visual jobs on a pull request with the visual label and on workflow_dispatch', () => {
    expect(summary('pull_request', ['visual'])).toEqual({ visual: true, oses: all })
    expect(summary('workflow_dispatch', null)).toEqual({ visual: true, oses: all })
  })

  it('leaves Linux out of a release-os call, and visual out of every call', () => {
    expect(summary('workflow_dispatch', null, 'release-os')).toEqual({
      visual: false,
      oses: ['macos-15', 'windows-latest'],
    })
    expect(summary('push', null, 'all')).toEqual({ visual: false, oses: all })
  })
})
