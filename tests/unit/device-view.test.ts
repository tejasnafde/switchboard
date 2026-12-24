/** What the Device tab shows, decided from the engine's snapshot. */
import { describe, expect, it } from 'vitest'
import type { DeviceInfo, DevicePanelState } from '@shared/device-panel'
import {
  NEW_DEVICE_CHAT,
  SETUP_REQUEST,
  agentAccessLabel,
  agentDeviceInChat,
  attachedView,
  autoAttach,
  deviceBand,
  deviceBody,
  deviceSections,
  deviceStatus,
  dotOf,
  isStale,
  pairingInputValid,
  pointIn,
  startQuestion,
  type DeviceChatUi,
  type DeviceStatusInput,
  type StreamView,
} from '../../src/renderer/services/device-view'

const CHAT = 'chat-1'

function device(over: Partial<DeviceInfo> = {}): DeviceInfo {
  return {
    id: 'android-phone-1',
    name: 'Demo Phone',
    kind: 'android-phone',
    version: 'Android 15',
    running: true,
    attached: false,
    view: 'off',
    viewMessage: null,
    locked: false,
    screenOn: true,
    ownerChats: [],
    startedByUs: false,
    quality: 'auto',
    consent: 'needed',
    agentChats: [],
    driver: null,
    driverChat: null,
    takenOver: false,
    link: 'usb',
    agentsStopped: false,
    ...over,
  }
}

const emulator = (over: Partial<DeviceInfo> = {}): DeviceInfo =>
  device({ id: 'android-emulator-1', name: 'Medium Phone', kind: 'android-emulator', link: null, ...over })

const driven = (over: Partial<DeviceInfo> = {}): DeviceInfo =>
  device({
    agentChats: [CHAT],
    driver: { who: 'agent', chatId: CHAT, busy: true, at: 1 },
    driverChat: { id: CHAT, title: 'Sign in button', agent: 'Claude' },
    ...over,
  })

function state(over: Partial<DevicePanelState> = {}): DevicePanelState {
  return {
    tools: { status: 'ready', doneBytes: 0, totalBytes: 23_000_000, error: null },
    setup: [],
    devices: [],
    unauthorized: 0,
    problems: [],
    pairing: { step: 'idle', error: null, message: null, deviceId: null },
    paired: [],
    os: 'mac',
    adb: { path: '/opt/adb', version: '37.0.3' },
    simulators: true,
    agentsOn: false,
    chatId: CHAT,
    ...over,
  }
}

const ui = (over: Partial<DeviceChatUi> = {}): DeviceChatUi => ({ ...NEW_DEVICE_CHAT, ...over })
const lastPhone = { id: 'android-phone-1', name: 'Demo Phone', kind: 'android-phone' as const, link: 'usb' as const }

describe('the body of the tab', () => {
  it('asks for what is missing first, and lets simulators go on without adb', () => {
    expect(deviceBody(null, ui()).kind).toBe('loading')
    const noTools = state({
      tools: { status: 'missing', doneBytes: 0, totalBytes: 1, error: null },
      devices: [device()],
    })
    expect(deviceBody(noTools, ui()).kind).toBe('setup')
    expect(deviceBody(state({ adb: null }), ui()).kind).toBe('setup')
    expect(deviceBody(state({ adb: null }), ui({ iosOnly: true })).kind).toBe('empty')
  })

  it('shows the list for anything it could act on, else how to connect', () => {
    expect(deviceBody(state(), ui()).kind).toBe('empty')
    expect(deviceBody(state({ unauthorized: 1 }), ui()).kind).toBe('list')
    expect(
      deviceBody(state({ paired: [{ key: 'k', id: null, name: 'Demo', at: 1, connecting: false }] }), ui()).kind,
    ).toBe('list')
    expect(deviceBody(state({ devices: [emulator({ running: false })] }), ui()).kind).toBe('list')
  })

  it('shows only a device of this chat', () => {
    expect(deviceBody(state({ devices: [device({ ownerChats: ['other'] })] }), ui()).kind).toBe('list')
    expect(deviceBody(state({ devices: [device({ ownerChats: [CHAT] })] }), ui()).kind).toBe('attached')
    expect(deviceBody(state({ devices: [driven()] }), ui()).kind).toBe('attached')
    expect(deviceBody(state({ devices: [device({ ownerChats: [CHAT] })], chatId: null }), ui()).kind).toBe('list')
  })

  it("keeps the owner's device in front when the agent opens another", () => {
    const body = deviceBody(state({ devices: [driven(), emulator({ ownerChats: [CHAT] })] }), ui())
    expect(body).toMatchObject({ kind: 'attached', device: { name: 'Medium Phone' }, other: { name: 'Demo Phone' } })
  })

  it('says how a device went, until the owner asks for the list', () => {
    expect(deviceBody(state(), ui({ last: lastPhone }))).toMatchObject({ kind: 'gone', why: 'unplugged' })
    expect(deviceBody(state(), ui({ last: { ...lastPhone, link: 'wifi' } }))).toMatchObject({ why: 'network' })
    const off = state({ devices: [emulator({ running: false })] })
    const last = { id: 'android-emulator-1', name: 'M', kind: 'android-emulator' as const, link: null }
    expect(deviceBody(off, ui({ last }))).toMatchObject({ kind: 'gone', why: 'stopped' })
    expect(deviceBody(off, ui({ last, listed: true })).kind).toBe('list')
  })
})

describe('attaching without a click', () => {
  it('takes the only ready device', () => {
    expect(autoAttach(state({ devices: [device()] }), ui(), null)).toBe('android-phone-1')
  })
  it('never starts a stopped one', () => {
    expect(autoAttach(state({ devices: [emulator({ running: false })] }), ui(), null)).toBeNull()
  })
  it('offers a choice between two, unless the project used one of them last', () => {
    const two = state({ devices: [device(), emulator()] })
    expect(autoAttach(two, ui(), null)).toBeNull()
    expect(autoAttach(two, ui(), 'android-emulator-1')).toBe('android-emulator-1')
  })
  it('does nothing after Detach, without a chat, or during setup', () => {
    expect(autoAttach(state({ devices: [device()] }), ui({ listed: true }), null)).toBeNull()
    expect(autoAttach(state({ devices: [device()], chatId: null }), ui(), null)).toBeNull()
    expect(autoAttach(state({ devices: [device()], adb: null }), ui(), null)).toBeNull()
  })
  it('opens again the one that came back, and the one that finished starting', () => {
    const both = state({ devices: [device(), emulator()] })
    expect(autoAttach(both, ui({ last: lastPhone }), null)).toBe('android-phone-1')
    expect(autoAttach(both, ui({ startingId: 'android-emulator-1' }), null)).toBe('android-emulator-1')
    const up = state({ devices: [device(), emulator({ running: false })] })
    expect(autoAttach(up, ui({ startingId: 'android-emulator-1' }), null)).toBeNull()
  })
})

describe('the list', () => {
  it('words each row and its action', () => {
    const sections = deviceSections(
      state({
        devices: [
          device(),
          device({ id: 'android-phone-2', name: 'Demo Tablet', link: 'wifi' }),
          emulator({ running: false }),
          emulator({ id: 'android-emulator-2', name: 'Small Phone' }),
        ],
        unauthorized: 1,
        paired: [
          { key: 'a', id: 'android-phone-2', name: 'Demo Tablet', at: 1, connecting: false },
          { key: 'b', id: null, name: 'Old Phone', at: 1, connecting: false },
          { key: 'c', id: null, name: 'New Phone', at: 1, connecting: true },
        ],
      }),
    )
    expect(sections.map((s) => s.title)).toEqual(['Phones', 'Android emulators'])
    expect(sections[0].rows.map((r) => [r.name, r.line, r.action, r.pairedKey])).toEqual([
      ['Android phone', 'Unlock it and tap Allow', 'wait', null],
      ['Demo Phone', 'Android 15 · USB · ready', 'open', null],
      ['Demo Tablet', 'Android 15 · Wi-Fi · ready', 'open', 'a'],
      ['Old Phone', 'Not connected', 'connect', 'b'],
      ['New Phone', 'Wi-Fi · reconnecting...', 'wait', 'c'],
    ])
    expect(sections[1].rows.map((r) => [r.name, r.line, r.action, r.canStop])).toEqual([
      ['Small Phone', 'Android 15 · running', 'open', true],
      ['Medium Phone', 'Android 15 · stopped', 'start', false],
    ])
  })
  it('names Xcode only on a Mac without it', () => {
    const titles = (over: Partial<DevicePanelState>) => deviceSections(state(over)).map((s) => s.title)
    expect(titles({ simulators: false })).toContain('iOS simulators')
    expect(titles({ simulators: false, os: 'windows' })).not.toContain('iOS simulators')
  })
})

const live: StreamView = {
  status: 'streaming',
  message: null,
  hasFrame: true,
  resuming: false,
  slow: false,
  width: 540,
  height: 1200,
}

describe('an attached device', () => {
  const line = (over: Partial<DeviceStatusInput> = {}) =>
    deviceStatus({
      device: device({ ownerChats: [CHAT] }),
      other: null,
      stream: live,
      fps: 30,
      blocked: false,
      notice: null,
      pointing: false,
      focused: false,
      typing: false,
      mac: true,
      ...over,
    })

  it('says one thing, the most important first', () => {
    expect(line().text).toBe('540 x 1200 · 30 fps')
    expect(line({ device: device({ locked: true }) }).text).toBe('Locked. Agents wait until you unlock it.')
    expect(line({ device: device({ locked: true, screenOn: false }) })).toEqual({
      text: 'The screen is off',
      action: 'wake',
    })
    expect(line({ typing: true, focused: true }).text).toBe('Typing goes to the device · Cmd Esc to leave')
    expect(line({ typing: true, mac: false }).text).toContain('Ctrl Esc')
    expect(line({ focused: true }).text).toBe('Press Enter to type on the device')
    expect(line({ pointing: true, focused: true }).text).toContain('Esc cancels')
    expect(line({ device: driven(), typing: true }).text).toBe('Watching · taps and keys are off')
    expect(line({ device: driven(), blocked: true }).text).toBe('Press Take over to use it yourself.')
    expect(line({ device: driven({ takenOver: true }) }).text).toBe('Claude waits until you hand back')
    expect(line({ other: driven() })).toEqual({ text: 'Claude opened Demo Phone', action: 'show' })
  })

  it('tells a paused picture from a broken one, and shows neither for a blink', () => {
    expect(line({ stream: { ...live, resuming: true } }).text).toBe('Paused while hidden. Resuming...')
    expect(line({ stream: { ...live, status: 'connecting' } }).busy).toBeUndefined()
    const slow: StreamView = { ...live, status: 'connecting', slow: true }
    expect(line({ stream: slow }).text).toBe('Reconnecting...')
    expect(isStale(slow)).toBe(true)
    expect(dotOf(device(), slow)).toBe('reconnecting')
    expect(attachedView({ ...live, hasFrame: false, status: 'connecting' })).toBe('opening')
    expect(attachedView({ ...live, status: 'lost' })).toBe('lost')
  })

  it('names who drives, and the other chat when it is one', () => {
    expect(deviceBand(device(), CHAT)).toBeNull()
    expect(deviceBand(driven(), CHAT)).toEqual({ who: 'agent', text: 'Claude is using this device' })
    expect(deviceBand(driven(), 'chat-2')?.text).toBe('Claude in "Sign in button" is using this device')
    expect(deviceBand(driven({ takenOver: true }), CHAT)).toEqual({ who: 'owner', text: 'You have the device' })
  })

  it('marks the tab only for an agent of this chat', () => {
    expect(agentDeviceInChat(state({ devices: [driven()] }))?.name).toBe('Demo Phone')
    expect(agentDeviceInChat(state({ devices: [driven()], chatId: 'chat-2' }))).toBeNull()
    expect(agentDeviceInChat(state({ devices: [driven({ takenOver: true })] }))).toBeNull()
  })

  it('says what agents may do', () => {
    expect(agentAccessLabel(driven(), false, CHAT)).toBe('Agents: off')
    expect(agentAccessLabel(driven(), true, CHAT)).toBe('Agents: allowed in this chat')
    expect(agentAccessLabel(device(), true, CHAT)).toBe('Agents: ask first')
    expect(agentAccessLabel(emulator({ consent: 'always' }), true, CHAT)).toBe('Agents: always allowed')
  })
})

describe('starting a virtual device', () => {
  it('asks only when memory is short', () => {
    expect(startQuestion(emulator(), { availableBytes: 5e9, totalBytes: 16e9 })).toBeNull()
    const question = startQuestion(emulator(), { availableBytes: 1.2e9, totalBytes: 8e9 })
    expect(question?.body).toContain('about 3 GB of memory and 1.2 GB is free')
    expect(question?.meter.detail).toBe('6.8 of 8.0 GB')
    expect(
      startQuestion(emulator({ kind: 'ios-simulator' }), { availableBytes: 1e9, totalBytes: 8e9 })?.body,
    ).toContain('about 2 GB')
  })
})

describe('small rules', () => {
  it('checks a pairing address and code before it sends them', () => {
    expect(pairingInputValid('192.168.1.24:37215', '123456')).toBe(true)
    expect(pairingInputValid('[fe80::1]:37215', '123456')).toBe(true)
    expect(pairingInputValid('192.168.1.24', '123456')).toBe(false)
    expect(pairingInputValid('192.168.1.24:99999', '123456')).toBe(false)
    expect(pairingInputValid('192.168.1.24:37215', '12345')).toBe(false)
  })
  it('keeps a point on the screen', () => {
    const rect = { left: 10, top: 20, width: 100, height: 200 }
    expect(pointIn(rect, 60, 120)).toEqual({ x: 0.5, y: 0.5 })
    expect(pointIn(rect, 500, 0)).toEqual({ x: 1, y: 0 })
  })
  it('puts the exact install commands in the request', () => {
    for (const text of [
      '--cask android-platform-tools',
      'Google.PlatformTools',
      'apt install adb',
      '%LOCALAPPDATA%\\Android',
    ])
      expect(SETUP_REQUEST).toContain(text)
  })
})
