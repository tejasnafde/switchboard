/**
 * The Device panel (Labs flags `device_panel` and `device_agents`): the types
 * the main process and the window share, and the pure rules for what a window
 * or an agent may send to a device. The backend is `src/main/devices/`.
 */
import type { SettingReader } from './limit-resume'
import { labsFlagOn } from './labs'

/** The devices the owner let agents use, as JSON. Admin-only (`device-auth.ts`), never in settings.json. */
export const DEVICE_CONSENT_SETTING = 'devices.agentConsent'

/** The phones paired over Wi-Fi, as JSON. Admin-only, like every `devices.` row. */
export const DEVICE_WIRELESS_SETTING = 'devices.wireless'

/** The picture quality the owner chose, by device id, as JSON. */
export const DEVICE_QUALITY_SETTING = 'devices.quality'

/** A person's own phone: its consent is never kept, whatever is stored or sent. */
export function isRealPhone(deviceId: string): boolean {
  return deviceId.startsWith('android-phone-')
}

export function devicePanelEnabled(env: NodeJS.ProcessEnv, getSetting: SettingReader): boolean {
  return labsFlagOn('device_panel', env, getSetting)
}

/** Needs the panel flag too: off while that one is off. */
export function deviceAgentsEnabled(env: NodeJS.ProcessEnv, getSetting: SettingReader): boolean {
  return labsFlagOn('device_agents', env, getSetting)
}

export type DeviceKind = 'android-phone' | 'android-emulator' | 'ios-simulator'

/** `needed`: never asked, or asked again. `once`: until that chat closes the device. */
export type DeviceConsentState = 'needed' | 'once' | 'always' | 'revoked'

/** `paused`: attached, but nothing shows it, so nothing is captured. */
export type DeviceViewState = 'off' | 'paused' | 'connecting' | 'streaming' | 'lost'

/**
 * Who has the device. An agent has it from its first command until its turn
 * ends or the owner takes over; `busy` while a command runs. Null: the owner.
 */
export type DeviceDriver = { who: 'owner'; at: number } | { who: 'agent'; chatId: string; busy: boolean; at: number }

/** `auto` fits the panel. */
export type DeviceQuality = 'auto' | 'sharp' | 'light'
export const DEVICE_QUALITIES: readonly DeviceQuality[] = ['auto', 'sharp', 'light']

/** How the video helper encodes. `maxSide` 0 is the device's own size. */
export interface DeviceStreamShape {
  maxSide: number
  fps: number
  bitrate: number
}

const AUTO_SIDES = [720, 1024, 1440]

/** `panelSide`: the longest side the panel can show, in physical pixels. Steps, so a drag of the edge restarts little. */
export function deviceStreamShape(quality: DeviceQuality, panelSide = 0): DeviceStreamShape {
  if (quality === 'sharp') return { maxSide: 0, fps: 60, bitrate: 8_000_000 }
  if (quality === 'light') return { maxSide: 720, fps: 15, bitrate: 1_000_000 }
  const wanted = panelSide > 0 ? panelSide : 1024
  const maxSide = AUTO_SIDES.find((side) => side >= wanted) ?? AUTO_SIDES[AUTO_SIDES.length - 1]
  return { maxSide, fps: 30, bitrate: maxSide > 1024 ? 4_000_000 : 2_000_000 }
}

export interface DeviceInfo {
  /** Stable across reconnects: a hash of the device's own identity, never the adb address. */
  id: string
  name: string
  kind: DeviceKind
  /** "Android 15", "iOS 26.1"; empty when it does not say. */
  version: string
  running: boolean
  attached: boolean
  view: DeviceViewState
  /** Why the picture was lost, while `view` is `lost`. */
  viewMessage: string | null
  /** The screen is locked. Null when the device does not say. */
  locked: boolean | null
  /** Null when the device does not say. */
  screenOn: boolean | null
  /** Root ids of the chats the owner attached it in. */
  ownerChats: string[]
  /** Switchboard started this virtual device, and stops it when it quits. */
  startedByUs: boolean
  quality: DeviceQuality
  consent: DeviceConsentState
  /** Root ids of the chats whose agent has it open. */
  agentChats: string[]
  driver: DeviceDriver | null
  /** The chat behind an agent that drives, or that the owner took it from. */
  driverChat: { id: string; title: string | null; agent: string } | null
  /** The owner took it over from an agent, which waits until `handBack` or the end of its turn. */
  takenOver: boolean
  /** How a phone is connected; null for a virtual device. */
  link: 'usb' | 'wifi' | null
  /** The owner stopped agents here: they are refused until a new card is approved. */
  agentsStopped: boolean
}

export const DEVICE_KIND_LABEL: Record<DeviceKind, string> = {
  'android-phone': 'Android phone',
  'android-emulator': 'Android emulator',
  'ios-simulator': 'iOS simulator',
}

/** One thing the panel needs. `ok: false` says plainly what is missing. */
export interface DeviceSetupItem {
  id: 'adb' | 'emulator' | 'ffmpeg' | 'xcode'
  label: string
  ok: boolean
  /** The devices it is for. A missing iOS item never holds up Android, and the other way round. */
  for: 'android' | 'ios'
  /** What works without it, or how to get it. */
  detail: string
}

export interface DeviceToolsState {
  status: 'missing' | 'downloading' | 'failed' | 'ready'
  doneBytes: number
  totalBytes: number
  /** Why the last download failed. */
  error: string | null
}

export interface DevicePanelState {
  tools: DeviceToolsState
  setup: DeviceSetupItem[]
  devices: DeviceInfo[]
  /** Phones that wait for "Allow USB debugging" on their own screen. */
  unauthorized: number
  /** Listing errors, in words for the user. */
  problems: string[]
  pairing: DevicePairing
  /** Phones paired over Wi-Fi from here. `id` is null until one was connected. */
  paired: Array<{ key: string; id: string | null; name: string; at: number; connecting: boolean }>
  os: 'mac' | 'windows' | 'linux'
  adb: { path: string; version: string } | null
  /** Xcode's simulators work here. */
  simulators: boolean
  agentsOn: boolean
  /** The root id of the chat that asked. */
  chatId: string | null
}

/** One line of the device list in Settings: a virtual device allowed for good, or a device chats use now. */
export interface DeviceGrant {
  id: string
  name: string
  kind: DeviceKind
  always: boolean
  chats: number
}

export interface DeviceMemory {
  availableBytes: number
  totalBytes: number
  low: boolean
}

export interface DeviceCapture {
  png: Uint8Array
  width: number
  height: number
}

/** What a consent card shows, as data. `detail` of the card says the same for a client that does not draw it. */
export interface DeviceAccessCard {
  deviceId: string
  device: string
  kind: DeviceKind
  link: 'usb' | 'wifi' | null
  computer: string
  agent: string
  /** Who gets the screenshots. */
  provider: string
  /** Only for a paired phone that asks: whether the device is that phone. */
  sameAsRequester?: SameDevice
}

/** Whether the device is the phone that shows the card. */
export type SameDevice = 'yes' | 'no' | 'unknown'

/** The newest screenshot an agent took in a chat, for a client that cannot show the live screen. In memory only. */
export interface DeviceShot {
  device: string
  /** Base64. */
  data: string
  mimeType: string
  /** Epoch ms. */
  at: number
  /** How many this chat took. */
  count: number
}

export const DEVICE_KIND_ARTICLE: Record<DeviceKind, string> = {
  'android-phone': 'a real phone',
  'android-emulator': 'an Android emulator',
  'ios-simulator': 'an iOS simulator',
}

// ─── Timeline rows ──────────────────────────────────────────────

/** Plain text on purpose: every client can show it. The desktop draws a row that matches as a divider. */
export const deviceRow = {
  allowed: (device: string, scope: 'once' | 'always') =>
    `Device access allowed · ${device}, ${scope === 'always' ? 'always' : 'this chat'}`,
  denied: (device: string) => `Device access denied · ${device}`,
  stopped: (device: string) => `Device access stopped · ${device}`,
  stoppedFrom: (client: string) => `Device access stopped · by you, from ${client}`,
  tookOver: (device: string) => `You took over ${device}`,
  handedBack: (device: string) => `You handed back ${device}`,
}

export function isDeviceRow(messageId: string, content: string): boolean {
  return (
    /^(device_|apr_)/.test(messageId) &&
    content.length < 200 &&
    /^(Device access (allowed|denied|stopped) · |You (took over|handed back) )[^\n]+$/.test(content)
  )
}

/** `wrong-code`: wrong or expired, adb does not tell them apart. */
export type DevicePairingError =
  | 'invalid'
  | 'wrong-code'
  | 'not-found'
  | 'paired-not-connected'
  | 'no-adb'
  | 'old-adb'
  | 'failed'

export interface DevicePairing {
  /** `waiting`: a QR code is shown and no phone answered yet. */
  step: 'idle' | 'waiting' | 'pairing' | 'connecting' | 'done' | 'failed'
  error: DevicePairingError | null
  /** The error in words for the user. */
  message: string | null
  /** The phone, when `done`. */
  deviceId: string | null
}

/** A stored answer. A `once` answer is never stored. */
export interface DeviceConsent {
  id: string
  name: string
  state: 'always' | 'revoked'
  /** Epoch ms. */
  at: number
}

export function parseDeviceConsents(raw: string | null): DeviceConsent[] {
  if (!raw) return []
  try {
    const list = JSON.parse(raw) as unknown
    if (!Array.isArray(list)) return []
    return list.filter(
      (c): c is DeviceConsent =>
        !!c &&
        typeof c.id === 'string' &&
        typeof c.name === 'string' &&
        typeof c.at === 'number' &&
        (c.state === 'always' || c.state === 'revoked'),
    )
  } catch {
    // An unreadable row counts as no consent.
    return []
  }
}

// ─── Video, main to window ──────────────────────────────────────

/** H.264 in Annex B when `description` is absent, else AVC with that decoder description. */
export type DeviceStreamMessage =
  | { type: 'status'; status: 'connecting' | 'streaming' | 'lost'; message?: string }
  | { type: 'config'; codec: string; description?: Uint8Array }
  | { type: 'packet'; key: boolean; timestamp: number; data: Uint8Array }
  /** An agent tapped at `x`, `y` on a screen of `width` by `height`, in the device's own units. */
  | { type: 'tap'; x: number; y: number; width: number; height: number }

// ─── Input, window to main ──────────────────────────────────────

export type DeviceButton = 'home' | 'back' | 'recents' | 'power'

export type DeviceInput =
  | { type: 'touch'; phase: 'begin' | 'move' | 'end'; x: number; y: number }
  | { type: 'key'; phase: 'down' | 'up'; key: string; code: string }
  | { type: 'text'; text: string }
  | { type: 'button'; button: DeviceButton }
  /** The decoder fell behind or failed: send a key frame. */
  | { type: 'keyframe' }

const DEVICE_TEXT_MAX = 10_000
const PHASES = new Set(['begin', 'move', 'end'])
const BUTTONS = new Set(['home', 'back', 'recents', 'power'])

/** One input message from the window, checked in the main process. Null when it is not one. */
export function parseDeviceInput(raw: unknown): DeviceInput | null {
  if (!raw || typeof raw !== 'object') return null
  const m = raw as Record<string, unknown>
  if (m.type === 'touch') {
    if (typeof m.phase !== 'string' || !PHASES.has(m.phase)) return null
    if (typeof m.x !== 'number' || typeof m.y !== 'number' || !Number.isFinite(m.x) || !Number.isFinite(m.y))
      return null
    const clamp = (n: number): number => Math.min(1, Math.max(0, n))
    return { type: 'touch', phase: m.phase as 'begin', x: clamp(m.x), y: clamp(m.y) }
  }
  if (m.type === 'key') {
    if (m.phase !== 'down' && m.phase !== 'up') return null
    if (typeof m.key !== 'string' || typeof m.code !== 'string' || m.key.length > 32 || m.code.length > 32) return null
    return { type: 'key', phase: m.phase, key: m.key, code: m.code }
  }
  if (m.type === 'text') {
    return typeof m.text === 'string' && m.text.length > 0 && m.text.length <= DEVICE_TEXT_MAX
      ? { type: 'text', text: m.text }
      : null
  }
  if (m.type === 'button') {
    return typeof m.button === 'string' && BUTTONS.has(m.button)
      ? { type: 'button', button: m.button as DeviceButton }
      : null
  }
  return m.type === 'keyframe' ? { type: 'keyframe' } : null
}

// ─── Agent control ──────────────────────────────────────────────

/**
 * What a control command does. `app` puts an app on the device, starts one or
 * opens a URL, so it follows the chat's permission mode like a shell command.
 */
export type DeviceControlClass = 'observe' | 'input' | 'app'

/** The only commands an agent may run. Everything else (batch, replay, settings, clipboard, connect ...) is refused. */
const CONTROL_COMMANDS: Readonly<Record<string, DeviceControlClass>> = {
  snapshot: 'observe',
  get: 'observe',
  is: 'observe',
  wait: 'observe',
  appstate: 'observe',
  apps: 'observe',
  press: 'input',
  click: 'input',
  fill: 'input',
  longpress: 'input',
  type: 'input',
  scroll: 'input',
  swipe: 'input',
  back: 'input',
  home: 'input',
  'app-switcher': 'input',
  keyboard: 'input',
  focus: 'input',
  find: 'input',
  alert: 'input',
  orientation: 'input',
  open: 'app',
  install: 'app',
  reinstall: 'app',
}

export const DEVICE_CONTROL_COMMANDS: readonly string[] = Object.keys(CONTROL_COMMANDS)

/** Flags that only shape a command. Anything that names a file, a device, a config or a server is left out. */
const VALUE_FLAGS = new Set([
  '--depth',
  '-d',
  '--scope',
  '-s',
  '--timeout',
  '--settle-quiet',
  '--count',
  '--pause-ms',
  '--pattern',
  '--pixels',
  '--until',
  '--max-passes',
  '--duration-ms',
  '--delay-ms',
])
const BARE_FLAGS = new Set([
  '-i',
  '--raw',
  '--diff',
  '--actions',
  '--force-full',
  '--settle',
  '--verify',
  '--first',
  '--last',
])

export interface DeviceControl {
  command: string
  args: string[]
  class: DeviceControlClass
}

export type ParsedDeviceControl = { ok: true; control: DeviceControl } | { ok: false; error: string }

const MAX_ARGS = 40
const MAX_ARG_CHARS = 4_000

export function parseDeviceControl(command: unknown, args: unknown): ParsedDeviceControl {
  if (typeof command !== 'string' || !Object.hasOwn(CONTROL_COMMANDS, command))
    return {
      ok: false,
      error: `That command is not allowed on a device. Use one of: ${DEVICE_CONTROL_COMMANDS.join(', ')}.`,
    }
  const list = args ?? []
  if (!Array.isArray(list) || list.some((a) => typeof a !== 'string'))
    return { ok: false, error: 'args must be a list of strings.' }
  const strings = list as string[]
  if (strings.length > MAX_ARGS || strings.some((a) => a.length > MAX_ARG_CHARS || a.includes('\0')))
    return { ok: false, error: `At most ${MAX_ARGS} args of ${MAX_ARG_CHARS} characters each.` }
  const positional: string[] = []
  for (let i = 0; i < strings.length; i++) {
    const arg = strings[i]
    // A negative number is a value, not a flag.
    if (!arg.startsWith('-') || /^-\d+(\.\d+)?$/.test(arg)) {
      positional.push(arg)
      continue
    }
    const eq = arg.indexOf('=')
    const name = eq > 0 ? arg.slice(0, eq) : arg
    if (BARE_FLAGS.has(name) && eq < 0) continue
    if (!VALUE_FLAGS.has(name)) return { ok: false, error: `The option ${name} is not allowed here.` }
    if (eq < 0) {
      const value = strings[++i]
      if (value === undefined || (value.startsWith('-') && !/^-\d/.test(value)))
        return { ok: false, error: `The option ${name} needs a value.` }
    }
  }
  if ((command === 'open' || command === 'install' || command === 'reinstall') && positional.length === 0)
    return { ok: false, error: `${command} needs ${command === 'open' ? 'an app id or a URL' : 'the path of an app'}.` }
  if (command === 'install' || command === 'reinstall') {
    const path = positional[positional.length - 1]
    if (!/^(\/|[A-Za-z]:[\\/])/.test(path)) return { ok: false, error: 'Give the absolute path of the app file.' }
  }
  return { ok: true, control: { command, args: strings, class: CONTROL_COMMANDS[command] } }
}

/** What a card and a log line call an app command. */
export function deviceControlLine(control: Pick<DeviceControl, 'command' | 'args'>): string {
  return [control.command, ...control.args].join(' ')
}
