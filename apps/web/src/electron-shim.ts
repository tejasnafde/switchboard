/**
 * Stands in for the `electron` module when the desktop preload is built for
 * the browser (`vite.config.ts` aliases it). The preload's local IPC lands in
 * the WebBackend; `exposeInMainWorld` sets `window.api` directly.
 */
import { webBackend } from './web-backend-instance'

type IpcHandler = (event: unknown, ...args: unknown[]) => void
const offs = new Map<IpcHandler, Map<string, () => void>>()

export const ipcRenderer = {
  invoke: (channel: string, ...args: unknown[]) => webBackend.invoke(channel, ...args),
  send: () => {},
  sendSync: () => null,
  on(channel: string, handler: IpcHandler) {
    const byChannel = offs.get(handler) ?? new Map<string, () => void>()
    byChannel.set(
      channel,
      webBackend.on(channel, (...args) => handler({}, ...args)),
    )
    offs.set(handler, byChannel)
    return ipcRenderer
  },
  removeListener(channel: string, handler: IpcHandler) {
    offs.get(handler)?.get(channel)?.()
    offs.get(handler)?.delete(channel)
    return ipcRenderer
  },
}

export const contextBridge = {
  exposeInMainWorld: (key: string, value: unknown) => {
    ;(window as unknown as Record<string, unknown>)[key] = value
  },
}

/** A browser File has no path on any machine; the composer uploads its bytes instead. */
export const webUtils = { getPathForFile: () => '' }
