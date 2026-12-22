/**
 * Removes from a completed turn's stored envelope only what its message row
 * (or the acceptance row's own key) already holds, value for value. Images are
 * most of it: the same base64 was stored twice.
 *
 * Nothing is lost. A field that differs from the message stays: the agent text
 * with context added to it, an image's file name, a handoff. So the envelope
 * can be rebuilt from what is left plus the message, and `envelopeIsWhole`
 * checks exactly that before a reclaim trusts a new file.
 */
import { isDeepStrictEqual } from 'node:util'

/** Where the removed values still are. JSON columns as stored. */
export interface EnvelopeTwin {
  threadId: string
  origin: string
  content: string
  images: string | null
  displayBody: string | null
  pillsMeta: string | null
}

type Json = Record<string, unknown>

function parseObject(json: string): Json | null {
  try {
    const value: unknown = JSON.parse(json)
    return value && typeof value === 'object' && !Array.isArray(value) ? (value as Json) : null
  } catch {
    // Not JSON: the caller leaves the row as it is.
    return null
  }
}

function parseColumn(json: string | null): unknown {
  if (json === null) return undefined
  try {
    return JSON.parse(json)
  } catch {
    // Matches nothing, so the envelope keeps its own copy.
    return undefined
  }
}

/** Whether the twin holds exactly this envelope field. */
function twinHolds(key: string, value: unknown, twin: EnvelopeTwin): boolean {
  if (key === 'threadId') return value === twin.threadId
  if (key === 'origin') return value === twin.origin
  if (key === 'providerText') return value === twin.content
  if (key === 'displayBody') return value === twin.displayBody
  if (key === 'autoTitleText') return typeof value === 'string' && [twin.content, twin.displayBody].includes(value)
  if (key === 'pillsMeta') return value !== undefined && isDeepStrictEqual(value, parseColumn(twin.pillsMeta))
  return false
}

/** The images without the data URLs the message row holds, or null when it does not hold them all. */
function imagesWithoutData(images: unknown, twin: EnvelopeTwin): Json[] | null {
  const stored = parseColumn(twin.images)
  if (!Array.isArray(images) || !Array.isArray(stored) || images.length !== stored.length) return null
  const rest: Json[] = []
  for (const [i, image] of (images as Array<Json | null>).entries()) {
    if (typeof image?.url !== 'string' || image.url !== (stored[i] as Json | null)?.url) return null
    const { url: _url, ...others } = image
    rest.push(others)
  }
  return rest
}

/** The envelope without what `twin` holds, or null when there is nothing to remove. */
export function slimEnvelope(envelopeJson: string, twin: EnvelopeTwin): string | null {
  const envelope = parseObject(envelopeJson)
  if (!envelope) return null
  const next: Json = {}
  for (const [key, value] of Object.entries(envelope)) {
    if (key === 'images') next.images = imagesWithoutData(value, twin) ?? value
    else if (!twinHolds(key, value, twin)) next[key] = value
  }
  const json = JSON.stringify(next)
  return json.length < envelopeJson.length ? json : null
}

/** Whether `next` plus `twin` still hold every value of `original`, and `next` adds none. */
export function envelopeIsWhole(original: string, next: string, twin: EnvelopeTwin): boolean {
  const before = parseObject(original)
  const after = parseObject(next)
  if (!before || !after) return false
  if (Object.keys(after).some((key) => !(key in before))) return false
  return Object.entries(before).every(([key, value]) => {
    if (!(key in after)) return twinHolds(key, value, twin)
    if (isDeepStrictEqual(after[key], value)) return true
    if (key !== 'images' || !Array.isArray(after.images)) return false
    const stored = parseColumn(twin.images)
    if (!Array.isArray(stored) || stored.length !== after.images.length) return false
    // A slimmed image has no URL. One that has another URL is a changed image.
    if (after.images.some((image) => image && typeof image === 'object' && 'url' in image)) return false
    const rebuilt = after.images.map((image: Json, i) => ({ ...image, url: (stored[i] as Json | null)?.url }))
    return isDeepStrictEqual(rebuilt, value)
  })
}
