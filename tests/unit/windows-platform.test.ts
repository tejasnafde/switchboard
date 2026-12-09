/**
 * Windows behaviour of the PATH, CLI lookup, launch, shell and IDE helpers,
 * with the platform injected so it runs on any OS.
 */
import { describe, it, expect, vi } from 'vitest'

vi.mock('../../src/main/logger', () => ({
  createMainLogger: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }),
}))
vi.mock('../../src/main/runtime', () => ({ userDataDir: () => '/tmp', appRootDir: () => '/tmp' }))

import { managedPath, pathKey, withManagedPath } from '../../src/main/provider/managed-bin'
import { crossLaunch, pickLookupResult } from '../../src/main/provider/platform-exec'
import { ptyExitDrainMs, resolveShell } from '../../src/main/terminal/pty-manager'
import { ensureBinary, IDE_UNAVAILABLE_ON_WINDOWS } from '../../src/main/ide/binary'

describe('managedPath on Windows', () => {
  const env = { Path: 'C:\\Windows;C:\\Users\\u\\AppData\\Roaming\\npm', HOME: '/c/Users/u' }

  it('reads Path, splits and joins on ";" and drops POSIX-only dirs', () => {
    expect(managedPath(env, ['/opt/homebrew/bin', 'D:\\tools'], 'win32')).toBe(
      'D:\\tools;C:\\Windows;C:\\Users\\u\\AppData\\Roaming\\npm',
    )
  })

  it('adds no /usr/bin:/bin fallback', () => {
    expect(managedPath({}, [], 'win32')).toBe('')
  })

  it('writes back to the existing Path key instead of adding PATH', () => {
    const out = withManagedPath({ ...env }, [], 'win32')
    expect(pathKey(out)).toBe('Path')
    expect(Object.keys(out).filter((k) => k.toUpperCase() === 'PATH')).toEqual(['Path'])
  })

  it('keeps the POSIX behaviour elsewhere', () => {
    expect(managedPath({ PATH: '/usr/bin:/bin', HOME: '/home/u' }, ['/opt/x'], 'linux')).toBe(
      '/home/u/.local/bin:/opt/x:/usr/bin:/bin',
    )
  })
})

describe('pickLookupResult', () => {
  const where = 'C:\\npm\\codex\r\nC:\\npm\\codex.cmd\r\n'
  it('prefers a .cmd or .exe over the extensionless sh script on Windows', () => {
    expect(pickLookupResult(where, 'win32')).toBe('C:\\npm\\codex.cmd')
  })
  it('takes the first line elsewhere, and null for no output', () => {
    expect(pickLookupResult('/usr/bin/codex\n/opt/codex\n', 'darwin')).toBe('/usr/bin/codex')
    expect(pickLookupResult('', 'win32')).toBeNull()
  })
})

describe('crossLaunch', () => {
  it('passes the call through unchanged off Windows', () => {
    const opts = { cwd: '/x' }
    expect(crossLaunch('/bin/codex', ['app-server'], opts, 'darwin')).toEqual(['/bin/codex', ['app-server'], opts])
  })
})

describe('resolveShell on Windows', () => {
  const exists = (p: string) => p === 'C:\\msys64\\usr\\bin\\bash.exe'
  const winPs = 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe'
  it('ignores a Git Bash style POSIX SHELL', () => {
    expect(resolveShell(undefined, 'win32', { SHELL: '/usr/bin/bash', COMSPEC: 'C:\\Windows\\cmd.exe' }, exists)).toBe(
      'C:\\Windows\\cmd.exe',
    )
  })
  it('honours a SHELL that is an existing Windows path', () => {
    expect(resolveShell(undefined, 'win32', { SHELL: 'C:\\msys64\\usr\\bin\\bash.exe' }, exists)).toBe(
      'C:\\msys64\\usr\\bin\\bash.exe',
    )
  })
  it('falls back to powershell with no COMSPEC', () => {
    expect(resolveShell(undefined, 'win32', {}, exists)).toBe('powershell.exe')
  })
  it('returns the requested shell first', () => {
    expect(resolveShell('cmd.exe', 'win32', { COMSPEC: 'C:\\Windows\\cmd.exe' }, () => true)).toBe('cmd.exe')
  })
  it('prefers pwsh on PATH over Windows PowerShell and COMSPEC', () => {
    const pwsh = 'D:\\tools\\pwsh\\pwsh.exe'
    const env = { Path: 'C:\\Windows;D:\\tools\\pwsh', COMSPEC: 'C:\\Windows\\cmd.exe', SystemRoot: 'C:\\Windows' }
    expect(resolveShell(undefined, 'win32', env, (p) => p === pwsh || p === winPs)).toBe(pwsh)
  })
  it('finds pwsh in Program Files when PATH does not list it', () => {
    const pwsh = 'C:\\Program Files\\PowerShell\\7\\pwsh.exe'
    const env = { ProgramFiles: 'C:\\Program Files', COMSPEC: 'C:\\Windows\\cmd.exe' }
    expect(resolveShell(undefined, 'win32', env, (p) => p === pwsh)).toBe(pwsh)
  })
  it('uses Windows PowerShell before COMSPEC when pwsh is absent', () => {
    const env = { SystemRoot: 'C:\\Windows', COMSPEC: 'C:\\Windows\\cmd.exe' }
    expect(resolveShell(undefined, 'win32', env, (p) => p === winPs)).toBe(winPs)
  })
})

describe('ptyExitDrainMs', () => {
  it("waits past node-pty's one-second ConPTY flush on Windows", () => {
    expect(ptyExitDrainMs('win32')).toBeGreaterThan(2_000)
    expect(ptyExitDrainMs('darwin')).toBe(1_500)
  })
})

describe('ensureBinary on Windows', () => {
  it('says the IDE is not available instead of downloading', async () => {
    await expect(ensureBinary('/tmp/x', undefined, { platform: 'win32' })).rejects.toThrow(IDE_UNAVAILABLE_ON_WINDOWS)
  })
  it('returns null for a prewarm', async () => {
    await expect(ensureBinary('/tmp/x', undefined, { platform: 'win32', skipDownload: true })).resolves.toBeNull()
  })
})
