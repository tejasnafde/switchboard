import { decodeHeic } from './heic-decode'

/** One HEIC in, one JPEG blob (or an error text) out. The caller ends the worker, which frees the decoder's memory. */
self.onmessage = async (event: MessageEvent<Uint8Array>) => {
  try {
    const { data, width, height } = await decodeHeic(event.data)
    const canvas = new OffscreenCanvas(width, height)
    const context = canvas.getContext('2d')
    if (!context) throw new Error('no canvas for the HEIC image')
    // ponytail: read as sRGB, so a Display P3 photo looks slightly muted; tag the canvas if that ever matters.
    context.putImageData(new ImageData(data, width, height), 0, 0)
    self.postMessage({ jpeg: await canvas.convertToBlob({ type: 'image/jpeg', quality: 0.9 }) })
  } catch (err) {
    self.postMessage({ error: String(err) })
  }
}
