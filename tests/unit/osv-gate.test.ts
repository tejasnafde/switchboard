import { describe, expect, it } from 'vitest'
import { findings } from '../../scripts/osv-gate.mjs'

const report = (vulns: { id: string; aliases?: string[] }[]) => ({
  results: [
    {
      source: { path: '/src/package-lock.json' },
      packages: [{ package: { name: 'left-pad', version: '1.0.0' }, vulnerabilities: vulns }],
    },
  ],
})

describe('osv-gate findings', () => {
  it('marks a MAL- id or alias as malicious and nothing else', () => {
    const rows = findings(
      report([{ id: 'GHSA-xxxx' }, { id: 'MAL-2026-1' }, { id: 'GHSA-yyyy', aliases: ['MAL-2026-2'] }]),
    )
    expect(rows.map((r) => [r.id, r.malicious])).toEqual([
      ['GHSA-xxxx', false],
      ['MAL-2026-1', true],
      ['GHSA-yyyy', true],
    ])
    expect(rows[0]).toMatchObject({ name: 'left-pad', version: '1.0.0', source: '/src/package-lock.json' })
  })

  it('reads an empty report as no findings', () => {
    expect(findings({})).toEqual([])
  })
})
