import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import { packagesWithInstallScripts, unreviewed } from '../../scripts/install-native.mjs'

const root = resolve(__dirname, '../..')
const lock = (file: string) => JSON.parse(readFileSync(resolve(root, file), 'utf8'))

describe('install-script allowlist', () => {
  it('reads nested and scoped package names from a lockfile', () => {
    const names = packagesWithInstallScripts({
      packages: {
        '': { hasInstallScript: true },
        'node_modules/a': { hasInstallScript: true },
        'node_modules/b/node_modules/@s/c': { hasInstallScript: true },
        'node_modules/d': {},
      },
    })
    expect(names).toEqual(['@s/c', 'a'])
  })

  it.each(['package-lock.json', 'apps/mobile/package-lock.json'])(
    'reviews every package with an install script in %s',
    (file) => {
      expect(unreviewed(packagesWithInstallScripts(lock(file)))).toEqual([])
    },
  )

  it('keeps install scripts off for both packages', () => {
    for (const file of ['.npmrc', 'apps/mobile/.npmrc']) {
      expect(readFileSync(resolve(root, file), 'utf8')).toMatch(/^ignore-scripts=true$/m)
    }
  })
})
