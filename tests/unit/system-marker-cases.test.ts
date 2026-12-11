import { describe, expect, it } from 'vitest'
import cases from '../fixtures/system-marker-cases.json'
import { systemRowView } from '../../src/shared/system-markers'

/** The vectors Android's SystemMarkersFixturesTest runs against its port. */
describe('systemRowView fixture', () => {
  for (const c of cases) {
    it(c.id, () => {
      expect(systemRowView(c.content)).toEqual(c.expected)
    })
  }
})
