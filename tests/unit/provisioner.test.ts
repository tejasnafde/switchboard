/** provisionRemote: probe -> plan -> (stage + activate the server archive) over a faked runner. */
import { afterEach, describe, it, expect, vi } from 'vitest'
import { spawnSync } from 'node:child_process'
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { provisionRemote, type ProvisionInputs } from '../../src/main/machines/provisioner'
import { bridgeMarker, oldToolLinksCleanupScript } from '../../src/main/machines/provision-setup'
import { PROBE_MARKER } from '../../src/main/machines/provision-commands'
import { execProc } from '../../src/main/machines/provision-deps'
import type { ServerArchiveSource } from '../../src/main/machines/server-archive-source'
import { _resetShellEnvCacheForTests } from '../../src/main/shell-env'
import type { Machine } from '@shared/machines'

const machine: Machine = {
  id: 'm1',
  name: 'prod',
  sshAlias: 'prod-vm',
  sshHost: 'h',
  sshUser: 'u',
  sshPort: 22,
  remoteUser: null,
  sortOrder: 0,
  createdAt: 0,
  updatedAt: 0,
}

const SHA = 'a'.repeat(64)
function fakeArchive(over: Partial<ServerArchiveSource> = {}): ServerArchiveSource & {
  resolve: ReturnType<typeof vi.fn>
  localFile: ReturnType<typeof vi.fn>
} {
  return {
    resolve: vi.fn(async (version: string, arch: string) => ({
      name: `switchboard-server-${version}-linux-${arch}.tar.gz`,
      sha256: SHA,
      url: `https://example.com/v${version}/switchboard-server-${version}-linux-${arch}.tar.gz`,
    })),
    localFile: vi.fn(async (_v: string, _a: string, onProgress?: (p: number) => void) => {
      onProgress?.(50)
      onProgress?.(100)
      return '/cache/server.tar.gz'
    }),
    ...over,
  } as never
}

const inputs: ProvisionInputs = {
  appVersion: '0.4.16',
  remotePort: 3717,
  archive: fakeArchive(),
  bridgeFiles: [],
}

// Every remote command (probe or step) is wrapped through
// `printf %s '<b64>' | base64 -d | bash`; decode it to inspect the script.
const decode = (remote: string): string => {
  const m = remote.match(/printf %s '([A-Za-z0-9+/=]+)'/)
  return m ? Buffer.from(m[1], 'base64').toString('utf8') : remote
}

type Exec = (
  cmd: string,
  args: string[],
  stdin?: string | { file: string },
  timeoutMs?: number,
) => Promise<{ code: number; stdout: string; stderr: string }>

function runner(
  probe: Record<string, unknown>,
  override?: (remote: string) => { code: number; stderr?: string } | null,
) {
  const calls: Array<{ args: string[]; stdin?: string | { file: string }; timeoutMs?: number }> = []
  const exec = vi.fn<Exec>(async (_cmd, args, stdin, timeoutMs) => {
    calls.push({ args, stdin, timeoutMs })
    const remote = decode(args[args.length - 1])
    if (remote.includes(PROBE_MARKER)) return { code: 0, stdout: JSON.stringify(probe), stderr: '' }
    const o = override?.(remote)
    if (o) return { code: o.code, stdout: '', stderr: o.stderr ?? '' }
    return { code: 0, stdout: '', stderr: '' }
  })
  return { calls, exec, remotes: () => calls.map((c) => decode(c.args[c.args.length - 1])) }
}

const isStage = (s: string) => s.includes('SUM=') && s.includes('.sb-verified')
const isActivate = (s: string) => s.includes('failed its start check')
const isCleanup = (s: string) => s.includes('*/.switchboard-server/*) rm -f') && !isActivate(s)

const full = { node: null, platform: 'linux', arch: 'x86_64', server: '0.4.16' }

describe('provisionRemote', () => {
  it('ready: probes and runs the idempotent IDE ensure, with no server install', async () => {
    const r = runner(full)
    const res = await provisionRemote(machine, inputs, r)
    expect(res.action).toBe('ready')
    expect(r.exec).toHaveBeenCalledTimes(2)
    expect(r.remotes()[1]).toContain('code-server')
    expect(r.remotes().some(isStage)).toBe(false)
    expect(r.remotes().some(isCleanup)).toBe(false)
  })

  it('needs no Node on the remote: the probe is shell and a node-less machine installs', async () => {
    const r = runner({ ...full, server: null, node: null })
    const res = await provisionRemote(machine, inputs, r)
    expect(res.action).toBe('install')
    expect(r.remotes()[0]).not.toContain('node -e')
    expect(r.remotes().some(isActivate)).toBe(true)
  })

  it('removes old Switchboard CLI links on a ready server when one points into the server dir', async () => {
    const r = runner({ ...full, codexBin: '/home/u/.switchboard-server/releases/0.4.10/node_modules/.bin/codex' })
    await provisionRemote(machine, inputs, r)
    expect(r.remotes().filter(isCleanup)).toHaveLength(1)
  })

  it("leaves the user's own CLIs alone on a ready server", async () => {
    const r = runner({ ...full, claudeBin: '/home/u/.local/share/claude/versions/2.1.0', codexBin: '/usr/bin/codex' })
    await provisionRemote(machine, inputs, r)
    expect(r.remotes().some(isCleanup)).toBe(false)
  })

  it('a failed cleanup is non-fatal', async () => {
    const r = runner({ ...full, claudeBin: '/home/u/.switchboard-server/current/claude' }, (s) =>
      isCleanup(s) ? { code: 1, stderr: 'read-only file system' } : null,
    )
    const logs: string[] = []
    const res = await provisionRemote(machine, inputs, r, (m) => logs.push(m))
    expect(res.action).toBe('ready')
    expect(logs.some((l) => l.includes('old CLI link cleanup failed (non-fatal)'))).toBe(true)
  })

  it('install: resolve, stage on the remote, activate, then remove old CLI links', async () => {
    const archive = fakeArchive()
    const r = runner({ ...full, server: null })
    const res = await provisionRemote(machine, { ...inputs, archive }, r)
    expect(res.action).toBe('install')
    expect(archive.resolve).toHaveBeenCalledWith('0.4.16', 'x64')
    const remotes = r.remotes()
    const stage = remotes.findIndex(isStage)
    const activate = remotes.findIndex(isActivate)
    expect(stage).toBeGreaterThan(0)
    expect(activate).toBeGreaterThan(stage)
    expect(remotes[stage]).toContain(`SUM='${SHA}'`)
    expect(remotes[stage]).toContain("URL='https://example.com/v0.4.16/switchboard-server-0.4.16-linux-x64.tar.gz'")
    expect(remotes[activate]).toContain('PORT=3717')
    const after = remotes.slice(activate + 1)
    expect(after).toHaveLength(1)
    expect(isCleanup(after[0])).toBe(true)
    expect(remotes.some((s) => s.includes('ln -sfn "$BIN"'))).toBe(false)
    // The remote downloaded it itself: nothing was uploaded.
    expect(archive.localFile).not.toHaveBeenCalled()
    expect(r.calls.some((c) => c.stdin !== undefined)).toBe(false)
    expect(remotes.some((s) => s.includes('npm install'))).toBe(false)
  })

  it('picks the arm64 archive for an aarch64 machine', async () => {
    const archive = fakeArchive()
    await provisionRemote(machine, { ...inputs, archive }, runner({ ...full, server: null, arch: 'aarch64' }))
    expect(archive.resolve).toHaveBeenCalledWith('0.4.16', 'arm64')
  })

  it('falls back to downloading on the desktop and uploading when the remote cannot download', async () => {
    const archive = fakeArchive()
    const steps: string[] = []
    const r = runner({ ...full, server: null }, (s) =>
      isStage(s) && s.includes("URL='https") ? { code: 10, stderr: 'could not resolve host' } : null,
    )
    const res = await provisionRemote(machine, { ...inputs, archive }, r, undefined, (l) => steps.push(l))
    expect(res.action).toBe('install')
    expect(archive.localFile).toHaveBeenCalled()
    const upload = r.calls.find((c) => c.stdin !== undefined)
    expect(upload?.stdin).toEqual({ file: '/cache/server.tar.gz' })
    expect(upload?.args[upload.args.length - 1]).toContain('staging/switchboard-server-0.4.16-linux-x64.tar.gz')
    // Uploads through an IAP tunnel are slow: far past the runner default.
    expect(upload?.timeoutMs).toBeGreaterThanOrEqual(30 * 60 * 1000)
    expect(r.remotes().some((s) => isStage(s) && s.includes("URL=''"))).toBe(true)
    expect(steps).toContain('downloading server 0.4.16 (50%)')
  })

  it('falls back to the upload on a checksum mismatch too (a proxy rewrote the download)', async () => {
    const archive = fakeArchive()
    const r = runner({ ...full, server: null }, (s) =>
      isStage(s) && s.includes("URL='https") ? { code: 11, stderr: 'checksum mismatch' } : null,
    )
    await provisionRemote(machine, { ...inputs, archive }, r)
    expect(archive.localFile).toHaveBeenCalled()
  })

  it('uploads directly when the archive comes from a local folder (no url)', async () => {
    const archive = fakeArchive({
      resolve: vi.fn(async () => ({ name: 'switchboard-server-0.4.16-linux-x64.tar.gz', sha256: SHA, url: null })),
    })
    const r = runner({ ...full, server: null })
    await provisionRemote(machine, { ...inputs, archive }, r)
    expect(r.remotes().filter(isStage)).toHaveLength(1)
    expect(r.calls.some((c) => c.stdin !== undefined)).toBe(true)
  })

  it('throws, without activating, when staging fails for another reason (old server untouched)', async () => {
    const r = runner({ ...full, server: '0.4.10' }, (s) =>
      isStage(s) ? { code: 13, stderr: 'server 0.4.16 does not run on this machine' } : null,
    )
    await expect(provisionRemote(machine, inputs, r)).rejects.toThrow(/does not run on this machine/)
    expect(r.remotes().some(isActivate)).toBe(false)
  })

  it('returns rolled-back with the cause when the new server fails its start check', async () => {
    const r = runner({ ...full, server: '0.4.10' }, (s) =>
      isActivate(s)
        ? { code: 3, stderr: 'server 0.4.16 failed its start check: no answer within 30s\nrolled back to 0.4.10' }
        : null,
    )
    const res = await provisionRemote(machine, inputs, r)
    expect(res.action).toBe('rolled-back')
    expect(res.reason).toContain('no answer within 30s')
    expect(res.reason).toContain('Rolled back to server 0.4.10')
    // Nothing is linked against a release that is no longer current.
    const after = r.remotes().slice(r.remotes().findIndex(isActivate) + 1)
    expect(after).toHaveLength(0)
  })

  it('keeps a newer server another desktop installed while this one staged', async () => {
    const r = runner({ ...full, server: '0.4.10' }, (s) =>
      isActivate(s) ? { code: 4, stderr: 'server 0.5.0 is newer than 0.4.16, not downgrading' } : null,
    )
    const res = await provisionRemote(machine, inputs, r)
    expect(res.action).toBe('ready')
    expect(res.reason).toContain('not downgrading')
  })

  it('throws on any other activate failure', async () => {
    const r = runner({ ...full, server: '0.4.10' }, (s) =>
      isActivate(s) ? { code: 30, stderr: 'another server update is running on this machine' } : null,
    )
    await expect(provisionRemote(machine, inputs, r)).rejects.toThrow(/another server update is running/)
  })

  it('upgrade when the installed version is older', async () => {
    const res = await provisionRemote(machine, inputs, runner({ ...full, server: '0.4.10' }))
    expect(res.action).toBe('upgrade')
  })

  it('never downgrades a newer server', async () => {
    const r = runner({ ...full, server: '0.5.0' })
    const res = await provisionRemote(machine, inputs, r)
    expect(res.action).toBe('ready')
    expect(res.reason).toMatch(/newer.*not downgrading/)
    expect(r.remotes().some(isStage)).toBe(false)
  })

  it('stops with unsupported for a machine no archive exists for', async () => {
    const r = runner({ ...full, server: null, platform: 'darwin', arch: 'arm64' })
    const res = await provisionRemote(machine, inputs, r)
    expect(res.action).toBe('unsupported')
    expect(res.reason).toContain('darwin-arm64')
    expect(r.exec).toHaveBeenCalledTimes(1)
  })

  it('throws a clear error when the ssh probe itself fails (auth, unreachable, sudo needs password)', async () => {
    const exec = vi.fn(async () => ({ code: 255, stdout: '', stderr: 'Permission denied (publickey).' }))
    await expect(provisionRemote(machine, inputs, { exec })).rejects.toThrow(
      /ssh probe failed \(255\): Permission denied \(publickey\)\./,
    )
    expect(exec).toHaveBeenCalledTimes(1)
  })

  it('bounds the probe with a short timeout', async () => {
    const r = runner({ ...full, server: null })
    await provisionRemote(machine, inputs, r)
    expect(r.calls[0].timeoutMs).toBe(30_000)
  })

  it('reports every install step through onStep, in order', async () => {
    const steps: string[] = []
    await provisionRemote(machine, inputs, runner({ ...full, server: null }), undefined, (l) => steps.push(l))
    expect(steps).toEqual([
      'checking remote',
      'ensure remote IDE (one-time download)',
      'preparing server 0.4.16 for linux-x64',
      'download server 0.4.16 on the remote',
      'back up database and start server 0.4.16',
      'remove old Switchboard CLI links',
    ])
  })
})

describe.skipIf(process.platform === 'win32')('oldToolLinksCleanupScript (run with sh)', () => {
  let home: string
  afterEach(() => rmSync(home, { recursive: true, force: true }))

  it('removes only links into .switchboard-server, dangling ones too, and keeps user installs', () => {
    home = mkdtempSync(join(tmpdir(), 'sb-cli-cleanup-'))
    const bin = join(home, '.local/bin')
    const sbDir = join(home, '.switchboard-server')
    const target = join(sbDir, 'releases/1/node_modules/@anthropic-ai/claude-agent-sdk-linux-x64/claude')
    mkdirSync(join(target, '..'), { recursive: true })
    writeFileSync(target, '')
    writeFileSync(join(sbDir, 'tools-version'), 'claude-1_codex-2')
    mkdirSync(bin, { recursive: true })

    symlinkSync(target, join(bin, 'claude'))
    writeFileSync(join(bin, 'codex'), '#!/bin/sh\n')
    let res = spawnSync('sh', ['-c', oldToolLinksCleanupScript()], { env: { HOME: home, PATH: '/usr/bin:/bin' } })
    expect(res.status).toBe(0)
    expect(existsSync(join(bin, 'claude'))).toBe(false)
    expect(lstatSync(join(bin, 'codex')).isFile()).toBe(true)
    expect(existsSync(join(sbDir, 'tools-version'))).toBe(false)

    rmSync(join(bin, 'codex'))
    symlinkSync(join(sbDir, 'releases/0/node_modules/.bin/codex'), join(bin, 'codex'))
    symlinkSync('/usr/bin/true', join(bin, 'claude'))
    res = spawnSync('sh', ['-c', oldToolLinksCleanupScript()], { env: { HOME: home, PATH: '/usr/bin:/bin' } })
    expect(res.status).toBe(0)
    expect(() => lstatSync(join(bin, 'codex'))).toThrow()
    expect(lstatSync(join(bin, 'claude')).isSymbolicLink()).toBe(true)
  })
})

describe('execProc (real child processes)', () => {
  it.skipIf(process.platform === 'win32')(
    'finds gcloud on the login-shell path when Finder supplied a minimal PATH',
    async () => {
      const root = mkdtempSync(join(tmpdir(), 'sb-gcloud-path-'))
      const bin = join(root, 'bin')
      const shell = join(root, 'login-shell')
      const gcloud = join(bin, 'gcloud')
      const previousPath = process.env.PATH
      const previousShell = process.env.SHELL
      try {
        mkdirSync(bin)
        writeFileSync(shell, `#!/bin/sh\nprintf 'PATH=${bin}:/usr/bin:/bin\\0'\n`)
        writeFileSync(gcloud, '#!/bin/sh\nprintf fake-gcloud\n')
        chmodSync(shell, 0o755)
        chmodSync(gcloud, 0o755)
        process.env.PATH = '/usr/bin:/bin'
        process.env.SHELL = shell
        _resetShellEnvCacheForTests()

        const res = await execProc('gcloud', ['--version'])

        expect(res).toEqual({ code: 0, stdout: 'fake-gcloud', stderr: '' })
      } finally {
        if (previousPath === undefined) delete process.env.PATH
        else process.env.PATH = previousPath
        if (previousShell === undefined) delete process.env.SHELL
        else process.env.SHELL = previousShell
        _resetShellEnvCacheForTests()
        rmSync(root, { recursive: true, force: true })
      }
    },
  )

  it('resolves with code + captured output on normal completion', async () => {
    const res = await execProc(process.execPath, [
      '-e',
      "process.stdout.write('hi'); process.stderr.write('oops'); process.exitCode = 3",
    ])
    expect(res).toEqual({ code: 3, stdout: 'hi', stderr: 'oops' })
  })

  it('kills a hung command and resolves code 1 with a timeout message once the limit elapses', async () => {
    const res = await execProc(process.execPath, ['-e', 'setTimeout(() => {}, 30_000)'], undefined, 100)
    expect(res.code).toBe(1)
    expect(res.stderr).toMatch(/command timed out after \d+s/)
  })

  it('does not time out a command that finishes within the limit', async () => {
    const res = await execProc(process.execPath, ['-e', "process.stdout.write('ok')"], undefined, 5000)
    expect(res.code).toBe(0)
    expect(res.stdout).toBe('ok')
  })
})

/**
 * Seeding sb-bridge onto the remote is what makes the VM's workbench able to
 * talk back to Switchboard at all. It rides every connect (like the code-server
 * install) because a version bump must reach an already-provisioned machine.
 */
describe('provisionRemote bridge extension seeding', () => {
  const withBridge = {
    ...inputs,
    bridgeFiles: [{ relPath: 'package.json', base64: 'cGtn' }],
  }

  it('seeds the bridge on an already-ready remote, right after the code-server ensure', async () => {
    const r = runner(full)
    const res = await provisionRemote(machine, withBridge, r)
    expect(res.action).toBe('ready')
    const remotes = r.calls.map((c) => decode(c.args[c.args.length - 1]))
    expect(remotes[1]).toContain('code-server')
    // `base64 -d >` is unique to the seed: the probe also reads .sb-marker and
    // the ensure script also mentions ide-extensions.
    expect(remotes[2]).toContain('base64 -d >')
    expect(remotes[2]).toContain('base64 -d')
  })

  it('marks the seed with a payload hash so an edited extension re-seeds', async () => {
    const r = runner(full)
    await provisionRemote(machine, withBridge, r)
    expect(decode(r.calls[2].args[r.calls[2].args.length - 1])).toMatch(
      /\.sb-marker" 2>\/dev\/null\)" = "[a-f0-9]{16}"/,
    )
  })

  it('skips the step entirely when the build has no bundled extension', async () => {
    const r = runner(full)
    const logs: string[] = []
    await provisionRemote(machine, { ...inputs, bridgeFiles: [] }, r, (m) => logs.push(m))
    const remotes = r.calls.map((c) => decode(c.args[c.args.length - 1]))
    expect(remotes.some((s) => s.includes('base64 -d >'))).toBe(false)
    expect(logs.some((l) => l.includes('no bundled bridge extension'))).toBe(true)
  })

  it('does NOT ship the payload when the probe says the remote marker already matches', async () => {
    // The gate that matters for connect time: an upload to an IAP-tunneled host
    // costs ~2 minutes regardless of size, so a steady-state connect must send
    // nothing. Measured on a real VM before this gate existed.
    const marker = bridgeMarker(withBridge.bridgeFiles)
    const logs = []
    const r = runner({ ...full, bridge: marker })
    await provisionRemote(machine, withBridge, r, (m) => logs.push(m))
    const remotes = r.calls.map((c) => decode(c.args[c.args.length - 1]))
    expect(remotes.some((s) => s.includes('base64 -d >'))).toBe(false)
    expect(logs.some((l) => l.includes('bridge extension already current'))).toBe(true)
  })

  it('ships the payload when the remote marker is stale (edited extension)', async () => {
    const r = runner({ ...full, bridge: 'deadbeefdeadbeef' })
    await provisionRemote(machine, withBridge, r)
    const remotes = r.calls.map((c) => decode(c.args[c.args.length - 1]))
    expect(remotes.some((s) => s.includes('base64 -d >'))).toBe(true)
  })

  it('is non-fatal: a failed seed still leaves a connectable backend', async () => {
    const logs: string[] = []
    const r = runner({ ...full, server: null })
    r.exec.mockImplementation(async (_cmd: string, args: string[]) => {
      const remote = decode(args[args.length - 1])
      if (remote.includes(PROBE_MARKER))
        return { code: 0, stdout: JSON.stringify({ ...full, server: null }), stderr: '' }
      if (remote.includes('base64 -d >')) return { code: 1, stdout: '', stderr: 'disk full' }
      return { code: 0, stdout: '', stderr: '' }
    })
    const res = await provisionRemote(machine, { ...withBridge, appVersion: '0.4.16' }, r, (m) => logs.push(m))
    expect(res.action).toBe('install')
    expect(logs.some((l) => l.includes('bridge extension seed failed (non-fatal)'))).toBe(true)
    // The server is still installed: the activate step ran.
    const remotes = r.exec.mock.calls.map(([, args]) => decode(args[args.length - 1]))
    expect(remotes.some((s) => s.includes('.sb-verified" ] || { echo "server $V is not staged'))).toBe(true)
  })
})
