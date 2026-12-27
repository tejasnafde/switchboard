/**
 * The Device tab's state: the engine's snapshot for the chat on screen, and
 * what the owner did in each chat's tab. Reading the snapshot is what lets the
 * engine start anything, so it is read only after the tab was opened.
 */
import { useEffect, useState } from 'react'
import { create } from 'zustand'
import type { DeviceInfo, DevicePanelState } from '@shared/device-panel'
import { confirm } from '../components/ui/confirm'
import { useLayoutStore } from './layout-store'
import { createRendererLogger } from '../logger'
import { ipcErrorMessage } from '../services/ipc-error'
import {
  NEW_DEVICE_CHAT,
  autoAttach,
  deviceBody,
  shownDevice,
  startQuestion,
  type DeviceChatUi,
} from '../services/device-view'

const log = createRendererLogger('store:device')
const LAST_USED_KEY = 'sb-device-last-used'

interface DeviceStore {
  /** Null until the first read of `sessionId`. */
  state: DevicePanelState | null
  sessionId: string | null
  /** The last action that failed, in words for the owner. */
  error: string | null
  chats: Record<string, DeviceChatUi>
  /** Watch and Show put focus on Take over once it is there. */
  focusTakeOver: boolean
}

export const useDeviceStore = create<DeviceStore>(() => ({
  state: null,
  sessionId: null,
  error: null,
  chats: {},
  focusTakeOver: false,
}))

export function deviceChat(store: Pick<DeviceStore, 'chats'>, sessionId: string | null): DeviceChatUi {
  return (sessionId && store.chats[sessionId]) || NEW_DEVICE_CHAT
}

export function patchDeviceChat(sessionId: string, patch: Partial<DeviceChatUi>): void {
  useDeviceStore.setState((s) => ({ chats: { ...s.chats, [sessionId]: { ...deviceChat(s, sessionId), ...patch } } }))
}

// ─── Reading the engine ──────────────────────────────────────────

let reading: Promise<void> | null = null
let again = false
/** The tab was opened in this window, so the engine may be read. */
let opened = false

/** One read at a time, and one more for changes that came meanwhile. Done when the newest is in. */
export function refreshDevices(): Promise<void> {
  again = true
  reading ??= readAll()
  return reading
}

async function readAll(): Promise<void> {
  try {
    while (again) {
      again = false
      const { sessionId } = useDeviceStore.getState()
      const state = await window.api.devices.state(sessionId)
      if (useDeviceStore.getState().sessionId !== sessionId) again = true
      else apply(sessionId, state)
    }
  } catch (err) {
    log.warn('reading the devices failed', err)
    useDeviceStore.setState({ error: ipcErrorMessage(err) })
  } finally {
    reading = null
  }
}

function apply(sessionId: string | null, state: DevicePanelState): void {
  opened = true
  useDeviceStore.setState({ state })
  if (!sessionId) return
  const { device } = shownDevice(state)
  if (device) {
    const { id, name, kind, link } = device
    patchDeviceChat(sessionId, { last: { id, name, kind, link }, listed: false, startingId: null, pairing: null })
    return
  }
  const { startingId } = deviceChat(useDeviceStore.getState(), sessionId)
  if (!startingId || startingId === launching) return
  const booting = state.devices.find((d) => d.id === startingId)
  if (booting?.running || booting?.startedByUs) return
  patchDeviceChat(sessionId, { startingId: null, listed: true })
  useDeviceStore.setState({ error: `${booting?.name ?? 'The device'} stopped before it was ready.` })
}

/** The chat on screen changed. Another chat's snapshot goes at once: its device must not take this chat's clicks. */
export function showDeviceChat(sessionId: string | null, shown: boolean): void {
  if (useDeviceStore.getState().sessionId !== sessionId)
    useDeviceStore.setState({ sessionId, state: null, error: null })
  if (opened || shown) void refreshDevices()
}

/** Follows the engine for the chat on screen while the Labs switch is on. `shown`: the tab is in front. */
export function useDeviceSync(sessionId: string | null, projectPath: string | null, shown: boolean): void {
  useEffect(() => window.api.devices.onChanged((opened) => void (opened && refreshDevices())), [])

  useEffect(() => showDeviceChat(sessionId, shown), [sessionId, shown])

  useEffect(() => {
    if (!shown) return
    const watch = (on: boolean): void => {
      window.api.devices.watch(on).catch((err: unknown) => log.warn('watching for devices failed', err))
    }
    watch(true)
    return () => watch(false)
  }, [shown])

  // Opens the one device there is, the one that came back, or the one that finished starting.
  const state = useDeviceStore((s) => (s.state?.chatId ? s.state : null))
  const ui = useDeviceStore((s) => deviceChat(s, sessionId))
  useEffect(() => {
    // `state` can be the chat before's: the effect above has just cleared it.
    if (!shown || !sessionId || !state || useDeviceStore.getState().state !== state) return
    const id = autoAttach(state, ui, projectPath ? (lastUsed()[projectPath] ?? null) : null)
    if (id) void openDevice(sessionId, id, projectPath)
    else if (deviceBody(state, ui).kind === 'list' && !ui.listed && state.devices.filter((d) => d.running).length > 1)
      patchDeviceChat(sessionId, { listed: true })
  }, [shown, sessionId, projectPath, state, ui])
}

/** The Labs switch, read now and after a change. */
export function useDevicePanelOn(): boolean {
  const [on, setOn] = useState(false)
  useEffect(() => {
    let live = true
    const read = (): void => {
      window.api.settings
        .labsState()
        .then((states) => live && setOn(states.some((s) => s.id === 'device_panel' && s.on)))
        .catch((err: unknown) => log.warn('reading the device_panel flag failed', err))
    }
    read()
    window.addEventListener('sb:labs-changed', read)
    return () => {
      live = false
      window.removeEventListener('sb:labs-changed', read)
    }
  }, [])
  return on
}

/** Puts focus on Take over once it shows. Given up after a while: it must not move focus long after the click. */
export function focusTakeOverSoon(): void {
  useDeviceStore.setState({ focusTakeOver: true })
  setTimeout(() => useDeviceStore.setState({ focusTakeOver: false }), 5_000)
}

/** The Watch button on an agent's work row. */
export function watchDevice(sessionId: string): void {
  useLayoutStore.getState().openContextTab('device', sessionId)
  focusTakeOverSoon()
}

// ─── What the owner does ─────────────────────────────────────────

/** Runs one engine call; a failure becomes the tab's error line. */
export async function deviceAction<T>(what: string, run: () => Promise<T>): Promise<T | undefined> {
  useDeviceStore.setState({ error: null })
  try {
    return await run()
  } catch (err) {
    log.warn(`${what} failed`, err)
    useDeviceStore.setState({ error: ipcErrorMessage(err) })
    return undefined
  }
}

let opening: string | null = null

export async function openDevice(sessionId: string, id: string, projectPath: string | null): Promise<void> {
  const key = `${sessionId}\0${id}`
  if (opening === key) return
  opening = key
  const ok = await deviceAction('opening a device', async () => {
    await window.api.devices.attach(id, sessionId)
    return true
  })
  opening = null
  if (ok && projectPath) rememberUsed(projectPath, id)
  // A device that cannot be opened must not be tried again and again.
  if (!ok) patchDeviceChat(sessionId, { listed: true, startingId: null })
  else patchDeviceChat(sessionId, { startingId: null, listed: false })
  await refreshDevices()
}

/** Back to the list; the device keeps running. */
export async function leaveDevice(sessionId: string, id: string | null): Promise<void> {
  patchDeviceChat(sessionId, { listed: true, last: null, startingId: null })
  if (id) await deviceAction('detaching a device', () => window.api.devices.detach(id, sessionId))
  await refreshDevices()
}

/** The virtual device whose start was asked for and not answered yet. */
let launching: string | null = null

/** Asks first when memory is low. */
export async function startDevice(sessionId: string, device: DeviceInfo): Promise<void> {
  const memory = await deviceAction('reading the memory', () => window.api.devices.memory())
  if (!memory) return
  const question = startQuestion(device, memory)
  if (question && !(await confirm(question))) return
  launching = device.id
  patchDeviceChat(sessionId, { startingId: device.id, last: null })
  const ok = await deviceAction('starting a device', async () => {
    await window.api.devices.start(device.id)
    return true
  })
  launching = null
  if (!ok) patchDeviceChat(sessionId, { startingId: null, listed: true })
  await refreshDevices()
}

export async function stopVirtualDevice(id: string): Promise<void> {
  await deviceAction('stopping a device', () => window.api.devices.shutDown(id))
  await refreshDevices()
}

function lastUsed(): Record<string, string> {
  try {
    const stored = JSON.parse(localStorage.getItem(LAST_USED_KEY) ?? '{}') as unknown
    return stored && typeof stored === 'object' ? (stored as Record<string, string>) : {}
  } catch (err) {
    log.warn('the last used devices are not readable', err)
    return {}
  }
}

function rememberUsed(projectPath: string, id: string): void {
  localStorage.setItem(LAST_USED_KEY, JSON.stringify({ ...lastUsed(), [projectPath]: id }))
}
