import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('electron', () => ({ shell: {}, ipcMain: {} }))

const { openLocalFile } = await import('../../src/main/files/open-local-file')

const dir = mkdtempSync(join(tmpdir(), 'sb-open-local-'))
afterAll(() => rmSync(dir, { recursive: true, force: true }))
writeFileSync(join(dir, 'demo.pdf'), 'pdf')
writeFileSync(join(dir, 'run.sh'), 'echo hi')
writeFileSync(join(dir, 'tool'), 'binary')
chmodSync(join(dir, 'tool'), 0o755)
mkdirSync(join(dir, 'Thing.app'))
symlinkSync(join(dir, 'Thing.app'), join(dir, 'looks-like.pdf'))

const shell = { openPath: vi.fn(async () => ''), showItemInFolder: vi.fn() }
beforeEach(() => {
  shell.openPath.mockClear()
  shell.showItemInFolder.mockClear()
})

describe('openLocalFile', () => {
  it('opens an existing document with the default app', async () => {
    expect(await openLocalFile({ path: join(dir, 'demo.pdf') }, shell)).toEqual({ ok: true, action: 'opened' })
    expect(shell.openPath).toHaveBeenCalledWith(expect.stringMatching(/demo\.pdf$/))
  })

  it('resolves a relative path against the chat folder', async () => {
    expect(await openLocalFile({ path: './demo.pdf', base: dir }, shell)).toEqual({ ok: true, action: 'opened' })
  })

  it('refuses a file that does not exist', async () => {
    expect(await openLocalFile({ path: join(dir, 'gone.csv') }, shell)).toEqual({ ok: false, reason: 'missing' })
    expect(await openLocalFile({ path: 'demo.pdf' }, shell)).toEqual({ ok: false, reason: 'missing' })
    expect(shell.openPath).not.toHaveBeenCalled()
  })

  it.each(['run.sh', 'Thing.app', 'looks-like.pdf', ...(process.platform === 'win32' ? [] : ['tool'])])(
    'reveals %s instead of running it',
    async (name) => {
      expect(await openLocalFile({ path: join(dir, name) }, shell)).toEqual({ ok: true, action: 'revealed' })
      expect(shell.openPath).not.toHaveBeenCalled()
      expect(shell.showItemInFolder).toHaveBeenCalled()
    },
  )

  it('rejects a malformed request', async () => {
    expect(await openLocalFile({ path: 42 } as never, shell)).toEqual({ ok: false, reason: 'missing' })
  })

  it('reports an open the OS refused', async () => {
    shell.openPath.mockResolvedValueOnce('no app')
    expect(await openLocalFile({ path: join(dir, 'demo.pdf') }, shell)).toEqual({ ok: false, reason: 'failed' })
  })
})
