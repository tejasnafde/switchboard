/**
 * The Compact banner follows the chat's idle compaction policy: Never hides
 * it, and Keep hides it until the chat's next message.
 */
import React from 'react'
import { act } from 'react-test-renderer'
import { ProviderChannels } from '@shared/ipc-channels'
import { DemoTransport } from '@shared/phone-demo/phone-demo'
import { renderComponent } from '../../test/render'
import { useConnectionsStore } from '../../stores/connections'
import { threadKey, useChatStore } from '../../stores/chat'

jest.mock('@react-navigation/native', () => {
  const { useEffect } = jest.requireActual('react')
  return { useFocusEffect: (effect: () => void) => useEffect(effect, [effect]) }
})
jest.mock('react-native-safe-area-context', () => ({
  useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }),
}))
jest.mock('@react-navigation/elements', () => ({ useHeaderHeight: () => 0 }))
jest.mock('expo-network', () => ({}))

let policy: unknown = null

beforeEach(() => {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const proto = DemoTransport.prototype as any
  const answer = proto.answer
  jest.spyOn(proto, 'answer').mockImplementation(function (this: unknown, channel: unknown, args: unknown) {
    if (channel === ProviderChannels.COMPACTION_POLICY) return policy
    return answer.call(this, channel, args)
  })
  useConnectionsStore.getState().startDemo()
})
afterEach(() => {
  useConnectionsStore.getState().stopDemo()
  jest.restoreAllMocks()
})

async function openStaleHeavyChat() {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const ThreadScreen = require('../ThreadScreen').default
  const route = {
    params: { connectionId: 'demo', threadId: 'demo-done', title: 'Retry uploads', projectPath: '/demo/acme-console' },
  }
  const navigation = { navigate: jest.fn(), replace: jest.fn(), setOptions: jest.fn(), addListener: () => () => {} }
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const view = renderComponent(<ThreadScreen navigation={navigation as any} route={route as any} />)
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0))
  })
  await act(async () => {
    const key = threadKey('demo', 'demo-done')
    const threads = useChatStore.getState().threads
    useChatStore.setState({
      threads: {
        ...threads,
        [key]: { ...threads[key], provider: 'claude', usedTokens: 180_000, lastTurnAt: Date.now() - 3 * 60 * 60_000 },
      },
    })
  })
  return view
}

const banner = (view: Awaited<ReturnType<typeof openStaleHeavyChat>>) =>
  view.root.findAll((n) => n.props.testID === 'compaction-offer-banner' && typeof n.type === 'string')

describe('the Compact banner', () => {
  it('shows on a stale heavy chat, and Keep hides it', async () => {
    policy = { mode: 'on-return', cacheTtlMs: 3_600_000 }
    const view = await openStaleHeavyChat()
    expect(banner(view)).toHaveLength(1)
    await act(async () => {
      view.root.findAll((n) => n.props.testID === 'compaction-offer-keep')[0].props.onPress()
    })
    expect(banner(view)).toHaveLength(0)
  })

  it('stays hidden when the account says Never', async () => {
    policy = { mode: 'never', cacheTtlMs: 3_600_000 }
    const view = await openStaleHeavyChat()
    expect(banner(view)).toHaveLength(0)
  })
})
