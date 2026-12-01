/** Transcript copies are copy-on-write clones where the platform can make one. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>()
  return { ...actual, execFile: vi.fn(actual.execFile), execFileSync: vi.fn(actual.execFileSync) }
})
vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>()
  return { ...actual, copyFileSync: vi.fn(actual.copyFileSync) }
})
vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>()
  return { ...actual, copyFile: vi.fn(actual.copyFile) }
})
import { execFile, execFileSync } from 'node:child_process'
import { constants, copyFileSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { copyFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { cloneFile, cloneFileSync } from '../../src/main/files/clone-file'
import { clearJsonlCache, loadJsonlCached } from '../../src/main/agent/jsonl-cache'
import { compareJsonlTranscripts } from '../../src/main/provider/transcript-compatibility'

const line = (uuid: string, text: string) =>
  JSON.stringify({
    type: 'assistant',
    uuid,
    timestamp: '2026-01-01T00:00:00Z',
    message: { role: 'assistant', content: [{ type: 'text', text }] },
  }) + '\n'

const realPlatform = process.platform
const setPlatform = (value: string) => Object.defineProperty(process, 'platform', { value })

describe('cloneFile', () => {
  let dir: string
  let src: string
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'sb-clone-file-'))
    src = join(dir, 'src.jsonl')
    writeFileSync(src, line('a', 'one') + line('b', 'two'))
    vi.mocked(execFile).mockClear()
    vi.mocked(execFileSync).mockClear()
    vi.mocked(copyFile).mockClear()
    vi.mocked(copyFileSync).mockClear()
    clearJsonlCache()
  })
  afterEach(() => {
    setPlatform(realPlatform)
    rmSync(dir, { recursive: true, force: true })
  })

  it('passes FICLONE and EXCL to copyFile off macOS', async () => {
    setPlatform('linux')
    await cloneFile(src, join(dir, 'a.jsonl'))
    cloneFileSync(src, join(dir, 'b.jsonl'))
    const flags = constants.COPYFILE_EXCL | constants.COPYFILE_FICLONE
    expect(vi.mocked(copyFile).mock.calls[0]?.[2]).toBe(flags)
    expect(vi.mocked(copyFileSync).mock.calls[0]?.[2]).toBe(flags)
    expect(execFile).not.toHaveBeenCalled()
    expect(execFileSync).not.toHaveBeenCalled()
  })

  it('runs cp -c on macOS, since libuv does not clone there', async () => {
    setPlatform('darwin')
    vi.mocked(execFile).mockImplementationOnce(((_cmd: string, _args: string[], cb: (err: Error | null) => void) =>
      cb(null)) as unknown as typeof execFile)
    vi.mocked(execFileSync).mockImplementationOnce(() => Buffer.alloc(0))
    await cloneFile(src, join(dir, 'a.jsonl'))
    cloneFileSync(src, join(dir, 'b.jsonl'))
    expect(vi.mocked(execFile).mock.calls[0]?.slice(0, 2)).toEqual(['/bin/cp', ['-c', '-n', src, join(dir, 'a.jsonl')]])
    expect(vi.mocked(execFileSync).mock.calls[0]?.slice(0, 2)).toEqual([
      '/bin/cp',
      ['-c', '-n', src, join(dir, 'b.jsonl')],
    ])
    expect(copyFile).not.toHaveBeenCalled()
    expect(copyFileSync).not.toHaveBeenCalled()
  })

  it('falls back to a full copy when cp fails', async () => {
    setPlatform('darwin')
    const fail = () => {
      throw new Error('clonefile: not supported')
    }
    vi.mocked(execFile).mockImplementationOnce(((_cmd: string, _args: string[], cb: (err: Error | null) => void) =>
      cb(new Error('clonefile: not supported'))) as unknown as typeof execFile)
    vi.mocked(execFileSync).mockImplementationOnce(fail)
    await cloneFile(src, join(dir, 'a.jsonl'))
    cloneFileSync(src, join(dir, 'b.jsonl'))
    expect(readFileSync(join(dir, 'a.jsonl'), 'utf8')).toBe(readFileSync(src, 'utf8'))
    expect(readFileSync(join(dir, 'b.jsonl'), 'utf8')).toBe(readFileSync(src, 'utf8'))
    expect(copyFile).toHaveBeenCalledTimes(1)
    expect(copyFileSync).toHaveBeenCalledTimes(1)
  })

  it('never replaces an existing file', async () => {
    const dst = join(dir, 'taken.jsonl')
    writeFileSync(dst, 'keep\n')
    await expect(cloneFile(src, dst)).rejects.toMatchObject({ code: 'EEXIST' })
    expect(() => cloneFileSync(src, dst)).toThrow(/EEXIST/)
    expect(readFileSync(dst, 'utf8')).toBe('keep\n')
  })

  it('makes a copy that the transcript checks treat as its own file', async () => {
    const clone = join(dir, 'clone.jsonl')
    await cloneFile(src, clone)
    expect(statSync(clone).ino).not.toBe(statSync(src).ino)
    expect((await compareJsonlTranscripts(src, clone)).kind).toBe('equal')

    expect((await loadJsonlCached(src, 'claude-code'))?.map((m) => m.id)).toEqual(['a', 'b'])
    writeFileSync(clone, readFileSync(clone, 'utf8') + line('c', 'three'), { flag: 'w' })
    expect((await loadJsonlCached(clone, 'claude-code'))?.map((m) => m.id)).toEqual(['a', 'b', 'c'])
    expect((await loadJsonlCached(src, 'claude-code'))?.map((m) => m.id)).toEqual(['a', 'b'])
  })
})
