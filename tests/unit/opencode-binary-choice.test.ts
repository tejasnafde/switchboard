import { describe, expect, it } from 'vitest'
import { resolveOpencodePath } from '../../src/main/provider/adapters/opencode/env'
import { parseOpencodeVersion } from '../../src/main/provider/adapters/opencode/version'

const NVM = '/Users/me/.nvm/versions/node/v22.1.0/bin'

function lookup(installed: Record<string, string | null>, pathDirs: string[], maxMajor = 1) {
  return resolveOpencodePath({
    home: '/Users/me',
    pathDirs,
    isExecutable: (p) => p in installed,
    versionOf: (p) => (installed[p] ? parseOpencodeVersion(installed[p]!) : null),
    maxMajor,
  })
}

describe('resolveOpencodePath', () => {
  it('prefers a newer opencode on the login-shell PATH over an older Homebrew one', () => {
    const installed = { '/opt/homebrew/bin/opencode': '1.18.33', [`${NVM}/opencode`]: '1.19.6' }
    expect(lookup(installed, [NVM, '/opt/homebrew/bin'])).toBe(`${NVM}/opencode`)
    // Order alone does not decide: Homebrew first on PATH still loses to the newer one.
    expect(lookup(installed, ['/opt/homebrew/bin', NVM])).toBe(`${NVM}/opencode`)
  })

  it('compares versions numerically, not as text', () => {
    const installed = { '/opt/homebrew/bin/opencode': '1.9.0', [`${NVM}/opencode`]: '1.10.0' }
    expect(lookup(installed, [])).toBe('/opt/homebrew/bin/opencode') // NVM is not on PATH, so not a candidate
    expect(lookup(installed, [NVM])).toBe(`${NVM}/opencode`)
  })

  it('skips a newer 2.x while only 1.x runs, and takes it when 2.x is allowed', () => {
    const installed = { '/opt/homebrew/bin/opencode': '1.18.33', '/Users/me/.opencode/bin/opencode': '2.0.29' }
    expect(lookup(installed, [])).toBe('/opt/homebrew/bin/opencode')
    expect(lookup(installed, [], 2)).toBe('/Users/me/.opencode/bin/opencode')
  })

  it('keeps PATH order for a single install or unreadable versions', () => {
    expect(lookup({ [`${NVM}/opencode`]: null }, [NVM])).toBe(`${NVM}/opencode`)
    expect(lookup({ [`${NVM}/opencode`]: null, '/opt/homebrew/bin/opencode': null }, [NVM])).toBe(`${NVM}/opencode`)
    expect(lookup({}, [NVM])).toBeNull()
  })
})
