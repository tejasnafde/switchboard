/**
 * Where the desktop gets a server archive and, above all, its checksum.
 *
 * The checksum comes from, in order:
 *  1. `SB_SERVER_ARCHIVE_DIR` (a folder with archives and SHA256SUMS from
 *     `npm run build:server-archive`): for development and air-gapped hosts.
 *     The desktop uploads the file; the remote never downloads.
 *  2. The SHA256SUMS packaged into the app by the release pipeline
 *     (`<resources>/server-archive/SHA256SUMS`), so a signed app trusts only
 *     archives built in the same release run.
 *  3. The release's own SHA256SUMS, downloaded over HTTPS (unpackaged builds).
 *
 * The remote downloads the archive itself when it can (an upload over an IAP
 * tunnel is slow), and checks the sum before unpacking. When it cannot, the
 * desktop downloads it into `<userData>/server-archives`, checks it the same
 * way, and uploads it.
 */
import { createHash, randomUUID } from 'node:crypto'
import {
  createReadStream,
  createWriteStream,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
} from 'node:fs'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import {
  DEFAULT_SERVER_ARCHIVE_BASE_URL,
  parseSha256Sums,
  serverArchiveName,
  serverArchiveUrl,
  SERVER_ARCHIVE_SUMS_FILE,
  type ServerArchiveArch,
  type ServerArchiveOs,
} from '@shared/server-archive'

export interface ResolvedServerArchive {
  name: string
  sha256: string
  /** HTTPS URL the remote may download from; null means the desktop must upload. */
  url: string | null
}

export interface ServerArchiveSource {
  resolve(version: string, arch: ServerArchiveArch, os?: ServerArchiveOs): Promise<ResolvedServerArchive>
  /** A checked local copy of the archive, downloading it when needed. */
  localFile(
    version: string,
    arch: ServerArchiveArch,
    onProgress?: (percent: number) => void,
    os?: ServerArchiveOs,
  ): Promise<string>
}

export interface ServerArchiveSourceOpts {
  /** `SB_SERVER_ARCHIVE_DIR`: local archives + SHA256SUMS. */
  localDir?: string | null
  /** Packaged SHA256SUMS path; ignored when the file does not exist. */
  packagedSumsPath?: string | null
  baseUrl?: string
  cacheDir: string
  fetchImpl?: typeof fetch
}

export async function sha256OfFile(path: string): Promise<string> {
  const hash = createHash('sha256')
  await pipeline(createReadStream(path), hash)
  return hash.digest('hex')
}

export function createServerArchiveSource(opts: ServerArchiveSourceOpts): ServerArchiveSource {
  const baseUrl = opts.baseUrl || DEFAULT_SERVER_ARCHIVE_BASE_URL
  const doFetch = opts.fetchImpl ?? fetch
  const sumsCache = new Map<string, Map<string, string>>()

  const sumsFor = async (version: string): Promise<Map<string, string>> => {
    const cached = sumsCache.get(version)
    if (cached) return cached
    let text: string
    if (opts.localDir) {
      const p = join(opts.localDir, SERVER_ARCHIVE_SUMS_FILE)
      if (!existsSync(p)) throw new Error(`${p} is missing: run npm run build:server-archive`)
      text = readFileSync(p, 'utf8')
    } else if (opts.packagedSumsPath && existsSync(opts.packagedSumsPath)) {
      text = readFileSync(opts.packagedSumsPath, 'utf8')
    } else {
      const url = serverArchiveUrl(baseUrl, version, SERVER_ARCHIVE_SUMS_FILE)
      const res = await doFetch(url)
      if (!res.ok) {
        throw new Error(
          `no server build published for ${version} (${url} answered ${res.status}); ` +
            'set SB_SERVER_ARCHIVE_DIR to a folder from npm run build:server-archive',
        )
      }
      text = await res.text()
    }
    const sums = parseSha256Sums(text)
    sumsCache.set(version, sums)
    return sums
  }

  const resolve = async (
    version: string,
    arch: ServerArchiveArch,
    os: ServerArchiveOs = 'linux',
  ): Promise<ResolvedServerArchive> => {
    const name = serverArchiveName(version, arch, os)
    const sha256 = (await sumsFor(version)).get(name)
    if (!sha256) throw new Error(`${SERVER_ARCHIVE_SUMS_FILE} for ${version} does not list ${name}`)
    return { name, sha256, url: opts.localDir ? null : serverArchiveUrl(baseUrl, version, name) }
  }

  const localFile = async (
    version: string,
    arch: ServerArchiveArch,
    onProgress?: (percent: number) => void,
    os: ServerArchiveOs = 'linux',
  ): Promise<string> => {
    const { name, sha256, url } = await resolve(version, arch, os)
    if (opts.localDir || !url) {
      const p = join(opts.localDir ?? '', name)
      if (!existsSync(p)) throw new Error(`${p} is missing: run npm run build:server-archive`)
      if ((await sha256OfFile(p)) !== sha256) throw new Error(`${p} does not match its checksum`)
      return p
    }
    mkdirSync(opts.cacheDir, { recursive: true })
    const dest = join(opts.cacheDir, name)
    if (existsSync(dest) && (await sha256OfFile(dest)) === sha256) return dest
    // One version at a time: an archive is ~300 MB. Other CPUs of this
    // version and in-flight downloads (another machine connecting now) stay.
    for (const f of readdirSync(opts.cacheDir)) {
      if (!f.includes(`-${version}-`) && !f.endsWith('.part'))
        rmSync(join(opts.cacheDir, f), { force: true, recursive: true })
    }
    const part = `${dest}.${process.pid}.${randomUUID()}.part`
    const res = await doFetch(url)
    if (!res.ok || !res.body) throw new Error(`could not download ${url} (${res.status})`)
    const total = Number(res.headers.get('content-length')) || 0
    let got = 0
    let lastStep = -1
    const body = Readable.fromWeb(res.body as import('node:stream/web').ReadableStream<Uint8Array>)
    body.on('data', (chunk: Buffer) => {
      got += chunk.length
      if (!total || !onProgress) return
      const pct = Math.min(100, Math.floor((got / total) * 100))
      // Every 10%: each report is a status line in the connect UI.
      if (Math.floor(pct / 10) !== lastStep) {
        lastStep = Math.floor(pct / 10)
        onProgress(pct)
      }
    })
    try {
      await pipeline(body, createWriteStream(part))
      if ((await sha256OfFile(part)) !== sha256) throw new Error(`${name} does not match its checksum`)
      renameSync(part, dest)
    } catch (err) {
      rmSync(part, { force: true })
      throw err
    }
    return dest
  }

  return { resolve, localFile }
}
