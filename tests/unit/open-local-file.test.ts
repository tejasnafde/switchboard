import { execFileSync } from 'child_process'
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest'

const logged: unknown[] = []
vi.mock('electron', () => ({ shell: {}, ipcMain: {} }))
vi.mock('../../src/main/logger', () => ({
  createMainLogger: () => ({
    debug: () => {},
    info: (...args: unknown[]) => logged.push(args),
    warn: (...args: unknown[]) => logged.push(args),
    error: (...args: unknown[]) => logged.push(args),
  }),
}))

// The real file system, with realpath calls recorded.
const realpathSpy = vi.hoisted(() => vi.fn())
vi.mock('fs/promises', async (original) => {
  const fs = await original<typeof import('fs/promises')>()
  realpathSpy.mockImplementation(fs.realpath)
  return { ...fs, realpath: realpathSpy }
})

const { openLocalFile, findLocalFile, isAllowedLocalPath, isMainFrameSender } =
  await import('../../src/main/files/open-local-file')

const dir = realpathSync.native(mkdtempSync(join(tmpdir(), 'sb-open-local-')))
afterAll(() => rmSync(dir, { recursive: true, force: true }))
const chat = join(dir, 'chat')
mkdirSync(chat)
writeFileSync(join(chat, 'demo.pdf'), 'pdf')
writeFileSync(join(chat, 'pic.svg'), '<svg/>')
writeFileSync(join(chat, 'run.sh'), 'echo hi')
writeFileSync(join(chat, 'tool.pdf'), 'binary')
chmodSync(join(chat, 'tool.pdf'), 0o755)
mkdirSync(join(chat, 'Thing.app'))
mkdirSync(join(chat, 'out'))
writeFileSync(join(dir, 'secret.pdf'), 'outside the chat folder')
symlinkSync(join(chat, 'Thing.app'), join(chat, 'looks-like.pdf'))
symlinkSync(join(dir, 'secret.pdf'), join(chat, 'escape.pdf'))

const shell = { openPath: vi.fn(async () => ''), showItemInFolder: vi.fn() }
beforeEach(() => {
  shell.openPath.mockClear()
  shell.showItemInFolder.mockClear()
  realpathSpy.mockClear()
  logged.length = 0
})

describe('openLocalFile', () => {
  it('opens an existing document with the default app', async () => {
    expect(await openLocalFile({ path: join(chat, 'demo.pdf') }, shell)).toEqual({ ok: true, action: 'opened' })
    expect(shell.openPath).toHaveBeenCalledWith(join(chat, 'demo.pdf'))
  })

  it('resolves a relative path inside the chat folder', async () => {
    expect(await openLocalFile({ path: './demo.pdf', base: chat }, shell)).toEqual({ ok: true, action: 'opened' })
  })

  it.each([
    ['../secret.pdf', 'climbs out with ..'],
    ['out/../../secret.pdf', 'climbs out through a subfolder'],
    ['escape.pdf', 'follows a symlink out'],
  ])('refuses a relative link that %s (%s)', async (path) => {
    expect(await openLocalFile({ path, base: chat }, shell)).toEqual({ ok: false, reason: 'missing' })
    expect(shell.openPath).not.toHaveBeenCalled()
    expect(shell.showItemInFolder).not.toHaveBeenCalled()
  })

  it('refuses a relative link without a chat folder', async () => {
    expect(await openLocalFile({ path: 'demo.pdf' }, shell)).toEqual({ ok: false, reason: 'missing' })
  })

  it('refuses a file that does not exist', async () => {
    expect(await openLocalFile({ path: join(chat, 'gone.csv') }, shell)).toEqual({ ok: false, reason: 'missing' })
    expect(realpathSpy).not.toHaveBeenCalled()
    expect(shell.openPath).not.toHaveBeenCalled()
  })

  it.skipIf(process.platform === 'win32')('refuses a fifo without resolving it, and a symlink to one', async () => {
    const fifo = join(chat, 'pipe.pdf')
    execFileSync('mkfifo', [fifo])
    symlinkSync(fifo, join(chat, 'pipe-link.pdf'))
    expect(await openLocalFile({ path: fifo }, shell)).toEqual({ ok: false, reason: 'missing' })
    expect(realpathSpy).not.toHaveBeenCalled()
    expect(await openLocalFile({ path: 'pipe-link.pdf', base: chat }, shell)).toEqual({ ok: false, reason: 'missing' })
    expect(shell.openPath).not.toHaveBeenCalled()
    expect(shell.showItemInFolder).not.toHaveBeenCalled()
  })

  it('opens a symlink to a document inside the chat folder', async () => {
    symlinkSync(join(chat, 'demo.pdf'), join(chat, 'link.pdf'))
    expect(await openLocalFile({ path: 'link.pdf', base: chat }, shell)).toEqual({ ok: true, action: 'opened' })
    expect(shell.openPath).toHaveBeenCalledWith(join(chat, 'demo.pdf'))
  })

  it.each(['//evil/share/x.pdf', '\\\\evil\\share\\x.pdf', '/net/evil/x.pdf', '/tmp/../net/evil/x.pdf'])(
    'never touches network path %s',
    async (path) => {
      expect(await openLocalFile({ path }, shell)).toEqual({ ok: false, reason: 'missing' })
      expect(await openLocalFile({ path: 'x.pdf', base: path }, shell)).toEqual({ ok: false, reason: 'missing' })
      expect(shell.openPath).not.toHaveBeenCalled()
    },
  )

  it.each([
    'run.sh',
    'Thing.app',
    'looks-like.pdf',
    'pic.svg',
    'out',
    ...(process.platform === 'win32' ? [] : ['tool.pdf']),
  ])('reveals %s instead of opening it', async (name) => {
    expect(await openLocalFile({ path: join(chat, name) }, shell)).toEqual({ ok: true, action: 'revealed' })
    expect(shell.openPath).not.toHaveBeenCalled()
    expect(shell.showItemInFolder).toHaveBeenCalled()
  })

  it('shows any file in the file manager when asked, under the same checks', async () => {
    expect(await openLocalFile({ path: 'demo.pdf', base: chat, reveal: true }, shell)).toEqual({
      ok: true,
      action: 'revealed',
    })
    expect(shell.showItemInFolder).toHaveBeenCalledWith(join(chat, 'demo.pdf'))
    expect(shell.openPath).not.toHaveBeenCalled()
    expect(await openLocalFile({ path: '../secret.pdf', base: chat, reveal: true }, shell)).toEqual({
      ok: false,
      reason: 'missing',
    })
  })

  it('finds a file named without its folder when only one fits', async () => {
    mkdirSync(join(chat, 'out', 'a'), { recursive: true })
    mkdirSync(join(chat, 'out', 'b'))
    mkdirSync(join(chat, 'node_modules'))
    writeFileSync(join(chat, 'out', 'a', 'cover.png'), 'png')
    writeFileSync(join(chat, 'node_modules', 'cover.png'), 'skipped')
    expect(await openLocalFile({ path: 'cover.png', base: chat }, shell)).toEqual({ ok: true, action: 'opened' })
    expect(shell.openPath).toHaveBeenCalledWith(join(chat, 'out', 'a', 'cover.png'))
    // Part of a name is another file.
    expect(await openLocalFile({ path: 'over.png', base: chat }, shell)).toEqual({ ok: false, reason: 'missing' })

    writeFileSync(join(chat, 'out', 'b', 'cover.png'), 'png')
    expect(await openLocalFile({ path: 'cover.png', base: chat }, shell)).toEqual({ ok: false, reason: 'ambiguous' })
    expect(await openLocalFile({ path: 'b/cover.png', base: chat }, shell)).toEqual({ ok: true, action: 'opened' })
  })

  it('finds a file outside the chat folder: by the OS index, else in the other projects', async () => {
    const other = join(dir, 'other-project')
    mkdirSync(join(other, 'art'), { recursive: true })
    const poster = join(other, 'art', 'poster.png')
    writeFileSync(poster, 'png')
    const none = { projects: () => [] }
    expect(await findLocalFile({ path: 'poster.png', base: chat }, none)).toEqual([])
    expect(await findLocalFile({ path: 'poster.png', base: chat }, { projects: () => [chat, other] })).toEqual([poster])
    expect(await findLocalFile({ path: '../other-project/art/poster.png', base: chat }, none)).toEqual([poster])

    const byName = vi.fn(async () => [
      poster,
      join(dir, 'my-poster.png'),
      '/net/evil/poster.png',
      join(dir, 'node_modules', 'poster.png'),
    ])
    expect(await findLocalFile({ path: 'art/poster.png', base: chat }, { projects: () => [], byName })).toEqual([
      poster,
    ])
    expect(byName).toHaveBeenCalledWith('poster.png')
    // A file in the chat folder wins without asking the rest of the computer.
    byName.mockClear()
    expect(await findLocalFile({ path: 'demo.pdf', base: chat }, { projects: () => [other], byName })).toEqual([
      join(chat, 'demo.pdf'),
    ])
    expect(byName).not.toHaveBeenCalled()
    // A full path is one place: nothing else stands in for it.
    expect(await findLocalFile({ path: join(chat, 'poster.png') }, { projects: () => [other], byName })).toEqual([])
    expect(await openLocalFile({ path: 'poster.png', base: chat }, shell, { projects: () => [other] })).toEqual({
      ok: true,
      action: 'opened',
    })
    expect(shell.openPath).toHaveBeenCalledWith(poster)
  })

  it('rejects a malformed request', async () => {
    expect(await openLocalFile({ path: 42 } as never, shell)).toEqual({ ok: false, reason: 'missing' })
  })

  it('reports an open the OS refused', async () => {
    shell.openPath.mockResolvedValueOnce('no app')
    expect(await openLocalFile({ path: join(chat, 'demo.pdf') }, shell)).toEqual({ ok: false, reason: 'failed' })
  })

  it('logs file names, never folders', async () => {
    await openLocalFile({ path: join(chat, 'gone.csv') }, shell)
    await openLocalFile({ path: join(chat, 'run.sh') }, shell)
    shell.openPath.mockResolvedValueOnce(`Failed to open ${join(chat, 'demo.pdf')}`)
    await openLocalFile({ path: join(chat, 'demo.pdf') }, shell)
    expect(JSON.stringify(logged)).toContain('open-failed')
    expect(JSON.stringify(logged)).not.toContain(dir)
  })
})

describe('isAllowedLocalPath', () => {
  it.each([
    ['/Users/dev/a.pdf', 'darwin', true],
    ['C:\\work\\a.pdf', 'win32', true],
    ['/work/a.pdf', 'win32', false],
    ['\\\\evil\\share\\a.pdf', 'win32', false],
    ['\\\\?\\C:\\a.pdf', 'win32', false],
    ['\\\\.\\pipe\\x', 'win32', false],
    ['//evil/a.pdf', 'darwin', false],
    ['/net/evil/a.pdf', 'darwin', false],
    ['/NET/evil/a.pdf', 'darwin', false],
    ['relative/a.pdf', 'darwin', false],
  ] as const)('%s on %s -> %s', (path, platform, ok) => {
    expect(isAllowedLocalPath(path, platform)).toBe(ok)
  })
})

describe('isMainFrameSender', () => {
  const mainFrame = {}
  const contents = { mainFrame }
  const win = { webContents: contents, isDestroyed: () => false }
  it('accepts the main window top frame only', () => {
    expect(isMainFrameSender({ sender: contents, senderFrame: mainFrame } as never, win as never)).toBe(true)
    expect(isMainFrameSender({ sender: contents, senderFrame: {} } as never, win as never)).toBe(false)
    expect(isMainFrameSender({ sender: { mainFrame }, senderFrame: mainFrame } as never, win as never)).toBe(false)
    expect(isMainFrameSender({ sender: contents, senderFrame: mainFrame } as never, null)).toBe(false)
  })
})
