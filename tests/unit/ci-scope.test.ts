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
    const { full, visual, matrix } = testPlatforms({ event, labels, callPlatforms })
    return { full, visual, oses: [...new Set(matrix.include.map((r: { os: string }) => r.os))] }
  }
  const all = ['ubuntu-latest', 'macos-15', 'windows-latest']

  it('runs only the Linux rows and no visual jobs on a pull request without labels', () => {
    expect(summary('pull_request', ['bug'])).toEqual({ full: false, visual: false, oses: ['ubuntu-latest'] })
    expect(testPlatforms({ event: 'pull_request', labels: [] }).matrix.include).toHaveLength(2)
  })

  it('runs every test platform (without visual) on a pull request with the full-ci label', () => {
    expect(summary('pull_request', ['full-ci'])).toEqual({ full: true, visual: false, oses: all })
  })

  it('runs visual jobs only on a pull request with the visual label', () => {
    expect(summary('pull_request', ['visual'])).toEqual({ full: false, visual: true, oses: ['ubuntu-latest'] })
    expect(summary('pull_request', ['full-ci', 'visual'])).toEqual({ full: true, visual: true, oses: all })
  })

  it('runs only the Linux rows and no visual jobs on push to main', () => {
    expect(summary('push', null)).toEqual({ full: false, visual: false, oses: ['ubuntu-latest'] })
    expect(testPlatforms({ event: 'push', labels: null }).matrix.include).toHaveLength(2)
  })

  it('runs every platform and visual jobs on a direct CI workflow_dispatch', () => {
    expect(summary('workflow_dispatch', null)).toEqual({ full: true, visual: true, oses: all })
    expect(testPlatforms({ event: 'workflow_dispatch', labels: null }).matrix.include).toHaveLength(6)
  })

  it('runs macOS and Windows without visual on release workflow_call with release-os', () => {
    expect(summary('workflow_dispatch', null, 'release-os')).toEqual({
      full: true,
      visual: false,
      oses: ['macos-15', 'windows-latest'],
    })
    expect(
      testPlatforms({ event: 'workflow_dispatch', labels: null, callPlatforms: 'release-os' }).matrix.include,
    ).toHaveLength(4)
  })

  it('runs all platforms without visual on release workflow_call fallback with all', () => {
    expect(summary('push', null, 'all')).toEqual({ full: true, visual: false, oses: all })
    expect(testPlatforms({ event: 'push', labels: null, callPlatforms: 'all' }).matrix.include).toHaveLength(6)
  })
})
