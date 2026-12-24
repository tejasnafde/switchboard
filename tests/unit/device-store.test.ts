import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { DeviceInfo, DevicePanelState } from '@shared/device-panel'

const emulator: DeviceInfo = {
  id: 'emu',
  name: 'Demo Emulator',
  kind: 'android-emulator',
  version: 'Android 15',
  running: false,
  attached: false,
  view: 'off',
  viewMessage: null,
  locked: false,
  screenOn: null,
  ownerChats: [],
  startedByUs: false,
  quality: 'auto',
  consent: 'needed',
  agentChats: [],
  driver: null,
  driverChat: null,
  takenOver: false,
  link: null,
  agentsStopped: false,
} as DeviceInfo

const snapshot = (chatId: string | null, over: Partial<DeviceInfo> = {}): DevicePanelState =>
  ({ chatId, devices: [{ ...emulator, ...over }], paired: [], unauthorized: 0 }) as unknown as DevicePanelState

vi.mock('../../src/renderer/components/ui/confirm', () => ({ confirm: vi.fn() }))
const devices = { state: vi.fn(), memory: vi.fn(), start: vi.fn() }

describe('device store', () => {
  let store: typeof import('../../src/renderer/stores/device-store')
  beforeEach(async () => {
    vi.resetModules()
    vi.resetAllMocks()
    vi.stubGlobal('window', { api: { devices } })
    store = await import('../../src/renderer/stores/device-store')
  })

  it('drops the device of the other chat before the new answer is there', async () => {
    devices.state.mockResolvedValue(snapshot('a', { running: true, ownerChats: ['a'] }))
    store.showDeviceChat('a', true)
    await store.refreshDevices()
    expect(store.useDeviceStore.getState().state?.chatId).toBe('a')

    let answer!: (s: DevicePanelState) => void
    devices.state.mockReturnValueOnce(new Promise((r) => (answer = r)))
    store.showDeviceChat('b', true)
    expect(store.useDeviceStore.getState()).toMatchObject({ sessionId: 'b', state: null })
    const read = store.refreshDevices()
    devices.state.mockResolvedValue(snapshot('b'))
    answer(snapshot('b'))
    await read
    expect(store.useDeviceStore.getState().state?.chatId).toBe('b')
  })

  it('reads nothing until the tab was opened once', async () => {
    store.showDeviceChat('a', false)
    expect(devices.state).not.toHaveBeenCalled()
    devices.state.mockResolvedValue(snapshot('a'))
    store.showDeviceChat('a', true)
    await store.refreshDevices()
    const reads = devices.state.mock.calls.length
    store.showDeviceChat('b', false)
    expect(devices.state.mock.calls.length).toBe(reads + 1)
  })

  it('a refresh during a read ends only when the newer read is in', async () => {
    store.useDeviceStore.setState({ sessionId: 'a' })
    let first!: (s: DevicePanelState) => void
    devices.state.mockReturnValueOnce(new Promise((r) => (first = r)))
    void store.refreshDevices()
    devices.state.mockResolvedValueOnce(snapshot('a', { name: 'newer' }))
    const second = store.refreshDevices()
    first(snapshot('a', { name: 'older' }))
    await second
    expect(store.useDeviceStore.getState().state?.devices[0].name).toBe('newer')
  })

  it('goes back to the list when a virtual device stops while it starts', async () => {
    store.useDeviceStore.setState({ sessionId: 'a' })
    devices.memory.mockResolvedValue({ availableBytes: 9e9, totalBytes: 16e9, low: false })
    let started!: () => void
    devices.start.mockReturnValue(new Promise<void>((r) => (started = r)))
    devices.state.mockResolvedValue(snapshot('a'))
    const start = store.startDevice('a', emulator)
    await vi.waitFor(() => expect(devices.start).toHaveBeenCalledWith('emu'))
    await store.refreshDevices()
    expect(store.useDeviceStore.getState().chats.a.startingId).toBe('emu')

    devices.state.mockResolvedValue(snapshot('a', { startedByUs: true }))
    started()
    await start
    expect(store.useDeviceStore.getState().chats.a.startingId).toBe('emu')

    devices.state.mockResolvedValue(snapshot('a'))
    await store.refreshDevices()
    expect(store.useDeviceStore.getState().chats.a).toMatchObject({ startingId: null, listed: true })
    expect(store.useDeviceStore.getState().error).toBe('Demo Emulator stopped before it was ready.')
  })
})
