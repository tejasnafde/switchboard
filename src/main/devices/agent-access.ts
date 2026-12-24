/**
 * The one gate between an agent and a device. Every device tool call, and
 * every approved card, passes `authorizeDeviceCall` before anything touches a
 * device. Pure: what it needs to know is read fresh by the caller.
 */
import {
  DEVICE_KIND_ARTICLE,
  isRealPhone,
  type DeviceAccessCard,
  type DeviceControlClass,
  type SameDevice,
} from '@shared/device-panel'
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
  | { kind: 'device-consent'; deviceId: string; deviceName: string; access: DeviceAccessCard }
  | { kind: 'device-app'; deviceId: string; deviceName: string; computer: string; command: string; args: string[] }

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
  /** A real phone whose screen is locked. Read only for a call that acts on the screen. */
  locked: boolean
  /** The owner said no to this device in this turn. */
  denied: boolean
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
  if (!facts.enabled) return refuse('Agents may not use devices: the owner turned that off in Settings > Chat.')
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
    if (facts.denied) return refuse(`The user said no to ${facts.device.name}. Do not ask again.`)
    return { decision: 'ask', about: 'device' }
  }
  if (facts.stopped)
    return refuse('Device access was taken back by the owner. Do not go on with it unless they ask you to.')
  if (!facts.consented) return refuse('The user has not let agents use this device. Call device_open to ask.')
  if (!facts.open) return refuse('That device is not open. Call device_open first.')
  if (action !== 'screenshot' && action !== 'observe' && facts.locked)
    return refuse(`${facts.device.name} is locked. Wait until the user unlocks it.`)
  if (action !== 'app' || approved) return { decision: 'allow' }
  // Installing, launching and opening a URL follow the chat's mode like a shell command.
  const permission = decidePermission(facts.mode, 'Bash')
  if (permission === 'allow') return { decision: 'allow' }
  if (permission === 'deny') return refuse('This chat may not install or open apps.')
  return { decision: 'ask', about: 'app' }
}

const HAND_LINE = 'Check that this is not the phone in your hand.'

/**
 * The card, as plain text, for a client that does not draw `DeviceAccessCard`.
 * An iPhone shows only the first six lines, so what the owner must know comes
 * first. `same`: whether the client that asks for it is the device.
 */
export function consentCardText(access: DeviceAccessCard, same: SameDevice = 'unknown'): string {
  const { agent, device, computer, provider, kind } = access
  if (same === 'yes')
    return [
      'This is the phone in your hand.',
      `${agent} wants to control this phone (${device}), through ${computer}.`,
      'It would see and tap everything here, this chat included, while you hold it.',
      SAME_PHONE_REFUSAL,
    ].join('\n')
  const real = isRealPhone(access.deviceId)
  const lines = [
    `${agent} wants to use ${device}, ${DEVICE_KIND_ARTICLE[kind]} ${real ? 'attached to' : 'on'} ${computer}.`,
    'It sees the screen, taps and types.',
    `Screenshots go to ${provider}${real ? ', notifications included' : ''}.`,
    real ? 'Real phone: sign out of personal accounts first.' : 'Use test accounts only.',
    ...(real && same === 'unknown' ? [HAND_LINE] : []),
    'Approve allows this chat only.',
    '',
    "Tapping an app icon can open that app without another question. Installing an app, starting one by name and opening a URL follow the chat's permission mode.",
  ]
  if (kind !== 'ios-simulator')
    lines.push('The first command puts a small helper app on the device that reads the screen for the agent.')
  return lines.join('\n')
}

export const SAME_PHONE_REFUSAL = 'Answer from the computer or another phone instead.'

/** `HAND_LINE` in one line, to leave the room to the URL. */
const APP_HAND_LINE = 'On a phone: check it is another one.'

type AppPlan = Extract<DevicePlan, { kind: 'device-app' }>

/** A line break, or a character that hides or reorders text, would make the card name something else than what runs. */
const visible = (text: string): string =>
  text.replace(/[\p{C}\p{Zl}\p{Zp}]/gu, (c) => `\\u{${c.codePointAt(0)!.toString(16)}}`)

/** The one action, with every argument in full. */
function appAction({ command, args }: AppPlan): string {
  const what = args.map((a) => visible(/\s/.test(a) ? JSON.stringify(a) : a)).join(' ')
  if (command !== 'open') return `${command === 'install' ? 'Install' : 'Reinstall'} the app ${what}`
  if (args.length > 1) return `Open ${what}`
  return `Open the ${/^[a-z][a-z\d+.-]*:/i.test(args[0]) ? 'URL' : 'app'} ${what}`
}

const appLines = (plan: AppPlan): string[] => [
  appAction(plan),
  `Once, on ${visible(plan.deviceName)} through ${plan.computer}.`,
]

/** The card for an app command, as plain text. The action comes first, so a client that cuts the text cuts it last. */
export function appCardText(plan: AppPlan, same: SameDevice = 'unknown'): string {
  const lines = appLines(plan)
  if (same === 'yes') return ['This is the phone in your hand.', ...lines, SAME_PHONE_REFUSAL].join('\n')
  if (same === 'unknown' && isRealPhone(plan.deviceId)) lines.push(APP_HAND_LINE)
  if (!phoneShowsAll(plan)) lines.push(TOO_LONG_FOR_PHONE)
  return lines.join('\n')
}

export const TOO_LONG_FOR_PHONE = 'Too long to show in full on a phone. Approve this on your computer.'

/** An iPhone shows six lines of a card and cuts the rest without a word; 36 characters fit on a narrow one. */
export function phoneShowsAll(plan: AppPlan): boolean {
  return [...appLines(plan), APP_HAND_LINE].reduce((sum, line) => sum + Math.ceil(line.length / 36), 0) <= 6
}
