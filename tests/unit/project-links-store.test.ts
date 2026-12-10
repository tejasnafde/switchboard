import { describe, it, expect, beforeEach, vi } from 'vitest'
import { isSettingsFrameAllowed, PHONE_SCOPES } from '../../src/shared/device-auth'
import { ProjectLinkChannels } from '../../src/shared/ipc-channels'
import { PROJECT_ANCHOR_CAPABILITY, type ProjectLinkRecord } from '../../src/shared/project-anchor'
import { useProjectLinksStore } from '../../src/renderer/stores/project-links-store'

describe('device-auth for project anchor file writes', () => {
  it('requires terminal scope for LINK_FOLDER when writeAnchorFile is true, allows plain link for phones', () => {
    expect(
      isSettingsFrameAllowed(PHONE_SCOPES, ProjectLinkChannels.LINK_FOLDER, [
        { folders: [{ machineId: 'local', projectPath: '/work/a' }] },
      ]),
    ).toBe(true)
    expect(
      isSettingsFrameAllowed(PHONE_SCOPES, ProjectLinkChannels.LINK_FOLDER, [
        { folders: [{ machineId: 'local', projectPath: '/work/a' }], writeAnchorFile: true },
      ]),
    ).toBe(false)
    expect(
      isSettingsFrameAllowed([...PHONE_SCOPES, 'terminal'], ProjectLinkChannels.LINK_FOLDER, [
        { folders: [{ machineId: 'local', projectPath: '/work/a' }], writeAnchorFile: true },
      ]),
    ).toBe(true)
  })
})

describe('desktop distributed project-links-store', () => {
  const backends = new Map<string, Map<string, ProjectLinkRecord>>()

  const keyOf = (machineId: string, projectPath: string) => `${machineId}\0${projectPath}`
  const listFor = (m: string) => [...(backends.get(m)?.values() ?? [])]

  beforeEach(() => {
    backends.clear()
    backends.set('local', new Map())
    backends.set('vm-1', new Map())

    const invokeOn = vi.fn(async (machineId: string, channel: string, ...args: unknown[]) => {
      const store = backends.get(machineId) ?? new Map<string, ProjectLinkRecord>()
      backends.set(machineId, store)
      switch (channel) {
        case ProjectLinkChannels.LIST_LINKS:
          return listFor(machineId)
        case ProjectLinkChannels.LINK_FOLDER: {
          const input = args[0] as { folders: Array<{ machineId: string; projectPath: string }>; anchorId?: string }
          const anchorId = input.anchorId || '11111111-2222-4333-8444-555555555555'
          for (const f of input.folders) {
            store.set(keyOf(f.machineId, f.projectPath), {
              machineId: f.machineId,
              projectPath: f.projectPath,
              anchorId,
              linkKind: 'manual',
              updatedAt: 100,
            })
          }
          return { ok: true, anchorId, links: listFor(machineId) }
        }
        case ProjectLinkChannels.UNLINK_FOLDER: {
          const [mId, projectPath] = args as [string, string]
          store.delete(keyOf(mId, projectPath))
          return { ok: true, links: listFor(machineId) }
        }
        case ProjectLinkChannels.SET_GROUPING_OVERRIDE: {
          const [mId, projectPath, override] = args as [string, string, 'separate' | null]
          if (override === null) store.delete(keyOf(mId, projectPath))
          else
            store.set(keyOf(mId, projectPath), {
              machineId: mId,
              projectPath,
              anchorId: '',
              linkKind: 'separate',
              updatedAt: 200,
            })
          return { ok: true, links: listFor(machineId) }
        }
        case ProjectLinkChannels.DISMISS_LINK_SUGGESTION: {
          const [folders, folderName] = args as [Array<{ machineId: string; projectPath: string }>, string]
          for (const f of folders) {
            store.set(keyOf(f.machineId, f.projectPath), {
              machineId: f.machineId,
              projectPath: f.projectPath,
              anchorId: folderName.toLowerCase(),
              linkKind: 'dismissed',
              updatedAt: 300,
            })
          }
          return { ok: true, links: listFor(machineId) }
        }
        default:
          return []
      }
    })

    ;(globalThis as unknown as { window: unknown }).window = {
      api: {
        routing: {
          invokeOn,
          supportsCapability: (_m: string, cap: string) => cap === PROJECT_ANCHOR_CAPABILITY,
        },
      },
    }
    useProjectLinksStore.setState({ byMachine: {}, links: [], loaded: false })
  })

  it('writes each link half to its owning backend as machineId="local" and reads both back', async () => {
    const anchorId = await useProjectLinksStore.getState().linkFolders([
      { machineId: 'local', projectPath: '/Users/me/notes' },
      { machineId: 'vm-1', projectPath: '/home/me/notes' },
    ])
    expect(anchorId).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/)

    // Each backend holds its own half under machineId = 'local'
    expect(listFor('local')).toEqual([
      expect.objectContaining({ machineId: 'local', projectPath: '/Users/me/notes', anchorId, linkKind: 'manual' }),
    ])
    expect(listFor('vm-1')).toEqual([
      expect.objectContaining({ machineId: 'local', projectPath: '/home/me/notes', anchorId, linkKind: 'manual' }),
    ])

    // Re-hydrating reads both backends and maps vm-1's 'local' half to 'vm-1'
    useProjectLinksStore.setState({ byMachine: {}, links: [], loaded: false })
    await useProjectLinksStore.getState().hydrate(['local', 'vm-1'])
    expect(useProjectLinksStore.getState().links).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ machineId: 'local', projectPath: '/Users/me/notes', anchorId }),
        expect.objectContaining({ machineId: 'vm-1', projectPath: '/home/me/notes', anchorId }),
      ]),
    )

    // Unlinking vm-1's half also dissolves the lone partner on local
    await useProjectLinksStore.getState().unlinkFolder('vm-1', '/home/me/notes')
    expect(listFor('local')).toEqual([])
    expect(listFor('vm-1')).toEqual([])
  })
})
