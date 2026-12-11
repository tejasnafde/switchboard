/**
 * The self-contained headless server archive: one tarball per Linux CPU and
 * one for Windows x64,
 * holding the bundled server, its own Node runtime and every native and
 * external module, built by `scripts/build-server-archive.mjs` in the release
 * pipeline and listed in a `SHA256SUMS` file next to it on the release.
 *
 * Pure rules shared by the provisioner and the release scripts' tests: archive
 * names, the checksum file format, the remote CPU mapping and version order.
 */

export type ServerArchiveArch = 'x64' | 'arm64'

export const SERVER_ARCHIVE_ARCHES: readonly ServerArchiveArch[] = ['x64', 'arm64']

export type ServerArchiveOs = 'linux' | 'win32'

/** Node runtime shipped inside the archive. Native modules are prebuilt for its ABI. */
export const SERVER_ARCHIVE_NODE_VERSION = '22.23.4'

export const SERVER_ARCHIVE_SUMS_FILE = 'SHA256SUMS'

/** Where release assets live. Overridable for a mirror with `SB_SERVER_ARCHIVE_BASE_URL`. */
export const DEFAULT_SERVER_ARCHIVE_BASE_URL = 'https://github.com/tejasnafde/switchboard/releases/download'

export function serverArchiveName(version: string, arch: ServerArchiveArch, os: ServerArchiveOs = 'linux'): string {
  return `switchboard-server-${version}-${os}-${arch}.tar.gz`
}

export function serverArchiveUrl(baseUrl: string, version: string, file: string): string {
  return `${baseUrl.replace(/\/+$/, '')}/v${version}/${file}`
}

/**
 * Map the remote's reported OS and CPU (`uname -s` / `uname -m`, or Node's
 * `process.platform` / `process.arch` from an older probe) to an archive CPU.
 * Null means no archive exists for that machine.
 */
export function serverArchiveArch(platform: string | null, arch: string | null): ServerArchiveArch | null {
  const t = serverArchiveTarget(platform, arch)
  return t?.os === 'linux' ? t.arch : null
}

/**
 * The archive OS and CPU for a probed remote. Windows reports `windows` (the
 * PowerShell probe) or `win32` (Node), and its CPU as `AMD64`; only x64 is built.
 */
export function serverArchiveTarget(
  platform: string | null,
  arch: string | null,
): { os: ServerArchiveOs; arch: ServerArchiveArch } | null {
  const p = platform?.toLowerCase()
  const os: ServerArchiveOs | null = p === 'linux' ? 'linux' : p === 'windows' || p === 'win32' ? 'win32' : null
  if (!os || !arch) return null
  const a = cpu(arch)
  if (!a || (os === 'win32' && a !== 'x64')) return null
  return { os, arch: a }
}

function cpu(arch: string): ServerArchiveArch | null {
  switch (arch.toLowerCase()) {
    case 'x86_64':
    case 'amd64':
    case 'x64':
      return 'x64'
    case 'aarch64':
    case 'arm64':
      return 'arm64'
    default:
      return null
  }
}

/**
 * Parse `sha256sum` output (`<64 hex>  <name>`, or `<hex> *<name>` in binary
 * mode). Lines that do not match are ignored, so a stray blank line or comment
 * never fails the read; a name listed twice with different sums throws.
 */
export function parseSha256Sums(text: string): Map<string, string> {
  const sums = new Map<string, string>()
  for (const raw of text.split(/\r?\n/)) {
    const m = raw.trim().match(/^([0-9a-fA-F]{64})\s+\*?(\S+)$/)
    if (!m) continue
    const hex = m[1].toLowerCase()
    const prev = sums.get(m[2])
    if (prev && prev !== hex) throw new Error(`${SERVER_ARCHIVE_SUMS_FILE} lists ${m[2]} twice with different sums`)
    sums.set(m[2], hex)
  }
  return sums
}

/**
 * Order two dotted versions (`0.9.28`, `v1.2.3`, `1.2.3-beta.1`). Numeric
 * parts compare as numbers; a pre-release sorts before its release. Returns
 * null when either side is not a version, so callers never act on a guess.
 */
export function compareServerVersions(a: string, b: string): number | null {
  const parse = (v: string) => {
    const m = v.trim().match(/^v?(\d+(?:\.\d+)*)(?:-([0-9A-Za-z.-]+))?$/)
    if (!m) return null
    return { nums: m[1].split('.').map(Number), pre: m[2] ?? null }
  }
  const x = parse(a)
  const y = parse(b)
  if (!x || !y) return null
  const len = Math.max(x.nums.length, y.nums.length)
  for (let i = 0; i < len; i++) {
    const d = (x.nums[i] ?? 0) - (y.nums[i] ?? 0)
    if (d !== 0) return Math.sign(d)
  }
  if (x.pre === y.pre) return 0
  if (x.pre === null) return 1
  if (y.pre === null) return -1
  return x.pre < y.pre ? -1 : 1
}
