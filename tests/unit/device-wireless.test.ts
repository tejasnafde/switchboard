/** Pairing over Wi-Fi against a recorded adb: no real adb, network or phone. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { DEVICE_WIRELESS_SETTING } from '../../src/shared/device-panel'
import { run, type FoundDevice, type RunOptions } from '../../src/main/devices/platform'
import {
  WirelessPhones,
  parseKnownPhones,
  parseMdnsServices,
  parsePhoneAddress,
  readPairReply,
} from '../../src/main/devices/wireless'
import { PHONE, fakeDevices } from './helpers/fake-devices'

const GUID = 'adb-HW1-AbCdEf'
const PAIRED = `Successfully paired to 192.0.2.4:37000 [guid=${GUID}]\n`
const service = (name: string, type: 'pairing' | 'connect', address: string) =>
  `${name}\t_adb-tls-${type}._tcp\t${address}\n`

let settings: Map<string, string>
let ran: Array<{ args: string[]; opts?: RunOptions }>
let adb: string | null
let mdns: string
let pairReply: string
let connectReply: string
let devices: FoundDevice[]
let clock: number
let onWait: () => void
/** Runs while `adb connect` is pending. */
let onConnect: () => Promise<void>
let phones: WirelessPhones

const phone = (address: string): FoundDevice => ({
  id: PHONE,
  name: 'Acme Demo Phone',
  kind: 'android-phone',
  version: 'Android 15',
  running: true,
  address,
  link: 'wifi',
  wifi: [address],
})
const lines = () => ran.map((r) => r.args.join(' '))
const count = (start: string) => lines().filter((l) => l.startsWith(start)).length

beforeEach(() => {
  settings = new Map()
  ran = []
  adb = '/adb'
  mdns = ''
  pairReply = PAIRED
  connectReply = 'connected'
  devices = []
  clock = 0
  onWait = () => {}
  onConnect = async () => {}
  phones = new WirelessPhones({
    adb: () => adb,
    devices: async () => devices,
    getSetting: (key) => settings.get(key) ?? null,
    setSetting: (key, value) => void settings.set(key, value),
    onChanged: () => {},
    now: () => clock,
    wait: async (ms) => {
      clock += ms
      onWait()
    },
    exec: async (_file, args, opts) => {
      ran.push({ args, opts })
      if (args[0] === 'pair') return Buffer.from(pairReply)
      if (args[0] === 'mdns') return Buffer.from(`List of discovered mdns services\n${mdns}`)
      if (args[0] === 'connect') {
        await onConnect()
        if (connectReply === 'connected') devices = [phone(args[1])]
        return Buffer.from(connectReply === 'connected' ? `connected to ${args[1]}\n` : connectReply)
      }
      return Buffer.alloc(0)
    },
  })
})
afterEach(() => vi.restoreAllMocks())

const known = () => parseKnownPhones(settings.get(DEVICE_WIRELESS_SETTING) ?? null)

describe('what is typed or read', () => {
  it.each(['192.0.2.4:37000', '[2001:db8::1]:5555', ' 192.0.2.4:1 '])('takes %s', (raw) =>
    expect(parsePhoneAddress(raw)).toBe(raw.trim()),
  )

  it.each([
    '192.0.2.4',
    '192.0.2.4:0',
    '192.0.2.4:65536',
    '999.0.2.4:5555',
    'phone.example.com:5555',
    '-s:5555',
    '192.0.2.4:5555 -s x',
    '192.0.2.4:5555;ls',
    '$(ls):5555',
    '[::1%en0]:5555',
    '',
    null,
    ['192.0.2.4:5555'],
  ])('refuses %j before adb runs', async (raw) => {
    expect(parsePhoneAddress(raw)).toBeNull()
    expect(await phones.pairWithCode(raw, '123456')).toMatchObject({ step: 'failed', error: 'invalid' })
    expect(await phones.connect(raw)).toMatchObject({ error: 'invalid' })
    expect(ran).toEqual([])
  })

  it.each(['12345', '1234567', '12345a', '123456\n', '', 123456, null])('refuses the code %j', async (code) => {
    expect(await phones.pairWithCode('192.0.2.4:37000', code)).toMatchObject({ error: 'invalid' })
    expect(ran).toEqual([])
  })

  it('reads the network search', () => {
    const out = `List of discovered mdns services\n${service(GUID, 'connect', '192.0.2.4:41000')}junk\n${service('x', 'pairing', 'nowhere')}`
    expect(parseMdnsServices(out)).toEqual([{ name: GUID, type: 'connect', address: '192.0.2.4:41000' }])
  })

  it.each([
    [PAIRED, { guid: GUID }],
    ['Failed: Wrong password or connection was dropped.', { error: 'wrong-code' }],
    ['Failed: Unable to start pairing client.', { error: 'not-found' }],
    ['adb: unknown command pair', { error: 'old-adb' }],
    ['something else', { error: 'failed' }],
  ])('reads the reply %j', (reply, expected) => expect(readPairReply(reply)).toEqual(expected))
})

describe('address and code', () => {
  it('pairs, connects and stores the phone, and the code is only on stdin', async () => {
    const printed: unknown[] = []
    for (const level of ['log', 'info', 'warn', 'error', 'debug'] as const)
      vi.spyOn(console, level).mockImplementation((...args) => void printed.push(...args))
    mdns = service(GUID, 'connect', '192.0.2.4:41000')
    expect(await phones.pairWithCode('192.0.2.4:37000', '493817')).toEqual({
      step: 'done',
      error: null,
      message: null,
      deviceId: PHONE,
    })
    expect(ran[0]).toMatchObject({ args: ['pair', '192.0.2.4:37000'], opts: { input: '493817\n' } })
    expect(known()).toMatchObject([{ guid: GUID, id: PHONE, name: 'Acme Demo Phone' }])
    const kept = [...lines(), ...settings.values(), JSON.stringify(phones.status()), JSON.stringify(printed)]
    expect(kept.join('\n')).not.toContain('493817')
    // The window gets no serial number.
    expect(JSON.stringify(phones.list())).not.toContain('HW1')
  })

  it.each([
    ['Failed: Wrong password or connection was dropped.', 'wrong-code'],
    ['Failed: Unable to start pairing client.', 'not-found'],
  ])('%s is %s, and stores nothing', async (reply, error) => {
    pairReply = reply
    expect(await phones.pairWithCode('192.0.2.4:37000', '123456')).toMatchObject({ step: 'failed', error })
    expect(known()).toEqual([])
  })

  it('says when the phone is paired but does not connect, and keeps it', async () => {
    expect(await phones.pairWithCode('192.0.2.4:37000', '123456')).toMatchObject({ error: 'paired-not-connected' })
    expect(known()).toMatchObject([{ guid: GUID, id: null }])
    expect(await phones.connect('192.0.2.4:41000')).toMatchObject({ step: 'done', deviceId: PHONE })
    // Linked to its entry, so Forget ends that connection.
    expect(known()).toMatchObject([{ guid: GUID, id: PHONE }])
    await phones.forget(phones.list()[0].key)
    expect(lines().at(-1)).toBe('disconnect 192.0.2.4:41000')
  })

  it('a pairing that fails puts the code in no error: the real runner', async () => {
    const failed = run(process.execPath, ['-e', 'process.stdin.resume();process.stdin.on("end",()=>process.exit(3))'], {
      input: '493817\n',
    })
    await expect(failed).rejects.toThrow()
    await failed.catch((err: Error) =>
      expect(`${err.message}${err.stack}${JSON.stringify(err)}`).not.toContain('493817'),
    )
  })

  it('needs adb', async () => {
    adb = null
    expect(await phones.pairWithCode('192.0.2.4:37000', '123456')).toMatchObject({ error: 'no-adb' })
  })
})

describe('QR code', () => {
  const done = () => vi.waitFor(() => expect(['done', 'failed', 'idle']).toContain(phones.status().step))

  it('waits for its own phone, pairs and connects, and the password is only on stdin', async () => {
    let name = ''
    onWait = () => {
      mdns =
        service('switchboard-other', 'pairing', '192.0.2.9:1') +
        service(name, 'pairing', '192.0.2.4:37000') +
        service(GUID, 'connect', '192.0.2.4:41000')
    }
    const { payload } = phones.startQr()
    const m = /^WIFI:T:ADB;S:(switchboard-[0-9a-f]{10});P:([A-Za-z0-9]{12});;$/.exec(payload)!
    name = m[1]
    await done()
    expect(phones.status()).toMatchObject({ step: 'done', deviceId: PHONE })
    expect(ran.filter((r) => r.args[0] === 'pair')).toMatchObject([
      { args: ['pair', '192.0.2.4:37000'], opts: { input: `${m[2]}\n` } },
    ])
    expect([...lines(), ...settings.values(), JSON.stringify(phones.status())].join()).not.toContain(m[2])
    expect(phones.startQr().payload).not.toBe(payload)
    phones.cancel()
  })

  it('gives up when no phone scans it', async () => {
    phones.startQr()
    await done()
    expect(phones.status()).toMatchObject({ step: 'failed', error: 'not-found' })
  })

  it('stops looking when cancelled', async () => {
    onWait = () => phones.cancel()
    phones.startQr()
    await done()
    expect(phones.status().step).toBe('idle')
    expect(count('mdns')).toBe(1)
  })
})

describe('a known phone', () => {
  beforeEach(() => {
    settings.set(DEVICE_WIRELESS_SETTING, JSON.stringify([{ guid: GUID, id: PHONE, name: 'Acme', at: 1 }]))
  })

  it('is connected again on its new port, and a stranger is not', async () => {
    mdns = service('adb-STRANGER-x', 'connect', '192.0.2.9:4000') + service(GUID, 'connect', '192.0.2.4:42000')
    await phones.reconnect([])
    expect(lines()).toEqual(['mdns services', 'connect 192.0.2.4:42000'])
  })

  it('that refuses is not asked all the time, but at once on a new port', async () => {
    connectReply = 'failed to connect'
    mdns = service(GUID, 'connect', '192.0.2.4:42000')
    await phones.reconnect([])
    await phones.reconnect([])
    expect(count('connect')).toBe(1)
    mdns = service(GUID, 'connect', '192.0.2.4:43000')
    await phones.reconnect([])
    expect(count('connect')).toBe(2)
    clock += 30_000
    await phones.reconnect([])
    expect(count('connect')).toBe(3)
  })

  it('that is connected is left alone', async () => {
    mdns = service(GUID, 'connect', '192.0.2.4:42000')
    await phones.reconnect([`${GUID}._adb-tls-connect._tcp`])
    await phones.reconnect(['192.0.2.4:42000'])
    expect(count('connect')).toBe(0)
  })

  it('that is connected by address is not connected to whoever else announces its name', async () => {
    devices = [phone('192.0.2.4:42000')]
    mdns = service(GUID, 'connect', '192.0.2.66:42000')
    await phones.reconnect(['192.0.2.4:42000'])
    expect(count('connect')).toBe(0)
  })

  it('forgotten during the network search is not connected', async () => {
    mdns = service(GUID, 'connect', '192.0.2.4:42000')
    const looking = phones.reconnect([])
    await phones.forget(phones.list()[0].key)
    await looking
    expect(count('connect')).toBe(0)
  })

  it('forgotten while it connects does not stay connected', async () => {
    mdns = service(GUID, 'connect', '192.0.2.4:42000')
    onConnect = () => phones.forget(phones.list()[0].key)
    await phones.reconnect([])
    expect(lines().at(-1)).toBe('disconnect 192.0.2.4:42000')
  })

  it('is forgotten: disconnected, and not connected again', async () => {
    devices = [phone('192.0.2.4:42000')]
    await phones.forget(phones.list()[0].key)
    expect(lines()).toEqual(['disconnect 192.0.2.4:42000'])
    expect(known()).toEqual([])
    mdns = service(GUID, 'connect', '192.0.2.4:42000')
    await phones.reconnect([])
    expect(count('connect')).toBe(0)
  })
})

it('needs the panel, and shows in its state', async () => {
  const fake = fakeDevices()
  try {
    fake.panelOn = false
    await expect(fake.service.pairQr()).rejects.toThrow('Settings > Labs')
    await expect(fake.service.pairCode('192.0.2.4:1', '123456')).rejects.toThrow('Settings > Labs')
    await expect(fake.service.connectPhone('192.0.2.4:1')).rejects.toThrow('Settings > Labs')
    await expect(fake.service.forgetPhone('x')).rejects.toThrow('Settings > Labs')
    expect(fake.adb).toEqual([])
    fake.panelOn = true
    fake.pairReply = 'Failed: Wrong password or connection was dropped.'
    await fake.service.pairCode('192.0.2.4:37000', '123456')
    expect(fake.typed).toEqual(['123456\n'])
    expect(await fake.service.state()).toMatchObject({ pairing: { error: 'wrong-code' }, paired: [] })
  } finally {
    fake.dispose()
  }
})
