import { imageTypeOf, isHeicType } from '@shared/image-resize'
import { createRendererLogger } from '../logger'

const log = createRendererLogger('chat:image-intake')

/** HEIC to JPEG in a worker, so a large photo does not freeze the window. */
function convertInWorker(bytes: Uint8Array): Promise<Blob> {
  const worker = new Worker(new URL('./heic.worker.ts', import.meta.url), { type: 'module' })
  return new Promise<Blob>((resolve, reject) => {
    worker.onmessage = (event: MessageEvent<{ jpeg?: Blob; error?: string }>) =>
      event.data.jpeg ? resolve(event.data.jpeg) : reject(new Error(event.data.error))
    worker.onerror = (event) => reject(new Error(event.message || 'the HEIC converter did not start'))
    worker.postMessage(bytes)
  }).finally(() => worker.terminate())
}

/** macOS converts with its own tool. Where that is missing or fails, the bundled decoder does it. */
async function heicToJpeg(file: File): Promise<BlobPart> {
  const bytes = new Uint8Array(await file.arrayBuffer())
  const native = await window.api.app.convertHeic(bytes).catch((err: unknown) => {
    log.warn('system HEIC conversion failed, using the bundled decoder', err)
    return null
  })
  return native ?? convertInWorker(bytes)
}

/**
 * A dropped, pasted or picked file as a composer image, or null when it is not
 * an image. A missing MIME type is taken from the extension, and a HEIC/HEIF
 * becomes a JPEG. A HEIC that does not convert is kept, so sending it names it
 * as unreadable.
 */
export async function toComposerImage(file: File): Promise<File | null> {
  const type = imageTypeOf(file)
  if (!type) return null
  if (isHeicType(type)) {
    try {
      const jpeg = await heicToJpeg(file)
      return new File([jpeg], file.name.replace(/\.hei[cf]$/i, '') + '.jpg', { type: 'image/jpeg' })
    } catch (err) {
      log.warn('HEIC conversion failed', { name: file.name, err })
    }
  }
  return type === file.type ? file : new File([file], file.name, { type })
}
