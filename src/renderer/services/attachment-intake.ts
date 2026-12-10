import { imageTypeOf, isHeicType } from '@shared/image-resize'
import { USER_MESSAGE_IMAGE_TYPES } from '@shared/provider-events'
import { MAX_ATTACHMENT_BYTES, MAX_UPLOAD_ATTACHMENT_BYTES } from '@shared/attachments'

export {
  attachmentLabel,
  LARGE_PASTE_BYTES,
  MAX_ATTACHMENT_BYTES,
  MAX_UPLOAD_ATTACHMENT_BYTES,
} from '@shared/attachments'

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
/** The reason on a dropped folder in a chat on a remote machine. */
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
  maxFileBytes: number = MAX_ATTACHMENT_BYTES,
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
    } else if (file.size > maxFileBytes) {
      out.refused.push({
        name: file.name,
        reason: `${megabytes(file.size)}, over the ${megabytes(maxFileBytes)} limit`,
        file,
      })
    } else {
      out.files.push(file)
    }
  }
  return out
}

const BASE64_CHUNK_BYTES = 8 * 1024

/** Encode bytes to base64 in chunks so 10 MB uploads never overflow the call stack. */
export function bytesToBase64(bytes: Uint8Array): string {
  const chunks: string[] = []
  for (let offset = 0; offset < bytes.byteLength; offset += BASE64_CHUNK_BYTES) {
    const slice = bytes.subarray(offset, offset + BASE64_CHUNK_BYTES)
    chunks.push(String.fromCharCode.apply(null, slice as unknown as number[]))
  }
  return btoa(chunks.join(''))
}

/** True when any attached file/folder pill was saved on a different machine than `machineId`. */
export function hasMismatchedMachineAttachment(
  pills: ReadonlyArray<{ attached?: boolean; machineId?: string }>,
  machineId: string,
): boolean {
  return pills.some((pill) => pill.attached && (pill.machineId ?? 'local') !== machineId)
}

export interface SavedMachineAttachment {
  path: string
  size: number
  pages?: number
  machineId: string
}

export interface AttachmentSaveIo {
  saveLocal: (input: { name: string; sourcePath?: string; bytes?: Uint8Array }) => Promise<{
    path: string
    size: number
    pages?: number
  }>
  uploadRemote: (
    machineId: string,
    input: { name: string; data: string },
  ) => Promise<{ path: string; size: number; pages?: number }>
}

/**
 * Save a composer attachment on `machineId`: locally by path/bytes, or on a
 * remote machine by base64 upload over `app:upload-attachment`.
 */
export async function saveAttachmentForMachine(
  machineId: string,
  input: { name: string; sourcePath?: string; bytes?: Uint8Array; readBytes?: () => Promise<Uint8Array> },
  io: AttachmentSaveIo,
): Promise<SavedMachineAttachment> {
  if (machineId === 'local') {
    const saved = await io.saveLocal(
      input.sourcePath
        ? { name: input.name, sourcePath: input.sourcePath }
        : { name: input.name, bytes: input.bytes ?? (await input.readBytes?.()) ?? new Uint8Array() },
    )
    return { ...saved, machineId: 'local' }
  }
  const bytes = input.bytes ?? (await input.readBytes?.()) ?? new Uint8Array()
  if (bytes.byteLength > MAX_UPLOAD_ATTACHMENT_BYTES) {
    throw new Error(`${input.name} is over the ${megabytes(MAX_UPLOAD_ATTACHMENT_BYTES)} limit`)
  }
  const saved = await io.uploadRemote(machineId, { name: input.name, data: bytesToBase64(bytes) })
  return { ...saved, machineId }
}
