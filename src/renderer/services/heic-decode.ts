import libheif from 'libheif-js/libheif-wasm/libheif-bundle.mjs'

export interface DecodedImage {
  data: Uint8ClampedArray<ArrayBuffer>
  width: number
  height: number
}

/** The main image of a HEIC/HEIF file as RGBA pixels, turned upright. */
export async function decodeHeic(bytes: Uint8Array): Promise<DecodedImage> {
  const heif = await libheif()
  const images = new heif.HeifDecoder().decode(bytes)
  const image = images.find((candidate) => candidate.is_primary()) ?? images[0]
  if (!image) throw new Error('no image in the HEIC file')
  const width = image.get_width()
  const height = image.get_height()
  const target: DecodedImage = { data: new Uint8ClampedArray(width * height * 4), width, height }
  return new Promise((resolve, reject) => {
    image.display(target, (result) => (result ? resolve(target) : reject(new Error('the HEIC image did not decode'))))
  })
}
