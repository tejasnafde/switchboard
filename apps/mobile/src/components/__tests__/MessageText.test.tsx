/** Words selected in a message, and the Quote and Whole message items of the phone's text menu. */
import React from 'react'
import { act, create, type ReactTestRenderer } from 'react-test-renderer'
import type { FeedItem } from '../../stores/chat'

type Fire = (event: { action: string; text: string }) => void
// Set while the imports below run, before any constant here exists.
const menu = globalThis as { mockFire?: Fire }
jest.mock('expo', () => ({
  ...jest.requireActual<object>('expo'),
  requireOptionalNativeModule: (name: string) =>
    name === 'SwitchboardTextMenu'
      ? {
          installed: true,
          addListener: (_: string, listener: unknown) => Object.assign(globalThis, { mockFire: listener }),
        }
      : null,
}))

import { TextItem } from '../../screens/ThreadFeedItems'

const row = (id: string, text: string) =>
  ({ id, kind: 'text', stream: 'assistant', text, done: true }) as unknown as Extract<FeedItem, { kind: 'text' }>
const render = (element: React.ReactElement): ReactTestRenderer => {
  let view!: ReactTestRenderer
  act(() => {
    view = create(element)
  })
  return view
}
const words = (view: ReactTestRenderer) => view.root.findAll((n) => (n.type as unknown) === 'RNUITextView')
const select = (view: ReactTestRenderer, start: number, end: number) =>
  act(() => words(view)[0].props.onSelectionChange({ nativeEvent: { start, end } }))

describe('words selected in a message', () => {
  it('quotes them from the message they were selected in, not another one', () => {
    const first = jest.fn()
    const second = jest.fn()
    const a = render(<TextItem item={row('a', 'One **two** three')} onLongPress={jest.fn()} onQuoteWords={first} />)
    render(<TextItem item={row('b', 'Four five')} onLongPress={jest.fn()} onQuoteWords={second} />)
    select(a, 4, 7)
    act(() => menu.mockFire?.({ action: 'quote', text: 'two' }))
    expect(first).toHaveBeenCalledWith('two')
    expect(second).not.toHaveBeenCalled()
  })

  it('opens the whole message from the menu', () => {
    const onLongPress = jest.fn()
    const view = render(<TextItem item={row('a', 'One two')} onLongPress={onLongPress} onQuoteWords={jest.fn()} />)
    select(view, 0, 3)
    act(() => menu.mockFire?.({ action: 'whole', text: 'One' }))
    expect(onLongPress).toHaveBeenCalledWith('One two')
  })

  it('draws styled and linked words inside the one native text, and keeps the touch from the row', () => {
    const view = render(
      <TextItem
        item={row('a', 'A **bold** [link](https://example.com) `code`')}
        onLongPress={jest.fn()}
        onQuoteWords={jest.fn()}
      />,
    )
    expect(words(view)).toHaveLength(1)
    const parts = words(view)[0].findAll((n) => (n.type as unknown) === 'RNUITextViewChild')
    expect(parts.map((n) => n.props.text).join('')).toBe('A bold link code')
    expect(words(view)[0].props.onStartShouldSetResponder()).toBe(true)
    expect(words(view)[0].props.accessibilityLabel).toBe('A bold link code')
  })

  it('keeps the cells of a table plain, a hold picks the table', () => {
    const table = '| A | B |\n|---|---|\n| **one** | [two](https://example.com) |'
    const view = render(<TextItem item={row('a', table)} onLongPress={jest.fn()} onQuoteWords={jest.fn()} />)
    expect(words(view)).toHaveLength(0)
  })

  it('leaves text plain where a hold does nothing', () => {
    expect(words(render(<TextItem item={row('a', 'One two')} />))).toHaveLength(0)
  })
})
