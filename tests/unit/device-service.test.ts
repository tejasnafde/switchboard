/** The Device panel's service: its states, and when helper processes start and stop. */
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { parseDeviceInput } from '../../src/shared/device-panel'
import { setupItems } from '../../src/main/devices/device-service'
import {
  androidDevice,
  findAndroidTools,
  findPlatformTools,
  installPlaces,
  parseAdbDevices,
  parseSimctlList,
  type Run,
} from '../../src/main/devices/platform'
import { EMULATOR, PHONE, fakeDevices, settle } from './helpers/fake-devices'

let fake: ReturnType<typeof fakeDevices>
beforeEach(() => {
  fake = fakeDevices()
})
afterEach(() => fake.dispose())

const phone = async () => (await fake.service.state()).devices.find((d) => d.id === PHONE)!
const show = (id: string | null) => fake.service.show(id, (m) => fake.messages.push(m))

describe('states', () => {
  it('lists running and stopped devices and phones that wait for permission', async () => {
    fake.unauthorized = 1
    const state = await fake.service.state()
    expect(state.unauthorized).toBe(1)
    expect(state.devices.map((d) => [d.id, d.running, d.view])).toEqual([
      [PHONE, true, 'off'],
      [EMULATOR, false, 'off'],
    ])
    expect(state.tools.status).toBe('ready')
  })

  it('go paused, connecting, streaming, lost, and paused again', async () => {
    await fake.service.state()
    await fake.service.attach(PHONE)
    expect((await phone()).view).toBe('paused')
    await show(PHONE)
    expect((await phone()).view).toBe('connecting')
    fake.emit!({ type: 'status', status: 'streaming' })
    expect((await phone()).view).toBe('streaming')
    fake.hubExit!()
    expect(await phone()).toMatchObject({ view: 'lost', viewMessage: 'The video helper stopped.' })
    await show(null)
    expect((await phone()).view).toBe('paused')
  })

  it('say who drives, and whether the screen is locked', async () => {
    fake.locked = true
    await fake.service.state()
    await fake.service.attach(PHONE)
    await show(PHONE)
    const before = fake.changed
    for (let i = 0; i < 5; i++) fake.service.input({ type: 'touch', phase: 'move', x: 0, y: 0 })
    expect(fake.changed).toBe(before + 1)
    expect(await phone()).toMatchObject({ driver: { who: 'owner' }, locked: true })
  })

  it('tools: missing, downloading, failed, ready', async () => {
    fake.dispose()
    fake.installed = false
    let finish = (_err?: Error): void => {}
    const tools = {
      installed: () => fake.installed,
      install: (progress: (n: number) => void) =>
        new Promise<void>((resolve, reject) => {
          progress(5)
          finish = (err) => (err ? reject(err) : resolve())
        }),
    }
    fake = fakeDevices({ tools: tools as never })
    fake.installed = false
    const status = async () => (await fake.service.state()).tools
    expect((await status()).status).toBe('missing')
    let run = fake.service.installTools()
    expect(await status()).toMatchObject({ status: 'downloading', doneBytes: 5 })
    finish(new Error('no network'))
    await run
    expect(await status()).toMatchObject({ status: 'failed', error: 'no network' })
    run = fake.service.installTools()
    fake.installed = true
    finish()
    await run
    expect((await status()).status).toBe('ready')
  })

  it('leaves out what this system cannot do', () => {
    const none = { sdk: null, adb: null, emulator: null, ffmpeg: null, simctl: false }
    expect(setupItems(none, 'win32').map((i) => i.id)).toEqual(['adb', 'emulator', 'ffmpeg'])
    expect(setupItems(none, 'darwin').at(-1)).toMatchObject({ id: 'xcode', for: 'ios', ok: false })
    expect(setupItems(none, 'darwin').filter((i) => i.for === 'android')).toHaveLength(3)
  })
})

describe('helper processes', () => {
  it('none for listing or attaching, one while a device is shown, none once hidden', async () => {
    await fake.service.state()
    await fake.service.attach(PHONE)
    expect(fake.events).toEqual([])
    await show(PHONE)
    expect(fake.events).toEqual(['hub start 192.0.2.4:5555', 'stream open 192.0.2.4:5555'])
    await show(null)
    await settle()
    expect(fake.events.slice(2)).toEqual(['stream close', 'hub stop'])
  })

  it('stop with the last detached device and on quit', async () => {
    await fake.service.state()
    await fake.service.attach(PHONE)
    await show(PHONE)
    await fake.service.detach(PHONE)
    expect(fake.events).toContain('hub stop')
    await fake.service.attach(PHONE)
    await show(PHONE)
    fake.events.length = 0
    await fake.service.stopAll()
    expect(fake.events).toEqual(['stream close', 'hub stop'])
  })

  it('stop when the panel is switched off, and nothing starts after', async () => {
    await fake.service.state()
    await fake.service.attach(PHONE)
    await show(PHONE)
    fake.panelOn = false
    await fake.service.settingChanged()
    expect(fake.events).toContain('hub stop')
    await expect(fake.service.state()).rejects.toThrow('Settings > Labs')
    await expect(fake.service.attach(PHONE)).rejects.toThrow()
  })

  it('stop when the phone is unplugged', async () => {
    await fake.service.state()
    await fake.service.attach(PHONE)
    await show(PHONE)
    fake.phones = []
    await fake.service.state()
    await settle()
    expect(fake.events).toContain('hub stop')
  })

  it('never start when the tab was hidden, or the panel left, while the device was looked up', async () => {
    await fake.service.state()
    await fake.service.attach(PHONE)
    for (const leave of [() => show(null), () => fake.service.stopAll()]) {
      const shown = show(PHONE).catch(() => {})
      await leave()
      await shown
      await settle()
      expect(fake.events.filter((e) => e.startsWith('hub start'))).toEqual([])
    }
  })

  it('that wait their turn do not start once the panel is off', async () => {
    fake.dispose()
    let started = (): void => {}
    const hub = {
      start: vi.fn(
        () =>
          new Promise<{ port: number; token: string }>((resolve) => (started = () => resolve({ port: 1, token: 't' }))),
      ),
      stop: async () => {},
    }
    fake = fakeDevices({ hub })
    await fake.service.attach(PHONE)
    const shows = [fake.service.show(PHONE, () => {})]
    await vi.waitFor(() => expect(hub.start).toHaveBeenCalledTimes(1))
    shows.push(fake.service.show(PHONE, () => {}, 2000))
    await settle()
    const stopping = fake.service.stopAll()
    started()
    await Promise.all([...shows, stopping])
    expect(hub.start).toHaveBeenCalledTimes(1)
  })

  it('stay when a listing fails: that is not an unplugged phone', async () => {
    await fake.service.state()
    await fake.service.attach(PHONE)
    await show(PHONE)
    fake.failing = true
    expect((await fake.service.state()).problems).toHaveLength(1)
    fake.failing = false
    expect((await fake.service.state()).devices[0].attached).toBe(true)
    expect(fake.events).not.toContain('hub stop')
  })

  it('never start for a device that is not attached', async () => {
    await fake.service.state()
    await expect(show(PHONE)).rejects.toThrow('Attach')
    expect(fake.events).toEqual([])
  })
})

it('turns a phone, and gives auto-rotate back on detach', async () => {
  await fake.service.state()
  await fake.service.attach(PHONE)
  await fake.service.rotate(PHONE)
  expect(fake.adb.at(-1)).toContain('user_rotation 1')
  await fake.service.detach(PHONE)
  expect(fake.adb.at(-1)).toContain('accelerometer_rotation 1')
})

describe('platform output', () => {
  it('reads adb and simulator lists', () => {
    expect(parseAdbDevices('List of devices attached\nA\tdevice usb:1\nB unauthorized\nC offline\n')).toEqual({
      ready: ['A'],
      unauthorized: 1,
    })
    expect(androidDevice('A', new Map(), '')).toBeNull()
    const list = parseSimctlList(
      JSON.stringify({
        devices: {
          'com.apple.CoreSimulator.SimRuntime.iOS-26-1': [
            { udid: 'U1', name: 'iPhone 17', state: 'Booted', isAvailable: true },
            { udid: 'U2', name: 'Old', state: 'Shutdown', isAvailable: false },
          ],
          'com.apple.CoreSimulator.SimRuntime.watchOS-12-0': [{ udid: 'U3', name: 'Watch', state: 'Shutdown' }],
        },
      }),
    )
    expect(list).toMatchObject([{ name: 'iPhone 17', version: 'iOS 26.1', running: true, address: 'U1' }])
  })

  it('prefers a whole SDK, and takes a bare adb for phones', () => {
    const env = { ANDROID_HOME: '/adb-only', ANDROID_SDK_ROOT: '/whole' }
    const files = ['/adb-only/platform-tools/adb', '/whole/platform-tools/adb', '/whole/emulator/emulator']
    expect(findAndroidTools(env, 'linux', (p) => files.includes(p), null).sdk).toBe('/whole')
    expect(findAndroidTools({}, 'linux', () => false, '/usr/bin/adb')).toEqual({
      sdk: null,
      adb: '/usr/bin/adb',
      emulator: null,
    })
  })
})

it('accepts only well-formed window input', () => {
  expect(parseDeviceInput({ type: 'touch', phase: 'begin', x: 2, y: -1 })).toMatchObject({ x: 1, y: 0 })
  for (const bad of [null, 'x', { type: 'touch', phase: 'begin', x: NaN, y: 0 }, { type: 'exec', command: 'ls' }])
    expect(parseDeviceInput(bad)).toBeNull()
  expect(parseDeviceInput({ type: 'button', button: 'constructor' })).toBeNull()
  expect(parseDeviceInput({ type: 'text', text: 'x'.repeat(10_001) })).toBeNull()
})

describe('while the tab is open', () => {
  it('notices adb, a new phone and an unplugged one, and stops with the tab', async () => {
    fake.dispose()
    fake = fakeDevices({ watchMs: 5 })
    fake.noAdb = true
    const adb = async () => (await fake.service.state()).setup.find((i) => i.id === 'adb')!.ok
    expect(await adb()).toBe(false)
    fake.service.watch(true)
    await settle()
    const next = async (change: () => void) => {
      const before = fake.changed
      change()
      await vi.waitFor(() => expect(fake.changed).toBeGreaterThan(before))
    }
    await next(() => (fake.noAdb = false))
    expect(await adb()).toBe(true)
    await next(() => (fake.phones = []))
    fake.service.watch(false)
    await settle()
    fake.adb.length = 0
    await settle()
    expect(fake.adb).toEqual([])
  })

  it('does not watch with the panel off', async () => {
    fake.panelOn = false
    fake.service.watch(true)
    await settle()
    expect(fake.adb).toEqual([])
  })
})

describe('Xcode', () => {
  it('that always fails does not keep an unplugged phone attached', async () => {
    fake.dispose()
    let plugged = true
    fake = fakeDevices({
      findTools: async () => ({ sdk: null, adb: '/adb', emulator: null, ffmpeg: null, simctl: true }),
      exec: async (file, args) => {
        if (file === 'xcrun') throw new Error('license not accepted')
        if (args[0] === 'devices') return Buffer.from(plugged ? 'HW1 device\n' : '')
        return Buffer.from('[ro.serialno]: [HW1]\n')
      },
    })
    await fake.service.state()
    await fake.service.attach(PHONE)
    plugged = false
    expect((await fake.service.state()).problems).toHaveLength(1)
    plugged = true
    expect((await phone()).attached).toBe(false)
  })

  it('that hangs does not hold up Android, and its simulators come later', async () => {
    fake.dispose()
    let answer = (_: Buffer): void => {}
    const phones: Run = async (_file, args) =>
      Buffer.from(
        args[0] === 'devices'
          ? 'List of devices attached\nHW1 device\n'
          : '[ro.serialno]: [HW1]\n[ro.product.model]: [Demo Phone]\n',
      )
    fake = fakeDevices({
      simulatorWaitMs: 5,
      findTools: async () => ({ sdk: null, adb: '/adb', emulator: null, ffmpeg: null, simctl: true }),
      exec: (file, args) => (file === 'xcrun' ? new Promise((resolve) => (answer = resolve)) : phones(file, args)),
    })
    expect((await fake.service.state()).devices.map((d) => d.id)).toEqual([PHONE])
    const sims = { 'com.apple.CoreSimulator.SimRuntime.iOS-26-1': [{ udid: 'U1', name: 'iPhone 17', state: 'Booted' }] }
    const before = fake.changed
    answer(Buffer.from(JSON.stringify({ devices: sims })))
    await vi.waitFor(() => expect(fake.changed).toBe(before + 1))
    expect((await fake.service.state()).devices).toHaveLength(2)
  })

  it('that answers late does not take away a simulator that started since', async () => {
    fake.dispose()
    const listing = (state: string): Buffer =>
      Buffer.from(
        JSON.stringify({
          devices: { 'com.apple.CoreSimulator.SimRuntime.iOS-26-1': [{ udid: 'U1', name: 'iPhone 17', state }] },
        }),
      )
    let sims = async (): Promise<Buffer> => listing('Shutdown')
    fake = fakeDevices({
      simulatorWaitMs: 5,
      findTools: async () => ({ sdk: null, adb: null, emulator: null, ffmpeg: null, simctl: true }),
      exec: () => sims(),
    })
    const [{ id }] = (await fake.service.state()).devices
    sims = async () => listing('Booted')
    await fake.service.attach(id, 'chat-1')
    let answer = (_: Buffer): void => {}
    sims = () => new Promise((resolve) => (answer = resolve))
    expect((await fake.service.state()).devices[0]).toMatchObject({ running: false, attached: true })
    answer(listing('Shutdown'))
    await settle()
    sims = async () => listing('Shutdown')
    expect((await fake.service.state()).devices[0].attached).toBe(false)
  })

  it('is looked for without running xcrun, which can open an install dialog', async () => {
    const ran: string[] = []
    await findPlatformTools(async (file) => {
      ran.push(file)
      throw new Error('missing')
    })
    expect(ran).not.toContain('xcrun')
  })
})

it('adb is found where the usual installers put it', () => {
  const at = (platform: NodeJS.Platform, env: Record<string, string>, list: (dir: string) => string[] = () => []) =>
    installPlaces('adb', env, platform, list)
  expect(at('darwin', {})).toEqual(expect.arrayContaining(['/opt/homebrew/bin/adb', '/usr/local/bin/adb']))
  expect(at('linux', {})).toEqual(expect.arrayContaining(['/usr/bin/adb', '/usr/lib/android-sdk/platform-tools/adb']))
  const windows = at(
    'win32',
    { USERPROFILE: 'C:\\Users\\dev', LOCALAPPDATA: 'C:\\Users\\dev\\AppData\\Local', ProgramData: 'C:\\ProgramData' },
    () => ['Google.PlatformTools_x'],
  ).join('\n')
  for (const place of ['WinGet', 'scoop', 'chocolatey']) expect(windows.toLowerCase()).toContain(place.toLowerCase())
})

it('a phone on USB and Wi-Fi at once is one device, and a new address gets a new video helper', async () => {
  const usb = { address: 'HW1', hardware: 'HW1', model: 'Demo Phone' }
  const wifi = { ...usb, address: '192.0.2.4:5555' }
  fake.phones = [wifi, usb]
  const phones = async () => (await fake.service.state()).devices.filter((d) => d.kind === 'android-phone')
  expect(await phones()).toMatchObject([{ id: PHONE, link: 'usb' }])
  await fake.service.attach(PHONE)
  await show(PHONE)
  fake.phones = [wifi]
  expect(await phones()).toMatchObject([{ id: PHONE, link: 'wifi', attached: true }])
  await show(PHONE)
  expect(fake.events.filter((e) => e.startsWith('hub start'))).toEqual(['hub start HW1', 'hub start 192.0.2.4:5555'])
})

describe('a virtual device', () => {
  const start = (list: () => Promise<Buffer>, emulator: string) => {
    fake.dispose()
    fake = fakeDevices({
      findTools: async () => ({ sdk: null, adb: '/adb', emulator, ffmpeg: null, simctl: false }),
      exec: async (_file, args) => (args[0] === '-list-avds' ? list() : Buffer.from('List of devices attached\n')),
    })
  }

  it('does not start when the panel went off during the lookup', async () => {
    let answer = (_: Buffer): void => {}
    start(() => new Promise((resolve) => (answer = resolve)), '/sdk/emulator')
    const starting = fake.service.start(EMULATOR).catch((err: Error) => err.message)
    await settle()
    const stopping = fake.service.stopAll()
    answer(Buffer.from('Pixel_9\n'))
    expect(await starting).toBe('The Device tab was switched off.')
    await stopping
  })

  it.skipIf(process.platform === 'win32')('that adb does not list yet ends with the app', async () => {
    const script = join(fake.root, 'emulator')
    start(async () => Buffer.from('Pixel_9\n'), script)
    const pidFile = join(fake.root, 'pid')
    mkdirSync(dirname(script), { recursive: true })
    writeFileSync(script, `#!/bin/sh\necho $$ > ${pidFile}\nexec sleep 60\n`, { mode: 0o755 })
    await fake.service.start(EMULATOR)
    await vi.waitFor(() => expect(readFileSync(pidFile, 'utf8')).toMatch(/\d\n/))
    const pid = Number(readFileSync(pidFile, 'utf8'))
    await fake.service.stopAll()
    await vi.waitFor(() => expect(() => process.kill(pid, 0)).toThrow())
    rmSync(dirname(script), { recursive: true, force: true })
  })
})

describe('one device per chat', () => {
  it('another device replaces it, and detaching in one chat keeps it in the other', async () => {
    fake.phones.push({ address: 'emulator-5554', hardware: 'E', model: 'sdk', avd: 'Pixel_9' })
    await fake.service.state()
    await fake.service.attach(PHONE, 'a')
    await fake.service.attach(PHONE, 'b')
    await fake.service.attach(EMULATOR, 'a')
    const chats = async () => {
      const state = await fake.service.state('a')
      return [PHONE, EMULATOR].map((id) => state.devices.find((d) => d.id === id)!.ownerChats)
    }
    expect(await chats()).toEqual([['b'], ['a']])
    await fake.service.detach(PHONE, 'b')
    expect(await chats()).toEqual([[], ['a']])
    await fake.service.closeChat('a')
    expect(await chats()).toEqual([[], ['a']])
    await fake.service.closeChat('a', true)
    expect(await chats()).toEqual([[], []])
  })
})

describe('the picture', () => {
  it('fits the panel in steps, and a stored choice wins', async () => {
    await fake.service.state()
    await fake.service.attach(PHONE)
    const side = async (panel: number) => {
      await fake.service.show(PHONE, () => {}, panel)
      return (fake.shapes.at(-1) as { maxSide: number; fps: number }).maxSide
    }
    expect([await side(700), await side(900), await side(1300), await side(4000)]).toEqual([720, 1024, 1440, 1440])
    const starts = fake.shapes.length
    await side(1200)
    expect(fake.shapes).toHaveLength(starts)
    fake.service.setQuality(PHONE, 'light')
    await side(4000)
    expect(fake.shapes.at(-1)).toMatchObject({ maxSide: 720, fps: 15 })
    expect((await phone()).quality).toBe('light')
    expect(() => fake.service.setQuality(PHONE, 'ultra' as never)).toThrow()
  })
})

it('says which computer tools it found, and that a screen is off', async () => {
  fake.screenOn = false
  await fake.service.state()
  await fake.service.attach(PHONE)
  expect(await fake.service.state('a')).toMatchObject({ adb: { path: '/sdk/adb', version: '37.0.3' }, chatId: 'a' })
  expect((await phone()).screenOn).toBe(false)
})
