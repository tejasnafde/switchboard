/** Reads the picture a reply points at (shared/reply-images.ts). Only a file whose bytes are a picture is sent. */
import { promises as fs } from 'fs'
import { homedir } from 'os'
import { isAbsolute, join, resolve } from 'path'
import { isNetworkPath } from '@shared/local-file-link'
import { REPLY_IMAGE_MAX_BYTES, type ReplyImageAnswer } from '@shared/reply-images'
import { createMainLogger } from '../logger'

const log = createMainLogger('files:reply-image')

/** The type in the file's first bytes, never the one its name claims. */
function imageType(bytes: Buffer): string | null {
  if (bytes.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'image/png'
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'image/jpeg'
  const head = bytes.toString('latin1', 0, 12)
  if (/^GIF8[79]a/.test(head)) return 'image/gif'
  if (head.startsWith('RIFF') && head.endsWith('WEBP')) return 'image/webp'
  return null
}

/** `folder` is the chat's working folder, which a relative path starts from. */
export async function readReplyImage(folder: string, path: string, held?: string): Promise<ReplyImageAnswer> {
  const wanted = /^~[\\/]/.test(path) ? join(homedir(), path.slice(2)) : path
  // Touching a network path contacts a host the agent chose.
  if (isNetworkPath(wanted) || (!isAbsolute(wanted) && !folder)) return { problem: 'missing' }
  const file = resolve(folder, wanted)
  if (isNetworkPath(file)) return { problem: 'missing' }
  try {
    const stat = await fs.stat(file)
    if (!stat.isFile()) return { problem: 'missing' }
    if (stat.size > REPLY_IMAGE_MAX_BYTES) return { problem: 'too-large' }
    const version = `${stat.mtimeMs}:${stat.size}`
    if (version === held) return { version }
    const bytes = await fs.readFile(file)
    // It may have grown since the stat.
    if (bytes.length > REPLY_IMAGE_MAX_BYTES) return { problem: 'too-large' }
    const type = imageType(bytes)
    if (!type) return { problem: 'not-image' }
    return { version, url: `data:${type};base64,${bytes.toString('base64')}` }
  } catch (err) {
    log.warn('reply image not read', { code: (err as NodeJS.ErrnoException).code ?? 'error' })
    return { problem: 'missing' }
  }
}
