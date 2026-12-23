/**
 * A markdown link an agent wrote to a file it produced. Codex and Claude write
 * absolute paths (Codex sometimes with a `:line` suffix), Antigravity writes
 * file:// URLs, and hosted sandboxes write `sandbox:/path`. The agent controls
 * the href, so nothing here touches the disk: main resolves the path, checks
 * it exists and decides between opening and revealing
 * (main/files/open-local-file.ts). Android has the same rules in
 * ThreadRichText.kt (LocalFileLinks).
 */

/** Schemes that are never a file, whatever follows them. */
const NEVER_FILE = new Set([
  'http',
  'https',
  'mailto',
  'tel',
  'javascript',
  'vbscript',
  'data',
  'blob',
  'about',
  'chrome',
  'devtools',
])

/** `:12`, `:12:3`, `:12-20`, `#L12`, `#L12-L20` after a path. */
const LINE_SUFFIX = /(?::\d+(?:-\d+|:\d+)?|#L\d+(?:-L?\d+)?)$/

function decode(path: string): string {
  try {
    return decodeURIComponent(path)
  } catch {
    return path
  }
}

/**
 * A path that reaches another host: a UNC or device path (\\host, \\?\, \\.\),
 * a `//host` path, or macOS's /net automount. Opening one makes the OS contact
 * a host the agent chose, and SMB sends the user's credentials to it.
 */
export function isNetworkPath(path: string): boolean {
  return /^[\\/]{2}/.test(path) || /^\/net(\/|$)/i.test(path)
}

const isAbsolute = (path: string): boolean => path.startsWith('/') || /^[a-z]:[\\/]/i.test(path)

/** The file path a link points at, or null for a web link, an anchor, a script or a network path. */
export function localFileLinkPath(href: string): string | null {
  const raw = href.trim()
  if (!raw || raw.startsWith('#')) return null
  const scheme = /^([a-z][\w+.-]*):/i.exec(raw)?.[1]?.toLowerCase()
  let rest = raw
  // A Windows drive letter is a path, not a scheme.
  const isScheme = !!scheme && !/^[a-z]:[\\/]/i.test(raw)
  if (isScheme) {
    if (NEVER_FILE.has(scheme)) return null
    // file:///a, sandbox:/a, computer:///a. file://host/a has a host: refused below.
    rest = raw.slice(scheme.length + 1).replace(/^\/\/(?=\/)/, '')
  }
  // Decode first, then validate: %2F and %5C hide a second slash or a backslash.
  let path = decode(rest.replace(LINE_SUFFIX, ''))
  // file:///C:/x is a Windows drive path.
  if (isScheme && /^\/[a-z]:[\\/]/i.test(path)) path = path.slice(1)
  if (!path || isNetworkPath(path)) return null
  if (isScheme && !isAbsolute(path)) return null
  // An absolute path never climbs: /Volumes/../net/host would reach the automount.
  if (isAbsolute(path) && path.split(/[\\/]/).includes('..')) return null
  return path
}

/**
 * Document types the OS opens in a viewer. Anything else (apps, scripts,
 * installers, macro documents, archives, web pages, SVG, folders) is revealed
 * in the file manager instead. An .html link opens in the sandboxed preview
 * pane before it gets here.
 */
const DOCUMENTS = new Set(
  (
    'pdf png jpg jpeg gif webp heic bmp tif tiff ' +
    'txt md markdown csv tsv json log ' +
    'docx xlsx pptx odt ods odp rtf ' +
    'mp3 m4a wav mp4 mov'
  ).split(' '),
)

/** True only for a file whose last extension is a plain document type (see DOCUMENTS). */
export function opensWithDefaultApp(path: string): boolean {
  const name = path.split(/[\\/]/).pop() ?? ''
  const ext = /\.([a-z0-9]+)$/i.exec(name)?.[1]
  return !!ext && DOCUMENTS.has(ext.toLowerCase())
}

const TEXT = new Set('txt md markdown csv tsv json log'.split(' '))

/** A document an editor is no use for (an image, a PDF, a video): Open means the OS viewer. */
export function opensInViewer(path: string): boolean {
  return opensWithDefaultApp(path) && !TEXT.has(path.slice(path.lastIndexOf('.') + 1).toLowerCase())
}

/** `base` is the chat's folder; named so the transport router never routes by it. */
export interface OpenLocalFileRequest {
  path: string
  base?: string
  /** Show the file in the file manager, whatever its type. */
  reveal?: boolean
}

export type OpenLocalFileResult =
  | { ok: true; action: 'opened' | 'revealed' }
  | { ok: false; reason: 'missing' | 'ambiguous' | 'failed' }
