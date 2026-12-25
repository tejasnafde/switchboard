import { describe, expect, it } from 'vitest'
import { parseCopiedPills, readableBody, withFreshIds } from '../../src/renderer/services/pill-clipboard'

const pill = { id: 'p1', kind: 'file' as const, label: 'a.ts (2-9)', content: 'the lines' }
const copied = { body: 'see [[pill:p1]] and [[pill:p1]]', pills: [pill] }

describe('copied composer chips', () => {
  it('reads as the labels in plain text', () => {
    expect(readableBody(copied.body, copied.pills)).toBe('see a.ts (2-9) and a.ts (2-9)')
  })

  it('round-trips, and gives a paste new ids', () => {
    const back = parseCopiedPills(JSON.stringify(copied))
    expect(back).toEqual(copied)
    expect(withFreshIds(back!, () => 'n1')).toEqual({
      body: 'see [[pill:n1]] and [[pill:n1]]',
      pills: [{ ...pill, id: 'n1' }],
    })
  })

  it('refuses anything that is not ours, and drops unknown fields', () => {
    for (const raw of ['', 'null', '{', '{"body":1,"pills":[]}', '{"body":"x","pills":[null]}'])
      expect(parseCopiedPills(raw)).toBeNull()
    expect(parseCopiedPills(JSON.stringify({ body: '', pills: [{ ...pill, kind: 'other' }] }))).toBeNull()
    expect(parseCopiedPills(JSON.stringify({ body: '', pills: [{ ...pill, attached: true }] }))?.pills).toEqual([pill])
  })
})
