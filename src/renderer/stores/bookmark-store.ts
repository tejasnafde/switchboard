import { create } from 'zustand'
import type { Bookmark } from '@shared/types'
import { createRendererLogger } from '../logger'

const log = createRendererLogger('store:bookmarks')

/** Two machines can hold the same session id, so the machine is part of the key. */
function bookmarkKey(sessionId: string, messageTimestamp: number, machineId = 'local'): string {
  return `${machineId}:${sessionId}:${messageTimestamp}`
}

const keyOf = (b: Bookmark) => bookmarkKey(b.sessionId, b.messageTimestamp, b.machineId)

interface BookmarkState {
  bookmarks: Bookmark[]
  keyToId: Map<string, string>

  /** List every given machine's bookmarks (this Mac and the connected remotes). */
  load: (machineIds?: readonly string[]) => Promise<void>
  save: (params: {
    sessionId: string
    projectPath: string
    sessionTitle: string
    agentType: string
    messageRole: 'user' | 'assistant'
    content: string
    messageTimestamp: number
    /** The chat's machine: the bookmark is stored in its database. */
    machineId?: string
  }) => Promise<void>
  remove: (id: string) => Promise<void>
  isBookmarked: (sessionId: string, messageTimestamp: number, machineId?: string) => boolean
  idFor: (sessionId: string, messageTimestamp: number, machineId?: string) => string | undefined
}

export const useBookmarkStore = create<BookmarkState>((set, get) => ({
  bookmarks: [],
  keyToId: new Map(),

  load: async (machineIds = ['local']) => {
    const api = window.api
    if (!api?.bookmarks?.list) return
    const lists = await Promise.all(
      machineIds.map((machineId) =>
        api.bookmarks.list(machineId).then(
          (rows) => rows.map((b) => ({ ...b, machineId })),
          (err: unknown) => {
            log.warn('load failed:', { machineId }, err)
            // A machine that did not answer keeps what was listed for it before.
            return get().bookmarks.filter((b) => (b.machineId ?? 'local') === machineId)
          },
        ),
      ),
    )
    const rows = lists.flat()
    set({ bookmarks: rows, keyToId: new Map(rows.map((b) => [keyOf(b), b.id])) })
  },

  save: async ({
    sessionId,
    projectPath,
    sessionTitle,
    agentType,
    messageRole,
    content,
    messageTimestamp,
    machineId = 'local',
  }) => {
    const api = window.api
    if (!api?.bookmarks?.save) return
    // Deduplicate: silently skip if already saved
    if (get().isBookmarked(sessionId, messageTimestamp, machineId)) return
    const id = crypto.randomUUID()
    const contentExcerpt = content.slice(0, 280)
    const savedAt = Date.now()
    const bookmark: Bookmark = {
      id,
      sessionId,
      projectPath,
      sessionTitle,
      agentType,
      messageRole,
      contentExcerpt,
      messageTimestamp,
      savedAt,
      machineId,
    }
    // Optimistic update
    set((s) => ({
      bookmarks: [bookmark, ...s.bookmarks],
      keyToId: new Map(s.keyToId).set(keyOf(bookmark), id),
    }))
    try {
      await api.bookmarks.save(
        {
          id,
          sessionId,
          projectPath,
          sessionTitle,
          agentType,
          messageRole,
          contentExcerpt,
          messageTimestamp,
        },
        machineId,
      )
    } catch (err) {
      log.warn('save failed, rolling back:', err)
      set((s) => {
        const keyToId = new Map(s.keyToId)
        keyToId.delete(keyOf(bookmark))
        return { bookmarks: s.bookmarks.filter((b) => b.id !== id), keyToId }
      })
    }
  },

  remove: async (id: string) => {
    const api = window.api
    const bookmark = get().bookmarks.find((b) => b.id === id)
    if (!bookmark) return
    // Optimistic update
    set((s) => {
      const keyToId = new Map(s.keyToId)
      keyToId.delete(keyOf(bookmark))
      return { bookmarks: s.bookmarks.filter((b) => b.id !== id), keyToId }
    })
    try {
      await api?.bookmarks?.remove(id, bookmark.machineId ?? 'local')
    } catch (err) {
      log.warn('remove failed, rolling back:', err)
      set((s) => ({
        bookmarks: [bookmark, ...s.bookmarks],
        keyToId: new Map(s.keyToId).set(keyOf(bookmark), id),
      }))
    }
  },

  isBookmarked: (sessionId, messageTimestamp, machineId) =>
    get().keyToId.has(bookmarkKey(sessionId, messageTimestamp, machineId)),

  idFor: (sessionId, messageTimestamp, machineId) =>
    get().keyToId.get(bookmarkKey(sessionId, messageTimestamp, machineId)),
}))
