/**
 * A markdown link an agent wrote to a file it produced. Codex and Claude write
 * absolute paths (Codex sometimes with a `:line` suffix), Antigravity writes
 * file:// URLs, and hosted sandboxes write `sandbox:/path`. The agent controls
 * the href, so nothing here touches the disk: main checks the path exists and
 * decides between opening and revealing (main/files/open-local-file.ts).
 */

/** Schemes that are never a file, whatever follows them. */
const NEVER_FILE = new Set([
  'http',
  'https',
  'mailto',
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

/** The file path a link points at, or null for a web link, an anchor or a script. */
export function localFileLinkPath(href: string): string | null {
  const raw = href.trim()
  if (!raw || raw.startsWith('#')) return null
  const scheme = /^([a-z][\w+.-]*):/i.exec(raw)?.[1]?.toLowerCase()
  let path = raw
  // A Windows drive letter is a path, not a scheme.
  if (scheme && !/^[a-z]:[\\/]/i.test(raw)) {
    if (NEVER_FILE.has(scheme)) return null
    // file:///a, sandbox:/a, computer:///a: keep the rest when it is an absolute path.
    path = raw.slice(scheme.length + 1).replace(/^\/\/(?=\/)/, '')
    if (!/^\/[^/]/.test(path)) return null
  }
  path = decode(path.replace(LINE_SUFFIX, ''))
  return path || null
}

const isAbsolute = (path: string): boolean =>
  path.startsWith('/') || /^[a-z]:[\\/]/i.test(path) || path.startsWith('\\\\')

/** The absolute path of a link's path, joined to the chat's folder when relative. */
export function resolveLocalFileLink(path: string, cwd: string | null | undefined): string | null {
  if (isAbsolute(path)) return path
  if (!cwd) return null
  const parts = cwd.replace(/[\\/]+$/, '').split(/[\\/]/)
  for (const part of path.split(/[\\/]/)) {
    if (part === '..') parts.pop()
    else if (part && part !== '.') parts.push(part)
  }
  return parts.join('/') || '/'
}

/**
 * Types the OS would run rather than show: an app, an installer, a script, a
 * shortcut to one. Such a file is revealed in the file manager, never opened.
 */
const RUNNABLE = new Set(
  (
    'app exe com bat cmd msi msix msp scr pif cpl hta gadget msc reg lnk url inf ' +
    'sh bash zsh fish csh ksh command tool terminal ps1 psm1 psd1 vbs vbe js jse mjs cjs wsf wsh ' +
    'jar pkg mpkg dmg iso img appimage deb rpm run bin desktop ' +
    'scpt scptd applescript workflow action webloc inetloc fileloc prefpane kext plugin bundle osx ' +
    'py pyw pl rb php lua'
  ).split(' '),
)

/** False when the file is of a type the OS would run (see RUNNABLE). */
export function opensWithDefaultApp(path: string): boolean {
  const name =
    path
      .replace(/[\\/]+$/, '')
      .split(/[\\/]/)
      .pop() ?? ''
  const dot = name.lastIndexOf('.')
  return dot <= 0 || !RUNNABLE.has(name.slice(dot + 1).toLowerCase())
}

/** `base` is the chat's folder; named so the transport router never routes by it. */
export interface OpenLocalFileRequest {
  path: string
  base?: string
}

export type OpenLocalFileResult =
  | { ok: true; action: 'opened' | 'revealed' }
  | { ok: false; reason: 'missing' | 'failed' }
