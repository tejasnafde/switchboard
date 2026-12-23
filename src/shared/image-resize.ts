/**
 * How a client shrinks an attached image to fit the 3 MiB message limit
 * (`validateUserMessageImages`). Pure: each client supplies its own encoder
 * (desktop canvas, expo-image-manipulator, Android Bitmap), and the Android
 * port in `ImageResizePlan.kt` keeps the same numbers.
 */

/** Ceiling on the encoded data URLs of one message; the backend enforces the same. */
export const MESSAGE_IMAGE_WIRE_BUDGET = 3 * 1024 * 1024

/**
 * Longest side, in pixels, of any image sent to a provider. The Claude API
 * refuses a request with more than 20 images when one has a side over 2000 px,
 * and Claude Code keeps earlier images in the session, so one larger image
 * breaks every later turn of a long chat.
 */
export const MAX_IMAGE_LONG_SIDE = 2000

/** A PNG (a screenshot) stays PNG only while it is this small, else it becomes a JPEG. */
export const PNG_KEEP_WIRE_BYTES = 1024 * 1024

export type ResizeFormat = 'jpeg' | 'png'

export interface ResizeAttempt {
  maxSide: number
  /** 0-1; ignored for PNG. */
  quality: number
  format: ResizeFormat
}

/** Tried in order until one fits: full size first, then smaller and softer. */
export const JPEG_STEPS: readonly ResizeAttempt[] = [
  { maxSide: MAX_IMAGE_LONG_SIDE, quality: 0.85, format: 'jpeg' },
  { maxSide: 1600, quality: 0.85, format: 'jpeg' },
  { maxSide: 1280, quality: 0.75, format: 'jpeg' },
  { maxSide: 1024, quality: 0.7, format: 'jpeg' },
]

/**
 * What one image may use of the `remaining` budget when `imagesLeft` images,
 * itself included, are still to come. Without it the first photos of a pick
 * take it all and the later ones are refused.
 */
export function imageShare(remaining: number, imagesLeft: number): number {
  return Math.floor(remaining / Math.max(1, imagesLeft))
}

/**
 * The encodings to try for a source type, or null for a GIF: re-encoding
 * would drop its animation, so a GIF is sent as is or refused.
 */
export function resizeAttempts(sourceMimeType: string): readonly ResizeAttempt[] | null {
  if (sourceMimeType === 'image/gif') return null
  if (sourceMimeType === 'image/png')
    return [{ maxSide: MAX_IMAGE_LONG_SIDE, quality: 1, format: 'png' }, ...JPEG_STEPS]
  return JPEG_STEPS
}

/** Scale to at most `maxSide` on the long side, keeping the aspect ratio. Never upscales. */
export function fitWithin(
  width: number,
  height: number,
  maxSide: number,
): { width: number; height: number; scaled: boolean } {
  if (width <= 0 || height <= 0) return { width, height, scaled: false }
  const longest = Math.max(width, height)
  if (longest <= maxSide) return { width, height, scaled: false }
  const ratio = maxSide / longest
  return {
    width: Math.max(1, Math.round(width * ratio)),
    height: Math.max(1, Math.round(height * ratio)),
    scaled: true,
  }
}

export function mimeTypeOf(format: ResizeFormat): string {
  return format === 'png' ? 'image/png' : 'image/jpeg'
}

/** Length of `data:<mime>;base64,<data>` for `byteLength` raw bytes. */
export function dataUrlWireBytes(mimeType: string, byteLength: number): number {
  return `data:${mimeType};base64,`.length + 4 * Math.ceil(byteLength / 3)
}

/** Whether an encoded attempt is good enough to keep. */
export function attemptFits(attempt: ResizeAttempt, wireBytes: number, remaining: number): boolean {
  const ceiling = attempt.format === 'png' ? Math.min(PNG_KEEP_WIRE_BYTES, remaining) : remaining
  return wireBytes <= ceiling
}

export type ResizeOutcome<T> =
  | { ok: true; result: T; attempt: ResizeAttempt }
  | { ok: false; reason: 'too-large' | 'over-message-budget' }

/**
 * Try each attempt until one fits this image's `share`; the last, smallest one
 * may use all that is `remaining` of the message's budget.
 * `too-large` means the image does not fit even alone; `over-message-budget`
 * means it would have fit an empty message but not what is left of this one.
 */
export async function shrinkToBudget<T>(
  attempts: readonly ResizeAttempt[],
  remaining: number,
  encode: (attempt: ResizeAttempt) => Promise<{ result: T; wireBytes: number }>,
  share = remaining,
): Promise<ResizeOutcome<T>> {
  let smallest = Infinity
  for (const [i, attempt] of attempts.entries()) {
    const { result, wireBytes } = await encode(attempt)
    if (attemptFits(attempt, wireBytes, i === attempts.length - 1 ? remaining : share))
      return { ok: true, result, attempt }
    if (attempt.format === 'jpeg') smallest = Math.min(smallest, wireBytes)
  }
  return { ok: false, reason: smallest <= MESSAGE_IMAGE_WIRE_BUDGET ? 'over-message-budget' : 'too-large' }
}

/** A GIF (or any image sent unchanged) either fits what is left, or is refused with the reason. */
export function sendAsIs(
  wireBytes: number,
  remaining: number,
  longestSide = 0,
): 'ok' | 'over-message-budget' | 'gif-too-large' | 'gif-too-wide' {
  if (longestSide > MAX_IMAGE_LONG_SIDE) return 'gif-too-wide'
  if (wireBytes <= remaining) return 'ok'
  return wireBytes <= MESSAGE_IMAGE_WIRE_BUDGET ? 'over-message-budget' : 'gif-too-large'
}

export type ImageRefusal =
  | 'too-large'
  | 'over-message-budget'
  | 'gif-too-large'
  | 'gif-too-wide'
  | 'unreadable'
  | 'unsupported-type'

function mib(bytes: number): string {
  return `${(bytes / (1024 * 1024)).toFixed(0)} MB`
}

/** One line naming the image and why it was not attached. */
export function imageRefusalMessage(name: string, reason: ImageRefusal): string {
  const budget = mib(MESSAGE_IMAGE_WIRE_BUDGET)
  switch (reason) {
    case 'too-large':
      return `${name} is still over ${budget} after shrinking it to ${JPEG_STEPS[JPEG_STEPS.length - 1].maxSide} px`
    case 'over-message-budget':
      return `${name} did not fit: the images in one message can total at most ${budget}`
    case 'gif-too-large':
      return `${name} is a GIF over ${budget}; GIFs are sent unchanged to keep their animation`
    case 'gif-too-wide':
      return `${name} is a GIF over ${MAX_IMAGE_LONG_SIDE} px on its long side; GIFs are sent unchanged to keep their animation`
    case 'unsupported-type':
      return `${name} must be PNG, JPEG, WebP, or GIF`
    case 'unreadable':
      return `${name} could not be read`
  }
}

const EXTENSION_TYPES: Record<string, string> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  webp: 'image/webp',
  gif: 'image/gif',
  heic: 'image/heic',
  heif: 'image/heif',
}

/**
 * The image type of a file: its MIME type, or the one its extension names
 * when the MIME type is missing or generic (a drag from another app can
 * carry none). Empty when it is not an image.
 */
export function imageTypeOf(file: { type: string; name: string }): string {
  if (file.type.startsWith('image/')) return file.type
  if (file.type && file.type !== 'application/octet-stream') return ''
  return EXTENSION_TYPES[file.name.split('.').pop()?.toLowerCase() ?? ''] ?? ''
}

/** HEIC and HEIF (iPhone photos): no Chromium decodes them, so they are converted to JPEG first. */
export function isHeicType(mimeType: string): boolean {
  return mimeType === 'image/heic' || mimeType === 'image/heif'
}
