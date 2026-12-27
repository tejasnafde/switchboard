import { readFileSync } from 'fs'
import { describe, expect, it } from 'vitest'
import { decodeHeic } from '../../src/renderer/services/heic-decode'

describe('decodeHeic', () => {
  it('decodes a photo stored on its side upright', async () => {
    // Stored 320x240 (red, green / blue, yellow) with a quarter turn, as an iPhone stores a portrait photo.
    const image = await decodeHeic(new Uint8Array(readFileSync('tests/fixtures/portrait-photo.heic')))
    expect([image.width, image.height]).toEqual([240, 320])
    const near = (x: number, y: number, rgb: number[]) => {
      const at = (y * image.width + x) * 4
      rgb.forEach((value, i) => expect(Math.abs(image.data[at + i] - value)).toBeLessThan(8))
    }
    near(20, 20, [40, 70, 220])
    near(220, 20, [220, 40, 40])
    near(20, 300, [230, 200, 40])
    near(220, 300, [40, 180, 60])
  })

  it('refuses a file that is not a HEIC', async () => {
    await expect(decodeHeic(new Uint8Array([1, 2, 3, 4]))).rejects.toThrow('no image in the HEIC file')
  })
})
