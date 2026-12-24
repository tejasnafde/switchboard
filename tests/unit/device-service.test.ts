/** The Device panel's service: its states, and when helper processes start and stop. */
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { parseDeviceInput } from '../../src/shared/device-panel'
import { setupItems } from '../../src/main/devices/device-service'
import { androidDevice, findAndroidTools, parseAdbDevices, parseSimctlList } from '../../src/main/devices/platform'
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
    expect(setupItems(none, 'darwin').at(-1)).toMatchObject({ id: 'xcode', ok: false })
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
  expect(fake.adb.at(-1)).toContain('user-rotation lock 1')
  await fake.service.detach(PHONE)
  expect(fake.adb.at(-1)).toContain('user-rotation free')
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
