/**
 * Renderer cache for stored cross-machine folder links (`project_links` table).
 * Mutating actions round-trip through the local backend and replace the list.
 */
import { create } from 'zustand'
import type { ProjectLinkRecord } from '@shared/project-anchor'
import { createRendererLogger } from '../logger'

const log = createRendererLogger('store:project-links')

export interface FolderRef {
  machineId: string
  projectPath: string
}

interface ProjectLinksStore {
  links: ProjectLinkRecord[]
  loaded: boolean
  hydrate: () => Promise<void>
  linkFolders: (folders: FolderRef[], opts?: { anchorId?: string; writeAnchorFile?: boolean }) => Promise<string | null>
  unlinkFolder: (machineId: string, projectPath: string) => Promise<void>
  setGroupingOverride: (machineId: string, projectPath: string, override: 'separate' | null) => Promise<void>
  dismissSuggestion: (folders: FolderRef[], folderName: string) => Promise<void>
  writeAnchorFile: (projectPath: string) => Promise<string | null>
}

export const useProjectLinksStore = create<ProjectLinksStore>((set) => ({
  links: [],
  loaded: false,

  hydrate: async () => {
    try {
      const links = await window.api.projectLinks.list()
      set({ links: Array.isArray(links) ? links : [], loaded: true })
    } catch (err) {
      log.warn('projectLinks hydrate failed', err)
    }
  },

  linkFolders: async (folders, opts) => {
    try {
      const res = await window.api.projectLinks.linkFolder({
        folders,
        anchorId: opts?.anchorId,
        writeAnchorFile: opts?.writeAnchorFile,
      })
      set({ links: res.links })
      return res.anchorId
    } catch (err) {
      log.warn('linkFolders failed', err)
      return null
    }
  },

  unlinkFolder: async (machineId, projectPath) => {
    try {
      const res = await window.api.projectLinks.unlinkFolder(machineId, projectPath)
      set({ links: res.links })
    } catch (err) {
      log.warn('unlinkFolder failed', err)
    }
  },

  setGroupingOverride: async (machineId, projectPath, override) => {
    try {
      const res = await window.api.projectLinks.setGroupingOverride(machineId, projectPath, override)
      set({ links: res.links })
    } catch (err) {
      log.warn('setGroupingOverride failed', err)
    }
  },

  dismissSuggestion: async (folders, folderName) => {
    try {
      const res = await window.api.projectLinks.dismissLinkSuggestion(folders, folderName)
      set({ links: res.links })
    } catch (err) {
      log.warn('dismissSuggestion failed', err)
    }
  },

  writeAnchorFile: async (projectPath) => {
    try {
      const res = await window.api.projectLinks.writeAnchorFile(projectPath)
      return res.anchorId
    } catch (err) {
      log.warn('writeAnchorFile failed', err)
      return null
    }
  },
}))
