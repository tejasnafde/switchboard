/**
 * The headless server answers Settings > Storage and Settings > About >
 * Diagnostics for a remote machine, without Electron (it is not installed on
 * the VM), and every desktop registrar it skips is listed with its reason.
 */
import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { AppChannels, StorageChannels } from '@shared/ipc-channels'
import type { BackendHost } from '../../src/main/backend/host'
import {
  registerHeadlessDiagnosticsHandlers,
  registerHeadlessStorageHandlers,
} from '../../src/main/ipc/headless-handlers'

function fakeHost() {
  const handlers = new Map<string, (...args: unknown[]) => unknown>()
  const host = { handle: (channel: string, fn: (...args: unknown[]) => unknown) => handlers.set(channel, fn) }
  return { host: host as unknown as BackendHost, handlers }
}

describe('headless storage handlers', () => {
  it('measures the data folder and refuses the Electron cache clears with a reason', async () => {
    const { host, handlers } = fakeHost()
    registerHeadlessStorageHandlers(host)
    const usage = (await handlers.get(StorageChannels.USAGE)!()) as { items: unknown[] }
    expect(Array.isArray(usage.items)).toBe(true)
    const cleared = (await handlers.get(StorageChannels.CLEAR_CACHE)!('appCache')) as { ok: boolean; error?: string }
    expect(cleared).toEqual({ ok: false, error: expect.stringMatching(/headless server/) })
    expect(handlers.has(StorageChannels.REMOVE_FEATURE)).toBe(true)
  })
})

describe('headless diagnostics handlers', () => {
  it('reports the server process without Electron fields, and names where the logs are', async () => {
    const { host, handlers } = fakeHost()
    registerHeadlessDiagnosticsHandlers(host, { version: '9.9.9', machineName: 'vm-1', liveSessions: () => 2 })
    const snap = (await handlers.get(AppChannels.GET_DIAGNOSTICS)!()) as {
      appVersion: string
      versions: { electron: string; node: string }
      processes: Array<{ type: string; pid: number }>
      liveSessions: number | null
      gpu: Record<string, string>
    }
    expect(snap.appVersion).toBe('9.9.9')
    expect(snap.versions.electron).toBe('')
    expect(snap.versions.node).toBe(process.versions.node)
    expect(snap.processes).toEqual([expect.objectContaining({ type: 'Server', pid: process.pid })])
    expect(snap.liveSessions).toBe(2)
    expect(snap.gpu).toEqual({})
    const opened = (await handlers.get(AppChannels.OPEN_LOGS_FOLDER)!()) as { ok: boolean; error?: string }
    expect(opened.ok).toBe(false)
    expect(opened.error).toMatch(/vm-1/)
  })
})

describe('headless server registrars', () => {
  const read = (path: string) => readFileSync(join(__dirname, '../..', path), 'utf8')
  const registrars = (source: string) => new Set([...source.matchAll(/\b(register\w+Handlers)\(/g)].map((m) => m[1]))

  // Each desktop registrar the server leaves out, and why. A new desktop
  // registrar fails this test until it is registered on the server or listed here.
  const DESKTOP_ONLY: Record<string, string> = {
    registerAppDesktopHandlers: 'window chrome of the Electron app',
    registerSettingsFileHandlers: 'native open and save dialogs',
    registerIdeHandlers: 'starts code-server for this Mac; a remote IDE comes from its forwarded port',
    registerHtmlPreviewHandlers: 'Electron preview window',
    registerDeviceHandlers: 'phones and simulators of this computer, shown in the Electron window',
    registerMachineHandlers: 'the desktop dials remotes; a server is a remote',
    registerAnalyticsHandlers: 'desktop product analytics',
    registerDiagnosticsHandlers: 'Electron metrics; the server registers registerHeadlessDiagnosticsHandlers',
    registerStorageHandlers: 'Electron sessions; the server registers registerHeadlessStorageHandlers',
    registerDatabaseStorageHandlers: 'restarts the app; a server runs the database flags in storage-reclaim/cli.ts',
    registerBridgeHandlers: 'the phone bridge relay runs in the desktop app',
    registerHubRemoteHandlers: 'hub remote control is a desktop hub feature',
    registerHubRemoteControlHandlers: 'hub remote control is a desktop hub feature',
    registerWorktreeCreationHandlers: 'registered through createDefaultWorktreeCreationRuntime on the server',
  }

  it('registers every desktop registrar or lists why not', () => {
    const desktop = registrars(read('src/main/index.ts'))
    const server = registrars(read('src/server/index.ts'))
    const missing = [...desktop].filter((name) => !server.has(name) && !(name in DESKTOP_ONLY))
    expect(missing).toEqual([])
    expect(server.has('registerHeadlessStorageHandlers')).toBe(true)
    expect(server.has('registerHeadlessDiagnosticsHandlers')).toBe(true)
    expect(server.has('registerTriageHandlers')).toBe(true)
  })

  it('keeps Electron out of what the server imports for these handlers', () => {
    for (const path of ['src/main/ipc/headless-handlers.ts', 'src/main/ipc/storage-handlers.ts'])
      expect(read(path)).not.toMatch(/from 'electron'/)
  })
})
