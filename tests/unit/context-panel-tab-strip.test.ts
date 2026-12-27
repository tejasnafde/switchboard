// @vitest-environment jsdom
/** In a narrow panel the strip scrolls sideways until the selected tab shows in full, and never takes focus. */
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'

vi.mock('../../src/renderer/components/ide/IdePane', () => ({ IdePane: () => null }))
vi.mock('../../src/renderer/components/device/DevicePane', () => ({ DevicePane: () => null }))
vi.mock('../../src/renderer/components/preview/HtmlPreviewPane', () => ({ HtmlPreviewPane: () => null }))
vi.mock('../../src/renderer/components/chat/visuals/ChatVisual', () => ({ ChatVisual: () => null }))
vi.mock('../../src/renderer/components/terminal/TerminalStrip', () => ({ TerminalStrip: () => null }))
vi.mock('../../src/renderer/components/context/ContextDiffTab', () => ({ ContextDiffTab: () => null }))

import { ContextPanel } from '../../src/renderer/components/context/ContextPanel'
import { useLayoutStore } from '../../src/renderer/stores/layout-store'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const TAB = 60
let stripWidth: number
let resized: Array<() => void>
let root: Root
let container: HTMLDivElement

const strip = () => container.querySelector<HTMLElement>('[role="tablist"]')!
const selected = () => {
  const box = strip().querySelector('[aria-selected="true"]')!.getBoundingClientRect()
  return { name: strip().querySelector('[aria-selected="true"]')!.textContent, left: box.left, right: box.right }
}
const whole = () => selected().left >= 0 && selected().right <= stripWidth
const select = (tab: 'diff' | 'hub') => act(() => useLayoutStore.getState().openContextTab(tab, null))

beforeEach(() => {
  vi.stubGlobal('api', { settings: { labsState: async () => [], set: async () => {} } })
  stripWidth = 150
  resized = []
  vi.stubGlobal(
    'ResizeObserver',
    class {
      constructor(run: () => void) {
        resized.push(run)
      }
      observe() {}
      disconnect() {}
    },
  )
  // jsdom has no layout: tabs of 60 px in a row, moved by the strip's scroll position.
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
    if (this.getAttribute('role') !== 'tab') return new DOMRect(0, 0, stripWidth, 26)
    const at = [...this.parentElement!.children].indexOf(this)
    return new DOMRect(at * TAB - this.parentElement!.scrollLeft, 0, TAB, 26)
  })
  container = document.createElement('div')
  document.body.append(container)
  root = createRoot(container)
})
afterEach(() => {
  act(() => root.unmount())
  container.remove()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

it('keeps the selected tab whole when the panel opens on it, when it changes and when the panel narrows', async () => {
  select('hub')
  await act(async () => root.render(createElement(ContextPanel)))
  expect(selected().name).toBe('Hub')
  expect(whole()).toBe(true)

  select('diff')
  expect(strip().scrollLeft).toBe(0)
  select('hub')
  expect(whole()).toBe(true)

  stripWidth = 90
  expect(whole()).toBe(false)
  act(() => resized.forEach((run) => run()))
  expect(whole()).toBe(true)
  expect(document.activeElement).toBe(document.body)
})
