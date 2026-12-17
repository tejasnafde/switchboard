import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { discoverNotebooks } from '../../src/main/notebooks/discover'

const dirs: string[] = []
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
})

function tree(files: string[]): string {
  const root = mkdtempSync(join(tmpdir(), 'sb-nb-discover-'))
  dirs.push(root)
  for (const f of files) {
    mkdirSync(join(root, f, '..'), { recursive: true })
    writeFileSync(join(root, f), '{}')
  }
  return root
}

describe('discoverNotebooks', () => {
  it('finds notebooks and skips dependency and hidden folders', () => {
    const root = tree(['a.ipynb', 'src/b.ipynb', 'node_modules/x/c.ipynb', '.cache/d.ipynb', 'build/e.ipynb'])
    expect(discoverNotebooks(root)).toEqual(['a.ipynb', 'src/b.ipynb'])
  })

  // A chat opened on a folder of many projects walked every folder under it
  // on the main thread at session start (17k folders, 0.5 to 4 s).
  it('stops after a folder budget, so a huge folder cannot stall session start', () => {
    const root = tree(['a.ipynb', 'sub/b.ipynb'])
    expect(discoverNotebooks(root, { maxDirs: 1 })).toEqual(['a.ipynb'])
    expect(discoverNotebooks(root)).toEqual(['a.ipynb', 'sub/b.ipynb'])
  })
})
