/**
 * A made-up disk for `lookUpProjectFolder`, so the Windows, macOS and Linux
 * rules run on any host. `realpath` answers as that system does: the stored
 * spelling of each name on a case-insensitive disk, links followed.
 */
import { posix, win32 } from 'node:path'
import type { ProjectFolderHost } from '../../../src/main/projects/project-folder'

const failure = (code: string): Error => Object.assign(new Error(code), { code })

export function fakeFolders(input: {
  platform: NodeJS.Platform
  home: string
  dataDir?: string
  dirs: string[]
  files?: string[]
  /** A link or junction, and the folder it points at. */
  links?: Record<string, string>
  /** Folders that open with this error code. */
  blocked?: Record<string, string>
  /** Two paths of one folder that `realpath` does not join (a firmlink, a bind mount). */
  sameFolder?: [string, string]
}): ProjectFolderHost {
  const path = input.platform === 'win32' ? win32 : posix
  const fold = (p: string): string => (input.platform === 'linux' ? p : p.toLowerCase())
  const known = new Map<string, { path: string; directory: boolean; ino: number }>()
  const add = (p: string, directory: boolean): void => {
    const parent = path.dirname(p)
    if (parent !== p) add(parent, true)
    if (!known.has(fold(p))) known.set(fold(p), { path: p, directory, ino: known.size + 1 })
  }
  for (const d of [input.home, ...(input.dataDir ? [input.dataDir] : []), ...input.dirs]) add(d, true)
  for (const f of input.files ?? []) add(f, false)
  if (input.sameFolder) {
    const [a, b] = input.sameFolder.map((p) => known.get(fold(p))!)
    b.ino = a.ino
  }
  const find = (raw: string) => {
    let p = path.normalize(raw)
    if (p.length > path.parse(p).root.length) p = p.replace(/[\\/]+$/, '')
    for (const [link, target] of Object.entries(input.links ?? {}))
      if (fold(p) === fold(link) || fold(p).startsWith(fold(link + path.sep))) p = target + p.slice(link.length)
    const hit = known.get(fold(p))
    if (!hit) throw failure('ENOENT')
    return hit
  }
  return {
    platform: input.platform,
    homes: [input.home],
    dataDir: input.dataDir ?? path.join(input.home, 'app-data'),
    env: {},
    realpath: async (p) => find(p).path,
    stat: async (p) => {
      const hit = find(p)
      return { directory: hit.directory, dev: 1n, ino: BigInt(hit.ino) }
    },
    assertReadable: async (p) => {
      const code = input.blocked?.[p]
      if (code) throw failure(code)
    },
  }
}
