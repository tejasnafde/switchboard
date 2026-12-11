/**
 * The sidebar's Projects section folds to one header line: the state is a
 * per-client setting (default open), a filter always shows the list, and the
 * folded list's height goes to more Done recently rows.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { hydrateSidebarCollapse, useLayoutStore } from '../../src/renderer/stores/layout-store'
import { fillRecentLimit, projectsSectionOpen } from '../../src/renderer/components/sidebar/recent-session-limit'
import { resolveGlobalKeydown } from '../../src/renderer/services/global-keybindings'

function stubSettings(saved: Record<string, string>) {
  const writes: Record<string, string> = {}
  vi.stubGlobal('window', {
    api: {
      settings: {
        get: async (key: string) => saved[key] ?? null,
        set: async (key: string, value: string) => {
          writes[key] = value
        },
      },
    },
  })
  return writes
}

describe('Projects section collapse state', () => {
  afterEach(() => vi.unstubAllGlobals())

  it('starts open when nothing is saved', async () => {
    stubSettings({})
    useLayoutStore.setState({ sidebarProjectsCollapsed: true })
    await hydrateSidebarCollapse()
    expect(useLayoutStore.getState().sidebarProjectsCollapsed).toBe(false)
  })

  it('loads a saved collapse', async () => {
    stubSettings({ 'sidebar.projectsCollapsed': 'true' })
    await hydrateSidebarCollapse()
    expect(useLayoutStore.getState().sidebarProjectsCollapsed).toBe(true)
  })

  it('toggles and saves the new state', () => {
    const writes = stubSettings({})
    useLayoutStore.setState({ sidebarProjectsCollapsed: false })
    useLayoutStore.getState().toggleSidebarProjects()
    expect(useLayoutStore.getState().sidebarProjectsCollapsed).toBe(true)
    expect(writes['sidebar.projectsCollapsed']).toBe('true')
    useLayoutStore.getState().toggleSidebarProjects()
    expect(writes['sidebar.projectsCollapsed']).toBe('false')
  })
})

describe('projectsSectionOpen', () => {
  it('follows the collapse, but a filter always shows the list', () => {
    expect(projectsSectionOpen(false, false)).toBe(true)
    expect(projectsSectionOpen(true, false)).toBe(false)
    expect(projectsSectionOpen(true, true)).toBe(true)
  })
})

describe('fillRecentLimit', () => {
  it('keeps the setting while the projects show', () => {
    expect(fillRecentLimit(4, 800, false)).toBe(4)
  })

  it('fits more rows into the freed height when collapsed', () => {
    expect(fillRecentLimit(4, 800, true)).toBeGreaterThan(4)
    expect(fillRecentLimit(4, 800, true)).toBeLessThan(800 / 30)
  })

  it('never drops below the setting in a short sidebar', () => {
    expect(fillRecentLimit(8, 100, true)).toBe(8)
    expect(fillRecentLimit(8, 0, true)).toBe(8)
  })
})

describe('Toggle projects shortcut', () => {
  it('is Cmd+Alt+B on a Mac and does not shadow Toggle sidebar', () => {
    const key = { key: 'b', code: 'KeyB', metaKey: true, ctrlKey: false, shiftKey: false }
    expect(resolveGlobalKeydown({ ...key, altKey: true }, 'mac')).toEqual({ type: 'toggle-sidebar-projects' })
    expect(resolveGlobalKeydown({ ...key, altKey: false }, 'mac')).toEqual({ type: 'toggle-sidebar' })
  })
})
