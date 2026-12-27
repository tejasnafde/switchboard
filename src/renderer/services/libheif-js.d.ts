/** The part of libheif-js we use; its own types leave out the JS decoder. */
declare module 'libheif-js/libheif-wasm/libheif-bundle.mjs' {
  interface HeifImage {
    is_primary(): boolean
    get_width(): number
    get_height(): number
    display<T extends { data: Uint8ClampedArray; width: number; height: number }>(
      target: T,
      done: (result: T | null) => void,
    ): void
  }
  const libheif: () => Promise<{ HeifDecoder: new () => { decode(bytes: Uint8Array): HeifImage[] } }>
  export default libheif
}
