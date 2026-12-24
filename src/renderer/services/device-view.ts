/**
 * What the Device tab shows, as pure decisions over the engine's snapshot
 * (`DevicePanelState`) and what the owner did in this chat. The components in
 * `components/device/` only draw the answer.
 */
import type { DeviceInfo, DeviceKind, DevicePanelState } from '@shared/device-panel'

/** What the owner did in one chat's tab. In memory. */
export interface DeviceChatUi {
  /** The list was asked for (Detach, Other devices) or offered a choice: nothing attaches by itself. */
  listed: boolean
  /** The setup request is in the composer. */
  asked: boolean
  /** Go on without adb. */
  iosOnly: boolean
  pairing: 'qr' | 'code' | null
  /** A virtual device on its way up; it opens when it runs. */
  startingId: string | null
  /** The device last shown here, to say so when it goes and to open it again when it returns. */
  last: DeviceRef | null
}

export type DeviceRef = Pick<DeviceInfo, 'id' | 'name' | 'kind' | 'link'>

export const NEW_DEVICE_CHAT: DeviceChatUi = {
  listed: false,
  asked: false,
  iosOnly: false,
  pairing: null,
  startingId: null,
  last: null,
}

export type DeviceBody =
  | { kind: 'loading' }
  | { kind: 'setup' }
  | { kind: 'pairing'; how: 'qr' | 'code' }
  | { kind: 'empty' }
  | { kind: 'list' }
  | { kind: 'starting'; device: DeviceInfo }
  | { kind: 'attached'; device: DeviceInfo; other: DeviceInfo | null }
  | { kind: 'gone'; device: DeviceRef; why: 'unplugged' | 'network' | 'stopped' }

/** The device this chat shows: the owner's first, else the one its agent opened. `other`: the agent's, beside it. */
export function shownDevice(state: DevicePanelState): { device: DeviceInfo | null; other: DeviceInfo | null } {
  const chat = state.chatId
  if (chat === null) return { device: null, other: null }
  const running = state.devices.filter((d) => d.running)
  const mine = running.find((d) => d.ownerChats.includes(chat)) ?? null
  const agents = running.find((d) => d.agentChats.includes(chat)) ?? null
  return { device: mine ?? agents, other: mine && agents && mine.id !== agents.id ? agents : null }
}

export function deviceBody(state: DevicePanelState | null, ui: DeviceChatUi): DeviceBody {
  if (!state) return { kind: 'loading' }
  if (state.tools.status !== 'ready' || (!state.adb && !ui.iosOnly)) return { kind: 'setup' }
  if (ui.pairing) return { kind: 'pairing', how: ui.pairing }
  const { device, other } = shownDevice(state)
  if (device) return { kind: 'attached', device, other }
  const starting = ui.startingId ? state.devices.find((d) => d.id === ui.startingId) : undefined
  if (starting) return { kind: 'starting', device: starting }
  if (ui.last && !ui.listed) {
    const now = state.devices.find((d) => d.id === ui.last!.id)
    if (!now?.running)
      return {
        kind: 'gone',
        device: ui.last,
        why: ui.last.kind !== 'android-phone' ? 'stopped' : ui.last.link === 'wifi' ? 'network' : 'unplugged',
      }
  }
  const nothing = state.devices.length === 0 && state.unauthorized === 0 && state.paired.length === 0
  return { kind: nothing ? 'empty' : 'list' }
}

/**
 * The device to attach without a click: the one that just came up or came
 * back, the only one that is ready, or the one this project used last. Never
 * one that would have to be started.
 */
export function autoAttach(state: DevicePanelState, ui: DeviceChatUi, lastUsed: string | null): string | null {
  const body = deviceBody(state, ui)
  const ready = state.devices.filter((d) => d.running)
  if (body.kind === 'starting') return body.device.running ? body.device.id : null
  if (body.kind !== 'list' || state.chatId === null || ui.listed) return null
  if (ui.last && ready.some((d) => d.id === ui.last!.id)) return ui.last.id
  if (ready.length === 1) return ready[0].id
  return ready.find((d) => d.id === lastUsed)?.id ?? null
}

// ─── The list ────────────────────────────────────────────────────

export interface DeviceRow {
  key: string
  /** Null for a phone that is not connected or not allowed yet. */
  id: string | null
  name: string
  line: string
  tone: 'muted' | 'warning'
  action: 'open' | 'start' | 'connect' | 'wait'
  /** A running virtual device can be stopped from its row. */
  canStop: boolean
  /** A phone paired over Wi-Fi from here: Connect and Forget act on it. */
  pairedKey: string | null
  note: 'unauthorized' | 'not-connected' | null
}

export interface DeviceSection {
  kind: DeviceKind
  title: string
  rows: DeviceRow[]
}

const SECTION_TITLE: Record<DeviceKind, string> = {
  'android-phone': 'Phones',
  'android-emulator': 'Android emulators',
  'ios-simulator': 'iOS simulators',
}

export function linkLabel(link: DeviceInfo['link']): string | null {
  return link === 'usb' ? 'USB' : link === 'wifi' ? 'Wi-Fi' : null
}

function line(...parts: Array<string | null>): string {
  return parts.filter(Boolean).join(' · ')
}

export function deviceSections(state: DevicePanelState): DeviceSection[] {
  const rowOf = (d: DeviceInfo): DeviceRow => {
    const phone = d.kind === 'android-phone'
    const starting = !d.running && d.startedByUs
    return {
      key: d.id,
      id: d.id,
      name: d.name,
      line: line(
        d.version,
        linkLabel(d.link),
        phone ? 'ready' : d.running ? 'running' : starting ? 'starting...' : 'stopped',
      ),
      tone: 'muted',
      action: d.running ? 'open' : starting ? 'wait' : 'start',
      canStop: !phone && d.running,
      pairedKey: d.link === 'wifi' ? (state.paired.find((p) => p.id === d.id)?.key ?? null) : null,
      note: null,
    }
  }
  const of = (kind: DeviceKind): DeviceRow[] =>
    state.devices
      .filter((d) => d.kind === kind)
      .sort((a, b) => Number(b.running) - Number(a.running))
      .map(rowOf)
  const waiting: DeviceRow[] = Array.from({ length: state.unauthorized }, (_, i) => ({
    key: `unauthorized-${i}`,
    id: null,
    name: 'Android phone',
    line: 'Unlock it and tap Allow',
    tone: 'warning',
    action: 'wait',
    canStop: false,
    pairedKey: null,
    note: 'unauthorized',
  }))
  const away: DeviceRow[] = state.paired
    .filter((p) => !state.devices.some((d) => d.id === p.id && d.running))
    .map((p) => ({
      key: `paired-${p.key}`,
      id: null,
      name: p.name,
      line: p.connecting ? 'Wi-Fi · reconnecting...' : 'Not connected',
      tone: 'muted',
      action: p.connecting ? 'wait' : 'connect',
      canStop: false,
      pairedKey: p.key,
      note: p.connecting ? null : 'not-connected',
    }))
  const sections: DeviceSection[] = [
    {
      kind: 'android-phone',
      title: SECTION_TITLE['android-phone'],
      rows: [...waiting, ...of('android-phone'), ...away],
    },
    { kind: 'android-emulator', title: SECTION_TITLE['android-emulator'], rows: of('android-emulator') },
    { kind: 'ios-simulator', title: SECTION_TITLE['ios-simulator'], rows: of('ios-simulator') },
  ]
  // Phones stay without rows: pairing is on their heading. Simulators say what they need on a Mac.
  return sections.filter(
    (s) => s.rows.length > 0 || s.kind === 'android-phone' || (s.kind === 'ios-simulator' && needsXcode(state)),
  )
}

export function needsXcode(state: Pick<DevicePanelState, 'os' | 'simulators'>): boolean {
  return state.os === 'mac' && !state.simulators
}

/** Muted text after a device's name in the chip's list. */
export function chipHint(d: DeviceInfo): string {
  return d.running ? line(linkLabel(d.link), d.view === 'streaming' ? 'live' : 'ready') : 'stopped'
}

// ─── The attached device ─────────────────────────────────────────

/** What the window knows about the video it shows. */
export interface StreamView {
  status: 'connecting' | 'streaming' | 'lost'
  message: string | null
  /** A frame of this device was drawn. */
  hasFrame: boolean
  /** Hidden and shown again: no new frame yet. */
  resuming: boolean
  /** Connecting again for longer than a blink. */
  slow: boolean
  width: number
  height: number
}

export type AttachedView = 'opening' | 'live' | 'lost'

export function attachedView(stream: StreamView): AttachedView {
  if (stream.status === 'lost') return 'lost'
  return stream.hasFrame ? 'live' : 'opening'
}

/** The last frame is old: it is shown dimmed. */
export function isStale(stream: StreamView): boolean {
  return stream.hasFrame && (stream.resuming || (stream.status === 'connecting' && stream.slow))
}

export function dotOf(d: DeviceInfo, stream: StreamView): 'live' | 'reconnecting' | 'idle' {
  if (stream.resuming || d.screenOn === false) return 'idle'
  return stream.status === 'streaming' ? 'live' : 'reconnecting'
}

export interface DeviceBand {
  who: 'agent' | 'owner'
  text: string
}

export function agentDrives(d: DeviceInfo): boolean {
  return d.driver?.who === 'agent' && !d.takenOver
}

export function deviceBand(d: DeviceInfo, chatId: string | null): DeviceBand | null {
  if (d.takenOver) return { who: 'owner', text: 'You have the device' }
  if (!agentDrives(d)) return null
  const agent = d.driverChat?.agent ?? 'An agent'
  const elsewhere = d.driverChat && d.driverChat.id !== chatId
  return {
    who: 'agent',
    text: elsewhere
      ? `${agent} in "${d.driverChat!.title ?? 'another chat'}" is using this device`
      : `${agent} is using this device`,
  }
}

export interface DeviceStatusInput {
  device: DeviceInfo
  other: DeviceInfo | null
  stream: StreamView
  fps: number
  /** A click or a key while an agent drives. */
  blocked: boolean
  /** "Screenshot added to the message", for two seconds. */
  notice: string | null
  pointing: boolean
  focused: boolean
  typing: boolean
  mac: boolean
}

export interface DeviceStatus {
  text: string
  busy?: boolean
  action?: 'wake' | 'show'
}

/** The one line under the screen, the most important thing first. */
export function deviceStatus(s: DeviceStatusInput): DeviceStatus {
  const agent = s.device.driverChat?.agent ?? 'The agent'
  if (s.notice) return { text: s.notice }
  if (agentDrives(s.device))
    return { text: s.blocked ? 'Press Take over to use it yourself.' : 'Watching · taps and keys are off' }
  if (s.device.takenOver && !s.pointing && !s.focused && !s.typing)
    return { text: `${agent} waits until you hand back` }
  if (s.pointing) return { text: 'Click what to show the agent · Esc cancels' }
  if (s.typing) return { text: `Typing goes to the device · ${s.mac ? 'Cmd' : 'Ctrl'} Esc to leave` }
  if (s.focused) return { text: 'Press Enter to type on the device' }
  if (s.stream.hasFrame && s.stream.resuming && !s.stream.slow)
    return { text: 'Paused while hidden. Resuming...', busy: true }
  if (isStale(s.stream)) return { text: 'Reconnecting...', busy: true }
  if (s.device.screenOn === false) return { text: 'The screen is off', action: 'wake' }
  if (s.device.locked) return { text: 'Locked. Agents wait until you unlock it.' }
  if (s.other) return { text: `${s.other.driverChat?.agent ?? 'The agent'} opened ${s.other.name}`, action: 'show' }
  return { text: s.stream.width ? `${s.stream.width} x ${s.stream.height} · ${s.fps} fps` : '' }
}

/** Whether an agent of this chat uses a device now: the dot on the tab, and Watch on its work row. */
export function agentDeviceInChat(state: DevicePanelState | null): DeviceInfo | null {
  if (!state?.chatId) return null
  return state.devices.find((d) => agentDrives(d) && d.driverChat?.id === state.chatId) ?? null
}

export function agentAccessLabel(d: DeviceInfo, agentsOn: boolean, chatId: string | null): string {
  if (!agentsOn) return 'Agents: off'
  if (d.consent === 'always') return 'Agents: always allowed'
  return chatId !== null && d.agentChats.includes(chatId) ? 'Agents: allowed in this chat' : 'Agents: ask first'
}

// ─── Setup ───────────────────────────────────────────────────────

export function megabytes(bytes: number): string {
  return `${Math.round(bytes / 1_000_000)} MB`
}

export function onThisComputer(os: DevicePanelState['os']): string {
  return os === 'mac' ? 'on this Mac' : os === 'windows' ? 'on this PC' : 'on this computer'
}

/** Put in the composer for the owner to send, never sent by the app. */
export const SETUP_REQUEST = `Set up adb (the Android platform tools) on this computer so the Switchboard Device tab can find it.

1. Check first. Run: adb version. If that fails, look for adb in the Android SDK folder:
   macOS ~/Library/Android/sdk/platform-tools
   Windows %LOCALAPPDATA%\\Android\\Sdk\\platform-tools
   Linux ~/Android/Sdk/platform-tools
2. If adb is not installed, install it:
   macOS: brew install --cask android-platform-tools
   Windows: winget install Google.PlatformTools
   Linux: sudo apt install adb (Debian, Ubuntu), sudo dnf install android-tools (Fedora) or sudo pacman -S android-tools (Arch)
   No package manager: download platform-tools from https://developer.android.com/tools/releases/platform-tools and unzip it into the SDK folder above.
3. If adb exists somewhere else and is not on PATH, tell me where it is and ask before you move or link anything.
4. Finish by running adb version and tell me the full path. Change nothing else.`

export interface StartQuestion {
  title: string
  body: string
  confirmLabel: string
  meter: { label: string; detail: string; share: number }
}

const START_WARN_BYTES = 4_000_000_000

/** Null: enough memory is free, start without asking. */
export function startQuestion(
  device: Pick<DeviceInfo, 'name' | 'kind'>,
  memory: { availableBytes: number; totalBytes: number },
): StartQuestion | null {
  if (memory.availableBytes >= START_WARN_BYTES) return null
  const gb = (bytes: number): string => (bytes / 1_000_000_000).toFixed(1)
  const used = Math.max(0, memory.totalBytes - memory.availableBytes)
  return {
    title: `Start ${device.name}?`,
    body: `It needs about ${device.kind === 'ios-simulator' ? 2 : 3} GB of memory and ${gb(memory.availableBytes)} GB is free. Other apps and agents may slow down or close.`,
    confirmLabel: 'Start anyway',
    meter: {
      label: 'Memory in use',
      detail: `${gb(used)} of ${gb(memory.totalBytes)} GB`,
      share: memory.totalBytes > 0 ? used / memory.totalBytes : 0,
    },
  }
}

// ─── Pairing ─────────────────────────────────────────────────────

export function pairingInputValid(address: string, code: string): boolean {
  const port = /^[^\s:]+:(\d{1,5})$|^\[[0-9a-fA-F:.%\w]+\]:(\d{1,5})$/.exec(address.trim())
  const n = Number(port?.[1] ?? port?.[2])
  return n > 0 && n < 65_536 && /^\d{6}$/.test(code)
}

// ─── Pointer and keys ────────────────────────────────────────────

/** Where on the device's screen a pointer is, 0 to 1. */
export function pointIn(rect: { left: number; top: number; width: number; height: number }, x: number, y: number) {
  const clamp = (n: number): number => Math.min(1, Math.max(0, n))
  return { x: clamp((x - rect.left) / (rect.width || 1)), y: clamp((y - rect.top) / (rect.height || 1)) }
}

/** The element that takes the device's keys carries this while the owner types there. */
export const DEVICE_TYPING_ATTRIBUTE = 'data-device-typing'

/** A key that belongs to the device: every one but the app's own shortcuts. */
export function isDeviceKey(e: Pick<KeyboardEvent, 'metaKey' | 'ctrlKey' | 'target'>, mac: boolean): boolean {
  if (mac ? e.metaKey : e.ctrlKey) return false
  return typeof Element !== 'undefined' && e.target instanceof Element && e.target.hasAttribute(DEVICE_TYPING_ATTRIBUTE)
}
