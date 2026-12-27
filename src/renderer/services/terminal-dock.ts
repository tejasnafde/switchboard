/**
 * Opening, closing and moving the terminals, with where keyboard focus goes.
 * Every shortcut and button comes through here. The layout rules are pure, in
 * services/context-panel.ts.
 */
import { useLayoutStore } from '../stores/layout-store'
import { useTerminalStore } from '../stores/terminal-store'
import { createRendererLogger } from '../logger'
import { focusComposer } from './composer-registry'
import type { TerminalDock } from './context-panel'
import { sessionExecutionRootPath } from './execution-root'
import { destroyTerminal, focusTerminal } from './terminal-registry'

const log = createRendererLogger('terminal:dock')

/** A pane takes focus once React has mounted and shown it, normally within two frames. */
const FOCUS_FRAMES = 30
let focusTicket = 0

function focusPane(paneId: string | null): void {
  const ticket = ++focusTicket
  if (!paneId) return
  let frames = FOCUS_FRAMES
  const attempt = () => {
    if (ticket !== focusTicket || focusTerminal(paneId) || --frames <= 0) return
    requestAnimationFrame(attempt)
  }
  requestAnimationFrame(attempt)
}

/** For a field that opens over a terminal, such as a rename: the click before it may still be placing focus. */
export function cancelPendingFocus(): void {
  focusPane(null)
}

const companionId = () => useLayoutStore.getState().companionSessionId()

export function focusActiveTerminal(): void {
  const sessionId = companionId()
  focusPane(sessionId ? useTerminalStore.getState().getActivePaneId(sessionId) : null)
}

function terminalsHaveFocus(): boolean {
  return !!document.activeElement?.closest('[data-terminal-strip]')
}

/** Shows the terminals, going to Chats first, with focus in `paneId` or the active one. */
export function revealTerminalPane(paneId?: string): void {
  const layout = useLayoutStore.getState()
  if (layout.appView !== 'chats') layout.setAppView('chats')
  layout.revealTerminals()
  if (paneId) focusPane(paneId)
  else focusActiveTerminal()
}

// A chat's saved terminals load after it opens. Until then "no terminal" is not an answer.
const loading = new Map<string, Promise<void>>()

/**
 * Starts loading a chat's terminals the first time they are shown
 * (`useTerminalLifecycle`), through `trackTerminalLoad`. Until then the chat
 * runs no shell.
 */
let startLoad: (sessionId: string) => void = () => {}

export function setTerminalLoader(load: (sessionId: string) => void): void {
  startLoad = load
}

/**
 * Loads the chat's terminals first when they are not loaded yet, so a new one
 * joins the saved ones. Returns false when `then` will run later.
 */
function whenLoaded(sessionId: string, then: () => void): boolean {
  startLoad(sessionId)
  const pending = loading.get(sessionId)
  if (!pending) return true
  revealTerminalPane()
  void pending.then(() => {
    if (companionId() === sessionId && terminalsOnScreen()) then()
  })
  return false
}

export function trackTerminalLoad(sessionId: string, load: Promise<void>): void {
  const done = load
    .catch((err: unknown) => log.warn('loading terminals failed', { sessionId, err }))
    .finally(() => {
      if (loading.get(sessionId) === done) loading.delete(sessionId)
    })
  loading.set(sessionId, done)
}

/** The load, or the end, of this chat's terminals that still runs. */
export const pendingTerminalLoad = (sessionId: string): Promise<void> | undefined => loading.get(sessionId)

/** Opens the terminals, starting the chat's first one when it has none. */
export function openTerminals(): void {
  const sessionId = companionId()
  if (sessionId && !whenLoaded(sessionId, openTerminals)) return
  if (sessionId && useTerminalStore.getState().getAllPaneIds(sessionId).length === 0) newTerminalWindow('row')
  else revealTerminalPane()
}

function terminalsOnScreen(): boolean {
  const layout = useLayoutStore.getState()
  return layout.appView === 'chats' && layout.terminalsShown()
}

/** Runs something that may hide the terminals. If that took focus from them, the composer gets it. */
export function returningFocus(change: () => void, hadFocus = terminalsHaveFocus()): void {
  change()
  if (!hadFocus || terminalsOnScreen()) return
  focusPane(null)
  const sessionId = companionId()
  if (sessionId) focusComposer(sessionId)
}

export function closeTerminals(): void {
  returningFocus(() => useLayoutStore.getState().hideTerminals())
}

export function toggleTerminals(): void {
  if (terminalsOnScreen()) closeTerminals()
  else openTerminals()
}

export function moveTerminals(dock: TerminalDock): void {
  useLayoutStore.getState().setTerminalDock(dock)
  focusActiveTerminal()
}

/** On the landing screen the companion is its draft, so a terminal opens in the project its chip shows. */
export function newTerminalWindow(direction: 'row' | 'column'): void {
  const sessionId = companionId()
  if (!sessionId) {
    log.warn('new terminal: no chat to open it in')
    return
  }
  if (!whenLoaded(sessionId, () => newTerminalWindow(direction))) return
  const store = useTerminalStore.getState()
  const label = `Terminal ${store.getAllWindowIds(sessionId).length + 1}`
  const created = store.splitActiveWindow(sessionId, direction, { label, cwd: sessionExecutionRootPath(sessionId) })
  revealTerminalPane(created?.paneId)
}

/** A new tab in `windowId`, or in the active window. */
export function newTerminalTab(windowId?: string): void {
  const sessionId = companionId()
  if (!sessionId) return
  if (!whenLoaded(sessionId, () => newTerminalTab(windowId))) return
  const store = useTerminalStore.getState()
  const cwd = sessionExecutionRootPath(sessionId)
  const paneId = windowId
    ? store.addPaneToWindow(sessionId, windowId, {
        label: `Terminal ${store.getLayout(sessionId).windows[windowId].paneIds.length + 1}`,
        cwd,
      })
    : store.addPaneToActiveWindow(sessionId, { label: `Terminal ${store.getAllPaneIds(sessionId).length + 1}`, cwd })
  if (paneId) revealTerminalPane(paneId)
}

/** Focus moves to the next active terminal; after the last one the terminals close. */
function afterClose(sessionId: string): void {
  if (useTerminalStore.getState().getAllPaneIds(sessionId).length > 0) focusActiveTerminal()
  else returningFocus(() => useLayoutStore.getState().hideTerminals(), true)
}

export function closeTerminalPane(sessionId: string, paneId: string): void {
  destroyTerminal(paneId)
  useTerminalStore.getState().removePane(sessionId, paneId)
  afterClose(sessionId)
}

export function closeTerminalWindow(sessionId: string, windowId: string): void {
  const store = useTerminalStore.getState()
  for (const paneId of store.getLayout(sessionId).windows[windowId]?.paneIds ?? []) destroyTerminal(paneId)
  store.removeWindow(sessionId, windowId)
  afterClose(sessionId)
}
