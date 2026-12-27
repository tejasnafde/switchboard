// @vitest-environment jsdom
/**
 * A failed send empties the composer and restores its text before Lexical has
 * committed the empty state. The text must stay, and the host must not be told
 * of the empty state in between.
 */
import { expect, it, vi } from 'vitest'
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import { flushSync } from 'react-dom'
import { RichChatTextarea } from '../../src/renderer/components/chat/lexical/RichChatTextarea'

vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)

it('keeps text that was cleared and restored at once', async () => {
  const container = document.body.appendChild(document.createElement('div'))
  const root = createRoot(container)
  const onChange = vi.fn()
  const render = (value: string) =>
    flushSync(() => root.render(createElement(RichChatTextarea, { value, onChange, pillsById: {} })))
  await act(async () => render('/send-to chat:'))
  onChange.mockClear()
  await act(async () => {
    render('')
    render('/send-to chat:')
  })
  expect(container.querySelector('[contenteditable]')!.textContent).toBe('/send-to chat:')
  expect(onChange).not.toHaveBeenCalled()
  await act(async () => render(''))
  expect(container.querySelector('[contenteditable]')!.textContent).toBe('')
  act(() => root.unmount())
})
