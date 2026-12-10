/**
 * Settings > Storage and Settings > About > Diagnostics for a chat's remote
 * machine, answered by the headless server. Electron is not installed there,
 * so these read Node only: the server process stands in for Electron's
 * process list, and the Electron cache clears say why they cannot run.
 */
import { rm } from 'node:fs/promises'
import { freemem, release, totalmem } from 'node:os'
import { AppChannels } from '@shared/ipc-channels'
import type { DiagnosticsSnapshot } from '@shared/diagnostics-report'
import type { BackendHost } from '../backend/host'
import { getSetting } from '../db/database'
import { getLogDir } from '../logger'
import { userDataDir } from '../runtime'
import { pathExists, type StorageDeps } from '../storage/storage-usage'
import { defaultSizeProbe } from '../worktree-inspect'
import { registerStorageChannels } from './storage-handlers'

const BYTES_PER_MIB = 1024 * 1024

export function headlessStorageDeps(): StorageDeps {
  return {
    userDataPath: userDataDir,
    size: defaultSizeProbe,
    now: Date.now,
    clearSessionCache: async () => {
      throw new Error('A headless server has no app or editor cache to clear.')
    },
    // The server runs no embedded editor of its own to stop.
    stopIde: async () => {},
    remove: (path) => rm(path, { recursive: true, force: true }),
    exists: pathExists,
  }
}

export function registerHeadlessStorageHandlers(host: BackendHost, deps: StorageDeps = headlessStorageDeps()): void {
  registerStorageChannels(host, deps)
}

export interface HeadlessDiagnosticsDeps {
  version: string
  /** Names the machine in the logs folder answer. */
  machineName: string
  liveSessions: () => number | null
}

export function collectHeadlessDiagnostics(deps: HeadlessDiagnosticsDeps): DiagnosticsSnapshot {
  return {
    appVersion: deps.version,
    arch: process.arch,
    platform: process.platform,
    osVersion: release(),
    translated: false,
    versions: { electron: '', chrome: '', node: process.versions.node ?? '' },
    uptimeSeconds: process.uptime(),
    memory: { totalMb: Math.round(totalmem() / BYTES_PER_MIB), freeMb: Math.round(freemem() / BYTES_PER_MIB) },
    processes: [
      {
        type: 'Server',
        pid: process.pid,
        // Average over the process lifetime: Node has no instantaneous figure.
        cpuPercent: (() => {
          const { user, system } = process.cpuUsage()
          const uptimeMicros = process.uptime() * 1e6
          return uptimeMicros > 0 ? Math.round(((user + system) / uptimeMicros) * 1000) / 10 : 0
        })(),
        memoryMb: Math.round(process.memoryUsage().rss / BYTES_PER_MIB),
      },
    ],
    gpu: {},
    theme: getSetting('theme') ?? 'dark',
    livePtys: null,
    liveSessions: deps.liveSessions(),
    logsDir: getLogDir(),
  }
}

export function registerHeadlessDiagnosticsHandlers(host: BackendHost, deps: HeadlessDiagnosticsDeps): void {
  host.handle(AppChannels.GET_DIAGNOSTICS, (): DiagnosticsSnapshot => collectHeadlessDiagnostics(deps))
  // Nothing on the server can open a folder on the user's screen.
  host.handle(AppChannels.OPEN_LOGS_FOLDER, async (): Promise<{ ok: boolean; error?: string }> => {
    const dir = getLogDir()
    return { ok: false, error: `The logs are on ${deps.machineName}${dir ? ` in ${dir}` : ''}. Open them over SSH.` }
  })
}
