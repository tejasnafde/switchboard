import { AppState } from 'react-native'
import * as Network from 'expo-network'
import { getClient, installNetworkWatch, useConnectionsStore } from '../connections'
import { SwitchboardClient } from '../../lib/api'

jest.mock('expo-network', () => ({ getNetworkStateAsync: jest.fn(), addNetworkStateListener: jest.fn() }))
jest.mock('../../lib/push', () => ({ obtainPushToken: jest.fn() }))

type State = { type: string; isConnected: boolean }
const wifi = { type: 'WIFI', isConnected: true }
const cellular = { type: 'CELLULAR', isConnected: true }
const none = { type: 'NONE', isConnected: false }

let emit: (state: State) => void = () => {}
let uninstall: () => void = () => {}
const transport = { resume: jest.fn(), setOnline: jest.fn() }

beforeEach(async () => {
  jest.clearAllMocks()
  AppState.currentState = 'active'
  jest.mocked(Network.getNetworkStateAsync).mockResolvedValue(wifi as never)
  jest.mocked(Network.addNetworkStateListener).mockImplementation((listener) => {
    emit = listener as never
    return { remove: jest.fn() } as never
  })
  jest.spyOn(SwitchboardClient, 'overWs').mockReturnValue(
    new SwitchboardClient({
      invoke: jest.fn(),
      on: jest.fn(() => () => {}),
      close: jest.fn(),
      ...transport,
    } as never),
  )
  useConnectionsStore.setState({
    configs: [{ id: 'mac', label: 'Mac', kind: 'ws', url: 'ws://localhost' }],
    status: {},
  })
  useConnectionsStore.getState().connect('mac')
  for (let i = 0; i < 50 && !getClient('mac'); i++) await new Promise((r) => setTimeout(r, 0))
  uninstall = installNetworkWatch()
  await Promise.resolve()
  await Promise.resolve()
})

afterEach(() => {
  uninstall()
  useConnectionsStore.getState().disconnect('mac')
  jest.restoreAllMocks()
})

test('a move from Wi-Fi to cellular checks the open socket', () => {
  emit(wifi)
  expect(transport.resume).not.toHaveBeenCalled()
  emit(cellular)
  expect(transport.resume).toHaveBeenCalledTimes(1)
})

test('coming back to the same Wi-Fi after no network checks the socket once', () => {
  emit(none)
  expect(transport.resume).not.toHaveBeenCalled()
  expect(transport.setOnline).toHaveBeenLastCalledWith(false)
  emit(wifi)
  expect(transport.setOnline).toHaveBeenLastCalledWith(true)
  expect(transport.resume).toHaveBeenCalledTimes(1)
})

test('in the background nothing is dialed', () => {
  AppState.currentState = 'background'
  emit(cellular)
  expect(transport.resume).not.toHaveBeenCalled()
})
