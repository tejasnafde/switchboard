/**
 * Renderer cache for stored cross-machine folder links (`project_links` table).
 *
 * Mirrors the phones: every backend owns its own folder rows stored under
 * `machine_id = 'local'`. Reading maps each backend's `'local'` rows to that
 * backend's `machineId`, and mutations write each half to its owning backend
 * through `window.api.routing.invokeOn` so links created on desktop or phones
 * stay in sync across every client.
 */
import { create } from 'zustand'
import { ProjectLinkChannels } from '@shared/ipc-channels'
import { PROJECT_ANCHOR_CAPABILITY, type ProjectLinkRecord } from '@shared/project-anchor'
import { createRendererLogger } from '../logger'

const log = createRendererLogger('store:project-links')

export interface FolderRef {
  machineId: string
  projectPath: string
}

interface ProjectLinksStore {
  byMachine: Record<string, ProjectLinkRecord[]>
  links: ProjectLinkRecord[]
  loaded: boolean
  hydrate: (machineIds?: readonly string[]) => Promise<void>
  refreshMachine: (machineId: string) => Promise<void>
  forgetMachine: (machineId: string) => void
  linkFolders: (folders: FolderRef[], opts?: { anchorId?: string; writeAnchorFile?: boolean }) => Promise<string | null>
  unlinkFolder: (machineId: string, projectPath: string) => Promise<void>
  setGroupingOverride: (machineId: string, projectPath: string, override: 'separate' | null) => Promise<void>
  dismissSuggestion: (folders: FolderRef[], folderName: string) => Promise<void>
  writeAnchorFile: (projectPath: string, anchorId?: string, machineId?: string) => Promise<string | null>
}

function mapBackendLinks(machineId: string, rows: readonly ProjectLinkRecord[]): ProjectLinkRecord[] {
  return rows.filter((row) => row.machineId === 'local').map((row) => ({ ...row, machineId }))
}

function flattenLinks(byMachine: Record<string, ProjectLinkRecord[]>): ProjectLinkRecord[] {
  const out: ProjectLinkRecord[] = []
  for (const list of Object.values(byMachine)) {
    for (const item of list) out.push(item)
  }
  return out
}

function sameFolder(
  a: { machineId: string; projectPath: string },
  b: { machineId: string; projectPath: string },
): boolean {
  return a.machineId === b.machineId && a.projectPath === b.projectPath
}

function groupFoldersByMachine(folders: readonly FolderRef[]): Map<string, string[]> {
  const grouped = new Map<string, string[]>()
  for (const f of folders) {
    const list = grouped.get(f.machineId) ?? []
    if (!list.includes(f.projectPath)) list.push(f.projectPath)
    grouped.set(f.machineId, list)
  }
  return grouped
}

function makeUuid(): string {
  return crypto.randomUUID().toLowerCase()
}

export const useProjectLinksStore = create<ProjectLinksStore>((set, get) => {
  const applyMachineLinks = (machineId: string, rows: readonly ProjectLinkRecord[]) => {
    set((s) => {
      const nextByMachine = { ...s.byMachine, [machineId]: mapBackendLinks(machineId, rows) }
      return { byMachine: nextByMachine, links: flattenLinks(nextByMachine), loaded: true }
    })
  }

  return {
    byMachine: {},
    links: [],
    loaded: false,

    refreshMachine: async (machineId) => {
      if (
        machineId !== 'local' &&
        window.api.routing.supportsCapability?.(machineId, PROJECT_ANCHOR_CAPABILITY) !== true
      ) {
        return
      }
      try {
        const rows = await window.api.routing.invokeOn<ProjectLinkRecord[]>(machineId, ProjectLinkChannels.LIST_LINKS)
        if (Array.isArray(rows)) applyMachineLinks(machineId, rows)
      } catch (err) {
        log.warn(`projectLinks refresh failed for ${machineId}`, err)
      }
    },

    hydrate: async (machineIds = ['local']) => {
      const unique = [...new Set(['local', ...machineIds])]
      await Promise.all(unique.map((id) => get().refreshMachine(id)))
      set({ loaded: true })
    },

    forgetMachine: (machineId) =>
      set((s) => {
        if (!(machineId in s.byMachine)) return {}
        const nextByMachine = { ...s.byMachine }
        delete nextByMachine[machineId]
        return { byMachine: nextByMachine, links: flattenLinks(nextByMachine) }
      }),

    linkFolders: async (folders, opts) => {
      if (folders.length === 0) return null
      const existing = get().links
      let resolved = opts?.anchorId?.trim() || ''
      if (!resolved) {
        for (const f of folders) {
          const match = existing.find((l) => sameFolder(l, f) && l.linkKind === 'manual')
          if (match?.anchorId) {
            resolved = match.anchorId
            break
          }
        }
      }
      if (!resolved) resolved = makeUuid()

      const byMachine = groupFoldersByMachine(folders)
      try {
        await Promise.all(
          [...byMachine.entries()].map(async ([machineId, paths]) => {
            const res = await window.api.routing.invokeOn<{
              ok: true
              anchorId: string
              links: ProjectLinkRecord[]
            }>(machineId, ProjectLinkChannels.LINK_FOLDER, {
              folders: paths.map((projectPath) => ({ machineId: 'local', projectPath })),
              anchorId: resolved,
              ...(opts?.writeAnchorFile && machineId === 'local' ? { writeAnchorFile: true } : {}),
            })
            if (Array.isArray(res?.links)) applyMachineLinks(machineId, res.links)
          }),
        )
        return resolved
      } catch (err) {
        log.warn('linkFolders failed', err)
        return null
      }
    },

    unlinkFolder: async (machineId, projectPath) => {
      const target = get().links.find((l) => l.machineId === machineId && l.projectPath === projectPath)
      try {
        const res = await window.api.routing.invokeOn<{ ok: true; links: ProjectLinkRecord[] }>(
          machineId,
          ProjectLinkChannels.UNLINK_FOLDER,
          'local',
          projectPath,
        )
        if (Array.isArray(res?.links)) applyMachineLinks(machineId, res.links)
      } catch (err) {
        log.warn(`unlinkFolder failed for ${machineId}`, err)
      }
      if (target?.linkKind === 'manual' && target.anchorId) {
        const remaining = get().links.filter((l) => l.linkKind === 'manual' && l.anchorId === target.anchorId)
        if (remaining.length === 1) {
          const lone = remaining[0]!
          try {
            const res = await window.api.routing.invokeOn<{ ok: true; links: ProjectLinkRecord[] }>(
              lone.machineId,
              ProjectLinkChannels.UNLINK_FOLDER,
              'local',
              lone.projectPath,
            )
            if (Array.isArray(res?.links)) applyMachineLinks(lone.machineId, res.links)
          } catch (err) {
            log.warn(`unlinkFolder lone partner cleanup failed for ${lone.machineId}`, err)
          }
        }
      }
    },

    setGroupingOverride: async (machineId, projectPath, override) => {
      try {
        const res = await window.api.routing.invokeOn<{ ok: true; links: ProjectLinkRecord[] }>(
          machineId,
          ProjectLinkChannels.SET_GROUPING_OVERRIDE,
          'local',
          projectPath,
          override,
        )
        if (Array.isArray(res?.links)) applyMachineLinks(machineId, res.links)
      } catch (err) {
        log.warn(`setGroupingOverride failed for ${machineId}`, err)
      }
    },

    dismissSuggestion: async (folders, folderName) => {
      const byMachine = groupFoldersByMachine(folders)
      await Promise.all(
        [...byMachine.entries()].map(async ([machineId, paths]) => {
          try {
            const res = await window.api.routing.invokeOn<{ ok: true; links: ProjectLinkRecord[] }>(
              machineId,
              ProjectLinkChannels.DISMISS_LINK_SUGGESTION,
              paths.map((projectPath) => ({ machineId: 'local', projectPath })),
              folderName,
            )
            if (Array.isArray(res?.links)) applyMachineLinks(machineId, res.links)
          } catch (err) {
            log.warn(`dismissSuggestion failed for ${machineId}`, err)
          }
        }),
      )
    },

    writeAnchorFile: async (projectPath, anchorId, machineId = 'local') => {
      try {
        const res = await window.api.routing.invokeOn<{ ok: true; anchorId: string }>(
          machineId,
          ProjectLinkChannels.WRITE_ANCHOR_FILE,
          projectPath,
          anchorId,
        )
        return res.anchorId
      } catch (err) {
        log.warn('writeAnchorFile failed', err)
        return null
      }
    },
  }
})
