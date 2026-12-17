/**
 * Server archive rules: names, checksum file, CPU mapping, version order, the
 * provision plan built on them, the shell probe run for real, the desktop's
 * archive source, and the release build script's pins.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
  existsSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  compareServerVersions,
  parseSha256Sums,
  serverArchiveArch,
  serverArchiveName,
  serverArchiveUrl,
  SERVER_ARCHIVE_NODE_VERSION,
} from '@shared/server-archive'
import { planProvision } from '../../src/main/machines/provision-plan'
import { parseProbeOutput, type RemoteProbe } from '../../src/main/machines/remote-probe'
import { buildProbeCommand } from '../../src/main/machines/provision-commands'
import { createServerArchiveSource } from '../../src/main/machines/server-archive-source'
import { isAcceptableServerVersion } from '../../src/main/machines/connect-deps'
import type { Machine } from '@shared/machines'
// @ts-expect-error plain .mjs build script, no types
import * as buildScript from '../../scripts/build-server-archive.mjs'

const probe = (over: Partial<RemoteProbe>): RemoteProbe => ({
  ...parseProbeOutput(''),
  platform: 'linux',
  arch: 'x86_64',
  ...over,
})

describe('server archive rules', () => {
  it('names one archive per version and CPU, under the release tag', () => {
    expect(serverArchiveName('1.2.3', 'arm64')).toBe('switchboard-server-1.2.3-linux-arm64.tar.gz')
    expect(serverArchiveUrl('https://h/releases/download/', '1.2.3', 'SHA256SUMS')).toBe(
      'https://h/releases/download/v1.2.3/SHA256SUMS',
    )
  })

  it('maps uname and Node CPU names, and refuses everything else', () => {
    expect(serverArchiveArch('Linux', 'x86_64')).toBe('x64')
    expect(serverArchiveArch('linux', 'x64')).toBe('x64')
    expect(serverArchiveArch('linux', 'aarch64')).toBe('arm64')
    expect(serverArchiveArch('linux', 'armv7l')).toBeNull()
    expect(serverArchiveArch('darwin', 'arm64')).toBeNull()
    expect(serverArchiveArch(null, 'x86_64')).toBeNull()
  })

  it('parses sha256sum output in text and binary mode, ignoring other lines', () => {
    const a = 'a'.repeat(64)
    const b = 'B'.repeat(64)
    const sums = parseSha256Sums(`${a}  one.tar.gz\n\n# note\n${b} *two.tar.gz\r\nnot a line\n`)
    expect([...sums]).toEqual([
      ['one.tar.gz', a],
      ['two.tar.gz', 'b'.repeat(64)],
    ])
    expect(() => parseSha256Sums(`${a}  x\n${'c'.repeat(64)}  x\n`)).toThrow(/twice/)
  })

  it('orders versions numerically, pre-releases first, and refuses non-versions', () => {
    expect(compareServerVersions('0.9.10', '0.9.9')).toBe(1)
    expect(compareServerVersions('v1.0.0', '1.0.0')).toBe(0)
    expect(compareServerVersions('1.0.0-beta.1', '1.0.0')).toBe(-1)
    expect(compareServerVersions('1.0', '1.0.1')).toBe(-1)
    expect(compareServerVersions('dev', '1.0.0')).toBeNull()
  })

  it('accepts a newer server in the health check, never an older one', () => {
    expect(isAcceptableServerVersion('1.2.0', '1.2.0')).toBe(true)
    expect(isAcceptableServerVersion('1.3.0', '1.2.0')).toBe(true)
    expect(isAcceptableServerVersion('1.1.9', '1.2.0')).toBe(false)
    expect(isAcceptableServerVersion('garbage', '1.2.0')).toBe(false)
  })
})

describe('planProvision', () => {
  it('installs, upgrades or keeps, with the archive CPU', () => {
    expect(planProvision(probe({ server: null }), '1.2.0')).toMatchObject({ action: 'install', arch: 'x64' })
    expect(planProvision(probe({ server: '1.1.0', arch: 'aarch64' }), '1.2.0')).toMatchObject({
      action: 'upgrade',
      arch: 'arm64',
    })
    expect(planProvision(probe({ server: '1.2.0' }), '1.2.0').action).toBe('ready')
  })

  it('never downgrades a newer server', () => {
    const plan = planProvision(probe({ server: '1.3.0' }), '1.2.0')
    expect(plan.action).toBe('ready')
    expect(plan.reason).toContain('not downgrading')
  })

  it('needs no Node on the remote', () => {
    expect(planProvision(probe({ node: null, server: null }), '1.2.0').action).toBe('install')
  })

  it('is unsupported for an OS or CPU with no archive, or an unreadable probe', () => {
    expect(planProvision(probe({ arch: 'armv7l', server: null }), '1.2.0').action).toBe('unsupported')
    expect(planProvision(parseProbeOutput('garbage'), '1.2.0').action).toBe('unsupported')
    // An installed, current server stays usable even if the CPU is odd.
    expect(planProvision(probe({ arch: 'armv7l', server: '1.2.0' }), '1.2.0').action).toBe('ready')
  })
})

const describeShell = process.platform === 'win32' ? describe.skip : describe

describeShell('shell probe (real bash, no node needed)', () => {
  let home: string
  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'sb-probe-home-'))
  })
  afterEach(() => rmSync(home, { recursive: true, force: true }))

  const machine: Machine = {
    id: 'm',
    name: 'm',
    sshAlias: 'a',
    sshHost: 'h',
    sshUser: 'u',
    sshPort: 22,
    remoteUser: null,
    sortOrder: 0,
    createdAt: 0,
    updatedAt: 0,
  }

  /** The decoded script the probe command would run on the remote. */
  function probeScript(): string {
    const { args } = buildProbeCommand(machine)
    const m = args[args.length - 1].match(/printf %s '([A-Za-z0-9+/=]+)'/)
    if (!m) throw new Error('probe is not base64-wrapped')
    return Buffer.from(m[1], 'base64').toString('utf8')
  }

  function runProbe(path = '/usr/bin:/bin'): RemoteProbe {
    const r = spawnSync('bash', ['-c', probeScript()], { env: { HOME: home, PATH: path }, encoding: 'utf8' })
    expect(r.status).toBe(0)
    return parseProbeOutput(r.stdout)
  }

  it('reads OS, CPU and nothing installed on an empty machine with no node on PATH', () => {
    const p = runProbe()
    expect(p.platform).toBe(process.platform === 'darwin' ? 'darwin' : 'linux')
    expect(p.arch).toBeTruthy()
    expect(p.server).toBeNull()
    expect(p.claudeBin).toBeNull()
  })

  it('reads an archive install: version, bundled node and old CLI links', () => {
    const d = join(home, '.switchboard-server')
    const rel = join(d, 'releases/1.2.0')
    mkdirSync(join(rel, 'node/bin'), { recursive: true })
    symlinkSync(process.execPath, join(rel, 'node/bin/node'))
    mkdirSync(join(rel, 'node_modules/.bin'), { recursive: true })
    writeFileSync(join(rel, 'node_modules/.bin/codex'), '')
    symlinkSync('releases/1.2.0', join(d, 'current'))
    writeFileSync(join(d, 'version'), '1.2.0\n')
    mkdirSync(join(home, '.local/bin'), { recursive: true })
    symlinkSync(join(d, 'current/node_modules/.bin/codex'), join(home, '.local/bin/codex'))
    symlinkSync(join(home, 'nowhere'), join(home, '.local/bin/claude'))
    const p = runProbe()
    expect(p.server).toBe('1.2.0')
    expect(p.node).toBe(process.version)
    expect(p.codexBin).toContain('/.switchboard-server/releases/1.2.0/node_modules/.bin/codex')
    // A dangling link reads as absent.
    expect(p.claudeBin).toBeNull()
  })

  it('still reads an npm-installed server', () => {
    const d = join(home, '.switchboard-server')
    mkdirSync(d, { recursive: true })
    writeFileSync(join(d, 'version'), '1.1.0')
    expect(runProbe().server).toBe('1.1.0')
  })

  it('cannot be broken by a hostile marker file', () => {
    const d = join(home, '.switchboard-server')
    mkdirSync(d, { recursive: true })
    writeFileSync(join(d, 'version'), '1.0.0","server":"9.9.9"}\n')
    expect(runProbe().server).toBe('1.0.0server9.9.9')
  })
})

describe('server archive source', () => {
  let dir: string
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'sb-archive-source-'))
  })
  afterEach(() => rmSync(dir, { recursive: true, force: true }))

  const bytes = Buffer.from('fake archive bytes')
  const sha = createHash('sha256').update(bytes).digest('hex')
  const name = serverArchiveName('1.2.0', 'x64')

  const response = (body: string | Buffer, status = 200) =>
    new Response(body, { status, headers: { 'content-length': String(Buffer.byteLength(body)) } })

  it('trusts the packaged SHA256SUMS over the network and gives the remote a release url', async () => {
    const sumsPath = join(dir, 'SHA256SUMS')
    writeFileSync(sumsPath, `${sha}  ${name}\n`)
    const fetchImpl = vi.fn()
    const src = createServerArchiveSource({ packagedSumsPath: sumsPath, cacheDir: join(dir, 'c'), fetchImpl })
    await expect(src.resolve('1.2.0', 'x64')).resolves.toEqual({
      name,
      sha256: sha,
      url: `https://github.com/tejasnafde/switchboard/releases/download/v1.2.0/${name}`,
    })
    expect(fetchImpl).not.toHaveBeenCalled()
  })

  it('fetches the release SHA256SUMS when none is packaged, and says how to fix a missing release', async () => {
    const fetchImpl = vi.fn(async (url: string) =>
      url.endsWith('SHA256SUMS') ? response(`${sha}  ${name}\n`) : response('', 404),
    )
    const src = createServerArchiveSource({
      cacheDir: join(dir, 'c'),
      fetchImpl: fetchImpl as never,
      baseUrl: 'https://m/d',
    })
    expect((await src.resolve('1.2.0', 'x64')).url).toBe(`https://m/d/v1.2.0/${name}`)
    const missing = createServerArchiveSource({
      cacheDir: join(dir, 'c'),
      fetchImpl: (async () => response('', 404)) as never,
    })
    await expect(missing.resolve('1.3.0', 'x64')).rejects.toThrow(/no server build published.*SB_SERVER_ARCHIVE_DIR/)
    await expect(src.resolve('1.2.0', 'arm64')).rejects.toThrow(/does not list/)
  })

  it('downloads into the cache with progress, checks the sum, and reuses a good copy', async () => {
    const sumsPath = join(dir, 'SHA256SUMS')
    writeFileSync(sumsPath, `${sha}  ${name}\n`)
    const fetchImpl = vi.fn(async () => response(bytes))
    const cacheDir = join(dir, 'cache')
    mkdirSync(cacheDir)
    writeFileSync(join(cacheDir, 'switchboard-server-1.1.0-linux-x64.tar.gz'), 'old')
    const src = createServerArchiveSource({ packagedSumsPath: sumsPath, cacheDir, fetchImpl: fetchImpl as never })
    const progress: number[] = []
    const file = await src.localFile('1.2.0', 'x64', (p) => progress.push(p))
    expect(readFileSync(file)).toEqual(bytes)
    expect(progress).toContain(100)
    // Older versions are dropped: an archive is hundreds of MB.
    expect(existsSync(join(cacheDir, 'switchboard-server-1.1.0-linux-x64.tar.gz'))).toBe(false)
    await src.localFile('1.2.0', 'x64')
    expect(fetchImpl).toHaveBeenCalledTimes(1)
  })

  it('refuses and deletes a download that does not match its sum', async () => {
    const sumsPath = join(dir, 'SHA256SUMS')
    writeFileSync(sumsPath, `${sha}  ${name}\n`)
    const cacheDir = join(dir, 'cache')
    const src = createServerArchiveSource({
      packagedSumsPath: sumsPath,
      cacheDir,
      fetchImpl: (async () => response('tampered')) as never,
    })
    await expect(src.localFile('1.2.0', 'x64')).rejects.toThrow(/does not match its checksum/)
    expect(existsSync(join(cacheDir, name))).toBe(false)
    expect(readdirSync(cacheDir).filter((f) => f.endsWith('.part'))).toEqual([])
  })

  it('serves a local build folder with no url, so the desktop uploads it', async () => {
    writeFileSync(join(dir, name), bytes)
    writeFileSync(join(dir, 'SHA256SUMS'), `${sha}  ${name}\n`)
    const src = createServerArchiveSource({ localDir: dir, cacheDir: join(dir, 'c') })
    expect((await src.resolve('1.2.0', 'x64')).url).toBeNull()
    expect(await src.localFile('1.2.0', 'x64')).toBe(join(dir, name))
  })
})

describe('build-server-archive.mjs', () => {
  it('pins the same Node the desktop expects', () => {
    expect(buildScript.NODE_VERSION).toBe(SERVER_ARCHIVE_NODE_VERSION)
    expect(buildScript.archiveName('1.2.3', 'x64')).toBe(serverArchiveName('1.2.3', 'x64'))
  })

  it('installs exact versions and requires the native modules for the CPU', () => {
    const pkg = buildScript.archivePackageJson({ version: '1.2.3', betterSqlite: '13.2.0', claudeSdk: '0.3.300' })
    expect(pkg.dependencies).toMatchObject({
      'better-sqlite3': '13.2.0',
      '@anthropic-ai/claude-agent-sdk': '0.3.300',
    })
    expect(buildScript.requiredArchiveFiles('arm64')).toContain(
      'node_modules/better-sqlite3/prebuilds/linux-arm64.node',
    )
  })

  it('bundles no agent CLI', () => {
    for (const os of ['linux', 'win32']) {
      const pkg = buildScript.archivePackageJson({ version: '1', betterSqlite: '1', claudeSdk: '2', os })
      expect(Object.keys(pkg.dependencies)).not.toContain('@openai/codex')
      for (const arch of buildScript.TARGETS[os]) {
        const files: string[] = buildScript.requiredArchiveFiles(arch, os)
        expect(files.filter((f) => /claude-agent-sdk-|@openai|codex|\/claude(\.exe)?$/.test(f))).toEqual([])
      }
    }
  })

  it('finds the CLI packages prune must remove, a dangling .bin/claude link included', () => {
    const root = mkdtempSync(join(tmpdir(), 'sb-archive-cli-'))
    try {
      mkdirSync(join(root, 'node_modules/@anthropic-ai/claude-agent-sdk'), { recursive: true })
      mkdirSync(join(root, 'node_modules/@anthropic-ai/claude-agent-sdk-linux-x64'), { recursive: true })
      mkdirSync(join(root, 'node_modules/@openai/codex'), { recursive: true })
      mkdirSync(join(root, 'node_modules/.bin'), { recursive: true })
      symlinkSync('../nowhere/claude', join(root, 'node_modules/.bin/claude'))
      expect(buildScript.bundledCliDirs(root).sort()).toEqual([
        'node_modules/.bin/claude',
        'node_modules/@anthropic-ai/claude-agent-sdk-linux-x64',
        'node_modules/@openai',
      ])
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('merges SHA256SUMS lines by name, replacing a rebuilt archive', () => {
    const a = 'a'.repeat(64)
    const b = 'b'.repeat(64)
    let sums = buildScript.mergeSumsLine('', 'x-linux-x64.tar.gz', a)
    sums = buildScript.mergeSumsLine(sums, 'x-linux-arm64.tar.gz', b)
    sums = buildScript.mergeSumsLine(sums, 'x-linux-x64.tar.gz', b)
    expect(sums).toBe(`${b}  x-linux-arm64.tar.gz\n${b}  x-linux-x64.tar.gz\n`)
    expect([...parseSha256Sums(sums).keys()]).toEqual(['x-linux-arm64.tar.gz', 'x-linux-x64.tar.gz'])
  })
})
