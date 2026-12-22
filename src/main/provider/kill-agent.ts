import { execFile, type ChildProcess } from 'node:child_process'
import { createMainLogger } from '../logger'

const log = createMainLogger('provider:kill-agent')

/** How long an agent has to act on SIGTERM. A frozen one never does. */
export const KILL_GRACE_MS = 500

/**
 * Ends an agent that stopped answering: SIGTERM, then SIGKILL. On Windows an
 * npm CLI runs under a `cmd.exe` shim, so the whole tree is ended at once.
 */
export function killAgent(child: ChildProcess, platform: NodeJS.Platform = process.platform): void {
  if (platform === 'win32' && child.pid) {
    execFile('taskkill.exe', ['/T', '/F', '/PID', String(child.pid)], { windowsHide: true }, (err) => {
      if (err) log.warn(`taskkill of ${child.pid} failed: ${err.message}`)
    })
    return
  }
  child.kill('SIGTERM')
  const timer = setTimeout(() => child.kill('SIGKILL'), KILL_GRACE_MS)
  child.once('close', () => clearTimeout(timer))
}
