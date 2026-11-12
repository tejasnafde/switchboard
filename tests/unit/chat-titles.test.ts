import { describe, expect, it } from 'vitest'
import {
  generateTitlesChoice,
  pickTitleAccount,
  regenerateTitlePrompt,
  titleContextRows,
  isTitleSource,
  sanitizeModelTitle,
  TITLE_MAX_LENGTH,
  TITLE_MAX_WORDS,
  TITLE_MESSAGE_BUDGET,
  titlePrompt,
} from '../../src/shared/chat-titles'

describe('sanitizeModelTitle', () => {
  it('takes a plain answer as it is', () => {
    expect(sanitizeModelTitle('Fix the sync jitter')).toBe('Fix the sync jitter')
  })

  it('takes the first line of a chatty answer', () => {
    expect(sanitizeModelTitle('\n\nFix the sync jitter\nThat names the subject.')).toBe('Fix the sync jitter')
  })

  it('unwraps quotes, a label and a trailing period', () => {
    expect(sanitizeModelTitle('"Fix the sync jitter."')).toBe('Fix the sync jitter')
    expect(sanitizeModelTitle('Title: Fix the sync jitter')).toBe('Fix the sync jitter')
    expect(sanitizeModelTitle('“Fix the sync jitter”')).toBe('Fix the sync jitter')
  })

  it('unwraps a JSON answer, fenced or not', () => {
    expect(sanitizeModelTitle('{"title":"Fix the sync jitter"}')).toBe('Fix the sync jitter')
    expect(sanitizeModelTitle('```json\n{"title": "Fix the sync jitter"}\n```')).toBe('Fix the sync jitter')
  })

  it('refuses a sentence, which is not a title', () => {
    expect(
      sanitizeModelTitle('The user is asking about the scheduler and wants to know why it drops a job sometimes'),
    ).toBeNull()
  })

  it('refuses a model that will not answer', () => {
    expect(sanitizeModelTitle("I'm sorry, I can't help with that.")).toBeNull()
    expect(sanitizeModelTitle('Sorry, no.')).toBeNull()
    expect(sanitizeModelTitle('As an AI, I cannot')).toBeNull()
  })

  it('strips a lead-in the model put in front of the title', () => {
    expect(sanitizeModelTitle('Here is a title: Fix the sync jitter')).toBe('Fix the sync jitter')
    expect(sanitizeModelTitle("Here's the title - Fix the sync jitter")).toBe('Fix the sync jitter')
  })

  it('refuses an answer that names nothing', () => {
    expect(sanitizeModelTitle('')).toBeNull()
    expect(sanitizeModelTitle('   \n  ')).toBeNull()
    expect(sanitizeModelTitle('New conversation')).toBeNull()
    expect(sanitizeModelTitle('"..."')).toBeNull()
  })

  it('cuts a long answer at a word boundary', () => {
    expect(TITLE_MAX_WORDS).toBe(12)
    const title = sanitizeModelTitle('Refactor the authentication middleware to use tokens')
    expect(title).not.toBeNull()
    expect([...(title ?? '')].length).toBeLessThanOrEqual(TITLE_MAX_LENGTH)
    expect(title).not.toMatch(/\s$/)
  })

  it('cuts on whole characters', () => {
    const emoji = `${'👩‍💻'.repeat(40)}`
    const title = sanitizeModelTitle(emoji)
    expect([...(title ?? '')].length).toBeLessThanOrEqual(TITLE_MAX_LENGTH)
  })
})

describe('titlePrompt', () => {
  it('carries the first message, and the reply when there is one', () => {
    expect(titlePrompt({ firstMessage: 'Fix the sync jitter' })).toContain('<first-message>')
    expect(titlePrompt({ firstMessage: 'hi' })).not.toContain('<first-reply>')
    expect(titlePrompt({ firstMessage: 'hi', firstReply: 'Looking at the scheduler.' })).toContain(
      'Looking at the scheduler.',
    )
  })

  it('cuts a long first message to its budget', () => {
    const prompt = titlePrompt({ firstMessage: 'x'.repeat(TITLE_MESSAGE_BUDGET * 2) })
    expect(prompt.length).toBeLessThan(TITLE_MESSAGE_BUDGET * 2)
    expect(prompt).toContain('…')
  })
})

describe('settings', () => {
  it('generates titles unless the setting says otherwise', () => {
    expect(generateTitlesChoice(null)).toBe(true)
    expect(generateTitlesChoice('true')).toBe(true)
    expect(generateTitlesChoice('false')).toBe(false)
  })

  it('knows its three title sources', () => {
    expect(isTitleSource('seed')).toBe(true)
    expect(isTitleSource('auto')).toBe(true)
    expect(isTitleSource('user')).toBe(true)
    expect(isTitleSource('model')).toBe(false)
  })
})

describe('pickTitleAccount', () => {
  it('takes the account with the most room left', () => {
    expect(
      pickTitleAccount([
        { instanceId: 'work', usedPercent: 60 },
        { instanceId: 'personal', usedPercent: 12 },
      ]),
    ).toBe('personal')
  })

  it('leaves an account with little room alone', () => {
    expect(pickTitleAccount([{ instanceId: 'work', usedPercent: 90 }])).toBeNull()
    expect(pickTitleAccount([{ instanceId: 'work', usedPercent: 99 }])).toBeNull()
    expect(pickTitleAccount([{ instanceId: 'work', usedPercent: 89 }])).toBe('work')
  })

  it('prefers a measured account over one with no reading', () => {
    expect(
      pickTitleAccount([
        { instanceId: 'unknown', usedPercent: null },
        { instanceId: 'work', usedPercent: 80 },
      ]),
    ).toBe('work')
  })

  it('falls back to the first account with no reading, in the order given', () => {
    expect(
      pickTitleAccount([
        { instanceId: 'spent', usedPercent: 95 },
        { instanceId: 'unknown', usedPercent: null },
        { instanceId: 'later', usedPercent: null },
      ]),
    ).toBe('unknown')
  })

  it('answers null when there is no account at all', () => {
    expect(pickTitleAccount([])).toBeNull()
  })
})

describe('titleContextRows', () => {
  const rows = [
    { role: 'user', text: 'the scheduler drops a job' },
    { role: 'assistant', text: 'looking at the queue' },
    { role: 'user', text: 'it double-fires' },
    { role: 'assistant', text: 'two timers share a key' },
  ]

  it('keeps the whole chat when it fits', () => {
    expect(titleContextRows(rows, 1000)).toEqual(rows)
  })

  it('keeps the first message and the newest turns, in the order they were said', () => {
    const kept = titleContextRows(rows, 70)
    expect(kept[0]).toEqual(rows[0])
    expect(kept.at(-1)).toEqual(rows[3])
    // The middle is what a title needs least, so that is what goes.
    expect(kept).not.toContainEqual(rows[1])
  })

  it('leaves out a row that says nothing', () => {
    expect(titleContextRows([{ role: 'user', text: '   ' }, ...rows], 1000)).toEqual(rows)
  })

  it('answers nothing for a chat with nothing in it', () => {
    expect(titleContextRows([], 1000)).toEqual([])
  })
})

describe('regenerateTitlePrompt', () => {
  it('carries the title the chat has, and says to keep it when it still fits', () => {
    const prompt = regenerateTitlePrompt({
      currentTitle: 'Sync work',
      rows: [{ role: 'user', text: 'the scheduler drops a job' }],
    })
    expect(prompt).toContain('"Sync work"')
    expect(prompt).toMatch(/Keep that title/)
    expect(prompt).toContain('user: the scheduler drops a job')
  })
})
