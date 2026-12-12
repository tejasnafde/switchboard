/**
 * Probe a remote, and if needed install or update the self-contained server
 * archive on it (see server-install.ts for the remote side and its rollback).
 */
import type { Machine } from '@shared/machines'
import { buildProbeCommand, buildRemoteShellCommand } from './provision-commands'
import { parseProbeOutput } from './remote-probe'
import { planProvision, type ProvisionAction } from './provision-plan'
import {
  claudeSymlinkScript,
  codexEnsureScript,
  managedToolsMarkerScript,
  codeServerEnsureScript,
  bridgeSeedScript,
  bridgeMarker,
  REMOTE_CODEX_VERSION,
  type BridgeFile,
} from './provision-setup'
import {
  serverActivateScript,
  serverStageScript,
  stageUploadCommand,
  NEWER_INSTALLED_EXIT,
  ROLLED_BACK_EXIT,
  STAGE_CHECKSUM_EXIT,
  STAGE_DOWNLOAD_FAILED_EXIT,
} from './server-install'
import type { ServerArchiveSource } from './server-archive-source'
import type { ServerArchiveOs } from '@shared/server-archive'
import { planManagedTools, type ManagedToolPlan } from './managed-tool-plan'
import { CODE_SERVER_VERSION } from '../ide/code-server-manager'
import { asUserScript, asUserUpload } from './remote-exec'
import { summarizeSshError } from './ssh-error'
import {
  powershellStdinCommand,
  windowsActivateScript,
  windowsProbeScript,
  windowsStageScript,
  windowsUploadCommand,
  type WindowsShell,
} from './windows-remote'
import type { RemoteProbe } from './remote-probe'
import type { ProvisionPlan } from './provision-plan'

export interface ProcRunner {
  // stdin is either an inline string (small payloads) or a file to stream in
  // (the server archive, which is too large to buffer). timeoutMs caps the
  // whole command; the runner applies its own default when omitted.
  exec: (
    command: string,
    args: string[],
    stdin?: string | { file: string },
    timeoutMs?: number,
  ) => Promise<{ code: number; stdout: string; stderr: string }>
}

export interface ProvisionInputs {
  appVersion: string
  claudeSdkVersion: string
  /** Pinned `@openai/codex`; defaults to REMOTE_CODEX_VERSION. */
  codexVersion?: string
  /** The loopback port the backend binds on the remote; the update's start check uses it. */
  remotePort: number
  /** Checksums and files of the server archive. */
  archive: ServerArchiveSource
  /** Bundled sb-bridge payload, base64'd by the caller (see bundledBridgeFiles).
   *  Empty = seed nothing and log why; the remote still gets a working backend,
   *  just a workbench that cannot reach Switchboard. */
  bridgeFiles: BridgeFile[]
  /** Windows only: a literal server folder instead of `%USERPROFILE%\.switchboard-server` (scratch installs). */
  windowsServerDir?: string
}

export interface ProvisionResult {
  action: ProvisionAction
  reason: string
  /** What the managed CLIs needed, decided independently of `action`. */
  tools?: ManagedToolPlan
  /** `win32`: the tunnel must boot the server with the PowerShell bootstrap. */
  os?: ServerArchiveOs
  /** The Windows host's ssh shell, which the tunnel's launcher must match. */
  windowsShell?: WindowsShell
}

/** The probe is a few shell reads and ConnectTimeout=10 already bounds the
 *  ssh connect, so anything past 30s means a wedged remote - fail fast
 *  instead of eating the runner's install-sized default. */
const PROBE_TIMEOUT_MS = 30_000

/** A ~300 MB upload through an IAP tunnel can take far longer than the default. */
const UPLOAD_TIMEOUT_MS = 60 * 60 * 1000

/**
 * cmd.exe and PowerShell both refuse the POSIX probe by naming `printf`, in
 * every display language; bash runs it as a builtin. So only that output
 * sends a connect on to the PowerShell probe.
 */
const NOT_POSIX = /\bprintf\b/

/** Machines last seen as Windows, with their ssh shell: their next connect probes PowerShell first. */
const windowsShells = new Map<string, WindowsShell>()

/** The line the activate script prints when the new server fails, without the noise around it. */
function rollbackCause(stderr: string): string {
  const line = stderr.split('\n').find((l) => /failed its start check:/.test(l))
  return line?.replace(/^.*failed its start check:\s*/, '').trim() || summarizeSshError(stderr)
}

export async function provisionRemote(
  machine: Machine,
  inputs: ProvisionInputs,
  runner: ProcRunner,
  log?: (msg: string) => void,
  /** Coarse per-step progress for the connect UI ('download server 1.2.3 on the remote', ...). */
  onStep?: (label: string) => void,
): Promise<ProvisionResult> {
  // Resolved once, up front, so the managed-tool plan and the link step agree
  // on the same pin.
  const codexVersion = inputs.codexVersion ?? REMOTE_CODEX_VERSION
  onStep?.('checking remote')
  if (windowsShells.has(machine.id)) {
    const win = await probeWindows(machine, inputs, runner)
    if (win) return provisionWindows(machine, inputs, runner, win, log, onStep)
    windowsShells.delete(machine.id)
  }
  const probeCmd = buildProbeCommand(machine)
  const probeOut = await runner.exec(probeCmd.command, probeCmd.args, undefined, PROBE_TIMEOUT_MS)
  const shellProbe = probeOut.code === 0 ? parseProbeOutput(probeOut.stdout) : null
  // A Windows shell refuses the POSIX probe (with exit 255, like ssh itself,
  // or 0 with no JSON when a `bash` there is WSL's).
  if (!shellProbe?.platform && NOT_POSIX.test(probeOut.stderr)) {
    const win = await probeWindows(machine, inputs, runner)
    if (win) {
      windowsShells.set(machine.id, win.shell)
      return provisionWindows(machine, inputs, runner, win, log, onStep)
    }
  }
  if (!shellProbe) {
    const cause = summarizeSshError(probeOut.stderr)
    throw new Error(`ssh probe failed (${probeOut.code})${cause ? `: ${cause}` : ''}`)
  }
  const probe = shellProbe
  const plan = planProvision(probe, inputs.appVersion)
  log?.(`provision ${machine.id}: ${plan.action} (${plan.reason})`)

  if (plan.action === 'unsupported') return plan

  const exec = async (label: string, remoteCommand: string, stdin?: string | { file: string }, timeoutMs?: number) => {
    log?.(`provision ${machine.id}: ${label}`)
    onStep?.(label)
    const c = buildRemoteShellCommand(machine, remoteCommand)
    return runner.exec(c.command, c.args, stdin, timeoutMs)
  }
  const run = async (label: string, remoteCommand: string, stdin?: string | { file: string }, timeoutMs?: number) => {
    const res = await exec(label, remoteCommand, stdin, timeoutMs)
    if (res.code !== 0)
      throw new Error(`${label} failed (${res.code}): ${summarizeSshError(res.stderr) || 'remote command failed'}`)
  }

  const u = machine.remoteUser

  // Rides every connect (idempotent, fast when installed). Non-fatal: agents
  // and terminals must connect even if the IDE install fails.
  {
    try {
      await run('ensure remote IDE (one-time download)', asUserScript(u, codeServerEnsureScript(CODE_SERVER_VERSION)))
    } catch (err) {
      log?.(
        `provision ${machine.id}: remote IDE install failed (non-fatal): ${err instanceof Error ? err.message : String(err)}`,
      )
    }
    // Separate step from the binary install so a bridge-seed failure is retried
    // on the next connect rather than masked by an already-present code-server.
    // Also non-fatal: a bridge-less workbench still edits files, it just can't
    // route keybindings or selections back to Switchboard.
    //
    // Gated on the probe's marker: shipping the ~20KB payload costs ~2 minutes
    // on an IAP-tunneled host (measured - the penalty is per-upload, not per
    // byte), which would otherwise be added to every single connect.
    if (inputs.bridgeFiles.length === 0) {
      log?.(
        `provision ${machine.id}: no bundled bridge extension found - remote workbench keybindings will not reach Switchboard`,
      )
    } else if (probe.bridge === bridgeMarker(inputs.bridgeFiles)) {
      log?.(`provision ${machine.id}: bridge extension already current (${probe.bridge})`)
    } else {
      try {
        await run('seed workbench bridge extension', asUserScript(u, bridgeSeedScript(inputs.bridgeFiles)))
      } catch (err) {
        log?.(
          `provision ${machine.id}: bridge extension seed failed (non-fatal): ${err instanceof Error ? err.message : String(err)}`,
        )
      }
    }
  }

  // Managed CLI repair, decided from the probed EXECUTABLES AND VERSIONS rather
  // than from `plan.action`. This used to live inside the version-marker gate,
  // so a remote that probed `ready` returned above and never relinked a missing
  // `claude` nor noticed an outdated pinned `codex` - a ready server could carry
  // a broken or years-old tool indefinitely. Non-fatal throughout: terminals and
  // the other provider must still connect when one CLI cannot be repaired.
  const toolPlan = planManagedTools(probe, {
    claudeSdkVersion: inputs.claudeSdkVersion,
    codexVersion,
  })

  const ensureManagedTools = async (force: boolean): Promise<void> => {
    const claudeNeeded = force || toolPlan.claude.action !== 'ok'
    const codexNeeded = force || toolPlan.codex.action !== 'ok'
    if (!claudeNeeded && !codexNeeded && toolPlan.markerCurrent) {
      log?.(`provision ${machine.id}: managed CLIs current (${toolPlan.marker})`)
      return
    }
    let allOk = true
    // Both link steps only point PATH at what the installed release already
    // holds; nothing here installs a version. On the FORCE path (a release was
    // just activated) what is on disk IS the pin. On a `ready` server an
    // `install`/`upgrade` action means the pin is NOT on disk, and relinking
    // would "succeed" against the stale package while the tools marker claimed
    // a version we never installed - the silent convergence lie the marker
    // exists to prevent. So only `repair` runs there; the next archive update
    // (an app version bump, which is what changes the pins) brings the rest.
    const linkTool = async (
      name: 'claude' | 'codex',
      decision: ManagedToolPlan['claude'],
      wanted: string,
      label: string,
      script: string,
    ) => {
      log?.(`provision ${machine.id}: ${name} ${decision.action} - ${decision.reason}`)
      if (!force && decision.action !== 'repair') {
        allOk = false
        log?.(
          `provision ${machine.id}: ${name} needs ${decision.action} but a ready server can only relink what it ` +
            `holds - leaving unconverged until a server update installs ${wanted}`,
        )
        return
      }
      try {
        await run(label, asUserScript(u, script))
      } catch (err) {
        allOk = false
        log?.(
          `provision ${machine.id}: ${name} CLI link failed (non-fatal): ${err instanceof Error ? err.message : String(err)}`,
        )
      }
    }
    if (claudeNeeded) {
      await linkTool(
        'claude',
        toolPlan.claude,
        inputs.claudeSdkVersion,
        'link claude CLI onto PATH',
        claudeSymlinkScript(),
      )
    }
    if (codexNeeded) {
      await linkTool('codex', toolPlan.codex, codexVersion, 'link Codex CLI onto PATH', codexEnsureScript(codexVersion))
    }
    // Marker last, and only when EVERY tool step succeeded: a partial repair
    // must re-run on the next connect rather than probe as done.
    if (!allOk) return
    try {
      await run('write managed tools marker', asUserScript(u, managedToolsMarkerScript(toolPlan.marker)))
    } catch (err) {
      log?.(
        `provision ${machine.id}: tools marker write failed (non-fatal): ${err instanceof Error ? err.message : String(err)}`,
      )
    }
  }

  if (plan.action === 'ready') {
    await ensureManagedTools(false)
    return { ...plan, tools: toolPlan }
  }
  const version = inputs.appVersion
  const arch = plan.arch
  if (!arch) throw new Error(`no server archive CPU for ${machine.name}`)

  onStep?.(`preparing server ${version} for linux-${arch}`)
  const archive = await inputs.archive.resolve(version, arch)
  log?.(`provision ${machine.id}: ${archive.name} sha256 ${archive.sha256}`)

  // Stage first: nothing running is touched until the release is unpacked,
  // checked and able to load its native modules on this machine.
  let staged = false
  if (archive.url) {
    const res = await exec(
      `download server ${version} on the remote`,
      asUserScript(
        u,
        serverStageScript({ version, archiveName: archive.name, sha256: archive.sha256, url: archive.url }),
      ),
    )
    if (res.code === 0) staged = true
    else if (res.code === STAGE_DOWNLOAD_FAILED_EXIT || res.code === STAGE_CHECKSUM_EXIT) {
      // No internet on the VM, a proxy that rewrites downloads, or a GitHub
      // outage seen from the VM: the desktop fetches it and uploads instead.
      log?.(`provision ${machine.id}: remote download failed (${res.code}), uploading from this machine`)
    } else {
      throw new Error(
        `staging server ${version} failed (${res.code}): ${summarizeSshError(res.stderr) || 'remote command failed'}`,
      )
    }
  }
  if (!staged) {
    const file = await inputs.archive.localFile(version, arch, (pct) =>
      onStep?.(`downloading server ${version} (${pct}%)`),
    )
    await run(
      `upload server ${version}`,
      asUserUpload(u, stageUploadCommand(archive.name)),
      { file },
      UPLOAD_TIMEOUT_MS,
    )
    await run(
      `verify and unpack server ${version}`,
      asUserScript(u, serverStageScript({ version, archiveName: archive.name, sha256: archive.sha256, url: null })),
    )
  }

  const activate = await exec(
    `back up database and start server ${version}`,
    asUserScript(u, serverActivateScript({ version, port: inputs.remotePort })),
  )
  if (activate.code === ROLLED_BACK_EXIT) {
    const cause = rollbackCause(activate.stderr)
    const back = probe.server ? `server ${probe.server}` : 'no server'
    log?.(`provision ${machine.id}: server ${version} failed to start (${cause}); rolled back to ${back}`)
    return {
      action: 'rolled-back',
      reason: `server ${version} failed to start (${cause}). Rolled back to ${back} with its database restored; details in ~/.switchboard-server/update-health.log on the remote`,
      tools: toolPlan,
    }
  }
  if (activate.code === NEWER_INSTALLED_EXIT) {
    // Another, newer desktop finished its update while this one staged.
    log?.(`provision ${machine.id}: a newer server was installed meanwhile, keeping it`)
    return {
      action: 'ready',
      reason: `a newer server was installed meanwhile, not downgrading to ${version}`,
      tools: toolPlan,
    }
  }
  if (activate.code !== 0) {
    throw new Error(
      `starting server ${version} failed (${activate.code}): ${summarizeSshError(activate.stderr) || 'remote command failed'}`,
    )
  }

  // Forced: the release just changed, so the probe's view of the tools is
  // stale by definition - relink and re-verify unconditionally.
  await ensureManagedTools(true)
  log?.(`provision ${machine.id}: server ${version} installed`)

  return { ...plan, tools: toolPlan }
}

interface WindowsProbe extends RemoteProbe {
  /** The absolute server folder on the remote. */
  dir: string | null
  shell: WindowsShell
}

/** The PowerShell probe; null when the remote is not a Windows host. */
async function probeWindows(
  machine: Machine,
  inputs: ProvisionInputs,
  runner: ProcRunner,
): Promise<WindowsProbe | null> {
  const c = buildRemoteShellCommand(machine, powershellStdinCommand())
  const res = await runner.exec(c.command, c.args, windowsProbeScript(inputs.windowsServerDir), PROBE_TIMEOUT_MS)
  if (res.code !== 0) return null
  const probe = parseProbeOutput(res.stdout)
  if (probe.platform !== 'windows') return null
  // parseProbeOutput just read this same JSON, so it parses.
  const raw = JSON.parse(res.stdout.slice(res.stdout.indexOf('{'), res.stdout.lastIndexOf('}') + 1))
  return {
    ...probe,
    dir: typeof raw.dir === 'string' ? raw.dir : null,
    shell: raw.shell === 'powershell' ? 'powershell' : 'cmd',
  }
}

/**
 * Windows: the same stage-then-activate install as Linux, in PowerShell
 * (windows-remote.ts). No remote IDE (code-server has no Windows build) and
 * no managed-CLI links: the server finds Claude and Codex inside its release.
 */
async function provisionWindows(
  machine: Machine,
  inputs: ProvisionInputs,
  runner: ProcRunner,
  probe: WindowsProbe,
  log?: (msg: string) => void,
  onStep?: (label: string) => void,
): Promise<ProvisionResult> {
  const plan: ProvisionPlan = planProvision(probe, inputs.appVersion)
  log?.(`provision ${machine.id}: windows ${plan.action} (${plan.reason})`)
  if (plan.action === 'unsupported') return plan
  if (machine.remoteUser) {
    return {
      action: 'unsupported',
      reason: 'Windows machines run the server as the SSH login user: clear "Run as user" for this machine',
    }
  }
  const shell = probe.shell
  if (plan.action === 'ready') return { ...plan, os: 'win32', windowsShell: shell }
  const dir = inputs.windowsServerDir
  const ps = powershellStdinCommand(shell)
  const exec = async (label: string, remoteCommand: string, stdin: string | { file: string }, timeoutMs?: number) => {
    log?.(`provision ${machine.id}: ${label}`)
    onStep?.(label)
    const c = buildRemoteShellCommand(machine, remoteCommand)
    return runner.exec(c.command, c.args, stdin, timeoutMs)
  }
  const run = async (label: string, remoteCommand: string, stdin: string | { file: string }, timeoutMs?: number) => {
    const res = await exec(label, remoteCommand, stdin, timeoutMs)
    if (res.code !== 0)
      throw new Error(`${label} failed (${res.code}): ${summarizeSshError(res.stderr) || 'remote command failed'}`)
  }

  const version = inputs.appVersion
  onStep?.(`preparing server ${version} for win32-x64`)
  const archive = await inputs.archive.resolve(version, 'x64', 'win32')
  log?.(`provision ${machine.id}: ${archive.name} sha256 ${archive.sha256}`)
  const stage = (url: string | null) =>
    windowsStageScript({ version, archiveName: archive.name, sha256: archive.sha256, url, serverDir: dir })

  let staged = false
  if (archive.url) {
    const res = await exec(`download server ${version} on the remote`, ps, stage(archive.url))
    if (res.code === 0) staged = true
    else if (res.code === STAGE_DOWNLOAD_FAILED_EXIT || res.code === STAGE_CHECKSUM_EXIT) {
      log?.(`provision ${machine.id}: remote download failed (${res.code}), uploading from this machine`)
    } else {
      throw new Error(
        `staging server ${version} failed (${res.code}): ${summarizeSshError(res.stderr) || 'remote command failed'}`,
      )
    }
  }
  if (!staged) {
    const file = await inputs.archive.localFile(
      version,
      'x64',
      (pct) => onStep?.(`downloading server ${version} (${pct}%)`),
      'win32',
    )
    if (!probe.dir) throw new Error('the Windows probe did not report the server folder')
    await run(
      `upload server ${version}`,
      windowsUploadCommand(archive.name, probe.dir, shell),
      { file },
      UPLOAD_TIMEOUT_MS,
    )
    await run(`verify and unpack server ${version}`, ps, stage(null))
  }

  const activate = await exec(
    `back up database and start server ${version}`,
    ps,
    windowsActivateScript({ version, sha256: archive.sha256, port: inputs.remotePort, serverDir: dir }),
  )
  if (activate.code === ROLLED_BACK_EXIT) {
    const cause = rollbackCause(activate.stderr)
    const back = probe.server ? `server ${probe.server}` : 'no server'
    log?.(`provision ${machine.id}: server ${version} failed to start (${cause}); rolled back to ${back}`)
    return {
      action: 'rolled-back',
      reason: `server ${version} failed to start (${cause}). Rolled back to ${back} with its database restored; details in %USERPROFILE%\\.switchboard-server\\update-health.log on the remote`,
      os: 'win32',
      windowsShell: shell,
    }
  }
  if (activate.code === NEWER_INSTALLED_EXIT) {
    return {
      action: 'ready',
      reason: `a newer server was installed meanwhile, not downgrading to ${version}`,
      os: 'win32',
      windowsShell: shell,
    }
  }
  if (activate.code !== 0) {
    throw new Error(
      `starting server ${version} failed (${activate.code}): ${summarizeSshError(activate.stderr) || 'remote command failed'}`,
    )
  }
  log?.(`provision ${machine.id}: server ${version} installed`)
  return { ...plan, os: 'win32', windowsShell: shell }
}
