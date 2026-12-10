/**
 * Build the self-contained headless server archive for one Linux CPU:
 *
 *   switchboard-server-<version>-linux-<arch>.tar.gz
 *     switchboard-server-<version>/
 *       index.cjs          bundled server (npm run build:server)
 *       version            the version the provisioner and bootstrap compare
 *       MANIFEST.json      versions of everything inside
 *       node/bin/node      Node runtime, checked against nodejs.org SHASUMS256.txt
 *       node_modules/      better-sqlite3, node-pty, Claude Agent SDK, Codex CLI
 *
 * and add its sha256 to SHA256SUMS in the output directory. Every native
 * module ships prebuilt Linux binaries inside its npm package, so this runs on
 * any host (CI uses one Linux runner for both CPUs) and runs no install
 * scripts. The remote needs no Node, npm or compiler.
 *
 * Usage: node scripts/build-server-archive.mjs --arch x64|arm64 [--out release/server]
 */
import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import {
  copyFileSync,
  createReadStream,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

/** Must equal SERVER_ARCHIVE_NODE_VERSION in src/shared/server-archive.ts (tested). */
export const NODE_VERSION = '22.23.4'
/** Must equal REMOTE_CODEX_VERSION in src/main/machines/provision-setup.ts (tested). */
export const CODEX_VERSION = '0.153.2'
/** Fork that ships Linux prebuilds for every Node ABI, which upstream node-pty omits. */
export const NODE_PTY_SPEC = 'npm:@homebridge/node-pty-prebuilt-multiarch@^0.12.0'
export const ARCHES = ['x64', 'arm64']

export function archiveName(version, arch) {
  return `switchboard-server-${version}-linux-${arch}.tar.gz`
}

/** The package.json installed inside the archive. Exact versions only. */
export function archivePackageJson({ version, betterSqlite, claudeSdk }) {
  return {
    name: 'switchboard-server',
    version,
    private: true,
    main: 'index.cjs',
    dependencies: {
      'better-sqlite3': betterSqlite,
      'node-pty': NODE_PTY_SPEC,
      '@anthropic-ai/claude-agent-sdk': claudeSdk,
      '@openai/codex': CODEX_VERSION,
    },
  }
}

/** Files the archive must contain for the server and both CLIs to run on `arch`. */
export function requiredArchiveFiles(arch) {
  return [
    'index.cjs',
    'version',
    'node/bin/node',
    `node_modules/better-sqlite3/prebuilds/linux-${arch}.node`,
    `node_modules/node-pty/prebuilds/linux-${arch}`,
    `node_modules/@anthropic-ai/claude-agent-sdk-linux-${arch}/claude`,
    `node_modules/@openai/codex-linux-${arch}`,
    'node_modules/@openai/codex/package.json',
  ]
}

/** Merge one `<sha>  <name>` line into an existing SHA256SUMS text, sorted by name. */
export function mergeSumsLine(existing, name, sha) {
  const lines = existing.split(/\r?\n/).filter((l) => l.trim() && !l.trim().endsWith(`  ${name}`))
  lines.push(`${sha}  ${name}`)
  lines.sort((a, b) => a.split('  ')[1].localeCompare(b.split('  ')[1]))
  return lines.join('\n') + '\n'
}

function sha256File(path) {
  return new Promise((res, rej) => {
    const h = createHash('sha256')
    createReadStream(path)
      .on('data', (d) => h.update(d))
      .on('error', rej)
      .on('end', () => res(h.digest('hex')))
  })
}

async function download(url, dest) {
  const r = await fetch(url)
  if (!r.ok) throw new Error(`GET ${url} -> ${r.status}`)
  writeFileSync(dest, Buffer.from(await r.arrayBuffer()))
}

function installedVersion(pkg) {
  return JSON.parse(readFileSync(resolve('node_modules', pkg, 'package.json'), 'utf8')).version
}

function run(cmd, args, cwd) {
  execFileSync(cmd, args, { cwd, stdio: ['ignore', 'inherit', 'inherit'] })
}

/** Drop what only another platform or a source build needs. */
function prune(root, arch) {
  const sqlite = join(root, 'node_modules/better-sqlite3')
  for (const f of readdirSync(join(sqlite, 'prebuilds'))) {
    if (f !== `linux-${arch}.node`) rmSync(join(sqlite, 'prebuilds', f))
  }
  rmSync(join(sqlite, 'deps'), { recursive: true, force: true })
  rmSync(join(sqlite, 'src'), { recursive: true, force: true })
  const pty = join(root, 'node_modules/node-pty/prebuilds')
  for (const d of readdirSync(pty)) {
    if (d !== `linux-${arch}`) rmSync(join(pty, d), { recursive: true, force: true })
  }
}

async function main() {
  const argv = process.argv.slice(2)
  const arg = (name, fallback) => {
    const i = argv.indexOf(name)
    return i >= 0 ? argv[i + 1] : fallback
  }
  const arch = arg('--arch')
  if (!ARCHES.includes(arch)) throw new Error(`--arch must be one of ${ARCHES.join(', ')}`)
  const outDir = resolve(arg('--out', 'release/server'))
  const version = JSON.parse(readFileSync('package.json', 'utf8')).version
  const bundle = resolve('out/server/index.cjs')
  if (!existsSync(bundle)) throw new Error('out/server/index.cjs is missing: run `npm run build:server` first')

  const stage = mkdtempSync(join(tmpdir(), 'sb-server-archive-'))
  try {
    const dirName = `switchboard-server-${version}`
    const root = join(stage, dirName)
    mkdirSync(root, { recursive: true })
    const pkg = archivePackageJson({
      version,
      // The versions the bundle was built against, not the ranges in package.json.
      betterSqlite: installedVersion('better-sqlite3'),
      claudeSdk: installedVersion('@anthropic-ai/claude-agent-sdk'),
    })
    writeFileSync(join(root, 'package.json'), JSON.stringify(pkg, null, 2) + '\n')
    run(
      'npm',
      [
        'install',
        '--omit=dev',
        '--no-audit',
        '--no-fund',
        '--ignore-scripts',
        '--package-lock=false',
        '--os=linux',
        `--cpu=${arch}`,
        '--libc=glibc',
      ],
      root,
    )
    prune(root, arch)

    const nodeDir = `node-v${NODE_VERSION}-linux-${arch}`
    const nodeTar = join(stage, `${nodeDir}.tar.gz`)
    const sumsText = await (await fetch(`https://nodejs.org/dist/v${NODE_VERSION}/SHASUMS256.txt`)).text()
    const want = sumsText
      .split('\n')
      .find((l) => l.endsWith(`  ${nodeDir}.tar.gz`))
      ?.split(' ')[0]
    if (!want) throw new Error(`nodejs.org SHASUMS256.txt has no ${nodeDir}.tar.gz`)
    await download(`https://nodejs.org/dist/v${NODE_VERSION}/${nodeDir}.tar.gz`, nodeTar)
    const got = await sha256File(nodeTar)
    if (got !== want) throw new Error(`${nodeDir}.tar.gz checksum ${got} != ${want}`)
    run('tar', ['-xzf', nodeTar, '-C', stage, `${nodeDir}/bin/node`, `${nodeDir}/LICENSE`], stage)
    mkdirSync(join(root, 'node/bin'), { recursive: true })
    copyFileSync(join(stage, nodeDir, 'bin/node'), join(root, 'node/bin/node'))
    copyFileSync(join(stage, nodeDir, 'LICENSE'), join(root, 'node/LICENSE'))
    run('chmod', ['755', join(root, 'node/bin/node')], stage)

    copyFileSync(bundle, join(root, 'index.cjs'))
    writeFileSync(join(root, 'version'), version)
    writeFileSync(
      join(root, 'MANIFEST.json'),
      JSON.stringify(
        {
          version,
          platform: 'linux',
          arch,
          node: NODE_VERSION,
          dependencies: pkg.dependencies,
        },
        null,
        2,
      ) + '\n',
    )

    const missing = requiredArchiveFiles(arch).filter((f) => !existsSync(join(root, f)))
    if (missing.length) throw new Error(`archive for linux-${arch} is missing: ${missing.join(', ')}`)

    mkdirSync(outDir, { recursive: true })
    const name = archiveName(version, arch)
    const out = join(outDir, name)
    run('tar', ['-czf', out, '-C', stage, dirName], stage)
    const sha = await sha256File(out)
    const sumsPath = join(outDir, 'SHA256SUMS')
    writeFileSync(sumsPath, mergeSumsLine(existsSync(sumsPath) ? readFileSync(sumsPath, 'utf8') : '', name, sha))
    process.stdout.write(`${sha}  ${name}\n`)
  } finally {
    rmSync(stage, { recursive: true, force: true })
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((err) => {
    process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`)
    process.exit(1)
  })
}
