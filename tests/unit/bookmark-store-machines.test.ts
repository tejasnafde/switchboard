/**
 * A bookmark on a remote chat is stored in that machine's database and listed
 * with its machine, so opening it routes there, instead of landing in this
 * Mac's database under an id this Mac does not have.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

const row = (id: string, sessionId: string) => ({
  id,
  sessionId,
  projectPath: '/repo',
  sessionTitle: 't',
  agentType: 'claude-code',
  messageRole: 'user' as const,
  contentExcerpt: 'x',
  messageTimestamp: 1,
  savedAt: 1,
})

describe('bookmark store across machines', () => {
  const list = vi.fn(async (machineId = 'local') => (machineId === 'local' ? [row('a', 's1')] : [row('b', 's1')]))
  const save = vi.fn(async () => ({ ok: true }))
  const remove = vi.fn(async () => ({ ok: true }))

  beforeEach(() => {
    vi.resetModules()
    list.mockClear()
    save.mockClear()
    remove.mockClear()
    ;(globalThis as { window?: unknown }).window = { api: { bookmarks: { list, save, remove } } }
    ;(globalThis as { crypto?: unknown }).crypto ??= { randomUUID: () => 'uuid' }
  })
  afterEach(() => {
    delete (globalThis as { window?: unknown }).window
  })

  it('lists every connected machine and tags each bookmark with it', async () => {
    const { useBookmarkStore } = await import('../../src/renderer/stores/bookmark-store')
    await useBookmarkStore.getState().load(['local', 'vm'])
    const marks = useBookmarkStore.getState().bookmarks
    expect(marks.map((b) => [b.id, b.machineId])).toEqual([
      ['a', 'local'],
      ['b', 'vm'],
    ])
    // The same session id on two machines are two different chats.
    expect(useBookmarkStore.getState().idFor('s1', 1, 'vm')).toBe('b')
    expect(useBookmarkStore.getState().idFor('s1', 1)).toBe('a')
  })

  it("saves and removes on the chat's machine", async () => {
    const { useBookmarkStore } = await import('../../src/renderer/stores/bookmark-store')
    await useBookmarkStore.getState().save({
      sessionId: 's2',
      projectPath: '/repo',
      sessionTitle: 't',
      agentType: 'claude-code',
      messageRole: 'user',
      content: 'hello',
      messageTimestamp: 5,
      machineId: 'vm',
    })
    expect(save).toHaveBeenCalledWith(expect.objectContaining({ sessionId: 's2' }), 'vm')
    const id = useBookmarkStore.getState().idFor('s2', 5, 'vm')!
    await useBookmarkStore.getState().remove(id)
    expect(remove).toHaveBeenCalledWith(id, 'vm')
  })

  it('keeps the machines that answered when one fails', async () => {
    list.mockImplementation(async (machineId = 'local') => {
      if (machineId === 'vm') throw new Error('down')
      return [row('a', 's1')]
    })
    const { useBookmarkStore } = await import('../../src/renderer/stores/bookmark-store')
    await useBookmarkStore.getState().load(['local', 'vm'])
    expect(useBookmarkStore.getState().bookmarks.map((b) => b.id)).toEqual(['a'])
  })
})
