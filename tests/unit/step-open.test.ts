import { describe, expect, it } from 'vitest'
import type { ChatMessage } from '@shared/types'
import { stepKey, toggledSteps } from '../../src/renderer/services/step-open'

const step = (n: number) =>
  ({ id: `m${n}`, toolCalls: [{ id: `t${n}`, name: 'Read', input: '{}' }] }) as unknown as ChatMessage

describe('toggledSteps', () => {
  const steps = [step(0), step(1), step(2)]
  it('finds the first step the user touched, by message or call id', () => {
    expect(toggledSteps(steps, {})).toEqual({ first: -1, anyOpen: false })
    expect(toggledSteps(steps, { [stepKey('m2', 't2')]: true, [stepKey('m1', 't1')]: true })).toEqual({
      first: 1,
      anyOpen: true,
    })
    expect(toggledSteps(steps, { m0: true })).toEqual({ first: 0, anyOpen: true })
  })
  it('does not take the same call id in another message for it', () => {
    expect(toggledSteps(steps, { [stepKey('other', 't1')]: true })).toEqual({ first: -1, anyOpen: false })
  })
  it('keeps a step the user closed in place, but not its group open', () => {
    expect(toggledSteps(steps, { [stepKey('m1', 't1')]: false })).toEqual({ first: 1, anyOpen: false })
  })
})
