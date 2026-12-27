/**
 * Wireless debugging (Android 11 and later): pairing with a QR code or a
 * six-digit code, connecting, and finding a paired phone again when its port
 * changed. Only the owner's window reaches this (`ipc.ts`): there is no agent
 * tool and no phone channel for it.
 *
 * The code goes to adb on its stdin, so no process list shows it, and nothing
 * here logs or stores it. What is stored is the name adb gives the phone.
 */
import { createHash, randomBytes, randomInt } from 'node:crypto'
import { isIP } from 'node:net'
import { DEVICE_WIRELESS_SETTING, type DevicePairing, type DevicePairingError } from '@shared/device-panel'
import { createMainLogger } from '../logger'
import type { FoundDevice, Run } from './platform'

const log = createMainLogger('devices:wireless')

const QR_WAIT_MS = 30_000
const CONNECT_WAIT_MS = 15_000
const POLL_MS = 1_000
/** A phone that refused is asked again after this, or at once when its address changes. */
const RETRY_MS = 30_000

/** `address` as adb takes it, or null. An address only: a name could be an option or resolve anywhere. */
export function parsePhoneAddress(raw: unknown): string | null {
  if (typeof raw !== 'string') return null
  const m = /^(?:\[([0-9a-fA-F:]+)\]|([0-9.]+)):(\d{1,5})$/.exec(raw.trim())
  if (!m || (m[1] ? isIP(m[1]) !== 6 : isIP(m[2]) !== 4)) return null
  const port = Number(m[3])
  return port >= 1 && port <= 65_535 ? `${m[1] ? `[${m[1]}]` : m[2]}:${port}` : null
}

export interface MdnsService {
  name: string
  type: 'pairing' | 'connect'
  address: string
}

export function parseMdnsServices(output: string): MdnsService[] {
  return output.split(/\r?\n/).flatMap((line) => {
    const m = /^(.+?)\s+_adb-tls-(pairing|connect)\._tcp\S*\s+(\S+)\s*$/.exec(line)
    const address = m && parsePhoneAddress(m[3])
    return m && address ? [{ name: m[1], type: m[2] as MdnsService['type'], address }] : []
  })
}

const MESSAGES: Record<DevicePairingError, string> = {
  invalid: 'Enter the IP address and port, and the six digits, as the phone shows them.',
  'wrong-code': 'The phone did not take the code. It is wrong or has expired: open a new one on the phone.',
  'not-found': 'The phone was not found on this network. Both must be on the same Wi-Fi, with the pairing screen open.',
  'paired-not-connected':
    'The phone is paired but did not connect. Turn Wireless debugging off and on, or enter the address it shows.',
  'no-adb': 'The Android tools (adb) are missing.',
  'old-adb': 'This adb is too old to pair over Wi-Fi. Update the Android platform tools.',
  failed: 'Pairing did not work. Try again.',
}

/** The reply of `adb pair`: the phone's name, or why not. */
export function readPairReply(reply: string): { guid: string } | { error: DevicePairingError } {
  const paired = /Successfully paired to \S+ \[guid=([\w.-]{1,128})\]/.exec(reply)
  if (paired) return { guid: paired[1] }
  if (/unknown command/i.test(reply)) return { error: 'old-adb' }
  if (/wrong password|connection was dropped/i.test(reply)) return { error: 'wrong-code' }
  if (/unable to start pairing|refused|timed? ?out|no route|unreachable|failed to connect/i.test(reply))
    return { error: 'not-found' }
  return { error: 'failed' }
}

export interface KnownPhone {
  /** adb's own name for the phone. It holds the serial number, so it never leaves this process. */
  guid: string
  /** The device id, once it was connected. */
  id: string | null
  name: string
  /** Epoch ms. */
  at: number
}

export function parseKnownPhones(raw: string | null): KnownPhone[] {
  if (!raw) return []
  try {
    const list = JSON.parse(raw) as unknown
    if (!Array.isArray(list)) return []
    return list.filter(
      (p): p is KnownPhone =>
        !!p &&
        typeof p.guid === 'string' &&
        /^[\w.-]{1,128}$/.test(p.guid) &&
        (p.id === null || typeof p.id === 'string') &&
        typeof p.name === 'string' &&
        typeof p.at === 'number',
    )
  } catch (err) {
    log.warn('the paired phones row is not readable', err)
    return []
  }
}

const hostOf = (address: string): string => address.slice(0, address.lastIndexOf(':'))
const keyOf = (guid: string): string => createHash('sha256').update(guid).digest('hex').slice(0, 16)
/** adb adds " (2)" and the service type to a name it lists. */
const isNamed = (name: string, guid: string): boolean =>
  name === guid || name.startsWith(`${guid} `) || name.startsWith(`${guid}.`)

export interface WirelessDeps {
  exec: Run
  adb(): string | null
  devices(): Promise<FoundDevice[]>
  getSetting(key: string): string | null
  setSetting(key: string, value: string): void
  onChanged(): void
  now?: () => number
  wait?: (ms: number) => Promise<void>
}

const IDLE: DevicePairing = { step: 'idle', error: null, message: null, deviceId: null }

export class WirelessPhones {
  private pairing: DevicePairing = IDLE
  /** The attempt that may still change `pairing`. */
  private attempt = 0
  /** Where a phone was paired in this run, to know it when the owner types its address. */
  private readonly hosts = new Map<string, string>()
  private readonly tried = new Map<string, { address: string; at: number }>()
  /** Paired phones being connected now, by adb's name. */
  private readonly connecting = new Set<string>()
  private readonly now: () => number
  private readonly wait: (ms: number) => Promise<void>

  constructor(private readonly deps: WirelessDeps) {
    this.now = deps.now ?? Date.now
    this.wait = deps.wait ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)))
  }

  status(): DevicePairing {
    return this.pairing
  }

  known(): KnownPhone[] {
    return parseKnownPhones(this.deps.getSetting(DEVICE_WIRELESS_SETTING))
  }

  /** For the window: a key instead of the name adb uses. */
  list(): Array<{ key: string; id: string | null; name: string; at: number; connecting: boolean }> {
    return this.known().map(({ guid, id, name, at }) => ({
      key: keyOf(guid),
      id,
      name,
      at,
      connecting: this.connecting.has(guid),
    }))
  }

  /** The address of a phone that shows its pairing code now, to fill the field in. Null when none or several do. */
  async pairingAddress(): Promise<string | null> {
    const found = (await this.services()).filter((s) => s.type === 'pairing' && !s.name.startsWith('switchboard-'))
    return found.length === 1 ? found[0].address : null
  }

  /** The owner's Connect on a paired phone: false when it is not on the network or did not answer. */
  async connectKnown(key: string): Promise<boolean> {
    const phone = this.known().find((p) => keyOf(p.guid) === key)
    if (!phone) return false
    this.tried.delete(phone.guid)
    const listed = (await this.deps.devices()).flatMap((d) => d.wifi ?? [])
    await this.reconnect(listed)
    const devices = await this.deps.devices()
    this.bind(devices)
    return devices.some((d) => this.is(phone, d))
  }

  /** The text of the QR code to show. The phone answers in `status()`. */
  startQr(): { payload: string; expiresAt: number } {
    const attempt = this.begin('waiting')
    const name = `switchboard-${randomBytes(5).toString('hex')}`
    const letters = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789'
    const password = Array.from({ length: 12 }, () => letters[randomInt(letters.length)]).join('')
    const expiresAt = this.now() + QR_WAIT_MS
    void this.settle(attempt, async () => {
      while (this.now() < expiresAt) {
        const found = (await this.services()).find((s) => s.type === 'pairing' && s.name === name)
        if (this.attempt !== attempt) return
        if (found) return this.pair(attempt, found.address, password)
        await this.wait(POLL_MS)
        if (this.attempt !== attempt) return
      }
      this.fail(attempt, 'not-found')
    })
    return { payload: `WIFI:T:ADB;S:${name};P:${password};;`, expiresAt }
  }

  async pairWithCode(rawAddress: unknown, code: unknown): Promise<DevicePairing> {
    const attempt = this.begin('pairing')
    const address = parsePhoneAddress(rawAddress)
    if (!address || typeof code !== 'string' || !/^\d{6}$/.test(code)) return this.fail(attempt, 'invalid')
    await this.settle(attempt, () => this.pair(attempt, address, code))
    return this.pairing
  }

  /** The address on the phone's Wireless debugging screen, for a paired phone the network search does not find. */
  async connect(rawAddress: unknown): Promise<DevicePairing> {
    const attempt = this.begin('connecting')
    const address = parsePhoneAddress(rawAddress)
    if (!address) return this.fail(attempt, 'invalid')
    await this.settle(attempt, async () => {
      if (!(await this.connectTo(address))) return void this.fail(attempt, 'paired-not-connected')
      const phone = this.known().find((p) => p.id === null && this.hosts.get(p.guid) === hostOf(address))
      if (phone) this.tried.set(phone.guid, { address, at: this.now() })
      const devices = await this.deps.devices()
      this.bind(devices)
      const device = devices.find((d) => d.wifi?.includes(address))
      if (device) this.set(attempt, { ...IDLE, step: 'done', deviceId: device.id })
      else this.fail(attempt, 'paired-not-connected')
    })
    return this.pairing
  }

  cancel(): void {
    this.begin('idle')
  }

  /** Ends the connection and forgets the phone here. The phone keeps its own list of paired computers. */
  async forget(key: string): Promise<void> {
    const phone = this.known().find((p) => keyOf(p.guid) === key)
    if (!phone) return
    this.save(this.known().filter((p) => p.guid !== phone.guid))
    this.tried.delete(phone.guid)
    const adb = this.deps.adb()
    if (adb) {
      const device = (await this.deps.devices()).find((d) => this.is(phone, d))
      for (const address of device?.wifi ?? []) await this.deps.exec(adb, ['disconnect', address], { reply: true })
    }
    this.deps.onChanged()
  }

  /** Connects paired phones that are on the network but not connected. `serials`: what adb lists as ready. */
  async reconnect(serials: string[]): Promise<void> {
    const missing = this.known().filter((p) => !serials.some((s) => isNamed(s, p.guid)))
    if (missing.length === 0) return
    const services = await this.services()
    for (const phone of missing) {
      const found = services.find((s) => s.type === 'connect' && isNamed(s.name, phone.guid))
      if (!found || serials.includes(found.address)) continue
      const last = this.tried.get(phone.guid)
      if (last?.address === found.address && this.now() - last.at < RETRY_MS) continue
      this.tried.set(phone.guid, { address: found.address, at: this.now() })
      // Already here under another address: anyone on the network can announce its name.
      if (phone.id && (await this.deps.devices()).some((d) => d.id === phone.id && d.running)) continue
      // Forgotten while this looked.
      if (!this.known().some((p) => p.guid === phone.guid)) continue
      this.connecting.add(phone.guid)
      this.deps.onChanged()
      try {
        const connected = await this.connectTo(found.address)
        const adb = this.deps.adb()
        // Forgotten while it connected: `forget` saw no connection to end yet.
        if (connected && adb && !this.known().some((p) => p.guid === phone.guid))
          await this.deps.exec(adb, ['disconnect', found.address], { reply: true })
      } finally {
        this.connecting.delete(phone.guid)
        this.deps.onChanged()
      }
    }
  }

  /** Gives a paired phone its device id and name once it is listed. */
  bind(devices: FoundDevice[]): void {
    const known = this.known()
    let changed = false
    const next = known.map((phone) => {
      const device = devices.find((d) => this.is(phone, d))
      if (!device || (phone.id === device.id && phone.name === device.name)) return phone
      changed = true
      return { ...phone, id: device.id, name: device.name }
    })
    // Paired again under a new name: the newest entry of a phone stays.
    const own = next.filter((p, i) => p.id === null || !next.some((o, j) => j > i && o.id === p.id))
    if (changed || own.length !== known.length) this.save(own)
  }

  private is(phone: KnownPhone, device: FoundDevice): boolean {
    if (phone.id === device.id) return true
    // The address tells only a phone not seen before: later another one can have it.
    const address = phone.id === null ? this.tried.get(phone.guid)?.address : undefined
    return !!device.wifi?.some((w) => isNamed(w, phone.guid) || w === address)
  }

  private async pair(attempt: number, address: string, code: string): Promise<void> {
    const adb = this.deps.adb()
    if (!adb) return void this.fail(attempt, 'no-adb')
    this.set(attempt, { ...IDLE, step: 'pairing' })
    const reply = await this.deps.exec(adb, ['pair', address], { input: `${code}\n`, reply: true, timeoutMs: 30_000 })
    const paired = readPairReply(reply.toString('utf8'))
    if ('error' in paired) return void this.fail(attempt, paired.error)
    // Stored even when this attempt was cancelled meanwhile: the phone did take the pairing.
    const fresh = { guid: paired.guid, id: null, name: 'Android phone', at: this.now() }
    this.save([...this.known().filter((p) => p.guid !== paired.guid), fresh])
    this.hosts.set(paired.guid, hostOf(address))
    log.info('paired a phone over Wi-Fi')
    this.set(attempt, { ...IDLE, step: 'connecting' })
    const until = this.now() + CONNECT_WAIT_MS
    while (this.attempt === attempt && this.now() < until) {
      const devices = await this.deps.devices()
      this.bind(devices)
      const device = devices.find((d) => this.is(fresh, d))
      if (device) return this.set(attempt, { ...IDLE, step: 'done', deviceId: device.id })
      this.tried.delete(paired.guid)
      await this.reconnect(devices.flatMap((d) => d.wifi ?? []))
      await this.wait(POLL_MS)
    }
    this.fail(attempt, 'paired-not-connected')
  }

  private async connectTo(address: string): Promise<boolean> {
    const adb = this.deps.adb()
    if (!adb) return false
    const reply = await this.deps.exec(adb, ['connect', address], { reply: true, timeoutMs: 20_000 })
    return /^(already )?connected to /m.test(reply.toString('utf8'))
  }

  private async services(): Promise<MdnsService[]> {
    const adb = this.deps.adb()
    if (!adb) return []
    return parseMdnsServices((await this.deps.exec(adb, ['mdns', 'services'], { reply: true })).toString('utf8'))
  }

  private save(phones: KnownPhone[]): void {
    this.deps.setSetting(DEVICE_WIRELESS_SETTING, JSON.stringify(phones))
  }

  private begin(step: DevicePairing['step']): number {
    this.attempt++
    this.set(this.attempt, { ...IDLE, step })
    return this.attempt
  }

  private set(attempt: number, next: DevicePairing): void {
    if (this.attempt !== attempt) return
    this.pairing = next
    this.deps.onChanged()
  }

  private fail(attempt: number, error: DevicePairingError): DevicePairing {
    log.info('pairing or connecting a phone failed', { error })
    this.set(attempt, { ...IDLE, step: 'failed', error, message: MESSAGES[error] })
    return this.pairing
  }

  private async settle(attempt: number, step: () => Promise<void>): Promise<void> {
    try {
      if (!this.deps.adb()) this.fail(attempt, 'no-adb')
      else await step()
    } catch (err) {
      log.warn('adb did not answer while pairing', err)
      this.fail(attempt, 'failed')
    }
  }
}
