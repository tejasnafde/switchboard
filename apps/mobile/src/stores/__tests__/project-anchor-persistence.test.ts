/**
 * Verifies that:
 * 1. Expo's project links store reads `projects:list-links` from each owning
 *    backend and writes link/unlink/keep-separate/dismiss mutations through
 *    the same backend channels the desktop uses (so links persist in SQLite
 *    and reach the desktop across restarts).
 * 2. Per-client visibility (hidden machines & projects) persists in
 *    AsyncStorage across restarts and excludes demo connections.
 */
import AsyncStorage from '@react-native-async-storage/async-storage'
import { ProjectLinkChannels } from '@shared/ipc-channels'
import { DEMO_CONNECTION_ID } from '@shared/phone-demo/phone-demo'
import { PROJECT_ANCHOR_CAPABILITY, type ProjectLinkRecord } from '@shared/project-anchor'
import { SwitchboardClient } from '../../lib/api'
import { getClient, useConnectionsStore } from '../connections'
import { useProjectLinksStore } from '../project-links'
import { useProjectVisibilityStore } from '../project-visibility'

jest.mock('expo-network', () => ({}))
jest.mock('../../lib/push', () => ({ obtainPushToken: jest.fn() }))

function fakeBackend() {
  const rows = new Map<string, ProjectLinkRecord>()
  const keyOf = (machineId: string, projectPath: string) => `${machineId}\0${projectPath}`
  const list = () => [...rows.values()]

  const invoke = jest.fn(async (channel: string, ...args: unknown[]) => {
    switch (channel) {
      case ProjectLinkChannels.LIST_LINKS:
        return list()
      case ProjectLinkChannels.LINK_FOLDER: {
        const input = args[0] as { folders: Array<{ machineId: string; projectPath: string }>; anchorId?: string }
        const anchorId = input.anchorId || 'server-anchor'
        for (const f of input.folders) {
          rows.set(keyOf(f.machineId, f.projectPath), {
            machineId: f.machineId,
            projectPath: f.projectPath,
            anchorId,
            linkKind: 'manual',
            updatedAt: 100,
          })
        }
        return { ok: true, anchorId, links: list() }
      }
      case ProjectLinkChannels.UNLINK_FOLDER: {
        const [machineId, projectPath] = args as [string, string]
        rows.delete(keyOf(machineId, projectPath))
        return { ok: true, links: list() }
      }
      case ProjectLinkChannels.SET_GROUPING_OVERRIDE: {
        const [machineId, projectPath, override] = args as [string, string, 'separate' | null]
        if (override === null) {
          rows.delete(keyOf(machineId, projectPath))
        } else {
          rows.set(keyOf(machineId, projectPath), {
            machineId,
            projectPath,
            anchorId: '',
            linkKind: 'separate',
            updatedAt: 200,
          })
        }
        return { ok: true, links: list() }
      }
      case ProjectLinkChannels.DISMISS_LINK_SUGGESTION: {
        const [folders, folderName] = args as [Array<{ machineId: string; projectPath: string }>, string]
        for (const f of folders) {
          rows.set(keyOf(f.machineId, f.projectPath), {
            machineId: f.machineId,
            projectPath: f.projectPath,
            anchorId: folderName.toLowerCase(),
            linkKind: 'dismissed',
            updatedAt: 300,
          })
        }
        return { ok: true, links: list() }
      }
      default:
        return []
    }
  })

  const transport = {
    invoke,
    on: jest.fn(() => () => undefined),
    close: jest.fn(),
    supportsCapability: (cap: string) => cap === PROJECT_ANCHOR_CAPABILITY,
  }
  return { transport, invoke, list }
}

async function connectFake(id: string, transport: ReturnType<typeof fakeBackend>['transport']): Promise<void> {
  jest.spyOn(SwitchboardClient, 'overWs').mockReturnValueOnce(new SwitchboardClient(transport as never))
  useConnectionsStore.getState().connect(id)
  for (let i = 0; i < 50 && !getClient(id); i++) await new Promise((r) => setTimeout(r, 0))
  expect(getClient(id)).toBeDefined()
}

beforeEach(async () => {
  await AsyncStorage.removeItem('sb-project-visibility')
  useConnectionsStore.setState({
    configs: [
      { id: 'mac', label: 'Mac', kind: 'ws', url: 'ws://localhost:7890' },
      { id: 'vm', label: 'VM', kind: 'ws', url: 'ws://127.0.0.1:7891' },
    ],
    status: {},
    projectAnchorSupported: { mac: true, vm: true },
  })
  useProjectLinksStore.setState({ byConnection: {}, links: [] })
  useProjectVisibilityStore.setState({ hiddenMachineIds: [], hiddenAnchorKeys: [] })
})

afterEach(() => {
  useConnectionsStore.getState().disconnect('mac')
  useConnectionsStore.getState().disconnect('vm')
  jest.restoreAllMocks()
})

test('project links, dismissals, Keep separate, and unlink write to each owning backend and reload on restart', async () => {
  const macBackend = fakeBackend()
  const vmBackend = fakeBackend()
  await connectFake('mac', macBackend.transport)
  await connectFake('vm', vmBackend.transport)

  const store = useProjectLinksStore.getState()
  const anchorId = await store.linkFolders([
    { machineId: 'mac', projectPath: '/Users/me/notes' },
    { machineId: 'vm', projectPath: '/home/me/notes' },
  ])
  expect(anchorId).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/)
  expect(macBackend.list()).toEqual([
    expect.objectContaining({ machineId: 'local', projectPath: '/Users/me/notes', anchorId, linkKind: 'manual' }),
  ])
  expect(vmBackend.list()).toEqual([
    expect.objectContaining({ machineId: 'local', projectPath: '/home/me/notes', anchorId, linkKind: 'manual' }),
  ])

  await store.dismissSuggestion(
    [
      { machineId: 'mac', projectPath: '/Users/me/scratch' },
      { machineId: 'vm', projectPath: '/home/me/scratch' },
    ],
    'Scratch',
  )
  await store.setGroupingOverride('vm', '/home/me/repo', 'separate')

  // Simulate app restart: wipe in-memory links and re-read from each backend.
  useProjectLinksStore.setState({ byConnection: {}, links: [] })
  await useProjectLinksStore.getState().refresh('mac')
  await useProjectLinksStore.getState().refresh('vm')

  const reloaded = useProjectLinksStore.getState().links
  expect(reloaded.filter((l) => l.linkKind === 'manual' && l.anchorId === anchorId)).toHaveLength(2)
  expect(reloaded.filter((l) => l.linkKind === 'dismissed')).toHaveLength(2)
  expect(reloaded.filter((l) => l.linkKind === 'separate')).toEqual([
    expect.objectContaining({ machineId: 'vm', projectPath: '/home/me/repo', linkKind: 'separate' }),
  ])

  // Unlinking one side of a 2-machine manual link cleans up the lone partner on the other backend too.
  await useProjectLinksStore.getState().unlinkFolder('vm', '/home/me/notes')
  expect(macBackend.list().filter((l) => l.linkKind === 'manual')).toHaveLength(0)
  expect(vmBackend.list().filter((l) => l.linkKind === 'manual')).toHaveLength(0)

  // Restore grouping clears the Keep separate row on the owning backend.
  await useProjectLinksStore.getState().setGroupingOverride('vm', '/home/me/repo', null)
  expect(vmBackend.list().filter((l) => l.linkKind === 'separate')).toHaveLength(0)
})

test('per-client hidden machines and projects persist in AsyncStorage across restart without demo machine', async () => {
  const store = useProjectVisibilityStore.getState()
  store.hideMachine('mac-work')
  store.hideMachine(DEMO_CONNECTION_ID)
  store.hideProject('git:github.com/work/api')

  await new Promise((r) => setTimeout(r, 0))
  const savedJson = await AsyncStorage.getItem('sb-project-visibility')
  expect(savedJson).toBeTruthy()
  expect(JSON.parse(savedJson!).state).toEqual({
    hiddenMachineIds: ['mac-work'],
    hiddenAnchorKeys: ['git:github.com/work/api'],
  })

  // Simulate app restart: reset memory, put back the saved disk payload, and rehydrate.
  useProjectVisibilityStore.setState({ hiddenMachineIds: [], hiddenAnchorKeys: [] })
  await new Promise((r) => setTimeout(r, 0))
  await AsyncStorage.setItem('sb-project-visibility', savedJson!)
  await useProjectVisibilityStore.persist.rehydrate()

  const reloaded = useProjectVisibilityStore.getState()
  expect(reloaded.hiddenMachineIds).toEqual(['mac-work'])
  expect(reloaded.hiddenAnchorKeys).toEqual(['git:github.com/work/api'])
})
