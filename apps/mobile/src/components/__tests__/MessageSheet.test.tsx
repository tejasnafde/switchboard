import React from 'react'
import { Modal } from 'react-native'
import { act } from 'react-test-renderer'
import * as Clipboard from 'expo-clipboard'
import { renderComponent } from '../../test/render'
import { MessageSheet, type MessageSheetTarget } from '../MessageSheet'
import { quoteChip, sentAttachments, uploadsRunning } from '../../lib/file-attachments'

jest.mock('expo-clipboard', () => ({ setStringAsync: jest.fn(async () => true) }))

const TEXT = 'First line\nsecond line'

function open(onFork?: () => void, target: Partial<MessageSheetTarget> = {}) {
  const onQuote = jest.fn()
  const onClose = jest.fn()
  const onAttach = jest.fn()
  const v = renderComponent(
    <MessageSheet target={{ text: TEXT, onFork, ...target }} onQuote={onQuote} onAttach={onAttach} onClose={onClose} />,
  )
  /** The modal is gone: iOS reports it once the slide ends. */
  const dismissed = () => act(() => v.root.findByType(Modal).props.onDismiss())
  const press = (label: string) => act(() => v.byLabel(label).props.onPress())
  return { v, press, onAttach, onQuote, onClose, dismissed }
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

  it('quotes a held block under its name, copies only its source, and goes on to the whole message', () => {
    const part = { name: 'Table, 1 row', source: '| a |\n|---|\n| 1 |' }
    const onClosed = jest.fn()
    const quote = open(undefined, { part, onClosed })
    expect(quote.v.texts()).toContain('Table, 1 row')
    expect(quote.v.allByLabel('Select text')).toEqual([])
    quote.press('Quote in message')
    expect(onClosed).not.toHaveBeenCalled()
    quote.dismissed()
    expect(onClosed).toHaveBeenCalled()
    expect(quote.onQuote).toHaveBeenCalledWith('Table, 1 row\n\n| a |\n|---|\n| 1 |')

    open(undefined, { part }).press('Copy')
    expect(Clipboard.setStringAsync).toHaveBeenLastCalledWith(part.source)

    const whole = open(undefined, { part })
    whole.press('Whole message')
    whole.press('Quote in message')
    whole.dismissed()
    expect(whole.onQuote).toHaveBeenCalledWith(TEXT)
  })

  it('attaches a held picture, with nothing to copy', () => {
    const picture = open(undefined, { text: '', part: { name: 'Image', imageUrl: 'data:image/png;base64,AA==' } })
    expect(picture.v.allByLabel('Copy')).toEqual([])
    expect(picture.v.allByLabel('Whole message')).toEqual([])
    picture.press('Quote in message')
    picture.dismissed()
    expect(picture.onAttach).toHaveBeenCalledWith('data:image/png;base64,AA==')
    expect(picture.onQuote).not.toHaveBeenCalled()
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
