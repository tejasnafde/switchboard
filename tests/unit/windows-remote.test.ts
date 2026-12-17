/**
 * Windows remotes: archive target and plan, the PowerShell scripts' guards,
 * the provisioner's Windows path over a faked runner, and the tunnel picking
 * the PowerShell bootstrap. The scripts themselves ran against a real
 * Windows 11 host over OpenSSH (see the feature-parity manifest).
 */
import { describe, expect, it, vi } from 'vitest'
import { serverArchiveName, serverArchiveTarget } from '@shared/server-archive'
import type { Machine } from '@shared/machines'
import { planProvision } from '../../src/main/machines/provision-plan'
import { parseProbeOutput } from '../../src/main/machines/remote-probe'
import { provisionRemote, type ProvisionInputs } from '../../src/main/machines/provisioner'
import { ROLLED_BACK_EXIT, STAGE_DOWNLOAD_FAILED_EXIT } from '../../src/main/machines/server-install'
import { TOKEN_LINE_PREFIX } from '../../src/main/machines/remote-bootstrap'
import { buildTunnelCommand } from '../../src/main/machines/ssh-tunnel'
import { ConnectionManager, type TunnelProcess } from '../../src/main/machines/connection-manager'
import {
  powershellStdinCommand,
  windowsActivateScript,
  windowsBootstrapScript,
  windowsProbeScript,
  windowsStageScript,
  windowsUploadCommand,
} from '../../src/main/machines/windows-remote'
// @ts-expect-error plain .mjs build script, no types
import * as buildScript from '../../scripts/build-server-archive.mjs'

// Each test gets its own id: the provisioner remembers which machines were Windows.
let machineSeq = 0
const machine = (over: Partial<Machine> = {}): Machine => ({
  id: `w${++machineSeq}`,
  name: 'dock',
  sshAlias: 'dock',
  sshHost: 'dock',
  sshUser: null,
  sshPort: 22,
  remoteUser: null,
  transportKind: 'ssh',
  iapInstance: null,
  iapProject: null,
  iapZone: null,
  sortOrder: 0,
  createdAt: 0,
  updatedAt: 0,
  ...over,
})

const SHA = 'b'.repeat(64)
const decodePs = (cmd: string) => Buffer.from(cmd.split('-EncodedCommand ')[1] ?? '', 'base64').toString('utf16le')

describe('Windows archive target', () => {
  it('maps the PowerShell and Node names of Windows x64, and nothing else on Windows', () => {
    expect(serverArchiveTarget('windows', 'AMD64')).toEqual({ os: 'win32', arch: 'x64' })
    expect(serverArchiveTarget('win32', 'x64')).toEqual({ os: 'win32', arch: 'x64' })
    expect(serverArchiveTarget('windows', 'ARM64')).toBeNull()
    expect(serverArchiveTarget('linux', 'aarch64')).toEqual({ os: 'linux', arch: 'arm64' })
    expect(serverArchiveName('1.2.3', 'x64', 'win32')).toBe('switchboard-server-1.2.3-win32-x64.tar.gz')
  })

  it('plans an install for a Windows probe and keeps refusing other systems', () => {
    const probe = { ...parseProbeOutput(''), platform: 'windows', arch: 'AMD64' }
    expect(planProvision(probe, '1.2.0')).toMatchObject({ action: 'install', os: 'win32', arch: 'x64' })
    expect(planProvision({ ...probe, server: '1.1.0' }, '1.2.0')).toMatchObject({ action: 'upgrade', os: 'win32' })
    expect(planProvision({ ...probe, arch: 'ARM64' }, '1.2.0').action).toBe('unsupported')
  })

  it('builds Windows with upstream node-pty and node.exe', () => {
    expect(buildScript.TARGETS.win32).toEqual(['x64'])
    expect(buildScript.archiveName('1.0.0', 'x64', 'win32')).toBe(serverArchiveName('1.0.0', 'x64', 'win32'))
    const files = buildScript.requiredArchiveFiles('x64', 'win32')
    expect(files).toContain('node/node.exe')
    expect(files.some((f: string) => f.includes('claude-agent-sdk-win32'))).toBe(false)
    expect(files).toContain('node_modules/node-pty/prebuilds/win32-x64')
    const pkg = buildScript.archivePackageJson({ version: '1.0.0', betterSqlite: '1', claudeSdk: '2', os: 'win32' })
    expect(pkg.dependencies['node-pty']).toBe(buildScript.NODE_PTY_WIN32_SPEC)
    expect(
      buildScript.archivePackageJson({ version: '1', betterSqlite: '1', claudeSdk: '2' }).dependencies['node-pty'],
    ).toBe(buildScript.NODE_PTY_SPEC)
  })
})

describe('PowerShell scripts', () => {
  it('sends scripts on stdin through a launcher far under the cmd.exe 8191 character limit', () => {
    const cmd = powershellStdinCommand()
    expect(cmd.length).toBeLessThan(400)
    expect(decodePs(cmd)).toContain('[Console]::In.ReadToEnd()')
    // Under a PowerShell ssh shell the exit code survives only through `exit $LASTEXITCODE`.
    expect(powershellStdinCommand('powershell')).toBe(`${cmd}; exit $LASTEXITCODE`)
  })

  it('uploads with System32 curl to a percent-encoded file URL, in the host shell', () => {
    const dir = "C:\\Users\\Zo\u00eb (o'k)\\.switchboard-server"
    const url = 'file:///C:/Users/Zo%C3%AB%20%28o%27k%29/.switchboard-server/staging/a.tar.gz'
    expect(windowsUploadCommand('a.tar.gz', dir)).toBe(
      `mkdir "C:\\Users\\Zo\u00eb (o'k)\\.switchboard-server\\staging" 2>nul & "%SystemRoot%\\System32\\curl.exe" -sS -T - "${url}"`,
    )
    expect(windowsUploadCommand('a.tar.gz', dir, 'powershell')).toBe(
      `New-Item -ItemType Directory -Force 'C:\\Users\\Zo\u00eb (o''k)\\.switchboard-server\\staging' | Out-Null; ` +
        `& "$env:SystemRoot\\System32\\curl.exe" -sS -T - '${url}'; exit $LASTEXITCODE`,
    )
    expect(() => windowsUploadCommand('a.tar.gz', 'relative\\dir')).toThrow(/absolute/)
  })

  it('takes tar and curl from System32, never a GNU tar on PATH', () => {
    const s = windowsStageScript({ version: '1.0.0', archiveName: 'a.tar.gz', sha256: SHA, url: 'https://h/a.tar.gz' })
    expect(s).toContain('& "$env:SystemRoot\\System32\\tar.exe"')
    expect(s).toContain('& "$env:SystemRoot\\System32\\curl.exe"')
    expect(s).not.toMatch(/& (tar|curl)\.exe/)
  })

  it('are plain ASCII, since PowerShell reads stdin in the console code page', () => {
    const scripts = [
      windowsProbeScript(),
      windowsStageScript({ version: '1.0.0', archiveName: 'a.tar.gz', sha256: SHA, url: 'https://h/a.tar.gz' }),
      windowsActivateScript({ version: '1.0.0', sha256: SHA, port: 8765 }),
      windowsBootstrapScript({ port: 8765 }),
    ]
    for (const s of scripts) expect(s).toMatch(/^[\x09\x0a\x20-\x7e]*$/)
  })

  it('starts the server with the session Path first and the bundled Node last, no bundled CLI', () => {
    const s = windowsActivateScript({ version: '1.0.0', sha256: SHA, port: 8765 })
    expect(s).toContain("$vars['Path'] = \"$($env:Path);$(Join-Path $D 'current\\node')\"")
    expect(s).not.toContain('codex')
  })

  it('refuses values that could leave their quotes', () => {
    expect(() => windowsStageScript({ version: "1'; rm", archiveName: 'a', sha256: SHA, url: null })).toThrow(/unsafe/)
    expect(() => windowsStageScript({ version: '1', archiveName: 'a', sha256: 'x', url: null })).toThrow(/sha256/)
    expect(() => windowsStageScript({ version: '1', archiveName: 'a', sha256: SHA, url: "https://h/a'b" })).toThrow(
      /url/,
    )
    expect(() => windowsProbeScript("C:\\x'; calc")).toThrow(/unsafe/)
    expect(() => windowsActivateScript({ version: '1', sha256: SHA, port: 0 })).toThrow(/port/)
    expect(() => windowsActivateScript({ version: '1', sha256: 'x', port: 1 })).toThrow(/sha256/)
    expect(windowsProbeScript('C:\\Users\\a b\\srv')).toContain("$D = 'C:\\Users\\a b\\srv'")
  })

  it('stops the server through its stop file before ending its process tree, matched by full path', () => {
    const s = windowsActivateScript({ version: '1.0.0', sha256: SHA, port: 8765 })
    expect(s).toContain("$STOP = Join-Path $D 'server.stop'")
    expect(s.indexOf('[IO.File]::WriteAllText($STOP')).toBeLessThan(s.indexOf('taskkill.exe /T /F'))
    expect(s).toContain('$_.CommandLine.Contains($IDX)')
    expect(s).toContain(`exit ${ROLLED_BACK_EXIT}`)
    // A junction is removed with rmdir, never Remove-Item -Recurse (which empties its target).
    expect(s).toContain('cmd /d /c rmdir')
  })

  it('activates only the release staged from this checksum', () => {
    const s = windowsActivateScript({ version: '1.0.0', sha256: SHA, port: 8765 })
    expect(s).toContain(`$SUM = '${SHA}'`)
    expect(s).toContain('if ((readv "$R\\.sb-verified") -ne $SUM) { fail 40')
  })

  it('never leaves a health server a bootstrap would reuse, nor a lock a dead session holds', () => {
    const s = windowsActivateScript({ version: '1.0.0', sha256: SHA, port: 8765 })
    expect(s.indexOf("Remove-Item -Force (Join-Path $D 'server.version')")).toBeLessThan(
      s.indexOf('$HP = start_detached $HT $HL'),
    )
    // The lock names its owner; a lock whose owner is gone is free.
    expect(s).toContain('[IO.File]::WriteAllText((Join-Path $L \'owner\'), "$PID")')
    expect(s).toContain('-not (Get-Process -Id $o -ErrorAction SilentlyContinue)) { return $false }')
    expect(windowsBootstrapScript({ port: 8765 })).toContain('while ((lock_busy) -and $w -lt 300)')
  })

  it('starts the server outside the ssh session and prints the token line', () => {
    const s = windowsBootstrapScript({ port: 8765 })
    expect(s).toContain('Invoke-CimMethod -ClassName Win32_Process -MethodName Create')
    expect(s).toContain(`"${TOKEN_LINE_PREFIX}$TOKEN"`)
    expect(s).toContain("$vars['SWITCHBOARD_STOP_FILE'] = $STOP")
  })
})

type Exec = (
  cmd: string,
  args: string[],
  stdin?: string | { file: string },
) => Promise<{ code: number; stdout: string; stderr: string }>

function windowsRunner(
  over: { server?: string; stage?: number[]; activate?: number; shell?: string; notWindows?: boolean } = {},
) {
  const stageCodes = [...(over.stage ?? [])]
  const calls: Array<{ remote: string; stdin?: string | { file: string } }> = []
  const exec = vi.fn<Exec>(async (_c, args, stdin) => {
    const remote = args[args.length - 1]
    calls.push({ remote, stdin })
    // The POSIX probe, as cmd.exe answers it.
    if (remote.includes('base64 -d | bash'))
      return { code: 255, stdout: '', stderr: "'printf' is not recognized as an internal or external command" }
    if (typeof stdin === 'string' && stdin.includes("platform = 'windows'") && over.notWindows)
      return { code: 1, stdout: '', stderr: '' }
    if (typeof stdin === 'string' && stdin.includes("platform = 'windows'"))
      return {
        code: 0,
        stdout: JSON.stringify({
          node: null,
          platform: 'windows',
          arch: 'AMD64',
          server: over.server ?? null,
          dir: 'C:\\Users\\t\\.switchboard-server',
          shell: over.shell ?? 'cmd',
        }),
        stderr: '',
      }
    if (typeof stdin === 'string' && stdin.includes('health-check.cjs'))
      return {
        code: over.activate ?? 0,
        stdout: '',
        stderr: 'server 1.2.0 failed its start check: no answer within 30s',
      }
    if (typeof stdin === 'string' && stdin.includes('$SUM ='))
      return { code: stageCodes.shift() ?? 0, stdout: '', stderr: '' }
    return { code: 0, stdout: '', stderr: '' }
  })
  return { exec, calls }
}

const inputs = (): ProvisionInputs => ({
  appVersion: '1.2.0',
  remotePort: 8765,
  bridgeFiles: [],
  archive: {
    resolve: vi.fn(async (v: string, a: string, os?: string) => ({
      name: `switchboard-server-${v}-${os}-${a}.tar.gz`,
      sha256: SHA,
      url: `https://example.com/switchboard-server-${v}-${os}-${a}.tar.gz`,
    })),
    localFile: vi.fn(async () => '/cache/w.tar.gz'),
  },
})

describe('provisionRemote on Windows', () => {
  it('falls back to the PowerShell probe, stages the win32 archive and activates it', async () => {
    const r = windowsRunner()
    const i = inputs()
    const res = await provisionRemote(machine(), i, r)
    expect(res).toMatchObject({ action: 'install', os: 'win32' })
    expect(i.archive.resolve).toHaveBeenCalledWith('1.2.0', 'x64', 'win32')
    const scripts = r.calls.map((c) => (typeof c.stdin === 'string' ? c.stdin : ''))
    expect(scripts.some((s) => s.includes('switchboard-server-1.2.0-win32-x64.tar.gz'))).toBe(true)
    expect(scripts.some((s) => s.includes('health-check.cjs'))).toBe(true)
    // No code-server, bridge or CLI link step on Windows.
    expect(r.calls.some((c) => c.remote.includes('base64 -d | bash') && !c.remote.includes('printf %s'))).toBe(false)
    expect(r.calls).toHaveLength(4)
  })

  it('uploads from this machine when the remote cannot download', async () => {
    const r = windowsRunner({ stage: [STAGE_DOWNLOAD_FAILED_EXIT, 0] })
    await provisionRemote(machine(), inputs(), r)
    expect(r.calls.some((c) => typeof c.stdin === 'object' && c.stdin.file === '/cache/w.tar.gz')).toBe(true)
  })

  it('reports a rolled-back update as terminal', async () => {
    const res = await provisionRemote(
      machine(),
      inputs(),
      windowsRunner({ server: '1.1.0', activate: ROLLED_BACK_EXIT }),
    )
    expect(res).toMatchObject({ action: 'rolled-back', os: 'win32' })
    expect(res.reason).toContain('no answer within 30s')
  })

  it('is ready with nothing to run when the server is current', async () => {
    const r = windowsRunner({ server: '1.2.0' })
    expect(await provisionRemote(machine(), inputs(), r)).toMatchObject({ action: 'ready', os: 'win32' })
    expect(r.calls).toHaveLength(2)
  })

  it('refuses a run-as user, which has no sudo on Windows', async () => {
    const res = await provisionRemote(machine({ remoteUser: 'bob' }), inputs(), windowsRunner())
    expect(res.action).toBe('unsupported')
  })

  it('runs every later command for a PowerShell ssh shell when the host has one', async () => {
    const r = windowsRunner({ stage: [STAGE_DOWNLOAD_FAILED_EXIT, 0], shell: 'powershell' })
    const res = await provisionRemote(machine(), inputs(), r)
    expect(res).toMatchObject({ os: 'win32', windowsShell: 'powershell' })
    const later = r.calls.slice(2).map((c) => c.remote)
    expect(later.every((c) => c.endsWith('exit $LASTEXITCODE'))).toBe(true)
  })

  it('probes PowerShell first for a machine it saw as Windows, and only once', async () => {
    const m = machine()
    await provisionRemote(m, inputs(), windowsRunner({ server: '1.2.0' }))
    const r = windowsRunner({ server: '1.2.0' })
    await provisionRemote(m, inputs(), r)
    expect(r.calls).toHaveLength(1)
    expect(r.calls[0].remote).toBe(powershellStdinCommand())
  })

  it('goes back to the POSIX probe when a remembered Windows machine stops answering PowerShell', async () => {
    const m = machine()
    await provisionRemote(m, inputs(), windowsRunner({ server: '1.2.0' }))
    const r = windowsRunner({ server: '1.2.0', notWindows: true })
    await expect(provisionRemote(m, inputs(), r)).rejects.toThrow(/ssh probe failed/)
    expect(r.calls.map((c) => c.remote.includes('base64 -d | bash'))).toEqual([false, true, false])
  })

  it('tries PowerShell only when the shell refused printf', async () => {
    const exec = vi.fn<Exec>(async () => ({ code: 1, stdout: '', stderr: 'sudo: a password is required' }))
    await expect(provisionRemote(machine(), inputs(), { exec })).rejects.toThrow(/ssh probe failed/)
    expect(exec).toHaveBeenCalledTimes(1)
  })

  it('does not try PowerShell when ssh itself failed', async () => {
    const exec = vi.fn<Exec>(async () => ({
      code: 255,
      stdout: '',
      stderr: 'ssh: connect to host dock port 22: Connection refused',
    }))
    await expect(provisionRemote(machine(), inputs(), { exec })).rejects.toThrow(/ssh probe failed/)
    expect(exec).toHaveBeenCalledTimes(1)
  })
})

describe('Windows tunnel', () => {
  it('sends the bootstrap on stdin to the launcher', () => {
    const t = buildTunnelCommand(machine(), { localPort: 1, remotePort: 2, remoteCommand: 'SCRIPT', windows: 'cmd' })
    expect(t.stdin).toBe('SCRIPT')
    expect(t.args[t.args.length - 1]).toBe(powershellStdinCommand())
    const p = buildTunnelCommand(machine(), { localPort: 1, remotePort: 2, remoteCommand: 'S', windows: 'powershell' })
    expect(p.args[p.args.length - 1]).toBe(powershellStdinCommand('powershell'))
    expect(buildTunnelCommand(machine(), { localPort: 1, remotePort: 2, remoteCommand: 'x' }).stdin).toBeUndefined()
  })

  it('uses the Windows bootstrap when provisioning reports a Windows remote', async () => {
    const proc: TunnelProcess = { kill: vi.fn(), onExit: () => {} }
    const spawnTunnel = vi.fn((_c: string, _a: string[], _s?: string) => proc)
    const mgr = new ConnectionManager({
      allocatePort: async () => 7000,
      spawnTunnel,
      waitForHealth: async () => ({ ok: true }),
      remotePort: 8765,
      remoteCommand: 'LINUX',
      windowsRemoteCommand: 'WINDOWS',
      provision: async () => ({ action: 'ready', os: 'win32', windowsShell: 'powershell' as const }),
      onStatus: () => {},
    })
    await mgr.connect(machine())
    expect(spawnTunnel.mock.calls[0][2]).toBe('WINDOWS')
    expect(spawnTunnel.mock.calls[0][1].at(-1)).toBe(powershellStdinCommand('powershell'))
  })
})
