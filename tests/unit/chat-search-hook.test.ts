// @vitest-environment jsdom
/**
 * Cmd+F in a chat and the message search dialog: what claims the key, when the
 * view is asked to move, and when "No results found" shows.
 */
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'

vi.mock('../../src/renderer/services/history-loader', () => ({
  ensureFullHistory: async () => true,
  holdFullHistory: () => () => {},
}))
const search = vi.hoisted(() => ({ answer: (_hits: unknown[]) => {} }))
vi.mock('../../src/renderer/services/message-search', () => ({
  searchMessagesOnMachines: () => new Promise((done) => (search.answer = done)),
}))

const { useChatSearch } = await import('../../src/renderer/components/chat/useChatSearch')
const { InPaneSearchBar } = await import('../../src/renderer/components/InPaneSearchBar')
const { SearchModal } = await import('../../src/renderer/components/SearchModal')
const { useAgentStore } = await import('../../src/renderer/stores/agent-store')
const { registerComposer } = await import('../../src/renderer/services/composer-registry')
const { currentPlatform } = await import('../../src/shared/shortcuts')

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const CHAT = 'chat-a'
const row = (id: string, content: string) => ({ id, role: 'assistant', content, timestamp: 1 })
const ROWS = [row('m1', 'a lamp'), row('m2', 'nothing'), row('m3', 'a lamp'), row('m4', 'nothing'), row('m5', 'lamp')]
/** Which rows the fake list shows. */
let inView: string[] = []
let visible = true
let find: ReturnType<typeof useChatSearch>
let root: Root
let host: HTMLDivElement
const composer = vi.fn()
const scrolls: string[] = []

function Panel() {
  find = useChatSearch({ sessionId: CHAT, sessionIdOverride: undefined, workspace: true })
  return createElement(
    'div',
    { ref: find.panelRef },
    find.searchOpen &&
      createElement(InPaneSearchBar, {
        onQuery: find.handleChatSearchQuery,
        onNext: find.handleChatSearchNext,
        onPrev: find.handleChatSearchPrev,
        onClose: find.handleChatSearchClose,
        matches: find.chatSearchMatchInfo,
        focusStamp: find.focusStamp,
      }),
    createElement(
      'div',
      { 'data-message-list-scroll': '' },
      ROWS.map((m) => createElement('div', { key: m.id, 'data-message-id': m.id })),
    ),
  )
}

const setMessages = (messages: unknown[]) =>
  act(async () => useAgentStore.setState({ sessions: [{ id: CHAT, messages }] as never }))
const pressFind = () =>
  act(async () => {
    const mac = currentPlatform() === 'mac'
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'f', code: 'KeyF', metaKey: mac, ctrlKey: !mac }))
  })
const input = () => host.querySelector('input')!
const run = (fn: () => void) => act(async () => fn())

beforeEach(async () => {
  inView = ['m2', 'm3']
  visible = true
  scrolls.length = 0
  composer.mockClear()
  registerComposer(CHAT, { focus: composer })
  Element.prototype.checkVisibility = () => visible
  // The list is 0 to 100; a row in view sits inside it, the others far below.
  vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function (this: Element) {
    const id = this.getAttribute('data-message-id')
    const top = id && !inView.includes(id) ? 1000 : 0
    return { top, bottom: top + 100 } as DOMRect
  })
  useAgentStore.setState({
    sessions: [{ id: CHAT, messages: ROWS }] as never,
    pendingChatFind: null,
    requestScrollToMessage: (_session: string, id: string) => void scrolls.push(id),
  })
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
  await run(() => root.render(createElement(Panel)))
})

afterEach(async () => {
  await run(() => root.unmount())
  host.remove()
  vi.restoreAllMocks()
})

it('starts at the first match on screen and steps around the ends', async () => {
  await pressFind()
  await run(() => find.handleChatSearchQuery('lamp'))
  expect(find.chatSearchMatchInfo).toEqual({ current: 2, total: 3 })
  await run(() => find.handleChatSearchNext())
  await run(() => find.handleChatSearchNext())
  expect(find.chatSearchMatchInfo).toEqual({ current: 1, total: 3 })
  await run(() => find.handleChatSearchPrev())
  expect(scrolls).toEqual(['m3', 'm5', 'm1', 'm5'])
})

it('a longer query keeps looking from the match it had', async () => {
  await pressFind()
  await run(() => find.handleChatSearchQuery('la'))
  inView = ['m1']
  await run(() => find.handleChatSearchQuery('lam'))
  expect(find.chatFind?.current).toBe('m3')
})

it('new tokens and older history do not move the view', async () => {
  await pressFind()
  await run(() => find.handleChatSearchQuery('lamp'))
  scrolls.length = 0
  const before = find.chatFind
  await setMessages([...ROWS, row('live', 'to')])
  await setMessages([...ROWS, row('live', 'token')])
  expect(find.chatFind).toBe(before)
  await setMessages([row('m0', 'older lamp'), ...ROWS, row('live', 'token lamp')])
  expect(scrolls).toEqual([])
  expect(find.chatSearchMatchInfo).toEqual({ current: 3, total: 5 })
})

it('Cmd+F again focuses the bar and selects its text', async () => {
  await pressFind()
  const setValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!
  await run(() => {
    setValue.call(input(), 'lamp')
    input().dispatchEvent(new Event('input', { bubbles: true }))
  })
  await run(() => {
    input().setSelectionRange(0, 0)
    input().blur()
  })
  await pressFind()
  expect(document.activeElement).toBe(input())
  expect([input().selectionStart, input().selectionEnd]).toEqual([0, 4])
})

it('closing returns focus to the composer', async () => {
  await pressFind()
  await run(() => find.handleChatSearchClose())
  expect(composer).toHaveBeenCalledOnce()
  expect(find.chatFind).toBeNull()
})

it('leaves Cmd+F alone while the chat is hidden or behind a dialog', async () => {
  visible = false
  await pressFind()
  expect(find.searchOpen).toBe(false)
  visible = true
  // What a modal dialog sets on <body>, which the page inherits.
  document.body.style.pointerEvents = 'none'
  find.panelRef.current!.style.pointerEvents = 'inherit'
  await pressFind()
  document.body.style.pointerEvents = ''
  expect(find.searchOpen).toBe(false)
})

it('says "No results found" only for a finished search of the current text', async () => {
  vi.useFakeTimers()
  ;(window as unknown as { api: unknown }).api = {}
  await run(() =>
    root.render(createElement(SearchModal, { open: true, onClose: () => {}, onOpenChat: async () => null })),
  )
  const field = document.querySelector<HTMLInputElement>('input[placeholder^="Search across"]')!
  const setValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!
  const type = (text: string) =>
    run(() => {
      setValue.call(field, text)
      field.dispatchEvent(new Event('input', { bubbles: true }))
    })
  const says = () => document.body.textContent!.includes('No results found')
  await type('lamp')
  expect(says()).toBe(false)
  await act(async () => vi.advanceTimersByTimeAsync(250))
  expect(says()).toBe(false)
  await run(() => search.answer([]))
  expect(says()).toBe(true)
  await type('lamps')
  expect(says()).toBe(false)
  vi.useRealTimers()
})
