/** Runs a CLI once and answers its exit status and output, without blocking the main process. */
import { execFile } from 'child_process'
import { crossLaunch } from './platform-exec'

export interface ProbeResult {
  status: number | null
  stdout: string
  stderr: string
  error?: Error
}

export function runProbe(
  bin: string,
  args: string[],
  env: Record<string, string>,
  timeoutMs: number,
): Promise<ProbeResult> {
  return new Promise((resolve) => {
    execFile(
      ...crossLaunch(bin, args, { env, timeout: timeoutMs, encoding: 'utf-8' as const }),
      (err, stdout, stderr) => {
        if (!err) {
          resolve({ status: 0, stdout, stderr })
          return
        }
        const e = err as NodeJS.ErrnoException & { killed?: boolean }
        // Timeout: execFile kills the child and sets .killed.
        if (e.killed) {
          resolve({ status: null, stdout, stderr, error: new Error(`timed out after ${timeoutMs}ms`) })
          return
        }
        // Non-zero exit: numeric .code. Spawn failure (ENOENT etc.): string .code.
        if (typeof e.code === 'number') {
          resolve({ status: e.code, stdout, stderr })
          return
        }
        resolve({ status: null, stdout, stderr, error: e })
      },
    )
  })
}
