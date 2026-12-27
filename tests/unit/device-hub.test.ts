/** The video helper's process, its stream and the pinned download, against stand-ins on this machine. */
import { createHash } from 'node:crypto'
import { execFileSync, spawn } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { WebSocketServer } from 'ws'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { deviceStreamShape, type DeviceStreamMessage } from '../../src/shared/device-panel'
import { controlArgs, descendants } from '../../src/main/devices/agent-control'
import { HubProcess, hubArgs, openDeviceStream } from '../../src/main/devices/hub'
import { helperEnv, type FoundDevice } from '../../src/main/devices/platform'
import { AvccDemuxer, androidInput, iosInput, scanAccessUnit } from '../../src/main/devices/stream-codec'
import { DEVICE_TOOL_PINS, DeviceTools, matchesIntegrity, type PinnedFile } from '../../src/main/devices/tools'

const SHAPE = deviceStreamShape('auto')

let dir: string
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'sb-device-hub-'))
})
afterEach(() => rmSync(dir, { recursive: true, force: true }))

const PHONE: FoundDevice = {
  id: 'android-phone-1',
  name: 'Demo',
  kind: 'android-phone',
  version: '',
  running: true,
  address: 'A1',
}

/** Behaves as the helper does at start: a token on stdout, a copy of it in the state folder. */
const STAND_IN = `
const { writeFileSync } = require('node:fs')
const port = process.argv[process.argv.indexOf('--port') + 1]
writeFileSync(process.env.EXPO_DEVICE_HUB_STATE_DIR + '/server-' + port + '.json', 'tok-1')
console.log('  Local: http://localhost:' + port + '/?token=tok-1')
setInterval(() => {}, 1000)
`

describe('the helper process', () => {
  it('starts, keeps its token out of files, and stops', async () => {
    const entry = join(dir, 'hub.cjs')
    writeFileSync(entry, STAND_IN)
    const state = join(dir, 'state')
    const hub = new HubProcess(state)
    const { token, port } = await hub.start(entry, PHONE, { PATH: process.env.PATH }, SHAPE, () => {})
    expect(token).toBe('tok-1')
    expect(existsSync(join(state, `server-${port}.json`))).toBe(false)
    expect(
      readdirSync(state)
        .map((f) => readFileSync(join(state, f), 'utf8'))
        .join(),
    ).not.toContain('tok-1')
    const pid = hub.pid!
    await hub.stop()
    expect(() => process.kill(pid, 0)).toThrow()
  })

  it('ends the one a crashed app left, and no other process', async () => {
    const entry = join(dir, 'hub.cjs')
    writeFileSync(entry, STAND_IN)
    const state = join(dir, 'state')
    mkdirSync(state)
    const other = join(dir, 'other.cjs')
    writeFileSync(other, 'setInterval(() => {}, 1000)')
    const hub = new HubProcess(state)
    for (const [file, ends] of [
      [entry, true],
      [other, false],
    ] as const) {
      const left = spawn(process.execPath, [file], { stdio: 'ignore' })
      const ended = new Promise((resolve) => left.once('exit', resolve))
      writeFileSync(join(state, 'hub-process.json'), JSON.stringify({ pid: left.pid, entry }))
      await hub.start(entry, PHONE, { PATH: process.env.PATH }, SHAPE, () => {})
      if (ends) await ended
      else expect(left.exitCode ?? left.signalCode).toBeNull()
      left.kill()
      await hub.stop()
    }
  }, 60_000)

  it('a stop ends one that is still starting, and leaves no file behind', async () => {
    const entry = join(dir, 'hub.cjs')
    writeFileSync(entry, 'setInterval(() => {}, 1000)')
    const state = join(dir, 'state')
    const hub = new HubProcess(state)
    const early = hub.start(entry, PHONE, {}, SHAPE, () => {}).catch((err: Error) => err.message)
    await new Promise((resolve) => setImmediate(resolve))
    await hub.stop()
    expect(await early).toMatch(/stopped/)
    const late = hub.start(entry, PHONE, {}, SHAPE, () => {}).catch((err: Error) => err.message)
    await vi.waitFor(() => expect(hub.pid).not.toBeNull())
    const pid = hub.pid!
    expect(readFileSync(join(state, 'hub-process.json'), 'utf8')).toContain(String(pid))
    await hub.stop()
    expect(await late).toMatch(/stopped/)
    expect(() => process.kill(pid, 0)).toThrow()
    expect(readdirSync(state)).toEqual([])
  })

  it('reports one that ends at start', async () => {
    const entry = join(dir, 'hub.cjs')
    writeFileSync(entry, 'process.exit(1)')
    await expect(new HubProcess(dir).start(entry, PHONE, {}, SHAPE, () => {})).rejects.toThrow(
      'stopped while it started',
    )
  })

  it.skipIf(process.platform === 'win32')('stops the one a crash left behind', async () => {
    const entry = join(dir, 'hub.cjs')
    writeFileSync(entry, STAND_IN)
    const left = new HubProcess(dir)
    await left.start(entry, PHONE, {}, SHAPE, () => {})
    const pid = left.pid!
    const next = new HubProcess(dir)
    await next.start(entry, PHONE, {}, SHAPE, () => {})
    await vi.waitFor(() => expect(() => process.kill(pid, 0)).toThrow())
    await next.stop()
  })

  it('listens on loopback with a token, for one device, with the low caps', () => {
    const args = hubArgs('/hub', 5, PHONE, SHAPE).join(' ')
    expect(args).toContain('--host 127.0.0.1 --require-token')
    expect(args).toContain('--single-device A1')
    expect(args).toContain('--max-dimension 1024 --video-fps 30')
    expect(args).not.toContain('webrtc')
  })

  it("gets none of the user's keys", () => {
    vi.stubEnv('ANTHROPIC_API_KEY', 'k')
    vi.stubEnv('AGENT_DEVICE_CONFIG', '/x')
    const env = helperEnv({ sdk: '/sdk', adb: '/sdk/adb', emulator: null, ffmpeg: null, simctl: false }, {})
    vi.unstubAllEnvs()
    expect(Object.keys(env)).not.toContain('ANTHROPIC_API_KEY')
    expect(Object.keys(env)).not.toContain('AGENT_DEVICE_CONFIG')
    expect(env.ELECTRON_RUN_AS_NODE).toBe('1')
  })
})

const SPS = [0, 0, 0, 1, 0x67, 0x42, 0xe0, 0x1e, 0, 0, 1, 0x65, 9]
function packet(key: boolean, body: number[]): Buffer {
  const head = Buffer.alloc(16)
  head.writeUInt32BE(0x53454d55, 0)
  head[4] = 1
  head[5] = key ? 1 : 0
  head.writeBigUInt64BE(1000n, 8)
  return Buffer.concat([head, Buffer.from(body)])
}

describe('an Android stream', () => {
  it('sends the token as a header, waits for a key frame, and carries input', async () => {
    const server = new WebSocketServer({ host: '127.0.0.1', port: 0 })
    await new Promise((resolve) => server.once('listening', resolve))
    const seen: { auth?: string; url?: string; input: string[] } = { input: [] }
    server.on('connection', (socket, request) => {
      seen.auth = request.headers.authorization
      seen.url = request.url
      socket.on('message', (raw) => seen.input.push(String(raw)))
      socket.send(packet(false, [0, 0, 1, 0x41, 1]))
      socket.send(packet(true, SPS))
      socket.send(packet(false, [0, 0, 1, 0x41, 2]))
    })
    const messages: DeviceStreamMessage[] = []
    const { port } = server.address() as AddressInfo
    const stream = openDeviceStream({ port, token: 'tok-1' }, PHONE, (m) => messages.push(m))
    await vi.waitFor(() => expect(messages).toHaveLength(5))
    expect(messages.map((m) => (m.type === 'status' ? m.status : m.type))).toEqual([
      'connecting',
      'config',
      'streaming',
      'packet',
      'packet',
    ])
    expect(messages[1]).toMatchObject({ codec: 'avc1.42E01E' })
    expect(seen.auth).toBe('Bearer tok-1')
    expect(seen.url).not.toContain('tok-1')
    stream.input({ type: 'button', button: 'back' })
    await vi.waitFor(() => expect(seen.input).toEqual(['{"type":"back"}']))
    stream.close()
    server.close()
  })
})

describe('wire formats', () => {
  it('splits simulator frames across reads', () => {
    const frame = (tag: number, body: number[]) => {
      const head = Buffer.alloc(5)
      head.writeUInt32BE(body.length + 1, 0)
      head[4] = tag
      return Buffer.concat([head, Buffer.from(body)])
    }
    const bytes = Buffer.concat([frame(1, [1, 2]), frame(9, [0]), frame(2, [3])])
    const demuxer = new AvccDemuxer()
    const chunks = [...demuxer.push(bytes.subarray(0, 9)), ...demuxer.push(bytes.subarray(9))]
    expect(chunks.map((c) => [c.type, [...c.payload]])).toEqual([
      ['description', [1, 2]],
      ['key', [3]],
    ])
    expect(() => new AvccDemuxer().push(Buffer.from([0xff, 0, 0, 0]))).toThrow('too large')
  })

  it('finds a key frame behind either start code', () => {
    expect(scanAccessUnit(Buffer.from(SPS))).toMatchObject({ key: true })
    expect(scanAccessUnit(Buffer.from([0, 0, 1, 0x41, 0]))).toEqual({ key: false, sps: null })
  })

  it('encodes keys and text for both systems', () => {
    expect(androidInput({ type: 'key', phase: 'down', key: 'Enter', code: 'Enter' })).toEqual([
      '{"type":"key","keycode":66}',
    ])
    expect(androidInput({ type: 'text', text: 'é'.repeat(200) })).toHaveLength(2)
    const screen = { width: 100, height: 200, orientation: 'landscape_left' }
    const [touch] = iosInput({ type: 'touch', phase: 'begin', x: 0.25, y: 0.5 }, screen)
    expect([touch[0], JSON.parse(touch.subarray(1).toString())]).toEqual([3, { type: 'begin', x: 0.5, y: 0.75 }])
    const usages = iosInput({ type: 'text', text: 'A?' }, screen).map((b) => JSON.parse(b.subarray(1).toString()).usage)
    expect(usages).toEqual([0xe1, 4, 4, 0xe1, 0xe1, 0x38, 0x38, 0xe1])
  })

  it('finds everything a daemon started, and which of it leads a group', () => {
    const table = '  10 1 10\n  11 10 11\n  12 11 11\n  13 10 10\n  20 1 20\n'
    expect(descendants(table, 10)).toEqual([
      { pid: 10, leader: true },
      { pid: 11, leader: true },
      { pid: 13, leader: false },
      { pid: 12, leader: false },
    ])
    expect(descendants('', 10)).toEqual([])
  })

  it('binds a control command to its device and chat', () => {
    const args = controlArgs(PHONE, 'chat-a', { command: 'press', args: ['@e1'], class: 'input' })
    expect(args.slice(0, 7)).toEqual(['press', '@e1', '--platform', 'android', '--serial', 'A1', '--session'])
    expect(controlArgs(PHONE, 'chat-b', { command: 'press', args: [], class: 'input' }).at(-1)).not.toBe(args.at(-1))
  })
})

describe('the download', () => {
  function pinned() {
    const pkg = join(dir, 'src', 'package')
    mkdirSync(pkg, { recursive: true })
    writeFileSync(join(pkg, 'index.js'), 'ok')
    execFileSync('tar', ['-czf', join(dir, 'a.tgz'), '-C', join(dir, 'src'), 'package'])
    const files: Record<string, Buffer> = {
      'https://registry.npmjs.org/a.tgz': readFileSync(join(dir, 'a.tgz')),
      'https://example.com/server': Buffer.from('server'),
    }
    const pin = (url: string, target: string): PinnedFile => ({
      url,
      target,
      bytes: files[url].length,
      integrity: `sha512-${createHash('sha512').update(files[url]).digest('base64')}`,
    })
    const pins = [
      pin('https://registry.npmjs.org/a.tgz', 'node_modules/a'),
      pin('https://example.com/server', 'node_modules/a/vendor/server'),
    ]
    return { files, pins }
  }

  it('unpacks what matches, reports progress, and removes an older set', async () => {
    const { files, pins } = pinned()
    const root = join(dir, 'devices')
    mkdirSync(join(root, 'tools-old'), { recursive: true })
    const progress: number[] = []
    await new DeviceTools(root, async (url) => files[url], pins).install((n) => progress.push(n))
    const [only, ...rest] = readdirSync(root)
    expect(rest).toEqual([])
    expect(readFileSync(join(root, only, 'node_modules/a/index.js'), 'utf8')).toBe('ok')
    expect(readFileSync(join(root, only, 'node_modules/a/vendor/server'), 'utf8')).toBe('server')
    expect(progress).toHaveLength(2)
  })

  it('installs nothing when one file does not match its hash', async () => {
    const { files, pins } = pinned()
    files['https://example.com/server'] = Buffer.from('changed')
    const root = join(dir, 'devices')
    const tools = new DeviceTools(root, async (url) => files[url], pins)
    await expect(tools.install()).rejects.toThrow('pinned hash')
    expect(tools.installed()).toBe(false)
    expect(readdirSync(root)).toEqual([])
  })

  it('every pin has an exact version and a strong hash', () => {
    for (const pin of DEVICE_TOOL_PINS) {
      expect(pin.url).toMatch(/^https:\/\/(registry\.npmjs\.org|github\.com)\/.*\d+\.\d+/)
      expect(pin.integrity).toMatch(/^sha(512|256)-[A-Za-z0-9+/]+=*$/)
    }
    expect(matchesIntegrity(Buffer.from('x'), 'md5-xx')).toBe(false)
  })
})

it('a cancelled download leaves nothing behind', async () => {
  const root = mkdtempSync(join(tmpdir(), 'sb-tools-'))
  const cancel = new AbortController()
  const pin = { url: 'https://example.com/a', integrity: 'sha256-x', bytes: 4, target: 'a' }
  const slow = new DeviceTools(
    root,
    async (_url, signal, onBytes) => {
      onBytes(2)
      cancel.abort()
      signal.throwIfAborted()
      return Buffer.from('')
    },
    [pin],
  )
  const progress: number[] = []
  await expect(slow.install((n) => progress.push(n), cancel.signal)).rejects.toThrow()
  expect(progress).toEqual([2])
  expect(readdirSync(root)).toEqual([])
  rmSync(root, { recursive: true, force: true })
})
