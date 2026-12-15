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

const { openLocalFile, isAllowedLocalPath, isMainFrameSender } = await import('../../src/main/files/open-local-file')

const dir = realpathSync(mkdtempSync(join(tmpdir(), 'sb-open-local-')))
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
    expect(shell.openPath).not.toHaveBeenCalled()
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
    shell.openPath.mockResolvedValueOnce('no app')
    await openLocalFile({ path: join(chat, 'demo.pdf') }, shell)
    expect(logged.length).toBeGreaterThan(0)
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
