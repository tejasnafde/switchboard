/**
 * Settings: the same six sections, labels and one-sentence help as Android,
 * with Leave demo only while the demo runs and the App log shared as text.
 */
import React from 'react'
import { act } from 'react-test-renderer'
import { Share } from 'react-native'
import AsyncStorage from '@react-native-async-storage/async-storage'
import SettingsScreen, { SETTINGS_COPY } from '../SettingsScreen'
import { renderComponent } from '../../test/render'
import { useConnectionsStore } from '../../stores/connections'
import { clearAppLog, recordLogLine, redactLogText } from '../../lib/app-log'
import { ANALYTICS_ENABLED_KEY } from '../../lib/analytics'

const mockNavigation = { navigate: jest.fn(), popToTop: jest.fn() }

jest.mock('@react-navigation/native', () => {
  const { useEffect } = jest.requireActual('react')
  return {
    useNavigation: () => mockNavigation,
    useFocusEffect: (effect: () => void) => useEffect(effect, [effect]),
  }
})
jest.mock('../../lib/google-auth', () => ({ getSignedInEmail: jest.fn(async () => 'dev@example.com') }))
jest.mock('expo-updates', () => ({ updateId: null, channel: null, isEmbeddedLaunch: true, isEmergencyLaunch: false }))
jest.mock('expo-network', () => ({}))

async function render() {
  const view = renderComponent(<SettingsScreen />)
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0))
  })
  return view
}

afterEach(() => {
  useConnectionsStore.getState().stopDemo()
  jest.clearAllMocks()
})

describe('Settings', () => {
  it('lists Account, Connections, Usage, Chat, Labs and App in that order', async () => {
    const view = await render()
    const text = view.texts()
    const sections = ['Account', 'Connections', 'Usage', 'Chat', 'Labs', 'App'].map((s) => text.indexOf(s))
    expect(sections.every((i) => i >= 0)).toBe(true)
    expect([...sections].sort((a, b) => a - b)).toEqual(sections)
    expect(text).toContain('dev@example.com')
    expect(text).toContain('Follow-up while working')
    expect(text).toContain(SETTINGS_COPY.followUp)
    expect(text).toContain('Run live pages')
    expect(text).toContain(SETTINGS_COPY.livePages)
    expect(text).toContain('Privacy policy')
    expect(text).not.toContain('Leave demo')
  })

  it('opens Usage', async () => {
    const view = await render()
    act(() => view.root.findByProps({ testID: 'settings-usage' }).props.onPress())
    expect(mockNavigation.navigate).toHaveBeenCalledWith('Usage')
  })

  it('offers Leave demo at the end of App only while the demo runs', async () => {
    useConnectionsStore.getState().startDemo()
    const view = await render()
    const text = view.texts()
    expect(text.indexOf('Leave demo')).toBeGreaterThan(text.indexOf('Privacy policy'))
  })

  it('shows Share anonymous usage counts in App, on by default, and saves a change', async () => {
    const view = await render()
    const text = view.texts()
    expect(text).toContain(SETTINGS_COPY.shareUsage)
    expect(text.indexOf('Share anonymous usage counts')).toBeGreaterThan(text.indexOf('App'))
    const toggle = view.root.findByProps({ testID: 'settings-share-usage' })
    expect(toggle.props.value).toBe(true)
    await act(async () => {
      toggle.props.onValueChange(false)
    })
    expect(AsyncStorage.setItem).toHaveBeenCalledWith(ANALYTICS_ENABLED_KEY, 'false')
    expect(view.root.findByProps({ testID: 'settings-share-usage' }).props.value).toBe(false)
  })

  it('shares the app log as text', async () => {
    const share = jest.spyOn(Share, 'share').mockResolvedValue({ action: 'sharedAction' })
    clearAppLog()
    recordLogLine('warn', ['[SB:ws-transport]', 'socket closed', { code: 1006 }], Date.UTC(2026, 11, 11))
    recordLogLine('info', ['[SB:screen:thread]', 'a chat line is never kept'])
    const view = await render()
    await act(async () => {
      view.root.findByProps({ testID: 'settings-share-log' }).props.onPress()
    })
    expect(share).toHaveBeenCalledWith({
      title: 'Switchboard app log',
      message: '2026-12-11T00:00:00.000Z warn ws-transport socket closed {"code":1006}',
    })
  })
})

describe('App log redaction', () => {
  it('masks query strings, token values and long key-like runs', () => {
    expect(redactLogText('dial wss://demo-vm-1:8765/ws?token=abc')).toBe('dial wss://demo-vm-1:8765/ws?…')
    expect(redactLogText('{"token":"short1"}')).toBe('{"token":"…"}')
    expect(redactLogText(`key ${'a'.repeat(40)} end`)).toBe('key … end')
  })
})
