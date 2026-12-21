import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('../../src/main/logger', () => ({
  createMainLogger: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }),
}))
vi.mock('../../src/main/db/opencode-keys', () => ({ readOpencodeKey: () => undefined }))
vi.mock('../../src/main/shell-env', () => ({ peekShellEnv: () => undefined, _resetShellEnvCacheForTests: () => {} }))
vi.mock('../../src/main/provider/adapters/opencode/version', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  opencodeV2AcpEnabled: () => false,
}))

const { findOpencodePath, _resetOpencodeEnvCachesForTests } =
  await import('../../src/main/provider/adapters/opencode/env')

const root = mkdtempSync(join(tmpdir(), 'sb-opencode-path-'))
const brewDir = join(root, 'brew')
const nvmDir = join(root, 'nvm')

function install(dir: string, version: string): string {
  mkdirSync(dir, { recursive: true })
  const bin = join(dir, 'opencode')
  writeFileSync(bin, `#!/bin/sh\necho ${version}\n`)
  chmodSync(bin, 0o755)
  return bin
}

// A real install in a fixed dir would join the candidates and could win.
const fixedInstall = existsSync('/opt/homebrew/bin/opencode') || existsSync('/usr/local/bin/opencode')

afterAll(() => {
  vi.unstubAllEnvs()
  rmSync(root, { recursive: true, force: true })
})

beforeEach(() => {
  rmSync(brewDir, { recursive: true, force: true })
  rmSync(nvmDir, { recursive: true, force: true })
  vi.stubEnv('HOME', root)
  vi.stubEnv('PATH', `${brewDir}:${nvmDir}:/usr/bin:/bin`)
  _resetOpencodeEnvCachesForTests()
})

describe.skipIf(process.platform === 'win32' || fixedInstall)('findOpencodePath', () => {
  it('looks again once the copy it found is uninstalled, instead of answering the removed path', () => {
    const brew = install(brewDir, '1.18.40')
    const nvm = install(nvmDir, '1.18.33')
    expect(findOpencodePath()).toBe(brew)
    rmSync(brew)
    expect(findOpencodePath()).toBe(nvm)
  })

  it('finds a copy installed after a lookup that found none', () => {
    expect(findOpencodePath()).toBeNull()
    const nvm = install(nvmDir, '1.18.33')
    expect(findOpencodePath()).toBe(nvm)
  })
})
