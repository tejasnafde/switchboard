import { describe, expect, it } from 'vitest'
import { ciScope, testPlatforms } from '../../scripts/ci-scope.mjs'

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

describe('testPlatforms', () => {
  const oses = (event: string, labels: string[] | null) => {
    const { full, matrix } = testPlatforms({ event, labels })
    return { full, oses: [...new Set(matrix.include.map((r: { os: string }) => r.os))] }
  }
  const all = ['ubuntu-latest', 'macos-15', 'windows-latest']

  it('runs only the Linux rows on a pull request without the full-ci label', () => {
    expect(oses('pull_request', ['bug'])).toEqual({ full: false, oses: ['ubuntu-latest'] })
    expect(testPlatforms({ event: 'pull_request', labels: [] }).matrix.include).toHaveLength(2)
  })

  it('runs every platform on a pull request with the full-ci label', () => {
    expect(oses('pull_request', ['full-ci'])).toEqual({ full: true, oses: all })
  })

  it('runs every platform on a push, a workflow_call from release.yml and a dispatch', () => {
    // A called workflow sees the caller's event: release.yml runs on push and workflow_dispatch.
    for (const event of ['push', 'workflow_dispatch']) expect(oses(event, null)).toEqual({ full: true, oses: all })
    expect(testPlatforms({ event: 'push', labels: null }).matrix.include).toHaveLength(6)
  })
})
