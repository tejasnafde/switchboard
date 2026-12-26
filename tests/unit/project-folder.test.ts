/**
 * Which folders an agent may ask to add as a project, on each system. The
 * made-up disks run everywhere; the real-folder tests use this host's own disk.
 */
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { dirname, join, parse, sep } from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import { lookUpProjectFolder, type ProjectFolderHost } from '../../src/main/projects/project-folder'
import { TccAccessError } from '../../src/main/path-access'
import { fakeFolders } from './helpers/fake-folders'

const known = (...paths: string[]) => paths.map((path) => ({ path, name: 'Known' }))
const look = (host: ProjectFolderHost, path: unknown, projects = known()) => lookUpProjectFolder(path, projects, host)

describe('Windows folders', () => {
  const host = (over: Partial<Parameters<typeof fakeFolders>[0]> = {}) =>
    fakeFolders({
      platform: 'win32',
      home: 'C:\\Users\\Dev',
      dataDir: 'C:\\Users\\Dev\\AppData\\Roaming\\switchboard',
      dirs: [
        'C:\\work\\App',
        'C:\\Windows\\System32',
        'C:\\Program Files\\Tool',
        'C:\\Users\\Other',
        'D:\\',
        '\\\\server\\share\\repo',
      ],
      links: { 'C:\\junction': 'C:\\work\\App' },
      ...over,
    })

  it.each([
    'C:\\work\\App',
    'c:\\work\\app',
    'C:/work/App',
    'c:/work\\App/',
    'C:\\work\\App\\',
    'C:\\work\\other\\..\\App',
    '\\\\?\\C:\\work\\App',
    '//?/C:/work/App',
    'C:\\junction',
  ])('reads %s as one folder, in the form Windows stores', async (path) => {
    expect(await look(host(), path)).toEqual({ kind: 'new', path: 'C:\\work\\App' })
    expect(await look(host(), path, known('c:/work/app/'))).toMatchObject({
      kind: 'existing',
      project: { path: 'c:/work/app/' },
    })
  })

  it.each(['\\\\server\\share\\repo', '//server/share/repo/', '\\\\?\\UNC\\server\\share\\repo'])(
    'takes a folder on a share: %s',
    async (path) => {
      expect(await look(host(), path)).toEqual({ kind: 'new', path: '\\\\server\\share\\repo' })
    },
  )

  it.each([
    'C:\\',
    'c:/',
    'D:\\',
    '\\\\?\\C:\\',
    '\\\\server\\share',
    '\\\\server\\share\\',
    'C:\\Users',
    'C:\\users\\dev',
    'C:\\Users\\Other',
    'C:\\Windows',
    'C:\\Windows\\System32',
    'C:\\Program Files',
    'C:\\Users\\Dev\\AppData',
    'C:\\Users\\Dev\\AppData\\Roaming\\switchboard',
  ])('refuses %s as too broad', async (path) => {
    expect(await look(host(), path)).toMatchObject({ kind: 'refused', error: expect.stringContaining('too broad') })
  })

  it.each([
    'work\\App',
    'C:work',
    'C:',
    '\\work\\App',
    '/work/App',
    '\\\\server',
    '\\\\.\\C:\\work',
    '\\\\?\\Volume{1}\\x',
  ])('refuses %s, which is not a full path', async (path) => {
    expect(await look(host(), path)).toMatchObject({ kind: 'refused', error: expect.stringContaining('full path') })
  })
})

describe('macOS folders', () => {
  const host = (over: Partial<Parameters<typeof fakeFolders>[0]> = {}) =>
    fakeFolders({
      platform: 'darwin',
      home: '/Users/dev',
      dataDir: '/Users/dev/Library/Application Support/switchboard',
      dirs: ['/Users/dev/Foo', '/private/tmp/demo', '/Users/other', '/Volumes/Disk/repo', '/System/Library', '/etc'],
      links: { '/tmp': '/private/tmp' },
      ...over,
    })

  it('reads /Foo and /foo, and /tmp and /private/tmp, as one folder', async () => {
    expect(await look(host(), '/users/dev/foo')).toEqual({ kind: 'new', path: '/Users/dev/Foo' })
    expect(await look(host(), '/Users/dev/foo', known('/Users/dev/Foo'))).toMatchObject({ kind: 'existing' })
    expect(await look(host(), '/tmp/demo', known('/private/tmp/demo'))).toMatchObject({ kind: 'existing' })
  })

  it('knows one folder by its identity when the paths stay different', async () => {
    const same = host({
      dirs: ['/Users/dev/Foo', '/alias/Foo', '/alias/home'],
      sameFolder: ['/Users/dev', '/alias/home'],
    })
    expect(await look(same, '/alias/home')).toMatchObject({ kind: 'refused' })
  })

  it.each([
    '/',
    '/Users',
    '/users/DEV/',
    '/Users/other',
    '/Volumes',
    '/Volumes/Disk',
    '/System/Library',
    '/tmp',
    '/etc',
    '/Users/dev/Library',
    '/Users/dev/Library/Application Support/switchboard',
  ])('refuses %s as too broad', async (path) => {
    expect(await look(host(), path)).toMatchObject({ kind: 'refused', error: expect.stringContaining('too broad') })
  })

  it('takes a folder on another disk', async () => {
    expect(await look(host(), '/Volumes/Disk/repo')).toMatchObject({ kind: 'new' })
  })

  it('gives the message a session start gives for a folder macOS blocks', async () => {
    const path = '/Users/dev/Foo'
    const blocked: ProjectFolderHost = {
      ...host(),
      assertReadable: async () => {
        throw new TccAccessError(path)
      },
    }
    expect(await look(blocked, path)).toEqual({ kind: 'refused', error: new TccAccessError(path).message })
  })
})

describe('Linux folders', () => {
  const host = (over: Partial<Parameters<typeof fakeFolders>[0]> = {}) =>
    fakeFolders({
      platform: 'linux',
      home: '/home/dev',
      dirs: ['/srv/Foo', '/srv/foo', '/root', '/home/other', '/proc/1', '/home/dev/.ssh', '/mnt/c/work'],
      ...over,
    })

  it('keeps /Foo and /foo apart', async () => {
    expect(await look(host(), '/srv/foo', known('/srv/Foo'))).toEqual({ kind: 'new', path: '/srv/foo' })
  })

  it.each(['/', '/home', '/home/dev', '/home/dev/', '/root', '/home/other', '/srv', '/proc/1', '/mnt/c'])(
    'refuses %s as too broad',
    async (path) => {
      expect(await look(host(), path)).toMatchObject({ kind: 'refused', error: expect.stringContaining('too broad') })
    },
  )

  it("refuses root's home and its parent when the server runs as root", async () => {
    const root = host({ home: '/root' })
    expect(await look(root, '/root')).toMatchObject({ kind: 'refused' })
    expect(await look(root, '/')).toMatchObject({ kind: 'refused' })
  })

  it('refuses what holds the real home and data folder when those are links', async () => {
    const linked = fakeFolders({
      platform: 'linux',
      home: '/storage/users/dev',
      dirs: ['/storage/users/dev/app', '/big/apps/switchboard', '/home'],
      links: { '/home/dev': '/storage/users/dev', '/data': '/big/apps/switchboard' },
    })
    const host = { ...linked, homes: ['/home/dev'], dataDir: '/data' }
    for (const path of ['/storage/users', '/storage', '/big/apps', '/big'])
      expect(await look(host, path)).toMatchObject({ kind: 'refused' })
    expect(await look(host, '/storage/users/dev/app')).toEqual({ kind: 'new', path: '/storage/users/dev/app' })
  })

  it('refuses a folder of keys, one it cannot read, and a name that hides characters', async () => {
    expect(await look(host(), '/home/dev/.ssh')).toMatchObject({
      kind: 'refused',
      error: expect.stringContaining('keys'),
    })
    expect(await look(host({ blocked: { '/srv/foo': 'EACCES' } }), '/srv/foo')).toMatchObject({
      kind: 'refused',
      error: expect.stringContaining('cannot be read'),
    })
    expect(await look(host(), '/srv/foo\nName: safe')).toMatchObject({ kind: 'refused' })
    expect(await look(host(), '/srv/\u202Eoof')).toMatchObject({ kind: 'refused' })
  })

  it('returns a project the user added by hand, also a broad one', async () => {
    expect(await look(host(), '/home/dev', known('/home/dev'))).toMatchObject({ kind: 'existing' })
  })
})

describe('real folders on this host', () => {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'sb-project-folder-')))
  afterAll(() => rmSync(root, { recursive: true, force: true }))
  const app = join(root, 'App')
  mkdirSync(app)
  writeFileSync(join(root, 'file.txt'), 'x')

  it('reads a trailing separator and .. as the same folder', async () => {
    for (const path of [app, app + sep, [root, 'x', '..', 'App'].join(sep)]) {
      if (path.includes('..')) mkdirSync(join(root, 'x'), { recursive: true })
      expect(await lookUpProjectFolder(path, [])).toEqual({ kind: 'new', path: app })
      expect(await lookUpProjectFolder(path, known(app))).toMatchObject({ kind: 'existing' })
    }
  })

  it('reads a link (a junction on Windows) as the folder it points at', async () => {
    const link = join(root, 'link')
    symlinkSync(app, link, process.platform === 'win32' ? 'junction' : 'dir')
    expect(await lookUpProjectFolder(link, [])).toEqual({ kind: 'new', path: app })
    expect(await lookUpProjectFolder(app, known(link))).toMatchObject({ kind: 'existing', project: { path: link } })
  })

  it('follows this disk on upper and lower case', async () => {
    const other = join(root, 'app')
    let sameFolder = true
    try {
      realpathSync.native(other)
    } catch {
      sameFolder = false
    }
    const found = await lookUpProjectFolder(other, known(app))
    expect(found.kind).toBe(sameFolder ? 'existing' : 'refused')
  })

  it('refuses a missing path, a file and a relative path', async () => {
    expect(await lookUpProjectFolder(join(root, 'gone'), [])).toMatchObject({
      error: expect.stringContaining('not exist'),
    })
    expect(await lookUpProjectFolder(join(root, 'file.txt'), [])).toMatchObject({
      error: expect.stringContaining('not a folder'),
    })
    for (const path of ['App', './App', '~/App', '', undefined])
      expect(await lookUpProjectFolder(path, [])).toMatchObject({ error: expect.stringContaining('full path') })
  })

  it('refuses the root, the home folder and its parent', async () => {
    for (const path of [parse(root).root, homedir(), dirname(homedir())])
      expect(await lookUpProjectFolder(path, [])).toMatchObject({ error: expect.stringContaining('too broad') })
  })
})
