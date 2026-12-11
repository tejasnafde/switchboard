/**
 * The server archive's remote scripts, run for real in bash against a temp
 * HOME: staging (checksum, unpack, native module smoke), and activation
 * (database snapshot, switch, start check, rollback), including the first
 * update from an npm-installed server.
 *
 * The fake release's `node/bin/node` is a link to this test's Node, and its
 * `index.cjs` is a small WebSocket server that answers `server:version` the
 * way the real one does, so the start check runs unchanged.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { execFileSync, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import {
  NEWER_INSTALLED_EXIT,
  ROLLED_BACK_EXIT,
  serverActivateScript,
  serverStageScript,
  STAGE_CHECKSUM_EXIT,
  STAGE_DOWNLOAD_FAILED_EXIT,
} from '../../src/main/machines/server-install'

const WS_MODULE = resolve('node_modules/ws')

let home: string
let work: string
const D = () => join(home, '.switchboard-server')
const DB = () => join(home, '.switchboard/data/switchboard.db')

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'sb-server-install-home-'))
  work = mkdtempSync(join(tmpdir(), 'sb-server-install-work-'))
})
afterEach(() => {
  // Staged releases are read-only by design.
  spawnSync('chmod', ['-R', 'u+w', home])
  rmSync(home, { recursive: true, force: true })
  rmSync(work, { recursive: true, force: true })
})

function bash(script: string, extraPath?: string): { code: number; stdout: string; stderr: string } {
  const r = spawnSync('bash', ['-c', script], {
    env: { HOME: home, PATH: `${extraPath ? `${extraPath}:` : ''}${process.env.PATH}` },
    encoding: 'utf8',
    timeout: 60_000,
  })
  return { code: r.status ?? 1, stdout: r.stdout, stderr: r.stderr }
}

type ServerMode = 'ok' | 'crash' | 'wrong-version'

/** A release tree like the real archive's, with fake native modules. */
function makeArchive(version: string, opts: { mode?: ServerMode; smokeFails?: boolean } = {}) {
  const mode = opts.mode ?? 'ok'
  const dir = join(work, `src-${version}-${mode}`, `switchboard-server-${version}`)
  mkdirSync(join(dir, 'node/bin'), { recursive: true })
  symlinkSync(process.execPath, join(dir, 'node/bin/node'))
  writeFileSync(join(dir, 'version'), version)
  mkdirSync(join(dir, 'node_modules/better-sqlite3'), { recursive: true })
  writeFileSync(
    join(dir, 'node_modules/better-sqlite3/index.js'),
    'module.exports = () => ({ prepare: () => ({ get: () => 1 }) })\n',
  )
  mkdirSync(join(dir, 'node_modules/node-pty'), { recursive: true })
  writeFileSync(
    join(dir, 'node_modules/node-pty/index.js'),
    opts.smokeFails ? "throw new Error('GLIBC_2.28 not found')\n" : 'module.exports = {}\n',
  )
  const answer = mode === 'wrong-version' ? '0.0.1' : version
  writeFileSync(
    join(dir, 'index.cjs'),
    [
      "const fs = require('fs'); const path = require('path'); const os = require('os')",
      "const db = path.join(os.homedir(), '.switchboard/data/switchboard.db')",
      'fs.mkdirSync(path.dirname(db), { recursive: true })',
      // A migration: the new server changes the database before it fails.
      `fs.appendFileSync(db, ' migrated-by-${version}')`,
      `fs.writeFileSync(db + '-shm', 'shm-${version}')`,
      mode === 'crash' ? 'process.exit(1)' : '',
      `const { WebSocketServer } = require(${JSON.stringify(WS_MODULE)})`,
      "const wss = new WebSocketServer({ host: '127.0.0.1', port: Number(process.env.PORT) })",
      "wss.on('listening', () => fs.writeFileSync(path.join(os.homedir(), '.switchboard-server/server.pid'), String(process.pid)))",
      'wss.on("connection", (ws, req) => {',
      "  if (!req.url.includes('token=' + process.env.SWITCHBOARD_TOKEN)) return ws.close()",
      `  ws.on('message', (d) => { const f = JSON.parse(String(d)); ws.send(JSON.stringify({ k: 'res', id: f.id, ok: true, result: '${answer}' })) })`,
      '})',
    ].join('\n'),
  )
  const name = `switchboard-server-${version}-linux-x64.tar.gz`
  const tarPath = join(work, `${name}-${mode}${opts.smokeFails ? '-smoke' : ''}`)
  execFileSync('tar', ['-czf', tarPath, '-C', join(dir, '..'), `switchboard-server-${version}`])
  const sha = createHash('sha256').update(readFileSync(tarPath)).digest('hex')
  return { name, tarPath, sha }
}

/** Put the archive where the desktop's upload would, then run the stage script. */
function stageUploaded(version: string, a: ReturnType<typeof makeArchive>, sha = a.sha) {
  mkdirSync(join(D(), 'staging'), { recursive: true })
  writeFileSync(join(D(), 'staging', a.name), readFileSync(a.tarPath))
  return bash(serverStageScript({ version, archiveName: a.name, sha256: sha, url: null }))
}

function freePort(): Promise<number> {
  return new Promise((res) => {
    const s = createServer()
    s.listen(0, '127.0.0.1', () => {
      const port = (s.address() as { port: number }).port
      s.close(() => res(port))
    })
  })
}

/** An npm-installed server, as the old provisioner left it. */
function legacyInstall(version: string) {
  mkdirSync(join(D(), 'node_modules/better-sqlite3'), { recursive: true })
  writeFileSync(join(D(), 'index.cjs'), 'legacy server')
  writeFileSync(join(D(), 'package.json'), '{"name":"switchboard-server"}')
  writeFileSync(join(D(), 'version'), version)
  mkdirSync(join(home, '.switchboard/data'), { recursive: true })
  writeFileSync(DB(), 'old-db')
  writeFileSync(`${DB()}-wal`, 'old-wal')
}

// The scripts run only on Linux remotes (the archive is linux-only); macOS's mv refuses to rename the sealed (a-w) release dir.
const describeShell = process.platform === 'linux' ? describe : describe.skip

describeShell('server stage script (real bash)', () => {
  it('checks, unpacks and smoke-loads the release, then removes the staged file', () => {
    const a = makeArchive('1.2.0')
    const r = stageUploaded('1.2.0', a)
    expect(r.stderr).toBe('')
    expect(r.code).toBe(0)
    const rel = join(D(), 'releases/1.2.0')
    expect(readFileSync(join(rel, 'version'), 'utf8')).toBe('1.2.0')
    expect(readFileSync(join(rel, '.sb-verified'), 'utf8')).toBe(a.sha)
    expect(existsSync(join(D(), 'staging', a.name))).toBe(false)
    expect(existsSync(join(D(), 'update.lock'))).toBe(false)
  })

  it('is a no-op the second time', () => {
    const a = makeArchive('1.2.0')
    stageUploaded('1.2.0', a)
    const again = bash(serverStageScript({ version: '1.2.0', archiveName: a.name, sha256: a.sha, url: null }))
    expect(again.code).toBe(0)
    expect(again.stdout).toContain('already staged')
  })

  it('refuses a file that does not match its checksum, and deletes it', () => {
    const a = makeArchive('1.2.0')
    const r = stageUploaded('1.2.0', a, 'b'.repeat(64))
    expect(r.code).toBe(STAGE_CHECKSUM_EXIT)
    expect(r.stderr).toContain('checksum mismatch')
    expect(existsSync(join(D(), 'releases/1.2.0'))).toBe(false)
    expect(existsSync(join(D(), 'staging', a.name))).toBe(false)
  })

  it('reports a missing upload as a download failure', () => {
    const r = bash(serverStageScript({ version: '1.2.0', archiveName: 'x.tar.gz', sha256: 'c'.repeat(64), url: null }))
    expect(r.code).toBe(STAGE_DOWNLOAD_FAILED_EXIT)
  })

  it('downloads with curl when given a url, and reports a failed download with its own code', () => {
    const a = makeArchive('1.2.0')
    const bin = join(work, 'bin')
    mkdirSync(bin)
    // A curl that "downloads" by copying the archive, or fails like an offline VM.
    writeFileSync(
      join(bin, 'curl'),
      `#!/bin/sh\nwhile [ $# -gt 0 ]; do if [ "$1" = -o ]; then out="$2"; fi; shift; done\n` +
        `[ -f "${work}/offline" ] && exit 6\ncp "${a.tarPath}" "$out"\n`,
      { mode: 0o755 },
    )
    const url = `https://example.com/v1.2.0/${a.name}`
    writeFileSync(join(work, 'offline'), '')
    const offline = bash(serverStageScript({ version: '1.2.0', archiveName: a.name, sha256: a.sha, url }), bin)
    expect(offline.code).toBe(STAGE_DOWNLOAD_FAILED_EXIT)
    rmSync(join(work, 'offline'))
    const online = bash(serverStageScript({ version: '1.2.0', archiveName: a.name, sha256: a.sha, url }), bin)
    expect(online.code).toBe(0)
    expect(existsSync(join(D(), 'releases/1.2.0/.sb-verified'))).toBe(true)
  })

  it('stops before anything is switched when the release cannot load its native modules here', () => {
    const a = makeArchive('1.2.0', { smokeFails: true })
    const r = stageUploaded('1.2.0', a)
    expect(r.code).toBe(13)
    expect(r.stderr).toContain('GLIBC_2.28')
    expect(existsSync(join(D(), 'releases/1.2.0'))).toBe(false)
  })

  it('waits for another update holding the lock', () => {
    mkdirSync(join(D(), 'update.lock'), { recursive: true })
    const a = makeArchive('1.2.0')
    const r = stageUploaded('1.2.0', a)
    expect(r.code).toBe(30)
    expect(r.stderr).toContain('another server update is running')
    // The lock belongs to the other update: never removed by the loser.
    expect(existsSync(join(D(), 'update.lock'))).toBe(true)
  })
})

describeShell('server activate script (real bash)', () => {
  it('first update from an npm install: moves it aside, snapshots the db, switches, and starts', async () => {
    legacyInstall('1.1.0')
    stageUploaded('1.2.0', makeArchive('1.2.0'))
    const r = bash(serverActivateScript({ version: '1.2.0', port: await freePort(), healthSeconds: 15 }))
    expect(r.stderr).not.toContain('failed its start check')
    expect(r.code).toBe(0)
    expect(readlinkSync(join(D(), 'current'))).toBe('releases/1.2.0')
    expect(lstatSync(join(D(), 'index.cjs')).isSymbolicLink()).toBe(true)
    expect(realpathSync(join(D(), 'index.cjs'))).toBe(realpathSync(join(D(), 'releases/1.2.0/index.cjs')))
    expect(readFileSync(join(D(), 'version'), 'utf8')).toBe('1.2.0')
    // The legacy install is kept as the rollback target.
    expect(readFileSync(join(D(), 'releases/legacy-1.1.0/index.cjs'), 'utf8')).toBe('legacy server')
    expect(existsSync(join(D(), 'releases/legacy-1.1.0/node_modules'))).toBe(true)
    // The snapshot holds the database as it was before the new server ran.
    const [snap] = readdirSync(join(D(), 'backups'))
    expect(snap).toMatch(/^1\.1\.0-\d{14}$/)
    expect(readFileSync(join(D(), 'backups', snap, 'switchboard.db'), 'utf8')).toBe('old-db')
    expect(readFileSync(join(D(), 'backups', snap, 'switchboard.db-wal'), 'utf8')).toBe('old-wal')
    expect(readFileSync(DB(), 'utf8')).toContain('migrated-by-1.2.0')
    // The start-check server was stopped: the tunnel bootstrap starts the real one.
    expect(existsSync(join(D(), 'update.lock'))).toBe(false)
  }, 30_000)

  it('rolls an npm install back cleanly when the new server crashes: old files, db and version return', async () => {
    legacyInstall('1.1.0')
    stageUploaded('1.2.0', makeArchive('1.2.0', { mode: 'crash' }))
    const r = bash(serverActivateScript({ version: '1.2.0', port: await freePort(), healthSeconds: 15 }))
    expect(r.code).toBe(ROLLED_BACK_EXIT)
    expect(r.stderr).toContain('failed its start check')
    expect(r.stderr).toContain('rolled back to 1.1.0')
    // `node $D/index.cjs` runs the old server again, through the links.
    expect(readFileSync(join(D(), 'index.cjs'), 'utf8')).toBe('legacy server')
    expect(readFileSync(join(D(), 'version'), 'utf8')).toBe('1.1.0')
    expect(readFileSync(DB(), 'utf8')).toBe('old-db')
    expect(readFileSync(`${DB()}-wal`, 'utf8')).toBe('old-wal')
    // A file the failed server created that the snapshot never had is removed.
    expect(existsSync(`${DB()}-shm`)).toBe(false)
  }, 30_000)

  it('rolls back to the previous archive release when the new one answers the wrong version', async () => {
    mkdirSync(join(home, '.switchboard/data'), { recursive: true })
    writeFileSync(DB(), 'db-1.2.0')
    stageUploaded('1.2.0', makeArchive('1.2.0'))
    expect(bash(serverActivateScript({ version: '1.2.0', port: await freePort(), healthSeconds: 15 })).code).toBe(0)
    writeFileSync(DB(), 'db-before-1.3.0')
    stageUploaded('1.3.0', makeArchive('1.3.0', { mode: 'wrong-version' }))
    const r = bash(serverActivateScript({ version: '1.3.0', port: await freePort(), healthSeconds: 3 }))
    expect(r.code).toBe(ROLLED_BACK_EXIT)
    expect(readlinkSync(join(D(), 'current'))).toBe('releases/1.2.0')
    expect(readFileSync(join(D(), 'version'), 'utf8')).toBe('1.2.0')
    expect(readFileSync(DB(), 'utf8')).toBe('db-before-1.3.0')
  }, 40_000)

  it('keeps only the new release and the one before it', async () => {
    for (const v of ['1.2.0', '1.3.0', '1.4.0']) {
      stageUploaded(v, makeArchive(v))
      expect(bash(serverActivateScript({ version: v, port: await freePort(), healthSeconds: 15 })).code).toBe(0)
    }
    expect(readdirSync(join(D(), 'releases')).sort()).toEqual(['1.3.0', '1.4.0'])
  }, 60_000)

  it('a failed first install leaves nothing that probes as installed', async () => {
    stageUploaded('1.2.0', makeArchive('1.2.0', { mode: 'crash' }))
    const r = bash(serverActivateScript({ version: '1.2.0', port: await freePort(), healthSeconds: 15 }))
    expect(r.code).toBe(ROLLED_BACK_EXIT)
    expect(existsSync(join(D(), 'version'))).toBe(false)
    expect(existsSync(join(D(), 'current'))).toBe(false)
    // There was no database before; the one the failed server made is gone.
    expect(existsSync(DB())).toBe(false)
  }, 30_000)

  it('seals a staged release, so an older desktop writing its bundle through index.cjs fails', async () => {
    stageUploaded('1.2.0', makeArchive('1.2.0'))
    expect(bash(serverActivateScript({ version: '1.2.0', port: await freePort(), healthSeconds: 15 })).code).toBe(0)
    // What a desktop from before the archive install runs on a version mismatch.
    const old = bash('cat > "$HOME/.switchboard-server/index.cjs" < /dev/null')
    expect(old.code).not.toBe(0)
    expect(readFileSync(join(D(), 'releases/1.2.0/index.cjs'), 'utf8')).toContain('WebSocketServer')
  }, 30_000)

  it('does nothing when another desktop already activated the same version', async () => {
    stageUploaded('1.2.0', makeArchive('1.2.0'))
    expect(bash(serverActivateScript({ version: '1.2.0', port: await freePort(), healthSeconds: 15 })).code).toBe(0)
    const again = bash(serverActivateScript({ version: '1.2.0', port: await freePort(), healthSeconds: 15 }))
    expect(again.code).toBe(0)
    expect(again.stdout).toContain('already active')
    expect(readdirSync(join(D(), 'releases'))).toEqual(['1.2.0'])
  }, 30_000)

  it('never downgrades a server a newer desktop installed while this one staged', async () => {
    stageUploaded('1.3.0', makeArchive('1.3.0'))
    expect(bash(serverActivateScript({ version: '1.3.0', port: await freePort(), healthSeconds: 15 })).code).toBe(0)
    stageUploaded('1.2.0', makeArchive('1.2.0'))
    const r = bash(serverActivateScript({ version: '1.2.0', port: await freePort(), healthSeconds: 15 }))
    expect(r.code).toBe(NEWER_INSTALLED_EXIT)
    expect(readlinkSync(join(D(), 'current'))).toBe('releases/1.3.0')
    expect(readFileSync(join(D(), 'version'), 'utf8')).toBe('1.3.0')
  }, 30_000)

  it('starts the previous server again after a rollback, for phones and other desktops', async () => {
    stageUploaded('1.2.0', makeArchive('1.2.0'))
    expect(bash(serverActivateScript({ version: '1.2.0', port: await freePort(), healthSeconds: 15 })).code).toBe(0)
    writeFileSync(join(D(), 'token'), 'tok')
    writeFileSync(join(D(), 'server.version'), '1.2.0')
    stageUploaded('1.3.0', makeArchive('1.3.0', { mode: 'crash' }))
    const port = await freePort()
    expect(bash(serverActivateScript({ version: '1.3.0', port, healthSeconds: 15 })).code).toBe(ROLLED_BACK_EXIT)
    // The next bootstrap must replace it with a fully configured server.
    expect(existsSync(join(D(), 'server.version'))).toBe(false)
    let pid = 0
    for (let i = 0; i < 50 && !pid; i++) {
      await new Promise((r) => setTimeout(r, 100))
      if (existsSync(join(D(), 'server.pid'))) pid = Number(readFileSync(join(D(), 'server.pid'), 'utf8'))
    }
    try {
      const answer = await new Promise<string>((res, rej) => {
        const w = new WebSocket(`ws://127.0.0.1:${port}/?token=tok`)
        w.onopen = () => w.send(JSON.stringify({ k: 'req', id: 1, ch: 'server:version', args: [] }))
        w.onmessage = (e) => {
          res(JSON.parse(String(e.data)).result)
          w.close()
        }
        w.onerror = () => rej(new Error('no server'))
      })
      expect(answer).toBe('1.2.0')
    } finally {
      // ponytail: the server may already have exited; ESRCH is fine here.
      if (pid) {
        try {
          process.kill(pid)
        } catch (err) {
          if ((err as NodeJS.ErrnoException).code !== 'ESRCH') throw err
        }
      }
    }
  }, 40_000)

  it('refuses to activate a release that was never staged', () => {
    const r = bash(serverActivateScript({ version: '9.9.9', port: 1234 }))
    expect(r.code).toBe(40)
  })
})
