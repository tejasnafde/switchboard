/**
 * The one gate between an agent and a device. Every device tool call, and
 * every approved card, passes `authorizeDeviceCall` before anything touches a
 * device. Pure: what it needs to know is read fresh by the caller.
 */
import { DEVICE_KIND_LABEL, isRealPhone, type DeviceControlClass } from '@shared/device-panel'
import type { RuntimeMode } from '@shared/provider-events'
import { decidePermission } from '../provider/policy'
import type { FoundDevice } from './platform'

export const DEVICE_LIST_TOOL = 'device_list'
export const DEVICE_OPEN_TOOL = 'device_open'
export const DEVICE_SCREENSHOT_TOOL = 'device_screenshot'
export const DEVICE_CONTROL_TOOL = 'device_control'
export const DEVICE_CLOSE_TOOL = 'device_close'

export type DeviceAction = 'list' | 'open' | 'screenshot' | 'close' | DeviceControlClass

/** What an approval card runs, as data. */
export type DevicePlan =
  | { kind: 'device-consent'; deviceId: string; deviceName: string }
  | { kind: 'device-app'; deviceId: string; deviceName: string; command: string; args: string[] }

export function isDevicePlan(plan: { kind: string }): plan is DevicePlan {
  return plan.kind === 'device-consent' || plan.kind === 'device-app'
}

export interface DeviceFacts {
  /** Both Labs switches are on, read now. */
  enabled: boolean
  /** The owner opened the Device tab in this run and the tools are installed. */
  ready: boolean
  mode: RuntimeMode
  /** The device as it is connected now, or undefined. */
  device?: FoundDevice
  /** For this chat: allowed always, or once and still open. */
  consented: boolean
  /** This chat's agent opened it. */
  open: boolean
  /** The owner pressed Stop: a new card is needed, whatever was allowed before. */
  stopped: boolean
  /** The owner took the device over. For a list: one this chat was using. */
  takenOver: boolean
}

export type DeviceVerdict =
  | { decision: 'allow' }
  | { decision: 'refuse'; message: string }
  /** Ask the owner: for this device, or for this app command. */
  | { decision: 'ask'; about: 'device' | 'app' }

const refuse = (message: string): DeviceVerdict => ({ decision: 'refuse', message })

export const OWNER_HAS_DEVICE = 'The owner is using the device. Wait until it is handed back.'

/** `approved`: the owner just approved the card for this very action. */
export function authorizeDeviceCall(action: DeviceAction, facts: DeviceFacts, approved = false): DeviceVerdict {
  if (!facts.enabled) return refuse('Agents may not use devices: the owner turned that off in Settings > Labs.')
  if (!facts.ready)
    return refuse('Ask the user to open the Device tab beside the chat first. Nothing runs before they do.')
  if (facts.takenOver) return refuse(OWNER_HAS_DEVICE)
  if (action === 'list') return { decision: 'allow' }
  // A screenshot only reads. Everything else changes the device or what is attached.
  if (action !== 'screenshot' && facts.mode === 'plan')
    return refuse('Plan mode never controls a device. You can take a screenshot of one that is already open.')
  if (!facts.device) return refuse('That device is not connected. Call device_list for the current ids.')
  if (action === 'close') return { decision: 'allow' }
  if (!facts.device.running)
    return refuse(`${facts.device.name} is not running. Only the user can start it, from the Device tab.`)
  if (action === 'open') {
    if ((facts.consented && !facts.stopped) || approved) return { decision: 'allow' }
    return { decision: 'ask', about: 'device' }
  }
  if (facts.stopped)
    return refuse('Device access was taken back by the owner. Do not go on with it unless they ask you to.')
  if (!facts.consented) return refuse('The user has not let agents use this device. Call device_open to ask.')
  if (!facts.open) return refuse('That device is not open. Call device_open first.')
  if (action !== 'app' || approved) return { decision: 'allow' }
  // Installing, launching and opening a URL follow the chat's mode like a shell command.
  const permission = decidePermission(facts.mode, 'Bash')
  if (permission === 'allow') return { decision: 'allow' }
  if (permission === 'deny') return refuse('This chat may not install or open apps.')
  return { decision: 'ask', about: 'app' }
}

const LINK_TEXT = { usb: ', a real phone on USB', wifi: ', a real phone on Wi-Fi' }

/**
 * The card, as plain text. An iPhone shows only the first six lines, so the
 * device, the computer and what it lets the agent do come first.
 */
export function consentCardText(device: FoundDevice, computer: string): string {
  const real = isRealPhone(device.id)
  const what = real ? LINK_TEXT[device.link ?? 'usb'] : ` (${DEVICE_KIND_LABEL[device.kind]})`
  const lines = [
    `Let the agent of this chat use ${device.name}${what}, attached to ${computer}? ` +
      'It sees the whole screen, taps, types and opens apps, and what it sees goes to its model provider.',
    real
      ? 'Use a test phone, or sign out of personal, banking and message apps first.'
      : 'Do not sign in to personal or banking accounts on it.',
    'Approve allows this chat only, until the device is closed or you stop it.',
    '',
    "Tapping an app icon can open that app without another question. Installing an app, starting one by name and opening a URL follow the chat's permission mode.",
  ]
  if (device.kind !== 'ios-simulator')
    lines.push('The first command puts a small helper app on the device that reads the screen for the agent.')
  return lines.join('\n')
}
