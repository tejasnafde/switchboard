import AsyncStorage from '@react-native-async-storage/async-storage'
import { flushChatCache, useChatStore } from '../chat'

const KEY = 'sb-chat-cache'
const user = { kind: 'user', id: 'u1', text: 'hello', at: 1 }

test.each([0, 1])(
  'a feed saved by an earlier app (version %i) loads, and saves in the same format',
  async (version) => {
    useChatStore.setState({ threads: {} })
    await flushChatCache()
    await AsyncStorage.setItem(KEY, JSON.stringify({ state: { threads: { 'c:t': { items: [user] } } }, version }))

    await useChatStore.persist.rehydrate()
    expect(useChatStore.getState().threads['c:t']?.items).toMatchObject([{ id: 'u1', text: 'hello' }])

    useChatStore.setState({})
    await flushChatCache()
    const saved = JSON.parse((await AsyncStorage.getItem(KEY)) ?? '')
    expect(saved.version).toBe(1)
    expect(saved.state.threads['c:t'].items[0].text).toBe('hello')
  },
)
