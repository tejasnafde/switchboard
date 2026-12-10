/**
 * Backend-synced store for cross-machine folder links, Keep separate overrides,
 * and dismissed same-name suggestions.
 *
 * Links live in each owning machine's SQLite `project_links` table (keyed by
 * `machine_id = 'local'` on that backend). The phone reads them over
 * `projects:list-links` and writes through the same link/unlink/keep-separate/
 * dismiss channels the desktop uses, mapping `'local'` to the phone's
 * `connectionId` in memory. Per-client hiding lives separately in
 * `project-visibility.ts`.
 */
import { create } from 'zustand'
import { createLogger } from '@shared/logger'
import { PROJECT_ANCHOR_CAPABILITY, type ProjectLinkRecord } from '@shared/project-anchor'
import { getClient } from './connections'

const log = createLogger('store:project-links')

export interface PhoneFolderRef {
  machineId: string
  projectPath: string
}

interface ProjectLinksState {
  byConnection: Record<string, ProjectLinkRecord[]>
  links: ProjectLinkRecord[]
  refresh: (connectionId: string) => Promise<void>
  linkFolders: (folders: readonly PhoneFolderRef[], anchorId?: string) => Promise<string | null>
  unlinkFolder: (machineId: string, projectPath: string) => Promise<void>
  setGroupingOverride: (machineId: string, projectPath: string, override: 'separate' | null) => Promise<void>
  dismissSuggestion: (folders: readonly PhoneFolderRef[], folderName: string) => Promise<void>
  forgetMachine: (machineId: string) => void
}

function mapBackendLinks(connectionId: string, rows: readonly ProjectLinkRecord[]): ProjectLinkRecord[] {
  return rows.filter((row) => row.machineId === 'local').map((row) => ({ ...row, machineId: connectionId }))
}

function flattenLinks(byConnection: Record<string, ProjectLinkRecord[]>): ProjectLinkRecord[] {
  const out: ProjectLinkRecord[] = []
  for (const list of Object.values(byConnection)) {
    for (const item of list) out.push(item)
  }
  return out
}

function makeAnchorId(): string {
  return `link-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`
}

function sameFolder(
  a: { machineId: string; projectPath: string },
  b: { machineId: string; projectPath: string },
): boolean {
  return a.machineId === b.machineId && a.projectPath === b.projectPath
}

function groupFoldersByMachine(folders: readonly PhoneFolderRef[]): Map<string, string[]> {
  const grouped = new Map<string, string[]>()
  for (const f of folders) {
    const list = grouped.get(f.machineId) ?? []
    if (!list.includes(f.projectPath)) list.push(f.projectPath)
    grouped.set(f.machineId, list)
  }
  return grouped
}

export const useProjectLinksStore = create<ProjectLinksState>()((set, get) => {
  const applyConnectionLinks = (connectionId: string, rows: readonly ProjectLinkRecord[]) => {
    set((s) => {
      const nextByConnection = {
        ...s.byConnection,
        [connectionId]: mapBackendLinks(connectionId, rows),
      }
      return { byConnection: nextByConnection, links: flattenLinks(nextByConnection) }
    })
  }

  return {
    byConnection: {},
    links: [],

    refresh: async (connectionId) => {
      const client = getClient(connectionId)
      if (!client || !client.supportsCapability(PROJECT_ANCHOR_CAPABILITY)) return
      try {
        const rows = await client.listProjectLinks()
        if (Array.isArray(rows)) applyConnectionLinks(connectionId, rows)
      } catch (err) {
        log.warn(`could not list project links for ${connectionId}`, err)
      }
    },

    linkFolders: async (folders, anchorId) => {
      if (folders.length === 0) return null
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

      const byMachine = groupFoldersByMachine(folders)
      await Promise.all(
        [...byMachine.entries()].map(async ([machineId, paths]) => {
          const client = getClient(machineId)
          if (!client) return
          try {
            const res = await client.linkProjectFolders({
              folders: paths.map((projectPath) => ({ machineId: 'local', projectPath })),
              anchorId: resolved,
            })
            if (Array.isArray(res?.links)) applyConnectionLinks(machineId, res.links)
          } catch (err) {
            log.warn(`could not link folders on ${machineId}`, err)
          }
        }),
      )
      return resolved
    },

    unlinkFolder: async (machineId, projectPath) => {
      const target = get().links.find((l) => l.machineId === machineId && l.projectPath === projectPath)
      const client = getClient(machineId)
      if (client) {
        try {
          const res = await client.unlinkProjectFolder('local', projectPath)
          if (Array.isArray(res?.links)) applyConnectionLinks(machineId, res.links)
        } catch (err) {
          log.warn(`could not unlink folder on ${machineId}`, err)
        }
      }
      // If unlinking leaves a single orphaned partner in that manual group on
      // another machine, unlink it on its owning backend too.
      if (target?.linkKind === 'manual' && target.anchorId) {
        const remaining = get().links.filter((l) => l.linkKind === 'manual' && l.anchorId === target.anchorId)
        if (remaining.length === 1) {
          const lone = remaining[0]!
          const loneClient = getClient(lone.machineId)
          if (loneClient) {
            try {
              const res = await loneClient.unlinkProjectFolder('local', lone.projectPath)
              if (Array.isArray(res?.links)) applyConnectionLinks(lone.machineId, res.links)
            } catch (err) {
              log.warn(`could not unlink lone manual partner on ${lone.machineId}`, err)
            }
          }
        }
      }
    },

    setGroupingOverride: async (machineId, projectPath, override) => {
      const client = getClient(machineId)
      if (!client) return
      try {
        const res = await client.setProjectGroupingOverride('local', projectPath, override)
        if (Array.isArray(res?.links)) applyConnectionLinks(machineId, res.links)
      } catch (err) {
        log.warn(`could not set grouping override on ${machineId}`, err)
      }
    },

    dismissSuggestion: async (folders, folderName) => {
      const byMachine = groupFoldersByMachine(folders)
      await Promise.all(
        [...byMachine.entries()].map(async ([machineId, paths]) => {
          const client = getClient(machineId)
          if (!client) return
          try {
            const res = await client.dismissProjectLinkSuggestion(
              paths.map((projectPath) => ({ machineId: 'local', projectPath })),
              folderName,
            )
            if (Array.isArray(res?.links)) applyConnectionLinks(machineId, res.links)
          } catch (err) {
            log.warn(`could not dismiss link suggestion on ${machineId}`, err)
          }
        }),
      )
    },

    forgetMachine: (machineId) =>
      set((s) => {
        if (!(machineId in s.byConnection)) return {}
        const nextByConnection = { ...s.byConnection }
        delete nextByConnection[machineId]
        return { byConnection: nextByConnection, links: flattenLinks(nextByConnection) }
      }),
  }
})
