/** Draws a device's H.264 packets on a canvas. A gap or an error waits for the next key frame and asks for one. */
import { createRendererLogger } from '../logger'

const log = createRendererLogger('device:decoder')
/** Frames behind before the rest is dropped: a late picture is worse than a gap. */
const MAX_BEHIND = 8

export class DeviceDecoder {
  private decoder: VideoDecoder | null = null
  private config: VideoDecoderConfig | null = null
  private waitingForKey = true

  constructor(
    private readonly canvas: HTMLCanvasElement,
    private readonly onFrame: (width: number, height: number) => void,
    private readonly askForKey: () => void,
  ) {}

  configure(codec: string, description?: Uint8Array): void {
    // A hardware decoder may hold several frames back when the stream does not say that they come in
    // order (many phones do not), so the last frame of a still screen never shows. Software holds none.
    this.config = {
      codec,
      optimizeForLatency: true,
      hardwareAcceleration: 'prefer-software',
      ...(description ? { description } : {}),
    }
    this.restart()
  }

  decode(key: boolean, timestamp: number, data: Uint8Array): void {
    const decoder = this.decoder
    if (!decoder || decoder.state !== 'configured') return
    if (!key && !this.waitingForKey && decoder.decodeQueueSize > MAX_BEHIND) {
      this.waitingForKey = true
      this.askForKey()
    }
    if (this.waitingForKey && !key) return
    this.waitingForKey = false
    decoder.decode(new EncodedVideoChunk({ type: key ? 'key' : 'delta', timestamp, data }))
  }

  close(): void {
    this.config = null
    if (this.decoder && this.decoder.state !== 'closed') this.decoder.close()
    this.decoder = null
  }

  private restart(): void {
    if (this.decoder && this.decoder.state !== 'closed') this.decoder.close()
    this.waitingForKey = true
    if (!this.config) return
    const decoder = new VideoDecoder({
      output: (frame) => {
        const { displayWidth: width, displayHeight: height } = frame
        if (this.canvas.width !== width || this.canvas.height !== height) {
          this.canvas.width = width
          this.canvas.height = height
        }
        this.canvas.getContext('2d')?.drawImage(frame, 0, 0, width, height)
        frame.close()
        this.onFrame(width, height)
      },
      error: (err) => {
        if (this.decoder !== decoder) return
        log.warn('the device video did not decode, starting again', err)
        this.restart()
        this.askForKey()
      },
    })
    this.decoder = decoder
    decoder.configure(this.config)
  }
}
