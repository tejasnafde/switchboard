// @vitest-environment jsdom
/**
 * The Forward menu under a message. It used to be a hand-rolled portal
 * placed by `right` only, with no width cap and no collision handling: a
 * long chat title stretched it across the sidebar, and near the bottom of
 * the window it ran off screen. It is now a Radix popover anchored to the
 * button, capped to the space Radix reports.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'

const { ForwardMenu } = await import('../../src/renderer/components/chat/ForwardMenu')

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

function openMenu(): HTMLElement {
  act(() => root.render(createElement(ForwardMenu, { content: 'text', sourceSessionId: 'source' })))
  const button = container.querySelector('button')!
  act(() => {
    button.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, button: 0 }))
    button.click()
  })
  const menu = document.querySelector<HTMLElement>('[data-forward-menu]')
  expect(menu).not.toBeNull()
  return menu!
}

describe('ForwardMenu', () => {
  it('opens as a popover anchored to its button, not a viewport-fixed panel', () => {
    const menu = openMenu()
    expect(menu.closest('[data-radix-popper-content-wrapper]')).not.toBeNull()
    expect(menu.style.position).not.toBe('fixed')
    expect(menu.style.right).toBe('')
    expect(container.querySelector('button')!.getAttribute('aria-expanded')).toBe('true')
  })

  it('caps its size to the space on screen, so a long title cannot widen it', () => {
    const menu = openMenu()
    expect(menu.style.maxWidth).toContain('--radix-popover-content-available-width')
    expect(menu.style.maxHeight).toContain('--radix-popover-content-available-height')
    expect(menu.textContent).toContain('No other sessions open')
  })
})
