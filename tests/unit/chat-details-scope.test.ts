import { describe, expect, it } from 'vitest'
import type { ChatMessage } from '@shared/types'
import { detailsCwd, latestOwnTodos } from '../../src/renderer/components/chat/chat-details-model'

const todo = (id: string, timestamp: number, text: string): ChatMessage =>
  ({
    id,
    role: 'assistant',
    content: '',
    timestamp,
    todos: { id, items: [{ text, status: 'pending' }] },
  }) as ChatMessage

describe('Details card scope', () => {
  it('does not show to-dos a fork inherited from its parent', () => {
    const messages = [todo('a', 100, 'Push the branch')]
    expect(latestOwnTodos(messages, 150)).toEqual([])
    expect(latestOwnTodos([...messages, todo('b', 200, 'Write tests')], 150)).toEqual([
      { text: 'Write tests', status: 'pending' },
    ])
  })

  it('shows the newest to-dos of a chat that is not a fork', () => {
    expect(latestOwnTodos([todo('a', 100, 'One'), todo('b', 200, 'Two')], undefined)[0].text).toBe('Two')
  })

  it("reads a child chat's own worktree before the project folder", () => {
    expect(detailsCwd({ worktreePath: undefined }, '/repo/.switchboard/worktrees/child', '/repo')).toBe(
      '/repo/.switchboard/worktrees/child',
    )
    expect(detailsCwd({ worktreePath: '/wt' }, '/other', '/repo')).toBe('/wt')
    expect(detailsCwd({ worktreePath: null }, undefined, '/repo')).toBe('/repo')
    expect(detailsCwd({ worktreePath: null }, undefined, undefined)).toBeNull()
  })
})
