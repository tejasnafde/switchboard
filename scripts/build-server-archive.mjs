/**
 * Build the self-contained headless server archive for one Linux CPU, or for
 * Windows x64:
 *
 *   switchboard-server-<version>-<linux|win32>-<arch>.tar.gz
 *     switchboard-server-<version>/
 *       index.cjs          bundled server (npm run build:server)
 *       version            the version the provisioner and bootstrap compare
 *       MANIFEST.json      versions of everything inside
 *       node/bin/node      Node runtime, checked against nodejs.org SHASUMS256.txt
 *                          (node/node.exe on Windows)
 *       node_modules/      better-sqlite3, node-pty, Claude Agent SDK library (no CLI
 *                          binaries: the server runs the CLIs installed on the machine)
 *
 * and add its sha256 to SHA256SUMS in the output directory. Every native
 * module ships prebuilt binaries inside its npm package, so this runs on
 * any host (CI uses one Linux runner for both CPUs) and runs no install
 * scripts. The remote needs no Node, npm or compiler.
 *
 * Usage: node scripts/build-server-archive.mjs --arch x64|arm64 [--os linux|win32] [--out release/server]
 */
import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import {
  copyFileSync,
  createReadStream,
  existsSync,
  lstatSync,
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
/** Fork that ships Linux prebuilds for every Node ABI, which upstream node-pty omits. */
export const NODE_PTY_SPEC = 'npm:@homebridge/node-pty-prebuilt-multiarch@^0.12.0'
/** Upstream node-pty ships Windows prebuilds (ConPTY) in its package; the fork has none. */
export const NODE_PTY_WIN32_SPEC = '1.1.0'
export const ARCHES = ['x64', 'arm64']
/** OS -> CPUs built for it. Windows builds ship for x64 only. */
export const TARGETS = { linux: ARCHES, win32: ['x64'] }

export function archiveName(version, arch, os = 'linux') {
  return `switchboard-server-${version}-${os}-${arch}.tar.gz`
}

/** Where the bundled Node sits inside the archive (nodejs.org's own layout per OS). */
export function nodeBinPath(os) {
  return os === 'win32' ? 'node/node.exe' : 'node/bin/node'
}

/** The package.json installed inside the archive. Exact versions only. */
export function archivePackageJson({ version, betterSqlite, claudeSdk, os = 'linux' }) {
  return {
    name: 'switchboard-server',
    version,
    private: true,
    main: 'index.cjs',
    dependencies: {
      'better-sqlite3': betterSqlite,
      'node-pty': os === 'win32' ? NODE_PTY_WIN32_SPEC : NODE_PTY_SPEC,
      '@anthropic-ai/claude-agent-sdk': claudeSdk,
    },
  }
}

/** Files the archive must contain for the server to run on `os`-`arch`. */
export function requiredArchiveFiles(arch, os = 'linux') {
  const t = `${os}-${arch}`
  return [
    'index.cjs',
    'version',
    nodeBinPath(os),
    `node_modules/better-sqlite3/prebuilds/${t}.node`,
    `node_modules/node-pty/prebuilds/${t}`,
    'node_modules/@anthropic-ai/claude-agent-sdk/package.json',
  ]
}

/** CLI binaries the archive must not contain, as paths relative to its root. */
export function bundledCliDirs(root) {
  const scoped = join(root, 'node_modules/@anthropic-ai')
  const sdkBins = existsSync(scoped)
    ? readdirSync(scoped)
        .filter((d) => d.startsWith('claude-agent-sdk-'))
        .map((d) => `node_modules/@anthropic-ai/${d}`)
    : []
  return [...sdkBins, ...['node_modules/@openai', 'node_modules/.bin/claude'].filter((p) => lexists(join(root, p)))]
}

/** existsSync that also sees a dangling symlink. */
function lexists(path) {
  try {
    lstatSync(path)
    return true
  } catch {
    return false
  }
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
function prune(root, arch, os) {
  const t = `${os}-${arch}`
  const sqlite = join(root, 'node_modules/better-sqlite3')
  for (const f of readdirSync(join(sqlite, 'prebuilds'))) {
    if (f !== `${t}.node`) rmSync(join(sqlite, 'prebuilds', f))
  }
  rmSync(join(sqlite, 'deps'), { recursive: true, force: true })
  rmSync(join(sqlite, 'src'), { recursive: true, force: true })
  const pty = join(root, 'node_modules/node-pty/prebuilds')
  for (const d of readdirSync(pty)) {
    if (d !== t) rmSync(join(pty, d), { recursive: true, force: true })
  }
  // The SDK's optional per-platform packages hold the Claude CLI binary; the
  // server runs the CLI installed on the machine instead.
  for (const d of bundledCliDirs(root)) rmSync(join(root, d), { recursive: true, force: true })
  // npm's .bin links are POSIX symlinks; Windows tar cannot create them
  // without Developer Mode, and the Windows server finds the CLIs itself.
  if (os === 'win32') run('find', [root, '-type', 'l', '-delete'], root)
}

async function main() {
  const argv = process.argv.slice(2)
  const arg = (name, fallback) => {
    const i = argv.indexOf(name)
    return i >= 0 ? argv[i + 1] : fallback
  }
  const arch = arg('--arch')
  const os = arg('--os', 'linux')
  if (!TARGETS[os]) throw new Error(`--os must be one of ${Object.keys(TARGETS).join(', ')}`)
  if (!TARGETS[os].includes(arch)) throw new Error(`--arch for ${os} must be one of ${TARGETS[os].join(', ')}`)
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
      os,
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
        `--os=${os}`,
        `--cpu=${arch}`,
        ...(os === 'linux' ? ['--libc=glibc'] : []),
      ],
      root,
    )
    prune(root, arch, os)
    const leftover = bundledCliDirs(root)
    if (leftover.length) throw new Error(`archive for ${os}-${arch} still bundles a CLI: ${leftover.join(', ')}`)

    // nodejs.org names Windows builds `win`, ships them as zip, with node.exe at the top.
    const win = os === 'win32'
    const nodeDir = `node-v${NODE_VERSION}-${win ? 'win' : 'linux'}-${arch}`
    const nodeFile = `${nodeDir}.${win ? 'zip' : 'tar.gz'}`
    const nodeArchive = join(stage, nodeFile)
    const sumsText = await (await fetch(`https://nodejs.org/dist/v${NODE_VERSION}/SHASUMS256.txt`)).text()
    const want = sumsText
      .split('\n')
      .find((l) => l.endsWith(`  ${nodeFile}`))
      ?.split(' ')[0]
    if (!want) throw new Error(`nodejs.org SHASUMS256.txt has no ${nodeFile}`)
    await download(`https://nodejs.org/dist/v${NODE_VERSION}/${nodeFile}`, nodeArchive)
    const got = await sha256File(nodeArchive)
    if (got !== want) throw new Error(`${nodeFile} checksum ${got} != ${want}`)
    const nodeIn = win ? `${nodeDir}/node.exe` : `${nodeDir}/bin/node`
    if (win) run('unzip', ['-q', nodeArchive, nodeIn, `${nodeDir}/LICENSE`, '-d', stage], stage)
    else run('tar', ['-xzf', nodeArchive, '-C', stage, nodeIn, `${nodeDir}/LICENSE`], stage)
    const nodeOut = join(root, nodeBinPath(os))
    mkdirSync(join(nodeOut, '..'), { recursive: true })
    copyFileSync(join(stage, nodeIn), nodeOut)
    copyFileSync(join(stage, nodeDir, 'LICENSE'), join(root, 'node/LICENSE'))
    run('chmod', ['755', nodeOut], stage)

    copyFileSync(bundle, join(root, 'index.cjs'))
    writeFileSync(join(root, 'version'), version)
    writeFileSync(
      join(root, 'MANIFEST.json'),
      JSON.stringify(
        {
          version,
          platform: os,
          arch,
          node: NODE_VERSION,
          dependencies: pkg.dependencies,
        },
        null,
        2,
      ) + '\n',
    )

    const missing = requiredArchiveFiles(arch, os).filter((f) => !existsSync(join(root, f)))
    if (missing.length) throw new Error(`archive for ${os}-${arch} is missing: ${missing.join(', ')}`)

    mkdirSync(outDir, { recursive: true })
    const name = archiveName(version, arch, os)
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
