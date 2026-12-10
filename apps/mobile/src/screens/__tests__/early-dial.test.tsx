/**
 * Cold start: a direct machine dials as soon as the keystore and the cached
 * feeds are read, without waiting for the Google token an IAP machine needs.
 */
import React from 'react'
import { act } from 'react-test-renderer'
import ConnectionsScreen from '../ConnectionsScreen'
import { renderComponent } from '../../test/render'
import { useConnectionsStore } from '../../stores/connections'

let releaseGoogle: () => void = () => undefined
jest.mock('@react-navigation/native', () => ({
  useNavigation: () => ({ navigate: jest.fn(), setOptions: jest.fn(), reset: jest.fn() }),
  useFocusEffect: () => undefined,
}))
jest.mock('../../lib/google-auth', () => ({
  warmUpGoogleAuth: () =>
    new Promise<boolean>((resolve) => {
      releaseGoogle = () => resolve(true)
    }),
  getSignedInEmail: async () => null,
}))
jest.mock('expo-network', () => ({}))

const settle = (): Promise<void> =>
  act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0))
  })

it('dials a direct machine before the Google token and an IAP machine after it', async () => {
  const connect = jest.fn()
  useConnectionsStore.setState({
    connect,
    configs: [
      { id: 'mac', label: 'Mac', kind: 'ws', url: 'ws://127.0.0.1:8765', session: 's' },
      { id: 'vm', label: 'VM', kind: 'iap', project: 'acme', zone: 'z', instance: 'demo-vm-1', port: 8766 },
    ],
  })

  renderComponent(<ConnectionsScreen />)
  await settle()
  expect(connect.mock.calls).toEqual([['mac']])

  releaseGoogle()
  await settle()
  expect(connect.mock.calls).toEqual([['mac'], ['vm']])
})
