import React from 'react'
import { Modal } from 'react-native'
import { act } from 'react-test-renderer'
import * as Clipboard from 'expo-clipboard'
import { renderComponent } from '../../test/render'
import { MessageSheet } from '../MessageSheet'
import { quoteChip, sentAttachments, uploadsRunning } from '../../lib/file-attachments'

jest.mock('expo-clipboard', () => ({ setStringAsync: jest.fn(async () => true) }))

const TEXT = 'First line\nsecond line'

function open(onFork?: () => void) {
  const onQuote = jest.fn()
  const onClose = jest.fn()
  const v = renderComponent(<MessageSheet target={{ text: TEXT, onFork }} onQuote={onQuote} onClose={onClose} />)
  /** The modal is gone: iOS reports it once the slide ends. */
  const dismissed = () => act(() => v.root.findByType(Modal).props.onDismiss())
  const press = (label: string) => act(() => v.byLabel(label).props.onPress())
  return { v, press, onQuote, onClose, dismissed }
}

describe('MessageSheet', () => {
  it('quotes the whole message once the sheet is gone', () => {
    const { press, onQuote, onClose, dismissed } = open()
    press('Quote in message')
    expect(onClose).toHaveBeenCalled()
    expect(onQuote).not.toHaveBeenCalled()
    dismissed()
    expect(onQuote).toHaveBeenCalledWith(TEXT)
  })

  it('quotes only the selected text, and nothing while nothing is selected', () => {
    const { v, press, onQuote, dismissed } = open()
    press('Select text')
    expect(v.byLabel('Quote selection').props.disabled).toBe(true)
    act(() => v.byLabel('Message text').props.onSelectionChange({ nativeEvent: { selection: { start: 11, end: 17 } } }))
    press('Quote selection')
    dismissed()
    expect(onQuote).toHaveBeenCalledWith('second')
  })

  it('copies the message, and offers a fork only when it can fork', () => {
    const { v, press, onClose } = open()
    expect(v.allByLabel('Fork from here')).toEqual([])
    press('Copy')
    expect(Clipboard.setStringAsync).toHaveBeenCalledWith(TEXT)
    expect(onClose).toHaveBeenCalled()
    const onFork = jest.fn()
    const again = open(onFork)
    again.press('Fork from here')
    again.dismissed()
    expect(onFork).toHaveBeenCalled()
  })
})

it('a quote chip is ready to send at once', () => {
  const chip = quoteChip('Claude', TEXT, {})
  expect(uploadsRunning([chip])).toBe(0)
  expect(sentAttachments([chip])[0]).toMatchObject({
    label: 'Claude: "First line"',
    quote: { content: '> from Claude: "First line"\n> second line\n' },
  })
})
