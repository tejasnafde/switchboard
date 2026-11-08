import { describe, expect, it } from 'vitest'
import { firstTurnFromRows } from '../../src/main/conversations/first-turn'

describe('firstTurnFromRows', () => {
  it('reads the first message and the first reply', () => {
    expect(
      firstTurnFromRows([
        { role: 'user', content: 'the scheduler drops a job' },
        { role: 'assistant', content: 'Looking at the queue.' },
        { role: 'assistant', content: 'It double-fires.' },
      ]),
    ).toEqual({ firstMessage: 'the scheduler drops a job', firstReply: 'Looking at the queue.' })
  })

  it('answers the message alone when the agent has not spoken', () => {
    expect(firstTurnFromRows([{ role: 'user', content: 'the scheduler drops a job' }])).toEqual({
      firstMessage: 'the scheduler drops a job',
    })
  })

  it('skips a Switchboard notice and an empty row', () => {
    expect(
      firstTurnFromRows([
        { role: 'system', content: 'anything' },
        { role: 'user', content: '[[sb:limit-resume]] carry on' },
        { role: 'user', content: '   ' },
        { role: 'user', content: 'the scheduler drops a job' },
        { role: 'assistant', content: '' },
        { role: 'assistant', content: 'Looking at the queue.' },
      ]),
    ).toEqual({ firstMessage: 'the scheduler drops a job', firstReply: 'Looking at the queue.' })
  })

  it('answers null when nobody typed anything', () => {
    expect(firstTurnFromRows([])).toBeNull()
    expect(firstTurnFromRows([{ role: 'assistant', content: 'hello' }])).toBeNull()
    expect(firstTurnFromRows([{ role: 'user', content: '[[sb:peer-sent]] hi' }])).toBeNull()
  })
})
