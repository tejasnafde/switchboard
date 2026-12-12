import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  splitSyntheticUserText,
  syntheticPartDetail,
  syntheticPartLabel,
  syntheticPartTone,
} from '../../src/shared/synthetic-message'

interface Case {
  id: string
  text: string
  expected: { rows: Array<{ label: string; tone: string; detail?: string }>; userText: string } | null
}

const cases = JSON.parse(
  readFileSync(join(__dirname, '../fixtures/synthetic-user-message-cases.json'), 'utf8'),
) as Case[]

// The Android port runs the same vectors (SyntheticUserMessageFixturesTest.kt).
describe('synthetic user message fixtures', () => {
  it.each(cases.map((c) => [c.id, c] as const))('%s', (_id, c) => {
    const split = splitSyntheticUserText(c.text)
    if (c.expected === null) {
      expect(split).toBeNull()
      return
    }
    expect(
      split?.parts.map((part) => {
        const detail = syntheticPartDetail(part)
        return { label: syntheticPartLabel(part), tone: syntheticPartTone(part), ...(detail ? { detail } : {}) }
      }),
    ).toEqual(c.expected.rows)
    expect(split?.userText).toBe(c.expected.userText)
  })
})
