/** The shared connection indicator rule. Android runs the same vectors (`ConnectionHealthFixturesTest`). */
import { describe, it, expect } from 'vitest'
import cases from '../fixtures/connection-health-cases.json'
import { connectionHealth, type ConnectionHealthInput } from '../../src/shared/connection-health'

describe('connectionHealth', () => {
  for (const c of cases) {
    it(c.id, () => {
      expect(connectionHealth(c.input as ConnectionHealthInput)).toEqual(c.expected)
    })
  }
})
