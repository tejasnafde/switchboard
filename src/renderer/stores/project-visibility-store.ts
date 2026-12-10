/**
 * Client-local visibility preferences for the project-anchored sidebar.
 *
 * Stored in this client's localStorage only (never synced as a deletion and
 * never an access-control change): for example, a desktop on a dock can hide
 * work machines or work repos while a phone paired to the same machines shows
 * everything. Default: show everything connected.
 */
import { create } from 'zustand'
import type { ProjectVisibilityFilter } from '@shared/project-anchor'
import { createRendererLogger } from '../logger'

const log = createRendererLogger('store:project-visibility')
const STORAGE_KEY = 'sb.projectAnchor.visibility.v1'

function loadStored(): ProjectVisibilityFilter {
  if (typeof window === 'undefined' || !window.localStorage) {
    return { hiddenMachineIds: [], hiddenAnchorKeys: [] }
  }
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY)
    if (!raw) return { hiddenMachineIds: [], hiddenAnchorKeys: [] }
    const parsed: unknown = JSON.parse(raw)
    if (!parsed || typeof parsed !== 'object') return { hiddenMachineIds: [], hiddenAnchorKeys: [] }
    const obj = parsed as Record<string, unknown>
    return {
      hiddenMachineIds: Array.isArray(obj.hiddenMachineIds)
        ? [...new Set(obj.hiddenMachineIds.filter((x): x is string => typeof x === 'string' && x.length > 0))]
        : [],
      hiddenAnchorKeys: Array.isArray(obj.hiddenAnchorKeys)
        ? [...new Set(obj.hiddenAnchorKeys.filter((x): x is string => typeof x === 'string' && x.length > 0))]
        : [],
    }
  } catch (err) {
    log.warn('reading project visibility preferences failed', err)
    return { hiddenMachineIds: [], hiddenAnchorKeys: [] }
  }
}

function saveStored(filter: ProjectVisibilityFilter): void {
  if (typeof window === 'undefined' || !window.localStorage) return
  try {
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(filter))
  } catch (err) {
    log.warn('saving project visibility preferences failed', err)
  }
}

interface ProjectVisibilityStore {
  hiddenMachineIds: string[]
  hiddenAnchorKeys: string[]
  hideMachine: (machineId: string) => void
  showMachine: (machineId: string) => void
  hideProject: (anchorKey: string) => void
  showProject: (anchorKey: string) => void
  showAll: () => void
}

const initial = loadStored()

export const useProjectVisibilityStore = create<ProjectVisibilityStore>((set) => ({
  hiddenMachineIds: [...initial.hiddenMachineIds],
  hiddenAnchorKeys: [...initial.hiddenAnchorKeys],

  hideMachine: (machineId) =>
    set((s) => {
      if (s.hiddenMachineIds.includes(machineId)) return s
      const next = { hiddenMachineIds: [...s.hiddenMachineIds, machineId], hiddenAnchorKeys: s.hiddenAnchorKeys }
      saveStored(next)
      return next
    }),

  showMachine: (machineId) =>
    set((s) => {
      const next = {
        hiddenMachineIds: s.hiddenMachineIds.filter((id) => id !== machineId),
        hiddenAnchorKeys: s.hiddenAnchorKeys,
      }
      saveStored(next)
      return next
    }),

  hideProject: (anchorKey) =>
    set((s) => {
      if (s.hiddenAnchorKeys.includes(anchorKey)) return s
      const next = { hiddenMachineIds: s.hiddenMachineIds, hiddenAnchorKeys: [...s.hiddenAnchorKeys, anchorKey] }
      saveStored(next)
      return next
    }),

  showProject: (anchorKey) =>
    set((s) => {
      const next = {
        hiddenMachineIds: s.hiddenMachineIds,
        hiddenAnchorKeys: s.hiddenAnchorKeys.filter((k) => k !== anchorKey),
      }
      saveStored(next)
      return next
    }),

  showAll: () =>
    set(() => {
      const next = { hiddenMachineIds: [], hiddenAnchorKeys: [] }
      saveStored(next)
      return next
    }),
}))
