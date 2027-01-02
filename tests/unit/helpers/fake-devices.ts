/** A device service on fake platform tools: no adb, simulator or helper process is ever started. */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { DeviceStreamMessage } from '../../../src/shared/device-panel'
import type { AgentControl } from '../../../src/main/devices/agent-control'
import { DeviceService, type DeviceServiceDeps } from '../../../src/main/devices/device-service'
import { deviceId, type FoundDevice, type PlatformTools } from '../../../src/main/devices/platform'
import type { DeviceTools } from '../../../src/main/devices/tools'

export const PNG = Buffer.from('89504e470d0a1a0a', 'hex')
export const PHONE = deviceId('android-phone', 'HW1')
export const EMULATOR = deviceId('android-emulator', 'Pixel_9')

const TOOLS: PlatformTools = { sdk: '/sdk', adb: '/sdk/adb', emulator: '/sdk/emulator', ffmpeg: null, simctl: false }

export interface FakePhone {
  address: string
  hardware: string
  model: string
  /** Set for a running emulator. */
  avd?: string
}

export function fakeDevices(overrides: Partial<DeviceServiceDeps> = {}) {
  const root = mkdtempSync(join(tmpdir(), 'sb-devices-'))
  const settings = new Map<string, string>()
  const adb: string[] = []
  const events: string[] = []
  const fake = {
    root,
    settings,
    /** Every platform command that ran. */
    adb,
    /** Helper starts and stops, control commands and stream calls, in order. */
    events,
    panelOn: true,
    agentsOn: true,
    installed: true,
    locked: false,
    screenOn: true,
    /** What `ip addr` on a phone prints, one address each. */
    addresses: ['192.0.2.4'],
    /** Timeline rows, by chat. */
    notes: [] as Array<[string, string]>,
    /** What a control command prints. */
    says: 'done',
    /** Control replies used up first, before `says`. */
    replies: [] as Array<{ ok: boolean; text: string }>,
    shapes: [] as unknown[],
    /** `adb devices` fails. */
    failing: false,
    /** adb is not installed. */
    noAdb: false,
    /** What `adb pair`, `adb connect` and `adb mdns services` answer. */
    pairReply: '',
    connectReply: (address: string) => `connected to ${address}`,
    mdns: '',
    /** The stdin of `adb pair`. */
    typed: [] as string[],
    phones: [{ address: '192.0.2.4:5555', hardware: 'HW1', model: 'Demo Phone' }] as FakePhone[],
    unauthorized: 0,
    changed: 0,
    messages: [] as DeviceStreamMessage[],
    emit: undefined as ((message: DeviceStreamMessage) => void) | undefined,
    hubExit: undefined as (() => void) | undefined,
    /** What a control command waits for. */
    control: async (): Promise<void> => {},
    /** What an emulator's shutdown waits for. */
    kill: async (): Promise<void> => {},
    dispose: () => rmSync(root, { recursive: true, force: true }),
  }
  const tools = {
    installed: () => fake.installed,
    hubEntry: () => '/tools/hub',
    controlEntry: () => '/tools/control',
    install: async () => {
      fake.installed = true
    },
  } as unknown as DeviceTools
  const control: Pick<AgentControl, 'run' | 'stop'> = {
    run: async (_entry, _env, device: FoundDevice, chatId, command, signal) => {
      events.push(`control ${chatId} ${device.address} ${[command.command, ...command.args].join(' ')}`)
      await Promise.race([
        fake.control(),
        new Promise<void>((resolve) => signal?.addEventListener('abort', () => resolve())),
      ])
      return fake.replies.shift() ?? { ok: true, text: fake.says }
    },
    stop: async () => void events.push('control stop'),
  }
  const service = new DeviceService({
    root,
    getSetting: (key) => settings.get(key) ?? null,
    setSetting: (key, value) => void settings.set(key, value),
    panelOn: () => fake.panelOn,
    agentsOn: () => fake.panelOn && fake.agentsOn,
    shrink: (png) => ({ data: png, mimeType: 'image/png' }),
    onChanged: () => void fake.changed++,
    findTools: async () => ({ ...TOOLS, adb: fake.noAdb ? null : TOOLS.adb }),
    computer: 'demo-mac',
    chat: (chatId) => ({ title: `Title of ${chatId}`, agent: 'Claude Code' }),
    note: (chatId, text) => void fake.notes.push([chatId, text]),
    tools,
    control,
    graceMs: 0,
    hub: {
      start: async (_entry, device, _env, shape, onExit) => {
        fake.shapes.push(shape)
        events.push(`hub start ${device.address}`)
        fake.hubExit = onExit
        return { port: 1, token: 'secret-token' }
      },
      stop: async () => void events.push('hub stop'),
    },
    openStream: (_hub, device, emit) => {
      events.push(`stream open ${device.address}`)
      fake.emit = emit
      return {
        input: (input) => void events.push(`input ${input.type}${'phase' in input ? ` ${input.phase}` : ''}`),
        rotate: () => true,
        close: () => void events.push('stream close'),
      }
    },
    exec: async (file, args, opts) => {
      const line = args.join(' ')
      adb.push(line)
      if (file === '/sdk/emulator') return Buffer.from('Pixel_9\n')
      if (line === 'devices -l' && fake.failing) throw new Error('timed out')
      if (line === 'devices -l')
        return Buffer.from(
          [
            'List of devices attached',
            ...fake.phones.map((p) => `${p.address} device product:x`),
            ...Array.from({ length: fake.unauthorized }, (_, i) => `U${i} unauthorized`),
          ].join('\n'),
        )
      if (args[0] === 'pair') {
        fake.typed.push(opts?.input ?? '')
        return Buffer.from(fake.pairReply)
      }
      if (args[0] === 'connect') return Buffer.from(fake.connectReply(args[1]))
      if (line === 'mdns services') return Buffer.from(`List of discovered mdns services\n${fake.mdns}`)
      const phone = fake.phones.find((p) => p.address === args[1])
      if (line.endsWith('shell getprop'))
        return Buffer.from(
          `[ro.serialno]: [${phone?.hardware}]\n[ro.product.manufacturer]: [Acme]\n[ro.product.model]: [${phone?.model}]\n[ro.build.version.release]: [15]\n[ro.kernel.qemu]: [${phone?.avd ? 1 : 0}]`,
        )
      if (line.endsWith('emu avd name')) return Buffer.from(`${phone?.avd}\nOK\n`)
      if (line.endsWith('emu kill')) await fake.kill()
      if (line.includes('dumpsys window policy'))
        return Buffer.from(
          `  KeyguardServiceDelegate\n    showing=${fake.locked}\n    interactiveState=INTERACTIVE_STATE_${fake.screenOn ? 'AWAKE' : 'SLEEP'}\n`,
        )
      if (line.endsWith('ip -o addr show'))
        return Buffer.from(fake.addresses.map((a, i) => `${i}: wlan0    inet ${a}/24 scope global wlan0`).join('\n'))
      if (line.endsWith('wm size')) return Buffer.from('Physical size: 1080x2400\n')
      if (line === 'version') return Buffer.from('Android Debug Bridge version 1.0.41\nVersion 37.0.3-1\n')
      if (line.endsWith('accelerometer_rotation')) return Buffer.from('1\n')
      if (line.includes('screencap')) return PNG
      return Buffer.alloc(0)
    },
    ...overrides,
  })
  return Object.assign(fake, { service })
}

/** Lets timers of 0 ms and the promises behind them finish. */
export const settle = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 20))
