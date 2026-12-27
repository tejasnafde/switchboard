/** A device's screen as an image on the chat's composer. It leaves this computer only when the message is sent. */
import type { DeviceInfo } from '@shared/device-panel'
import { useDraftStore } from '../stores/draft-store'

const RING_PX = 28

/** `at`: a point to mark, 0 to 1. Its place in device pixels also goes into the message, so the agent can tap there. */
export async function deviceScreenToDraft(
  sessionId: string,
  device: Pick<DeviceInfo, 'id' | 'name'>,
  at?: { x: number; y: number },
): Promise<void> {
  const shot = await window.api.devices.capture(device.id)
  let blob = new Blob([new Uint8Array(shot.png)], { type: 'image/png' })
  if (at) {
    // The right and bottom edges are 1, one past the last pixel.
    const x = Math.min(Math.round(at.x * shot.width), shot.width - 1)
    const y = Math.min(Math.round(at.y * shot.height), shot.height - 1)
    blob = await withRing(blob, x, y)
    useDraftStore.getState().appendDraft(sessionId, `On ${device.name}, at x ${x}, y ${y}: `)
  }
  const file = new File([blob], `${device.name} screen${at ? ', marked' : ''}.png`, { type: 'image/png' })
  useDraftStore
    .getState()
    .addImages(sessionId, [{ id: crypto.randomUUID(), file, previewUrl: URL.createObjectURL(file) }])
}

async function withRing(png: Blob, x: number, y: number): Promise<Blob> {
  const image = await createImageBitmap(png)
  const canvas = new OffscreenCanvas(image.width, image.height)
  const ctx = canvas.getContext('2d')
  if (!ctx) throw new Error('The picture could not be marked.')
  ctx.drawImage(image, 0, 0)
  // 28 px on a screen shown about 360 px wide, whatever the device's own resolution.
  const scale = Math.max(1, Math.min(image.width, image.height) / 360)
  ctx.strokeStyle = '#ff2d20'
  ctx.lineWidth = 3 * scale
  ctx.beginPath()
  ctx.arc(x, y, (RING_PX / 2) * scale, 0, Math.PI * 2)
  ctx.stroke()
  image.close()
  return canvas.convertToBlob({ type: 'image/png' })
}
