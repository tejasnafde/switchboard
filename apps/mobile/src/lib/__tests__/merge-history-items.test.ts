import { mergeHistoryItems } from '../thread-history'
import type { FeedItem } from '../../stores/chat'

const user = (id: string): FeedItem => ({ kind: 'user', id, text: 'hi', at: 1 })

describe('mergeHistoryItems', () => {
  it('keeps one row per message when a window repeats it and the live echo arrives', () => {
    const merged = mergeHistoryItems([user('h-remote_x'), user('h-1'), user('h-remote_x')], [user('remote_x')])
    expect(merged.map((item) => item.id)).toEqual(['remote_x', 'h-1'])
  })
})
