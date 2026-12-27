/**
 * The Device panel's desktop wiring: IPC for the app's own window and the
 * service behind the agent tools. The channels are on `ipcMain`, not on the
 * backend host, so no phone, browser or paired computer can reach them.
 */
import { writeFile } from 'node:fs/promises'
import { hostname } from 'node:os'
import { join } from 'node:path'
import { clipboard, dialog, ipcMain, nativeImage, type BrowserWindow } from 'electron'
import { DeviceChannels } from '@shared/ipc-channels'
import {
  deviceAgentsEnabled,
  devicePanelEnabled,
  parseDeviceInput,
  type DeviceQuality,
  type DeviceStreamMessage,
} from '@shared/device-panel'
import { getSetting, resolveRootThreadId, setSetting } from '../db/database'
import { setDeviceService } from '../mcp/device-tools'
import { userDataDir } from '../runtime'
import { createMainLogger } from '../logger'
import { DeviceService, type DeviceServiceDeps } from './device-service'

const log = createMainLogger('devices:ipc')

/** An agent gets a picture it can read, not every pixel of the screen. */
const AGENT_SCREENSHOT_HEIGHT = 1400

function shrink(png: Buffer): { data: Buffer; mimeType: string } {
  const image = nativeImage.createFromBuffer(png)
  if (image.isEmpty()) return { data: png, mimeType: 'image/png' }
  const small =
    image.getSize().height > AGENT_SCREENSHOT_HEIGHT ? image.resize({ height: AGENT_SCREENSHOT_HEIGHT }) : image
  return { data: small.toJPEG(80), mimeType: 'image/jpeg' }
}

let service: DeviceService | null = null

/** For the shutdown sequence. */
export async function stopDevices(): Promise<void> {
  await service?.stopAll()
}

/** After any settings write: a device switch that went off stops what runs. */
export function deviceSettingChanged(key: string): void {
  if (key !== 'labs.device_panel' && key !== 'labs.device_agents') return
  service?.settingChanged().catch((err: unknown) => log.warn('stopping devices after a settings change failed', err))
}

export function registerDeviceHandlers(
  getWindow: () => BrowserWindow | null,
  chats: Pick<DeviceServiceDeps, 'chat' | 'note'>,
): void {
  const push = (channel: string, ...args: unknown[]): void => {
    const win = getWindow()
    if (win && !win.isDestroyed()) win.webContents.send(channel, ...args)
  }
  const devices = new DeviceService({
    root: join(userDataDir(), 'devices'),
    getSetting,
    setSetting,
    panelOn: () => devicePanelEnabled(process.env, getSetting),
    agentsOn: () => deviceAgentsEnabled(process.env, getSetting),
    shrink,
    computer: hostname().replace(/\.local$/, ''),
    // With whether the tab was opened in this run: reading the state counts as opening it.
    onChanged: () => push(DeviceChannels.CHANGED, devices.isOpen),
    ...chats,
  })
  service = devices
  setDeviceService(devices)

  const handle = (channel: string, run: (...args: unknown[]) => unknown): void => {
    ipcMain.removeHandler(channel)
    ipcMain.handle(channel, (event, ...args) => {
      const win = getWindow()
      if (!win || event.sender !== win.webContents || event.senderFrame !== win.webContents.mainFrame)
        throw new Error('Only the Switchboard window may use devices.')
      return run(...args)
    })
  }
  const text = (value: unknown): string => {
    if (typeof value !== 'string' || value.length > 200) throw new Error('Not a device id.')
    return value
  }
  /** The chat beside the panel, by its root id, as the agent tools know it. */
  const chat = (value: unknown): string => resolveRootThreadId(text(value))
  /** A reload of the window ends the view it had: nothing would close it otherwise. */
  const watched = new WeakSet<Electron.WebContents>()
  const endViewWithWindow = (): void => {
    const contents = getWindow()?.webContents
    if (!contents || watched.has(contents)) return
    watched.add(contents)
    const end = (): void => {
      devices.watch(false)
      void devices.show(null, () => {})
    }
    contents.on('did-navigate', end)
    contents.on('render-process-gone', end)
    contents.on('destroyed', end)
  }

  handle(DeviceChannels.STATE, (chatId) => devices.state(typeof chatId === 'string' ? chat(chatId) : null))
  handle(DeviceChannels.INSTALL_TOOLS, () => devices.installTools())
  handle(DeviceChannels.INSTALL_CANCEL, () => devices.cancelInstall())
  handle(DeviceChannels.ATTACH, (id, chatId) => devices.attach(text(id), chat(chatId)))
  handle(DeviceChannels.DETACH, (id, chatId) => devices.detach(text(id), chat(chatId)))
  handle(DeviceChannels.VIEW, (id, viewId, panelSide) => {
    endViewWithWindow()
    const emit = (message: DeviceStreamMessage): void => {
      // Copied: a slice would carry the whole network buffer behind it to the window.
      const own = message.type === 'packet' ? { ...message, data: new Uint8Array(message.data) } : message
      push(DeviceChannels.STREAM, viewId, own)
    }
    return devices.show(id === null ? null : text(id), emit, typeof panelSide === 'number' ? panelSide : 0)
  })
  handle(DeviceChannels.INPUT, (raw) => {
    const input = parseDeviceInput(raw)
    if (input) return devices.input(input)
    log.warn('dropped a device input that is not one')
    return false
  })
  handle(DeviceChannels.ROTATE, (id) => devices.rotate(text(id)))
  handle(DeviceChannels.SCREENSHOT, async (id) => {
    clipboard.writeImage(nativeImage.createFromBuffer(await devices.screenshot(text(id))))
  })
  handle(DeviceChannels.CAPTURE, (id) => devices.capture(text(id)))
  handle(DeviceChannels.SAVE_SCREENSHOT, async (id) => {
    const png = await devices.screenshot(text(id))
    const win = getWindow()
    if (!win) return
    const { canceled, filePath } = await dialog.showSaveDialog(win, { defaultPath: 'device-screen.png' })
    if (!canceled && filePath) await writeFile(filePath, png)
  })
  handle(DeviceChannels.QUALITY, (id, quality) => devices.setQuality(text(id), quality as DeviceQuality))
  handle(DeviceChannels.MEMORY, () => devices.memory())
  handle(DeviceChannels.START, (id) => devices.start(text(id)))
  handle(DeviceChannels.SHUT_DOWN, (id) => devices.shutDown(text(id)))
  handle(DeviceChannels.GRANTS, () => devices.grants())
  handle(DeviceChannels.REVOKE, (id) => devices.revoke(text(id)))
  handle(DeviceChannels.WATCH, (on) => {
    endViewWithWindow()
    devices.watch(on === true)
  })
  handle(DeviceChannels.TAKE_OVER, (id) => devices.takeOver(text(id)))
  handle(DeviceChannels.HAND_BACK, (id) => devices.handBack(text(id)))
  handle(DeviceChannels.PAIR_QR, () => devices.pairQr())
  handle(DeviceChannels.PAIR_CODE, (address, code) => devices.pairCode(address, code))
  handle(DeviceChannels.PAIR_CANCEL, () => devices.pairCancel())
  handle(DeviceChannels.CONNECT, (address) => devices.connectPhone(address))
  handle(DeviceChannels.CONNECT_KNOWN, (key) => devices.connectKnown(text(key)))
  handle(DeviceChannels.PAIRING_ADDRESS, () => devices.pairingAddress())
  handle(DeviceChannels.FORGET, (key) => devices.forgetPhone(text(key)))
  handle(DeviceChannels.STOP_AGENTS, (id) => devices.stopAgents(text(id)))
}
