/**
 * The video helper: one child process that captures a device's screen as H.264
 * and takes touches, for the one device on screen.
 *
 * It listens on 127.0.0.1 behind a random token. That token also opens a
 * command route in the helper, so it stays in this process: the window gets
 * video and sends input over IPC, and no agent tool ever carries it.
 */
import { execFile, spawn, type ChildProcess } from 'node:child_process'
import { writeFileSync } from 'node:fs'
import { mkdir, readFile, rm } from 'node:fs/promises'
import { createServer } from 'node:net'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { WebSocket } from 'ws'
import type { DeviceInput, DeviceStreamMessage, DeviceStreamShape } from '@shared/device-panel'
import { createMainLogger } from '../logger'
import { windowsCommandPs } from '../windows-ps'
import type { FoundDevice } from './platform'
import { AvccDemuxer, androidInput, avcCodec, iosInput, parseScreenPacket, scanAccessUnit } from './stream-codec'

const log = createMainLogger('devices:hub')
const execFileP = promisify(execFile)

const START_TIMEOUT_MS = 30_000
const STOP_GRACE_MS = 3_000
const FIRST_FRAME_TIMEOUT_MS = 15_000
const RETRY_MS = 1_000
const MAX_RETRIES = 3

export interface HubEndpoint {
  port: number
  token: string
}

export function hubArgs(entry: string, port: number, device: FoundDevice, shape: DeviceStreamShape): string[] {
  return [
    entry,
    '--port',
    String(port),
    '--host',
    '127.0.0.1',
    '--require-token',
    '--hide-sidebar',
    '--hide-boot-device',
    '--platform',
    device.kind === 'ios-simulator' ? 'ios' : 'android',
    '--single-device',
    device.address!,
    '--transport',
    'h264',
    '--max-dimension',
    String(shape.maxSide),
    '--video-fps',
    String(shape.fps),
    '--video-bitrate',
    String(shape.bitrate),
    // A phone's own encoder. An emulator keeps the helper's default, which needs ffmpeg.
    ...(device.kind === 'android-phone' ? ['--stream-source', 'scrcpy'] : []),
  ]
}

export function freeLoopbackPort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer()
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const address = server.address()
      const port = typeof address === 'object' && address ? address.port : 0
      server.close(() => resolve(port))
    })
  })
}

export class HubProcess {
  private child: ChildProcess | null = null
  private readonly pidFile: string
  private stops = 0

  constructor(private readonly stateDir: string) {
    this.pidFile = join(stateDir, 'hub-process.json')
  }

  get pid(): number | null {
    return this.child?.pid ?? null
  }

  /** Starts the helper and answers once it takes requests. `onExit` runs when it ends by itself. */
  async start(
    entry: string,
    device: FoundDevice,
    env: NodeJS.ProcessEnv,
    shape: DeviceStreamShape,
    onExit: () => void,
  ): Promise<HubEndpoint> {
    await this.stop()
    const stops = this.stops
    await mkdir(this.stateDir, { recursive: true, mode: 0o700 })
    await this.reapLeftover()
    const port = await freeLoopbackPort()
    if (this.stops !== stops) throw new Error('The video helper was stopped before it started.')
    const child = spawn(process.execPath, hubArgs(entry, port, device, shape), {
      cwd: this.stateDir,
      env: { ...env, EXPO_DEVICE_HUB_STATE_DIR: this.stateDir },
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    })
    this.child = child
    // At once: an app that ends while the helper starts can still find it next time.
    writeFileSync(this.pidFile, JSON.stringify({ pid: child.pid, entry }), { mode: 0o600 })
    let output = ''
    child.stderr!.on('data', (chunk: Buffer) => log.debug('helper', redactToken(chunk.toString('utf8').trim())))
    child.once('exit', (code) => {
      log.info('video helper ended', { code })
      if (this.child !== child) return
      this.child = null
      onExit()
    })
    try {
      const token = await new Promise<string>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('The video helper did not start in time.')), START_TIMEOUT_MS)
        const settle = (done: () => void): void => {
          clearTimeout(timer)
          done()
        }
        child.once('error', (err) => settle(() => reject(err)))
        child.once('exit', () => settle(() => reject(new Error('The video helper stopped while it started.'))))
        child.stdout!.on('data', (chunk: Buffer) => {
          if (output.length > 64_000) return
          output += chunk.toString('utf8')
          const found = /[?&]token=([\w.~-]+)\s/.exec(output)
          if (found) settle(() => resolve(found[1]))
        })
      })
      // The helper writes its token here for its own command line, which nothing of ours uses.
      await rm(join(this.stateDir, `server-${port}.json`), { force: true })
      return { port, token }
    } catch (err) {
      await this.stop()
      throw err
    }
  }

  /** Also ends a helper that is still starting. */
  async stop(): Promise<void> {
    this.stops++
    const child = this.child
    if (!child) return
    this.child = null
    if (child.exitCode === null && child.signalCode === null) {
      await new Promise<void>((resolve) => {
        const force = setTimeout(() => child.kill('SIGKILL'), STOP_GRACE_MS)
        child.once('exit', () => {
          clearTimeout(force)
          resolve()
        })
        // Not running at all (a failed spawn) never emits an exit.
        if (!child.kill('SIGTERM')) {
          clearTimeout(force)
          resolve()
        }
      })
    }
    await rm(this.pidFile, { force: true })
  }

  /** A crash of the app leaves its helper running. The pid counts only while it still runs our file. */
  private async reapLeftover(): Promise<void> {
    try {
      const { pid, entry } = JSON.parse(await readFile(this.pidFile, 'utf8')) as { pid: number; entry: string }
      const command =
        process.platform === 'win32'
          ? (await windowsCommandPs()).split('\n').find((line) => line.startsWith(`${pid} `))
          : (await execFileP('ps', ['-ww', '-o', 'command=', '-p', String(pid)])).stdout
      if (!command?.includes(entry)) return
      process.kill(pid, 'SIGTERM')
      log.info('stopped a video helper left by an earlier run', { pid })
    } catch (err) {
      // No file, or no such process.
      log.debug('no leftover video helper', err instanceof Error ? err.message.split('\n')[0] : err)
    }
  }
}

function redactToken(text: string): string {
  return text.replace(/token=[\w.~-]+/g, 'token=...').slice(0, 500)
}

export interface DeviceStream {
  input(input: DeviceInput): void
  /** Turn a simulator to its next orientation; false for Android, which adb turns. */
  rotate(): boolean
  close(): void
}

/** A simulator's frames carry no time. The decoder only needs one that grows. */
const IOS_TIMESTAMP_FPS = 30
const IOS_ORIENTATIONS = ['portrait', 'landscape_left', 'portrait_upside_down', 'landscape_right']

/** One device's video and input over the running helper, as messages for the window. */
export function openDeviceStream(
  hub: HubEndpoint,
  device: FoundDevice,
  emit: (message: DeviceStreamMessage) => void,
): DeviceStream {
  const ios = device.kind === 'ios-simulator'
  const id = encodeURIComponent(device.address!)
  const base = `127.0.0.1:${hub.port}/vendor/${ios ? 'serve-sim' : 'serve-emu'}`
  const headers = { Authorization: `Bearer ${hub.token}` }
  let closed = false
  let retries = 0
  let socket: WebSocket | null = null
  let video: AbortController | null = null
  let codec = ''
  let waitingForKey = true
  let retryTimer: ReturnType<typeof setTimeout> | undefined
  let frameTimer: ReturnType<typeof setTimeout> | undefined
  let screen = { width: 0, height: 0, orientation: 'portrait' }

  const drop = (): void => {
    clearTimeout(frameTimer)
    clearTimeout(retryTimer)
    video?.abort()
    video = null
    const old = socket
    socket = null
    old?.close()
  }

  const retry = (reason: string): void => {
    if (closed) return
    drop()
    if (++retries > MAX_RETRIES) {
      log.warn('device stream lost', { kind: device.kind, reason })
      emit({ type: 'status', status: 'lost', message: reason })
      return
    }
    if (retries === 1) emit({ type: 'status', status: 'connecting' })
    retryTimer = setTimeout(connect, RETRY_MS)
  }

  const live = (): void => {
    clearTimeout(frameTimer)
    retries = 0
    emit({ type: 'status', status: 'streaming' })
  }

  const packet = (key: boolean, timestamp: number, data: Uint8Array): void => {
    if (waitingForKey && !key) return
    if (waitingForKey) {
      waitingForKey = false
      live()
    }
    emit({ type: 'packet', key, timestamp, data })
  }

  const connectAndroid = (): void => {
    const ws = new WebSocket(`ws://${base}/ws?device=${id}&frame-meta=1`, { headers })
    socket = ws
    ws.on('message', (raw: Buffer, binary: boolean) => {
      if (socket !== ws) return
      if (!binary) {
        // The encoder started again (a rotation): the next key frame carries its new setup.
        if (raw.toString('utf8').includes('"video-session"')) {
          waitingForKey = true
          codec = ''
        }
        return
      }
      const frame = parseScreenPacket(raw)
      const unit = scanAccessUnit(frame.data)
      if (unit.sps) {
        const next = avcCodec(unit.sps)
        if (next !== codec || waitingForKey) {
          codec = next
          emit({ type: 'config', codec })
        }
      }
      if (codec) packet(frame.key ?? unit.key, frame.timestamp ?? performance.now() * 1000, frame.data)
    })
    ws.on('close', (code, reason) => {
      if (socket === ws) retry(reason.toString('utf8') || `The screen connection closed (${code}).`)
    })
    ws.on('error', (err) => log.debug('screen connection failed', err))
  }

  const readIosVideo = async (abort: AbortController): Promise<void> => {
    try {
      const response = await fetch(`http://${base}/helper/${id}/stream.avcc`, { headers, signal: abort.signal })
      if (!response.ok || !response.body) throw new Error(`The simulator screen answered ${response.status}.`)
      const demuxer = new AvccDemuxer()
      let timestamp = 0
      for await (const bytes of response.body as unknown as AsyncIterable<Uint8Array>) {
        if (video !== abort) return
        for (const chunk of demuxer.push(bytes)) {
          if (chunk.type === 'description') {
            waitingForKey = true
            emit({ type: 'config', codec: avcCodec(chunk.payload), description: chunk.payload })
          } else {
            packet(chunk.type === 'key', (timestamp += 1_000_000 / IOS_TIMESTAMP_FPS), chunk.payload)
          }
        }
      }
      throw new Error('The simulator screen ended.')
    } catch (err) {
      log.debug(video === abort ? 'simulator video ended' : 'a closed simulator video ended', err)
      if (video === abort) retry(err instanceof Error ? err.message : String(err))
    }
  }

  const connectIos = async (): Promise<void> => {
    const abort = new AbortController()
    video = abort
    // The first request to this route starts the helper of a simulator that has none yet.
    try {
      const primed = await fetch(`http://${base}/helper/${id}/stream.mjpeg`, {
        headers,
        signal: AbortSignal.timeout(2_000),
      })
      await primed.body?.cancel()
    } catch (err) {
      log.debug('simulator helper not ready yet', err)
    }
    // Closed, or a newer attempt took over.
    if (video !== abort) return
    void readIosVideo(abort)
    const ws = new WebSocket(`ws://${base}/helper/ws?device=${id}`, { headers })
    socket = ws
    ws.on('message', (raw: Buffer, binary: boolean) => {
      if (!binary || raw[0] !== 0x82) return
      try {
        screen = { ...screen, ...(JSON.parse(raw.subarray(1).toString('utf8')) as Partial<typeof screen>) }
      } catch (err) {
        log.warn('unreadable simulator screen message', err)
      }
    })
    ws.on('close', (code) => {
      if (socket === ws) retry(`The simulator input closed (${code}).`)
    })
    ws.on('error', (err) => log.debug('simulator input failed', err))
  }

  function connect(): void {
    if (closed) return
    codec = ''
    waitingForKey = true
    emit({ type: 'status', status: 'connecting' })
    frameTimer = setTimeout(() => retry('The device sent no picture.'), FIRST_FRAME_TIMEOUT_MS)
    if (ios) void connectIos()
    else connectAndroid()
  }

  const send = (payload: string | Uint8Array): void => {
    if (socket?.readyState === WebSocket.OPEN) socket.send(payload)
  }

  connect()
  return {
    input(input) {
      if (input.type === 'keyframe') {
        waitingForKey = true
        if (!ios) send(JSON.stringify({ type: 'reset-video', ack: false }))
        else retry('The simulator screen restarted.')
        return
      }
      for (const message of ios ? iosInput(input, screen) : androidInput(input)) send(message)
    },
    rotate() {
      if (!ios) return false
      const next = IOS_ORIENTATIONS[(IOS_ORIENTATIONS.indexOf(screen.orientation) + 1) % IOS_ORIENTATIONS.length]
      send(Buffer.concat([Buffer.from([0x07]), Buffer.from(JSON.stringify({ orientation: next }))]))
      return true
    },
    close() {
      closed = true
      drop()
    },
  }
}
