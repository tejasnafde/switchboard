/** Real (side-effecting) provisioning deps: a child_process runner + the inputs. */
import { spawn } from 'node:child_process'
import { createReadStream, readFileSync } from 'node:fs'
import { join } from 'node:path'
import type { Machine } from '@shared/machines'
import { appRootDir, appVersion, userDataDir } from '../runtime'
import { bundledBridgeFiles } from '../ide/bundled'
import { childProcessEnv } from '../shell-env'
import { provisionRemote, type ProcRunner } from './provisioner'
import { createServerArchiveSource, type ServerArchiveSource } from './server-archive-source'
import { createMainLogger } from '../logger'

const log = createMainLogger('machines:provision')

// Cap on captured child output. `cat > file` produces no stdout, but a
// misbehaving remote (sudo retry loop, an echoing pipe) can spew without
// bound; the old `stdout += d` grew the string until the process OOM'd. 1 MB
// is far more than enough to surface any real error message.
const MAX_CAPTURE = 1024 * 1024

// Backstop for a post-connect hang (a stalled download, sudo waiting on a
// password despite -n): ssh's ConnectTimeout only covers connection setup.
// Generous because a slow VM legitimately takes minutes to fetch the archive.
const EXEC_TIMEOUT_MS = 10 * 60 * 1000

export const execProc: ProcRunner['exec'] = (command, args, stdin, timeoutMs = EXEC_TIMEOUT_MS) =>
  new Promise((resolve) => {
    const child = spawn(command, args, { env: childProcessEnv() })
    const timer = setTimeout(() => {
      child.kill()
      finish(1, `command timed out after ${Math.round(timeoutMs / 1000)}s`)
    }, timeoutMs)
    const out: Buffer[] = []
    const err: Buffer[] = []
    let outLen = 0
    let errLen = 0
    child.stdout.on('data', (d: Buffer) => {
      if (outLen < MAX_CAPTURE) {
        out.push(d)
        outLen += d.length
      }
    })
    child.stderr.on('data', (d: Buffer) => {
      if (errLen < MAX_CAPTURE) {
        err.push(d)
        errLen += d.length
      }
    })
    let done = false
    const finish = (code: number, stderrOverride?: string) => {
      if (done) return
      done = true
      clearTimeout(timer)
      resolve({
        code,
        stdout: Buffer.concat(out).toString('utf-8'),
        stderr: stderrOverride ?? Buffer.concat(err).toString('utf-8'),
      })
    }
    child.on('error', (e) => finish(1, e.message))
    child.on('close', (code) => finish(code ?? 1))
    if (stdin !== undefined) {
      // ssh exiting mid-write raises EPIPE; swallow it here - the 'close'
      // handler above still reports the real exit code + stderr.
      child.stdin.on('error', () => {})
      if (typeof stdin === 'string') {
        child.stdin.end(stdin)
      } else {
        // Stream the file straight into stdin: no full-file buffer, no UTF-16
        // string doubling, and pipe() applies backpressure and ends the stream.
        // On a read error, kill the child and fail loudly rather than end()-ing
        // stdin cleanly - a clean EOF would make `cat` exit 0 with a truncated
        // (or empty) bundle and the step would falsely report success.
        const rs = createReadStream(stdin.file)
        rs.on('error', (e) => {
          child.kill()
          finish(1, `upload read failed: ${e.message}`)
        })
        rs.pipe(child.stdin)
      }
    }
  })

/**
 * One source per app run, so the checksum file is read (or fetched) once.
 * Packaged builds carry the release's SHA256SUMS in `<resources>/server-archive`.
 */
let archiveSource: ServerArchiveSource | null = null
function serverArchiveSource(): ServerArchiveSource {
  archiveSource ??= createServerArchiveSource({
    localDir: process.env.SB_SERVER_ARCHIVE_DIR || null,
    packagedSumsPath: process.resourcesPath ? join(process.resourcesPath, 'server-archive', 'SHA256SUMS') : null,
    baseUrl: process.env.SB_SERVER_ARCHIVE_BASE_URL || undefined,
    cacheDir: join(userDataDir(), 'server-archives'),
  })
  return archiveSource
}

/**
 * The INSTALLED version of a dependency, the one the server bundle was built
 * against and the archive build installs (scripts/build-server-archive.mjs).
 * Falls back to package.json's range without its prefix.
 */
function depVersion(name: string): string {
  try {
    return String(JSON.parse(readFileSync(join(appRootDir(), 'node_modules', name, 'package.json'), 'utf-8')).version)
  } catch (err) {
    log.warn(`could not read the installed ${name}, using package.json`, err)
    const pkg = JSON.parse(readFileSync(join(appRootDir(), 'package.json'), 'utf-8'))
    return String(pkg.dependencies?.[name] ?? '').replace(/^[\^~]/, '')
  }
}

/** Bundle the real deps into the ConnectionManager `provision` hook. */
export function makeProvision(remotePort: number, log?: (msg: string) => void) {
  return (machine: Machine, onStep?: (label: string) => void) =>
    provisionRemote(
      machine,
      {
        appVersion: appVersion(),
        claudeSdkVersion: depVersion('@anthropic-ai/claude-agent-sdk'),
        remotePort,
        archive: serverArchiveSource(),
        bridgeFiles: bundledBridgeFiles(),
      },
      { exec: execProc },
      log,
      onStep,
    )
}
