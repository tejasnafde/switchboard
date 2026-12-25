// @vitest-environment jsdom
/** The sign-in window: minimizing keeps its login running, and only Cancel or the login's own end closes it. */
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const terminals = vi.hoisted(() => ({ live: [] as string[] }))
vi.mock('../../src/renderer/services/terminal-registry', () => ({
  attachToContainer: vi.fn(),
  focusTerminal: vi.fn(),
  getOrCreateTerminal: (id: string) => terminals.live.push(id),
  destroyTerminal: (id: string) => {
    terminals.live = terminals.live.filter((t) => t !== id)
  },
}))

import { SignInHost } from '../../src/renderer/components/settings/SignInDialog'
import { endSignIn, startSignIn, useSignInStore } from '../../src/renderer/stores/sign-in-store'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

let root: Root
let exits: Array<(id: string, code: number) => void>
const onDone = vi.fn()
const start = (caller = 'settings', done = onDone) =>
  act(() => startSignIn({ command: 'login work', name: 'Work', caller, onDone: done }))
const press = (label: string) =>
  act(() =>
    [...document.querySelectorAll('button')]
      .find((b) => (b.getAttribute('aria-label') ?? b.textContent) === label)!
      .click(),
  )
const dialog = () => document.querySelector('[data-testid="sign-in-dialog"]')
const exit = (code: number) => act(() => exits.forEach((fn) => fn(terminals.live[0], code)))

beforeEach(() => {
  exits = []
  terminals.live = []
  ;(window as unknown as { api: unknown }).api = {
    terminal: {
      onExit: (fn: (id: string, code: number) => void) => {
        exits.push(fn)
        return () => {}
      },
    },
  }
  const container = document.body.appendChild(document.createElement('div'))
  root = createRoot(container)
  act(() => root.render(createElement(SignInHost)))
})
afterEach(() => {
  act(() => root.unmount())
  useSignInStore.setState({ jobs: [], signedIn: null })
  document.body.replaceChildren()
  vi.clearAllMocks()
  vi.useRealTimers()
})

describe('the sign-in window', () => {
  it('keeps the same login through Minimize, Escape and a second Sign in', () => {
    start()
    const [id] = terminals.live
    press('Minimize')
    expect(dialog()).toBeNull()
    expect(document.body.textContent).toContain('Signing in to Work')
    press('Open')
    expect(dialog()).not.toBeNull()
    act(() => void document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })))
    expect(dialog()).toBeNull()
    start()
    expect(dialog()).not.toBeNull()
    expect(terminals.live).toEqual([id])
    expect(onDone).not.toHaveBeenCalled()
  })

  it('says so when a minimized login worked, then goes away', () => {
    vi.useFakeTimers()
    start()
    press('Minimize')
    exit(0)
    expect(onDone).toHaveBeenCalledExactlyOnceWith(true)
    expect(document.body.textContent).toContain('Signed in to Work')
    act(() => void vi.advanceTimersByTime(4000))
    expect(document.body.textContent).toBe('')
    expect(terminals.live).toEqual([])
  })

  it('tells every chat that waits for the same login, each once', () => {
    const other = vi.fn()
    start('chat:a')
    start('chat:b', other)
    start('chat:b', other)
    act(() => endSignIn('login work', true))
    act(() => endSignIn('login work', true))
    expect(onDone).toHaveBeenCalledExactlyOnceWith(true)
    expect(other).toHaveBeenCalledExactlyOnceWith(true)
    expect(terminals.live).toEqual([])
  })

  it('Cancel ends the login', () => {
    start()
    press('Minimize')
    press('Cancel')
    expect(onDone).toHaveBeenCalledExactlyOnceWith(false)
    expect(terminals.live).toEqual([])
  })
})
