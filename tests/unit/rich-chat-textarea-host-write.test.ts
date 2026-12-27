// @vitest-environment jsdom
/**
 * A failed send empties the composer and restores its text before Lexical has
 * committed the empty state. The text must stay, and the host must not be told
 * of the empty state in between.
 */
import { expect, it, vi } from 'vitest'
import { act, createElement, createRef } from 'react'
import { createRoot } from 'react-dom/client'
import { flushSync } from 'react-dom'
import {
  RichChatTextarea,
  type RichChatTextareaHandle,
} from '../../src/renderer/components/chat/lexical/RichChatTextarea'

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

it('reports an edit made before the host text is committed', async () => {
  const root = createRoot(document.body.appendChild(document.createElement('div')))
  const onChange = vi.fn()
  const ref = createRef<RichChatTextareaHandle>()
  await act(async () => {
    flushSync(() => root.render(createElement(RichChatTextarea, { ref, value: 'ab', onChange, pillsById: {} })))
    ref.current!.replaceRange(0, 2, 'xyz')
  })
  expect(onChange.mock.lastCall?.[0]).toBe('xyz')
  act(() => root.unmount())
})
