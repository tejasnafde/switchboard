/** A picture an agent put in a reply: what the backend reads, and what a client keeps. */
import { mkdirSync, mkdtempSync, rmSync, truncateSync, utimesSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { readReplyImage } from '../../src/main/files/reply-image'
import { REPLY_IMAGE_MAX_BYTES, ReplyImageCache, replyImageName } from '../../src/shared/reply-images'

const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from('rest')])
const url = `data:image/png;base64,${PNG.toString('base64')}`

describe('readReplyImage', () => {
  let dir: string
  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), 'sb-reply-image-'))
    mkdirSync(join(dir, 'chat'))
    writeFileSync(join(dir, 'chat', 'shot.png'), PNG)
    writeFileSync(join(dir, 'outside.png'), PNG)
    writeFileSync(join(dir, 'secret.png'), 'TOKEN=1')
    writeFileSync(join(dir, 'huge.png'), PNG)
    truncateSync(join(dir, 'huge.png'), REPLY_IMAGE_MAX_BYTES + 1)
  })
  afterAll(() => rmSync(dir, { recursive: true, force: true }))

  it('reads a picture in the chat folder and one elsewhere', async () => {
    expect(await readReplyImage(join(dir, 'chat'), 'shot.png')).toMatchObject({ url })
    expect(await readReplyImage(join(dir, 'chat'), join(dir, 'outside.png'))).toMatchObject({ url })
  })

  it('sends only pictures, whatever the name says, and none past the cap', async () => {
    expect(await readReplyImage(dir, 'secret.png')).toEqual({ problem: 'not-image' })
    expect(await readReplyImage(dir, 'huge.png')).toEqual({ problem: 'too-large' })
    expect(await readReplyImage(dir, 'chat')).toEqual({ problem: 'missing' })
    expect(await readReplyImage(dir, 'gone.png')).toEqual({ problem: 'missing' })
    expect(await readReplyImage(dir, '//evil/share/x.png')).toEqual({ problem: 'missing' })
    expect(await readReplyImage('', 'shot.png')).toEqual({ problem: 'missing' })
  })

  it('leaves the bytes out while the file is the one the client holds', async () => {
    const file = join(dir, 'chat', 'shot.png')
    const first = await readReplyImage(dir, file)
    if ('problem' in first) throw new Error(first.problem)
    expect(await readReplyImage(dir, file, first.version)).toEqual({ version: first.version })
    utimesSync(file, new Date(1), new Date(1))
    expect(await readReplyImage(dir, file, first.version)).toMatchObject({ url })
  })
})

describe('ReplyImageCache', () => {
  it('asks with the version it holds and draws the kept picture when unchanged', async () => {
    const cache = new ReplyImageCache()
    const ask = vi.fn().mockResolvedValueOnce({ version: '1', url: 'a' }).mockResolvedValueOnce({ version: '1' })
    expect(await cache.load('chat', '/s.png', ask)).toEqual({ url: 'a' })
    expect(await cache.load('chat', '/s.png', ask)).toEqual({ url: 'a' })
    expect(ask.mock.calls).toEqual([[undefined], ['1']])
    expect(cache.peek('other', '/s.png')).toBeUndefined()
    expect(await cache.load('chat', '/s.png', async () => ({ problem: 'missing' }))).toEqual({ problem: 'missing' })
    expect(cache.peek('chat', '/s.png')).toBeUndefined()
  })
})

it('names a picture by its alt text, else its file', () => {
  expect(replyImageName('Login', '/a/b.png')).toBe('Login')
  expect(replyImageName(' ', 'C:\\out\\b.png')).toBe('b.png')
})
