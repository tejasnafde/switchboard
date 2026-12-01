import { imageTypeOf, isHeicType } from '@shared/image-resize'
import { USER_MESSAGE_IMAGE_TYPES } from '@shared/provider-events'
import { MAX_ATTACHMENT_BYTES } from '@shared/attachments'

export { attachmentLabel, LARGE_PASTE_BYTES } from '@shared/attachments'

/** Largest source image the composer takes; it is shrunk to the message budget at send. */
export const MAX_IMAGE_BYTES = 20 * 1024 * 1024

/**
 * A file the composer did not attach, and why in short form ("62 MB, over the
 * 50 MB limit"). Shown as a tile in the attachments row. `file` is kept so the
 * tile can show its preview, and `retry` marks a save failure Retry can re-run.
 */
export interface AttachmentRefusal {
  name: string
  reason: string
  file?: File
  retry?: boolean
}

/** The reason on a tile whose save failed; the tile adds Retry. */
export const UPLOAD_FAILED = 'Upload failed'
/** The reason on a file or folder dropped into a chat on a remote machine. */
export const ONLY_ON_THIS_MAC = 'Only on this Mac'

const SUPPORTED_IMAGES: readonly string[] = USER_MESSAGE_IMAGE_TYPES

function megabytes(bytes: number): string {
  return `${Math.ceil(bytes / (1024 * 1024))} MB`
}

/** `image/tiff` -> `TIFF`. */
function imageFormat(type: string): string {
  return type.slice('image/'.length).split('+')[0].toUpperCase()
}

/**
 * Split dropped, pasted or picked files into images (sent inline), files
 * (saved and sent as a path), folders (sent as a path) and refusals that name
 * each file. An SVG goes as a file: no provider takes it as an image.
 */
export function sortAttachments(
  files: File[],
  isFolder: (file: File) => boolean = () => false,
): { images: File[]; files: File[]; folders: File[]; refused: AttachmentRefusal[] } {
  const out = { images: [] as File[], files: [] as File[], folders: [] as File[], refused: [] as AttachmentRefusal[] }
  for (const file of files) {
    // HEIC/HEIF counts as an image: the intake converts it to JPEG.
    const type = imageTypeOf(file)
    if (isFolder(file)) {
      out.folders.push(file)
    } else if (SUPPORTED_IMAGES.includes(type) || isHeicType(type)) {
      if (file.size > MAX_IMAGE_BYTES)
        out.refused.push({
          name: file.name,
          reason: `${megabytes(file.size)}, over the ${megabytes(MAX_IMAGE_BYTES)} image limit`,
          file,
        })
      else out.images.push(file)
    } else if (type.startsWith('image/') && type !== 'image/svg+xml') {
      out.refused.push({
        name: file.name,
        reason: `${imageFormat(type)} is not supported, use PNG, JPEG, WebP, GIF or HEIC`,
        file,
      })
    } else if (file.size > MAX_ATTACHMENT_BYTES) {
      out.refused.push({
        name: file.name,
        reason: `${megabytes(file.size)}, over the ${megabytes(MAX_ATTACHMENT_BYTES)} limit`,
        file,
      })
    } else {
      out.files.push(file)
    }
  }
  return out
}
