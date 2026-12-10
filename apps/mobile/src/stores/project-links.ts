/**
 * Phone-local store for cross-machine folder links, Keep separate overrides,
 * and dismissed same-name suggestions. Filtered out for demo connections.
 */
import { create } from 'zustand'
import { persist, createJSONStorage } from 'zustand/middleware'
import AsyncStorage from '@react-native-async-storage/async-storage'
import type { ProjectLinkRecord } from '@shared/project-anchor'
import { isDemoConnection } from '@shared/phone-demo/phone-demo'

export interface PhoneFolderRef {
  machineId: string
  projectPath: string
}

interface ProjectLinksState {
  links: ProjectLinkRecord[]
  linkFolders: (folders: readonly PhoneFolderRef[], anchorId?: string) => string
  unlinkFolder: (machineId: string, projectPath: string) => void
  setGroupingOverride: (machineId: string, projectPath: string, override: 'separate' | null) => void
  dismissSuggestion: (folders: readonly PhoneFolderRef[], folderName: string) => void
  forgetMachine: (machineId: string) => void
}

function sameFolder(
  a: { machineId: string; projectPath: string },
  b: { machineId: string; projectPath: string },
): boolean {
  return a.machineId === b.machineId && a.projectPath === b.projectPath
}

function makeAnchorId(): string {
  return `link-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`
}

export const useProjectLinksStore = create<ProjectLinksState>()(
  persist(
    (set, get) => ({
      links: [],

      linkFolders: (folders, anchorId) => {
        const existing = get().links
        let resolved = anchorId?.trim() || ''
        if (!resolved) {
          for (const f of folders) {
            const match = existing.find((l) => sameFolder(l, f) && l.linkKind === 'manual')
            if (match?.anchorId) {
              resolved = match.anchorId
              break
            }
          }
        }
        if (!resolved) resolved = makeAnchorId()
        const now = Date.now()
        set((s) => {
          const kept = s.links.filter((l) => !folders.some((f) => sameFolder(l, f)))
          const added: ProjectLinkRecord[] = folders.map((f) => ({
            machineId: f.machineId,
            projectPath: f.projectPath,
            anchorId: resolved,
            linkKind: 'manual',
            updatedAt: now,
          }))
          return { links: [...kept, ...added] }
        })
        return resolved
      },

      unlinkFolder: (machineId, projectPath) =>
        set((s) => {
          const target = s.links.find((l) => l.machineId === machineId && l.projectPath === projectPath)
          let next = s.links.filter((l) => !(l.machineId === machineId && l.projectPath === projectPath))
          if (target?.linkKind === 'manual' && target.anchorId) {
            const remaining = next.filter((l) => l.linkKind === 'manual' && l.anchorId === target.anchorId)
            if (remaining.length <= 1) {
              next = next.filter((l) => !(l.linkKind === 'manual' && l.anchorId === target.anchorId))
            }
          }
          return { links: next }
        }),

      setGroupingOverride: (machineId, projectPath, override) =>
        set((s) => {
          const filtered = s.links.filter((l) => !(l.machineId === machineId && l.projectPath === projectPath))
          if (override === null) return { links: filtered }
          return {
            links: [
              ...filtered,
              {
                machineId,
                projectPath,
                anchorId: '',
                linkKind: 'separate',
                updatedAt: Date.now(),
              },
            ],
          }
        }),

      dismissSuggestion: (folders, folderName) =>
        set((s) => {
          const now = Date.now()
          const kept = s.links.filter((l) => !folders.some((f) => sameFolder(l, f)))
          const added: ProjectLinkRecord[] = folders.map((f) => ({
            machineId: f.machineId,
            projectPath: f.projectPath,
            anchorId: folderName.trim().toLowerCase(),
            linkKind: 'dismissed',
            updatedAt: now,
          }))
          return { links: [...kept, ...added] }
        }),

      forgetMachine: (machineId) =>
        set((s) => {
          const removedAnchors = new Set(
            s.links.filter((l) => l.machineId === machineId && l.linkKind === 'manual').map((l) => l.anchorId),
          )
          let next = s.links.filter((l) => l.machineId !== machineId)
          for (const anchorId of removedAnchors) {
            const remaining = next.filter((l) => l.linkKind === 'manual' && l.anchorId === anchorId)
            if (remaining.length <= 1) {
              next = next.filter((l) => !(l.linkKind === 'manual' && l.anchorId === anchorId))
            }
          }
          return { links: next }
        }),
    }),
    {
      name: 'sb-project-links',
      storage: createJSONStorage(() => AsyncStorage),
      partialize: (s) => ({
        links: s.links.filter((l) => !isDemoConnection(l.machineId)),
      }),
    },
  ),
)
