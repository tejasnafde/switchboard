import { describe, expect, it } from 'vitest'
import { attachmentDisplayBody, attachmentPromptLine, attachmentTurn } from '../../src/shared/attachments'

const pdf = attachmentPromptLine('file', 'Abundant Take Home.pdf', '/Users/me/attachments/a1/Abundant Take Home.pdf')
const zip = attachmentPromptLine('file', 'submission.zip', '/Users/me/attachments/b2/submission.zip')
const folder = attachmentPromptLine('folder', 'specs', '/Users/me/specs')

describe('attachmentDisplayBody', () => {
  it('turns the trailing attachment lines of a sent message into file chips', () => {
    expect(attachmentDisplayBody(`explain the report\n\n${zip}\n${pdf}`)).toEqual({
      displayBody: 'explain the report\n\n[[pill:att_line_0]]\n[[pill:att_line_1]]',
      pillsMeta: {
        att_line_0: { label: 'submission.zip', kind: 'file' },
        att_line_1: { label: 'Abundant Take Home.pdf', kind: 'file' },
      },
    })
  })

  it('handles a message that is only attachments, folders included', () => {
    expect(attachmentDisplayBody(`${pdf}\n${folder}`)).toEqual({
      displayBody: '[[pill:att_line_0]]\n[[pill:att_line_1]]',
      pillsMeta: {
        att_line_0: { label: 'Abundant Take Home.pdf', kind: 'file' },
        att_line_1: { label: 'specs/', kind: 'file' },
      },
    })
  })

  it('leaves text without trailing attachment lines alone', () => {
    expect(attachmentDisplayBody('hello')).toBeNull()
    expect(attachmentDisplayBody(`${pdf}\nwhat is in this?`)).toBeNull()
    expect(attachmentDisplayBody(`see ${pdf}`)).toBeNull()
  })

  it('reads back the same chips the desktop and phones send', () => {
    const sent = attachmentTurn('look', [
      { id: 'att_1', name: 'a.pdf', path: '/x/a.pdf', label: 'a.pdf' },
      { id: 'att_2', name: 'b.txt', path: '/x/b.txt', label: 'b.txt' },
    ])
    const derived = attachmentDisplayBody(sent.providerText)
    expect(derived?.displayBody.replace(/att_line_/g, 'att_')).toBe(
      sent.displayBody.replace('att_1', 'att_0').replace('att_2', 'att_1'),
    )
  })
})
