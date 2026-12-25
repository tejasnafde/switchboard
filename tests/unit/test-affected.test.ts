import { describe, expect, it } from 'vitest'
// @ts-expect-error - plain .mjs script without types
import { selectTests } from '../../scripts/test-affected.mjs'

const tests = [
  { path: 'tests/unit/a.test.ts', text: "import { a } from '../../src/main/a'" },
  { path: 'tests/unit/reads.test.ts', text: "readFileSync(join(root, 'src/main/window.ts'))" },
  { path: 'tests/unit/scans.test.ts', text: "readdirSync(join(root, 'src'))" },
  {
    path: 'tests/unit/temp.test.ts',
    text: "import { b } from '../../src/main/b'\nreaddirSync(tmp)\nalias: { '@shared': resolve('src/shared') }",
  },
]
const select = (changed: string[], exists = () => true) => selectTests(changed, tests, exists)

describe('selectTests', () => {
  it('follows a changed source file and adds the tests that scan source folders', () => {
    expect(select(['src/main/a.ts'])).toEqual({ all: false, files: ['src/main/a.ts', 'tests/unit/scans.test.ts'] })
  })

  it('adds a test that names the changed file, also when the file was deleted', () => {
    expect(select(['src/main/window.ts'], () => false).files).toEqual([
      'tests/unit/reads.test.ts',
      'tests/unit/scans.test.ts',
    ])
  })

  it('adds a test that imports a repo script, which may scan the sources itself', () => {
    const script = { path: 'tests/unit/asset.test.ts', text: "import { hash } from '../../scripts/build.mjs'" }
    expect(selectTests(['src/main/a.ts'], [script], () => true).files).toContain(script.path)
  })

  it('does not pass files vitest cannot import', () => {
    expect(select(['apps/android/Main.kt']).files).toEqual(['tests/unit/scans.test.ts'])
  })

  it.each(['package-lock.json', 'vitest.config.ts', 'tests/setup/x.ts', 'tests/unit/helpers/test-db.ts'])(
    'runs everything when %s changes',
    (file) => expect(select([file]).all).toBe(true),
  )

  it('selects nothing without changes', () => {
    expect(select([])).toEqual({ all: false, files: [] })
  })
})
