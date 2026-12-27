// @vitest-environment jsdom
/**
 * Cmd+L right after launch: the composer has never been focused, so Lexical
 * holds no selection. The chip must still go in, at the end of the draft.
 */
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { act, createElement, createRef } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import {
  RichChatTextarea,
  type RichChatTextareaHandle,
} from '../../src/renderer/components/chat/lexical/RichChatTextarea'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

let root: Root
let container: HTMLDivElement

beforeEach(() => {
  container = document.createElement('div')
  document.body.append(container)
  root = createRoot(container)
})

afterEach(() => {
  act(() => root.unmount())
  container.remove()
})

it.each([
  ['an empty draft', '', ' [[pill:p1]] '],
  ['a restored draft', 'hello', 'hello [[pill:p1]] '],
])('inserts a pill into a composer that was never focused: %s', async (_name, value, expected) => {
  const pill = { id: 'p1', kind: 'chat-message' as const, label: 'Claude: "hi"', content: '> hi' }
  const onChange = vi.fn()
  const ref = createRef<RichChatTextareaHandle>()
  await act(async () => {
    root.render(createElement(RichChatTextarea, { ref, value, onChange, pillsById: { p1: pill } }))
  })
  onChange.mockClear()
  await act(async () => ref.current!.insertPill(pill))
  expect(onChange.mock.lastCall?.[0]).toBe(expected)
})
