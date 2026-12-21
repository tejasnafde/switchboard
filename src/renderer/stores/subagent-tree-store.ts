import { useEffect } from 'react'
import { create } from 'zustand'
import { EMPTY_SUBAGENT_TREE, type SubagentTree } from '@shared/subagent-tree'
import { createRendererLogger } from '../logger'

const log = createRendererLogger('store:subagent-tree')

/**
 * The subagent tree of each shown chat (`provider:subagent-tree`). Read when
 * the chat header or the Agents tab mounts, and again after a burst of the
 * events that can move it: a Claude task change, a hub change, a turn start
 * or end. It holds only the chats on screen.
 */
interface SubagentTreeStore {
  trees: Record<string, SubagentTree>
  load: (threadId: string) => Promise<void>
}

export const useSubagentTreeStore = create<SubagentTreeStore>((set) => ({
  trees: {},
  load: async (threadId) => {
    try {
      const tree = await window.api.provider.subagentTree(threadId)
      if (mounted.has(threadId)) set((s) => ({ trees: { ...s.trees, [threadId]: tree } }))
    } catch (err) {
      // An older backend has no such channel: the chat shows no tree.
      log.warn('reading the subagent tree failed', err)
    }
  },
}))

const mounted = new Map<string, number>()
let offEvents: (() => void) | null = null
let reloadTimer: ReturnType<typeof setTimeout> | null = null
const RELOAD_DEBOUNCE_MS = 400

const RELOAD_EVENTS = new Set(['subagent.tasks', 'hub.children-changed', 'status', 'turn.completed'])

function reloadAll(): void {
  reloadTimer ??= setTimeout(() => {
    reloadTimer = null
    for (const id of mounted.keys()) void useSubagentTreeStore.getState().load(id)
  }, RELOAD_DEBOUNCE_MS)
}

function mount(threadId: string): () => void {
  mounted.set(threadId, (mounted.get(threadId) ?? 0) + 1)
  // ponytail: any of these events re-reads every shown tree; a child's or a started chat's event names its own id, not the parent's.
  offEvents ??= window.api.provider.onEvent((event) => {
    if (RELOAD_EVENTS.has(event.type)) reloadAll()
  })
  void useSubagentTreeStore.getState().load(threadId)
  return () => {
    const n = (mounted.get(threadId) ?? 1) - 1
    if (n > 0) {
      mounted.set(threadId, n)
      return
    }
    mounted.delete(threadId)
    useSubagentTreeStore.setState((s) => {
      const { [threadId]: _gone, ...trees } = s.trees
      return { trees }
    })
    if (mounted.size === 0) {
      offEvents?.()
      offEvents = null
    }
  }
}

const NO_TREE: SubagentTree = EMPTY_SUBAGENT_TREE('')

/** The subagent tree of a shown chat; empty until read, or with no chat. */
export function useSubagentTree(threadId: string | null | undefined): SubagentTree {
  useEffect(() => (threadId ? mount(threadId) : undefined), [threadId])
  return useSubagentTreeStore((s) => (threadId ? s.trees[threadId] : undefined)) ?? NO_TREE
}
