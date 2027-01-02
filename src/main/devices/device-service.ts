/**
 * The Device panel's backend: which devices exist, which are attached, the one
 * on screen, and what an agent may do. One instance, in the desktop app only.
 *
 * Helper processes: none until the owner opens the Device tab. The video
 * helper runs only while a device is on screen, and the control daemon only
 * after an agent used a device. Both stop with the last attached device and
 * on quit. Virtual devices are never started here without the owner's click.
 */
import {
  DEVICE_CONSENT_SETTING,
  DEVICE_QUALITIES,
  DEVICE_QUALITY_SETTING,
  deviceRow,
  deviceStreamShape,
  isRealPhone,
  parseDeviceConsents,
  type DeviceCapture,
  type DeviceConsent,
  type DeviceConsentState,
  type DeviceControl,
  type DeviceDriver,
  type DeviceGrant,
  type DeviceInfo,
  type DeviceInput,
  type DeviceKind,
  type DevicePairing,
  type DevicePanelState,
  type DeviceQuality,
  type DeviceSetupItem,
  type DeviceShot,
  type DeviceStreamMessage,
  type DeviceStreamShape,
  type DeviceViewState,
  type SameDevice,
} from '@shared/device-panel'
import type { RuntimeMode } from '@shared/provider-events'
import { createMainLogger } from '../logger'
import { OWNER_HAS_DEVICE, type DeviceFacts } from './agent-access'
import { AgentControl, type ControlResult } from './agent-control'
import { HubProcess, openDeviceStream, type DeviceStream } from './hub'
import {
  findPlatformTools,
  helperEnv,
  listDevices,
  parseAdbDevices,
  readAdbVersion,
  readMemory,
  readPhoneAddresses,
  readScreen,
  readScreenSize,
  run,
  shutDownVirtualDevice,
  startVirtualDevice,
  takeScreenshot,
  type DeviceListing,
  type FoundDevice,
  type PlatformTools,
  type Run,
} from './platform'
import { sameDevice, type Requester } from './same-phone'
import { DEVICE_TOOLS_DOWNLOAD_BYTES, DeviceTools } from './tools'
import { WirelessPhones, parsePhoneAddress } from './wireless'

const log = createMainLogger('devices:service')

/** Switching tabs and back keeps the helper; leaving the tab stops it. */
const HUB_GRACE_MS = 5_000
/** How often the open tab looks for adb, a device or a paired phone that appeared. */
const WATCH_MS = 3_000
/** Listing simulators can hang on a half-installed Xcode: Android is shown without them after this. */
const SIMULATOR_WAIT_MS = 2_000

export interface DeviceServiceDeps {
  /** `<userData>/devices`. */
  root: string
  getSetting(key: string): string | null
  setSetting(key: string, value: string): void
  /** The panel switch, read now. */
  panelOn(): boolean
  /** Both switches, read now. */
  agentsOn(): boolean
  /** Shrinks a screenshot for an agent. */
  shrink(png: Buffer): { data: Buffer; mimeType: string }
  /** `state()` would answer something new. */
  onChanged(): void
  exec?: Run
  findTools?: () => Promise<PlatformTools>
  tools?: DeviceTools
  hub?: Pick<HubProcess, 'start' | 'stop'>
  openStream?: typeof openDeviceStream
  control?: Pick<AgentControl, 'run' | 'stop'>
  graceMs?: number
  watchMs?: number
  simulatorWaitMs?: number
  /** This computer's name, for the cards. */
  computer: string
  /** A chat's title and its agent's name. */
  chat(chatId: string): { title: string | null; agent: string }
  /** Leaves a row in a chat's timeline. */
  note(chatId: string, text: string): void
}

interface View {
  device: FoundDevice
  stream: DeviceStream | null
  emit: (message: DeviceStreamMessage) => void
  state: DeviceViewState
  message: string | null
  /** Asked once, for the ring on an agent's tap. */
  size?: Promise<{ width: number; height: number } | null>
}

/** What agents do on one device, in memory: a restart ends all of it. */
interface AgentUse {
  /** Root ids of the chats that opened it. */
  chats: Set<string>
  /** Chats the owner allowed once. */
  once: Set<string>
  /** The owner pressed Stop: a stored `always` does not count until the owner gives it again. */
  stopped: boolean
  /** The owner took it over from these chats. Null while agents may use it. */
  takenFrom: Set<string> | null
  /** Commands on their way or running, by the chat that sent them. */
  running: Map<AbortController, string>
  /** Chats with a row that says they may use it. */
  told: Set<string>
}

type RotationBefore = { auto: string; turn: string }

const STOPPED: ControlResult = { ok: false, text: 'Stopped before it ran.' }

/** The control tool's refusal when it has no session yet; it says itself that nothing reached the device. */
const NO_SESSION = /SESSION_NOT_FOUND[\s\S]*Not dispatched/

/** The size is in the first chunk of every PNG. */
function pngSize(png: Buffer): { width: number; height: number } {
  return png.length >= 24 ? { width: png.readUInt32BE(16), height: png.readUInt32BE(20) } : { width: 0, height: 0 }
}

export class DeviceService {
  private readonly tools: DeviceTools
  private readonly hub: Pick<HubProcess, 'start' | 'stop'>
  private readonly control: Pick<AgentControl, 'run' | 'stop'>
  private readonly exec: Run
  private readonly wireless: WirelessPhones
  private platform: PlatformTools | null = null
  private simulators: DeviceListing = { devices: [], problems: [], unauthorized: 0 }
  /** By platform, so an Xcode that fails does not keep an unplugged phone attached. */
  private listingFailed = { android: false, ios: false }
  private simulatorRead: Promise<void> | null = null
  private watchTimer: ReturnType<typeof setInterval> | undefined
  /** What the owner holds down on the screen, to let go of when an agent starts to drive. */
  private touch: { x: number; y: number } | null = null
  private readonly keys = new Map<string, string>()
  /** Chats whose turn ended while their command still ran: they stop driving with it. */
  private readonly leaving = new Set<string>()
  /** Chats whose device access was stopped: each needs a new card, for any device. */
  private readonly stoppedChats = new Set<string>()
  /** How often a chat's turn ended, and its access was stopped: see `mark`. */
  private readonly turns = new Map<string, number>()
  private readonly stops = new Map<string, number>()
  /** The owner opened the Device tab in this run. */
  private opened = false
  /** Devices the owner attached, with the root ids of the chats. An agent's own are in `agents`. */
  private readonly owned = new Map<string, Set<string>>()
  /** Devices a chat's owner said no to in this turn. */
  private readonly denied = new Map<string, Set<string>>()
  private readonly shots = new Map<string, DeviceShot>()
  /** Virtual devices this run started: they stop when it quits. */
  private readonly started = new Set<string>()
  /** Ends a start of this run, also before the device is listed. */
  private readonly launches = new Map<string, () => Promise<void>>()
  /** Counts `stopAll`, so a start it overtook starts nothing. */
  private stopped = 0
  /** Last names seen, for the rows of a device that is gone. */
  private readonly names = new Map<string, string>()
  private adbVersion: { path: string; version: string } | null = null
  private installCancel: AbortController | null = null
  private readonly agents = new Map<string, AgentUse>()
  private readonly drivers = new Map<string, DeviceDriver>()
  private view: View | null = null
  /** Counts changes of what is shown, so a slow `show` that was overtaken starts nothing. */
  private shows = 0
  /** Devices the owner is shutting down: an agent command now could start one again. */
  private readonly closing = new Set<string>()
  /** The device the running video helper serves. */
  private hubDevice: {
    id: string
    address: string | null
    shape: string
    endpoint: { port: number; token: string }
  } | null = null
  private graceTimer: ReturnType<typeof setTimeout> | undefined
  /** Hub starts and stops, one at a time. */
  private hubQueue: Promise<unknown> = Promise.resolve()
  private installing: Promise<void> | null = null
  private installError: string | null = null
  private installedBytes = 0
  private controlUsed = false
  /** Phones this panel turned: the turn, and the phone's own auto-rotate and turn to put back (null: nothing to). */
  private readonly turned = new Map<string, { turn: number; before: RotationBefore | null }>()

  constructor(private readonly deps: DeviceServiceDeps) {
    this.tools = deps.tools ?? new DeviceTools(deps.root)
    this.hub = deps.hub ?? new HubProcess(`${deps.root}/hub`)
    this.control = deps.control ?? new AgentControl(deps.root)
    this.exec = deps.exec ?? run
    this.wireless = new WirelessPhones({
      exec: this.exec,
      adb: () => this.platform?.adb ?? null,
      devices: async () => (await this.listAndroid()).devices,
      getSetting: deps.getSetting,
      setSetting: deps.setSetting,
      onChanged: deps.onChanged,
    })
  }

  get computer(): string {
    return this.deps.computer
  }

  get isOpen(): boolean {
    return this.opened
  }

  // ─── The panel ────────────────────────────────────────────────

  /** Reads the setup and the devices. The Device tab calls it, which is what lets anything start. */
  async state(chatId: string | null = null): Promise<DevicePanelState> {
    this.requirePanel()
    this.opened = true
    const platform = await this.refreshPlatform()
    const { devices, problems, unauthorized } = await this.list()
    this.dropGone(devices)
    this.wireless.bind(devices)
    if (platform.adb && this.adbVersion?.path !== platform.adb)
      this.adbVersion = { path: platform.adb, version: await readAdbVersion(platform.adb, this.exec) }
    const infos: DeviceInfo[] = []
    for (const d of devices) {
      const attached = this.attached(d.id)
      const shown = this.view?.device.id === d.id ? this.view : null
      const use = this.agents.get(d.id)
      const screen = attached ? await readScreen(platform, d, this.exec) : { locked: null, on: null }
      const driver = this.drivers.get(d.id) ?? null
      const driving = driver?.who === 'agent' ? driver.chatId : use?.takenFrom ? [...use.takenFrom][0] : null
      infos.push({
        id: d.id,
        name: d.name,
        kind: d.kind,
        version: d.version,
        running: d.running,
        attached,
        view: shown?.state ?? (attached ? 'paused' : 'off'),
        viewMessage: shown?.message ?? null,
        locked: screen.locked,
        screenOn: screen.on,
        ownerChats: [...(this.owned.get(d.id) ?? [])],
        startedByUs: this.started.has(d.id),
        quality: this.quality(d.id),
        consent: this.consentState(d.id),
        agentChats: [...(use?.chats ?? [])],
        driver,
        driverChat: driving ? { id: driving, ...this.deps.chat(driving) } : null,
        agentsStopped: !!use?.stopped && use.once.size === 0,
        takenOver: !!use?.takenFrom,
        link: d.link ?? null,
      })
    }
    return {
      tools: {
        status: this.tools.installed()
          ? 'ready'
          : this.installing
            ? 'downloading'
            : this.installError
              ? 'failed'
              : 'missing',
        doneBytes: this.installedBytes,
        totalBytes: DEVICE_TOOLS_DOWNLOAD_BYTES,
        error: this.installError,
      },
      setup: setupItems(platform),
      devices: infos,
      unauthorized,
      problems,
      pairing: this.wireless.status(),
      paired: this.wireless.list(),
      os: process.platform === 'darwin' ? 'mac' : process.platform === 'win32' ? 'windows' : 'linux',
      adb: platform.adb ? this.adbVersion : null,
      simulators: platform.simctl,
      agentsOn: this.deps.agentsOn(),
      chatId,
    }
  }

  /** While the tab is open: adb, a device or a paired phone that appears moves the panel on by itself. */
  watch(on: boolean): void {
    clearInterval(this.watchTimer)
    this.watchTimer = undefined
    if (!on || !this.deps.panelOn()) return
    let seen: string | null = null
    let busy = false
    let failed = false
    const look = async (): Promise<void> => {
      if (busy) return
      busy = true
      try {
        // Found again when it was missing or stopped answering, for example because it was removed.
        const adb = (failed ? null : this.platform?.adb) ?? (await this.refreshPlatform()).adb
        failed = false
        const listed = adb ? (await this.exec(adb, ['devices', '-l'])).toString('utf8') : ''
        // The status line also says when the shown screen was locked or went off.
        const shown = this.view?.device
        const screen = shown && this.platform ? await readScreen(this.platform, shown, this.exec) : null
        const now = `${listed}\0${shown?.id ?? ''}\0${JSON.stringify(screen)}`
        if (this.watchTimer !== timer) return
        if (seen !== null && now !== seen) this.deps.onChanged()
        seen = now
        if (adb) await this.wireless.reconnect(parseAdbDevices(listed).ready)
      } catch (err) {
        if (!failed) log.warn('looking for devices failed', err)
        failed = true
      } finally {
        busy = false
      }
    }
    const timer = setInterval(() => void look(), this.deps.watchMs ?? WATCH_MS)
    this.watchTimer = timer
    timer.unref?.()
    void look()
  }

  // ─── Wi-Fi pairing (the owner's window only, see `ipc.ts`) ────

  async pairQr(): Promise<{ payload: string; expiresAt: number }> {
    await this.findAdb()
    return this.wireless.startQr()
  }

  async pairCode(address: unknown, code: unknown): Promise<DevicePairing> {
    await this.findAdb()
    return this.wireless.pairWithCode(address, code)
  }

  pairCancel(): void {
    this.wireless.cancel()
  }

  async connectPhone(address: unknown): Promise<DevicePairing> {
    await this.findAdb()
    return this.wireless.connect(address)
  }

  async connectKnown(key: string): Promise<boolean> {
    await this.findAdb()
    return this.wireless.connectKnown(key)
  }

  async pairingAddress(): Promise<string | null> {
    await this.findAdb()
    return this.wireless.pairingAddress()
  }

  /** Agents lose the phone too. */
  async forgetPhone(key: string): Promise<void> {
    await this.findAdb()
    const id = this.wireless.list().find((p) => p.key === key)?.id
    if (id) await this.detach(id)
    await this.wireless.forget(key)
  }

  private async findAdb(): Promise<void> {
    this.requirePanel()
    if (!this.platform?.adb) await this.refreshPlatform()
  }

  // ─── Who drives ───────────────────────────────────────────────

  /**
   * The owner takes the device from an agent. What the agent runs there ends,
   * and every device tool is refused until `handBack` or the end of its turn,
   * which itself goes on. The refusal is set before anything is awaited.
   */
  async takeOver(id: string): Promise<void> {
    this.requirePanel()
    const use = this.agents.get(id)
    const driver = this.drivers.get(id)
    // While anything runs there, an agent is the driver (`noLongerDrives`).
    if (!use || driver?.who !== 'agent') throw new Error('No agent is using that device.')
    use.takenFrom = new Set([driver.chatId, ...use.running.values()])
    const running = use.running.size > 0
    for (const command of use.running.keys()) command.abort()
    log.info('the owner took a device over', { id })
    this.deps.note(driver.chatId, deviceRow.tookOver(this.nameOf(id)))
    this.drive(id, { who: 'owner', at: Date.now() })
    if (running) await this.stopControl()
  }

  handBack(id: string): void {
    this.requirePanel()
    const use = this.agents.get(id)
    if (!use?.takenFrom) return
    const chatId = [...use.takenFrom].find((chat) => use.chats.has(chat))
    use.takenFrom = null
    if (chatId) this.deps.note(chatId, deviceRow.handedBack(this.nameOf(id)))
    log.info('the owner handed a device back', { id })
    if (chatId) this.drive(id, { who: 'agent', chatId, busy: false, at: Date.now() })
    this.deps.onChanged()
  }

  /**
   * Differs after the chat was stopped, or, for a call of its turn, after that
   * turn ended: what waited on adb meanwhile must not go on.
   */
  mark(chatId: string, ownTurn: boolean): number {
    return (this.stops.get(chatId) ?? 0) + (ownTurn ? (this.turns.get(chatId) ?? 0) : 0)
  }

  /** The chat's turn ended: it drives nothing, and a take over from it is done. */
  turnEnded(chatId: string): void {
    this.turns.set(chatId, (this.turns.get(chatId) ?? 0) + 1)
    this.denied.delete(chatId)
    this.letGo(chatId)
    for (const use of this.agents.values()) {
      if (!use.takenFrom?.delete(chatId) || use.takenFrom.size > 0) continue
      use.takenFrom = null
      this.deps.onChanged()
    }
  }

  /** The chat stops driving, once the command it may still run has ended. */
  letGo(chatId: string): void {
    if ([...this.agents.values()].some((use) => [...use.running.values()].includes(chatId))) {
      this.leaving.add(chatId)
      return
    }
    this.leaving.delete(chatId)
    for (const id of [...this.drivers.keys()]) this.noLongerDrives(id, chatId)
  }

  /** Another chat whose command still runs there drives now, or nobody. */
  private noLongerDrives(id: string, chatId: string): void {
    const driver = this.drivers.get(id)
    if (driver?.who !== 'agent' || driver.chatId !== chatId) return
    const next = [...(this.agents.get(id)?.running.values() ?? [])].find((chat) => chat !== chatId)
    if (next) return this.drive(id, { who: 'agent', chatId: next, busy: true, at: Date.now() })
    this.drivers.delete(id)
    this.deps.onChanged()
  }

  private agentDrives(id: string): boolean {
    return this.drivers.get(id)?.who === 'agent'
  }

  async installTools(): Promise<void> {
    this.requirePanel()
    this.installError = null
    const cancel = (this.installCancel ??= new AbortController())
    this.installing ??= this.tools
      .install((bytes) => {
        const news = Math.floor(bytes / 1_000_000) !== Math.floor(this.installedBytes / 1_000_000)
        this.installedBytes = bytes
        if (news) this.deps.onChanged()
      }, cancel.signal)
      .catch((err: unknown) => {
        if (cancel.signal.aborted) return log.info('the owner cancelled the device tools download')
        log.warn('device tools were not installed', err)
        this.installError = err instanceof Error ? err.message : String(err)
      })
      .finally(() => {
        this.installing = null
        this.installCancel = null
        this.installedBytes = 0
        this.deps.onChanged()
      })
    this.deps.onChanged()
    await this.installing
  }

  cancelInstall(): void {
    this.installCancel?.abort()
  }

  /** `chatId`: the root id of the chat beside the panel. A chat has one device, so its last one goes. */
  async attach(id: string, chatId = ''): Promise<void> {
    this.requirePanel()
    const device = await this.find(id)
    if (!device?.running) throw new Error('That device is not connected.')
    const before = [...this.owned].filter(([other, chats]) => other !== id && chats.has(chatId)).map(([other]) => other)
    this.owned.set(id, (this.owned.get(id) ?? new Set()).add(chatId))
    for (const other of before) await this.disown(other, chatId)
    this.deps.onChanged()
  }

  private async disown(id: string, chatId: string): Promise<void> {
    const chats = this.owned.get(id)
    if (!chats?.delete(chatId)) return
    if (chats.size === 0) this.owned.delete(id)
    await this.release(id)
  }

  /** The owner's detach, in one chat or everywhere: agents there lose the device too. */
  async detach(id: string, chatId?: string): Promise<void> {
    if (chatId !== undefined) {
      const use = this.agents.get(id)
      for (const [command, chat] of use?.running ?? []) if (chat === chatId) command.abort()
      await this.closeForAgent(id, chatId)
      return this.disown(id, chatId)
    }
    this.owned.delete(id)
    const use = this.agents.get(id)
    if (use) {
      for (const command of use.running.keys()) command.abort()
      use.chats.clear()
      use.once.clear()
      use.told.clear()
    }
    await this.release(id)
  }

  private nameOf(id: string): string {
    return this.names.get(id) ?? 'the device'
  }

  private quality(id: string): DeviceQuality {
    return this.qualities()[id] ?? 'auto'
  }

  private qualities(): Record<string, DeviceQuality> {
    try {
      const stored = JSON.parse(this.deps.getSetting(DEVICE_QUALITY_SETTING) ?? '{}') as unknown
      if (!stored || typeof stored !== 'object' || Array.isArray(stored)) return {}
      return Object.fromEntries(Object.entries(stored).filter(([, q]) => DEVICE_QUALITIES.includes(q)))
    } catch (err) {
      log.warn('the picture quality row is not readable', err)
      return {}
    }
  }

  /** Counts from the next `show`. */
  setQuality(id: string, quality: DeviceQuality): void {
    this.requirePanel()
    if (!DEVICE_QUALITIES.includes(quality)) throw new Error('Not a picture quality.')
    this.deps.setSetting(DEVICE_QUALITY_SETTING, JSON.stringify({ ...this.qualities(), [id]: quality }))
    this.deps.onChanged()
  }

  /** Puts a device on screen, or none. Only one is ever captured. `panelSide`: see `deviceStreamShape`. */
  async show(id: string | null, emit: (message: DeviceStreamMessage) => void, panelSide = 0): Promise<void> {
    if (id === null) return this.hide()
    this.requirePanel()
    if (!this.attached(id)) throw new Error('Attach the device first.')
    this.hide()
    const show = this.shows
    const device = await this.find(id)
    if (this.shows !== show) return
    this.requirePanel()
    if (!device?.running || !this.attached(id)) throw new Error('That device is not connected.')
    clearTimeout(this.graceTimer)
    if (!this.tools.installed()) throw new Error('Download the device tools first.')
    const view: View = {
      device,
      stream: null,
      state: 'connecting',
      message: null,
      emit: (message) => {
        if (this.view !== view) return
        if (message.type === 'status') {
          view.state = message.status
          view.message = message.message ?? null
          this.deps.onChanged()
        }
        emit(message)
      },
    }
    this.view = view
    view.emit({ type: 'status', status: 'connecting' })
    try {
      const endpoint = await this.startHub(view, deviceStreamShape(this.quality(id), panelSide))
      if (this.view !== view) return
      view.stream = (this.deps.openStream ?? openDeviceStream)(endpoint, device, view.emit)
    } catch (err) {
      if (this.view !== view) return log.debug('a hidden device screen did not start', err)
      log.warn('the device screen did not start', err)
      view.emit({ type: 'status', status: 'lost', message: err instanceof Error ? err.message : String(err) })
    }
  }

  /** The owner's input. False when it was not sent: nothing is shown, or an agent drives. */
  input(input: DeviceInput): boolean {
    const view = this.view
    if (!view?.stream) return false
    if (input.type !== 'keyframe') {
      if (this.agentDrives(view.device.id)) return false
      if (input.type === 'touch') this.touch = input.phase === 'end' ? null : { x: input.x, y: input.y }
      if (input.type === 'key' && input.phase === 'down') this.keys.set(input.code, input.key)
      if (input.type === 'key' && input.phase === 'up') this.keys.delete(input.code)
      this.drive(view.device.id, { who: 'owner', at: Date.now() })
    }
    view.stream.input(input)
    return true
  }

  /** Lifts the owner's finger and keys: once an agent drives, their own release is refused. */
  private liftInput(id: string): void {
    if (this.view?.device.id !== id) return
    const stream = this.view.stream
    if (this.touch) stream?.input({ type: 'touch', phase: 'end', ...this.touch })
    for (const [code, key] of this.keys) stream?.input({ type: 'key', phase: 'up', key, code })
    this.touch = null
    this.keys.clear()
  }

  async rotate(id: string): Promise<void> {
    this.requirePanel()
    const device = await this.connected(id)
    if (this.agentDrives(id)) throw new Error('An agent is using that device. Take over first.')
    if (device.kind === 'ios-simulator') {
      if (this.view?.device.id !== id || !this.view.stream?.rotate()) throw new Error('Show the simulator first.')
      return
    }
    const adb = this.platform!.adb!
    const shell = (...args: string[]): Promise<Buffer> => this.exec(adb, ['-s', device.address!, 'shell', ...args])
    if (device.kind === 'android-emulator') {
      const turn = ((this.turned.get(id)?.turn ?? 0) + 1) % 4
      this.turned.set(id, { turn, before: null })
      // An emulator turns by its sensor, so apps see a real rotation.
      const gravity = ['0:9.81:0', '9.81:0:0', '0:-9.81:0', '-9.81:0:0'][turn]
      await shell('settings', 'put', 'system', 'accelerometer_rotation', '1')
      await this.exec(adb, ['-s', device.address!, 'emu', 'sensor', 'set', 'acceleration', gravity])
      return
    }
    // Settings, not `cmd window user-rotation`: Android 11 and older name that command differently.
    const entry = await this.rememberRotation(device)
    const turn = (entry.turn + 1) % 4
    await shell('settings', 'put', 'system', 'accelerometer_rotation', '0')
    await shell('settings', 'put', 'system', 'user_rotation', String(turn))
    this.turned.set(id, { turn, before: entry.before })
  }

  /** Keeps a phone's own auto-rotate and turn before the first write, so a failed second one still puts them back. */
  private async rememberRotation(device: FoundDevice): Promise<{ turn: number; before: RotationBefore | null }> {
    const known = this.turned.get(device.id)
    if (known) return known
    const auto = await this.readRotation(device, 'accelerometer_rotation')
    const turn = await this.readRotation(device, 'user_rotation')
    const entry = { turn: auto === '1' ? 0 : Number(turn), before: { auto, turn } }
    if (this.attached(device.id)) this.turned.set(device.id, entry)
    return entry
  }

  /** After an agent turned it, so the owner's next turn goes on from there. */
  private async noteTurn(device: FoundDevice): Promise<void> {
    const entry = this.turned.get(device.id)
    if (!entry) return
    try {
      entry.turn = Number(await this.readRotation(device, 'user_rotation'))
    } catch (err) {
      log.warn('could not read how the phone is turned', err)
    }
  }

  private async readRotation(device: FoundDevice, key: string): Promise<string> {
    const args = ['-s', device.address!, 'shell', 'settings', 'get', 'system', key]
    const value = (await this.exec(this.platform!.adb!, args)).toString('utf8').trim()
    return /^[0-3]$/.test(value) ? value : '0'
  }

  /** The owner's screenshot, full size. */
  async screenshot(id: string): Promise<Buffer> {
    this.requirePanel()
    return takeScreenshot(this.platform!, await this.connected(id), this.exec)
  }

  async capture(id: string): Promise<DeviceCapture> {
    const png = await this.screenshot(id)
    return { png: new Uint8Array(png), ...pngSize(png) }
  }

  memory(): ReturnType<typeof readMemory> {
    return readMemory(this.exec)
  }

  /** Only the owner's button calls this: no agent path does. */
  async start(id: string): Promise<void> {
    this.requirePanel()
    const stoppedBefore = this.stopped
    const device = await this.find(id)
    if (this.stopped !== stoppedBefore) throw new Error('The Device tab was switched off.')
    if (!device || device.running) throw new Error('That device is already running or gone.')
    const ended = (): void => {
      this.launches.delete(id)
      if (this.started.delete(id)) this.deps.onChanged()
    }
    this.started.add(id)
    this.deps.onChanged()
    try {
      const end = await startVirtualDevice(this.platform!, device, this.exec, ended)
      if (this.stopped !== stoppedBefore) await end()
      else if (this.started.has(id)) this.launches.set(id, end)
    } catch (err) {
      ended()
      throw err
    }
  }

  async shutDown(id: string): Promise<void> {
    this.requirePanel()
    const device = await this.find(id)
    if (!device?.running) return
    this.closing.add(id)
    try {
      await this.detach(id)
      await shutDownVirtualDevice(this.platform!, device, this.exec)
      this.started.delete(id)
      this.launches.delete(id)
    } finally {
      this.closing.delete(id)
    }
  }

  // ─── Consent ──────────────────────────────────────────────────

  consents(): DeviceConsent[] {
    // A real phone is never allowed for good, whatever is stored.
    return parseDeviceConsents(this.deps.getSetting(DEVICE_CONSENT_SETTING)).filter(
      (c) => c.state !== 'always' || !isRealPhone(c.id),
    )
  }

  /** For Settings: what agents may use, or use now. */
  grants(): DeviceGrant[] {
    const kindOf = (id: string): DeviceKind =>
      isRealPhone(id) ? 'android-phone' : id.startsWith('ios-') ? 'ios-simulator' : 'android-emulator'
    const always = this.consents().filter((c) => c.state === 'always')
    const once = [...this.agents].filter(([id, use]) => use.once.size > 0 && !always.some((c) => c.id === id))
    return [
      ...always.map((c) => ({
        id: c.id,
        name: c.name,
        kind: kindOf(c.id),
        always: true,
        chats: this.agents.get(c.id)?.chats.size ?? 0,
      })),
      ...once.map(([id, use]) => ({
        id,
        name: this.nameOf(id),
        kind: kindOf(id),
        always: false,
        chats: use.once.size,
      })),
    ]
  }

  private consentState(id: string): DeviceConsentState {
    const use = this.agents.get(id)
    if (use?.stopped) return use.once.size ? 'once' : 'needed'
    const stored = this.consents().find((c) => c.id === id)?.state
    if (stored === 'always') return 'always'
    if (use?.once.size) return 'once'
    return stored ?? 'needed'
  }

  private store(entry: DeviceConsent): void {
    const next = [...this.consents().filter((c) => c.id !== entry.id), entry]
    this.deps.setSetting(DEVICE_CONSENT_SETTING, JSON.stringify(next))
  }

  /**
   * The owner approved a device card: for this chat until it closes the device,
   * or, for a virtual device only, for every chat.
   */
  grant(device: FoundDevice, chatId: string, asked: 'once' | 'always'): void {
    const scope = isRealPhone(device.id) ? 'once' : asked
    const use = this.use(device.id)
    this.stoppedChats.delete(chatId)
    this.denied.delete(chatId)
    // The answered card is the row.
    use.told.add(chatId)
    if (scope === 'always') {
      use.stopped = false
      this.store({ id: device.id, name: device.name, state: 'always', at: Date.now() })
    } else use.once.add(chatId)
    log.info('the owner let agents use a device', { id: device.id, scope })
  }

  /** The owner said no: this chat's agent may not ask again until its turn ends. */
  deny(id: string, chatId: string): void {
    this.denied.set(chatId, (this.denied.get(chatId) ?? new Set()).add(id))
  }

  /** Whether a phone that shows a card is the device the card is about. */
  async sameAs(id: string, requester: Requester): Promise<SameDevice> {
    const device = await this.find(id)
    if (!device) return 'unknown'
    const wifi = (device.wifi ?? []).flatMap((w) => parsePhoneAddress(w)?.replace(/^\[|\]?:\d+$/g, '') ?? [])
    const own = isRealPhone(id) ? await readPhoneAddresses(this.platform!, device, this.exec) : []
    return sameDevice(device, [...wifi, ...own], requester)
  }

  /** An agent has the very phone that asks: whatever it approves may be the agent's own tap. */
  async isAgentsPhone(requester: Requester): Promise<boolean> {
    for (const [id, use] of [...this.agents])
      if (use.chats.size > 0 && (await this.sameAs(id, requester)) === 'yes') return true
    return false
  }

  /** Takes a device back for good: the next use asks again. Cuts what runs now. */
  async revoke(id: string): Promise<void> {
    const known = this.consents().find((c) => c.id === id)
    if (known) this.store({ ...known, state: 'revoked', at: Date.now() })
    log.info('the owner took a device back from agents', { id })
    await this.cutAgents(id)
  }

  /**
   * The owner's Stop. The refusal is set before anything is awaited, so a call
   * that already passed the gate is refused in `runForAgent`; then the running
   * command and the daemon behind it are killed. A stored `always` stays, but
   * agents need a new card before they go on.
   */
  async stopAgents(id: string): Promise<void> {
    this.use(id).stopped = true
    log.info('the owner stopped agents on a device', { id })
    await this.cutAgents(id)
  }

  /**
   * Stop for every device this chat uses or was allowed, and a new card for the
   * chat on any other. A paired phone may ask for it.
   */
  async stopChat(chatId: string, from?: string): Promise<void> {
    this.stops.set(chatId, (this.stops.get(chatId) ?? 0) + 1)
    this.stoppedChats.add(chatId)
    const ids = [...this.agents].filter(([, use]) => use.chats.has(chatId) || use.once.has(chatId)).map(([id]) => id)
    if (from) {
      if (ids.length > 0) this.deps.note(chatId, deviceRow.stoppedFrom(from))
      for (const id of ids) {
        this.agents.get(id)!.chats.delete(chatId)
        this.agents.get(id)!.once.delete(chatId)
      }
    }
    await Promise.all(ids.map((id) => this.stopAgents(id)))
  }

  /** The agents' switch, or the panel's, went off. */
  async settingChanged(): Promise<void> {
    if (!this.deps.panelOn()) await this.stopAll()
    else if (!this.deps.agentsOn()) await Promise.all([...this.agents.keys()].map((id) => this.cutAgents(id)))
  }

  private async cutAgents(id: string): Promise<void> {
    const use = this.agents.get(id)
    if (use) {
      for (const command of use.running.keys()) command.abort()
      const chats = new Set([...use.chats, ...use.once])
      use.running.clear()
      use.chats.clear()
      use.once.clear()
      use.told.clear()
      for (const chat of chats) this.deps.note(chat, deviceRow.stopped(this.nameOf(id)))
      use.takenFrom = null
    }
    if (this.drivers.get(id)?.who === 'agent') this.drivers.delete(id)
    await this.stopControl()
    await this.release(id)
  }

  // ─── Agents (every call is authorized in mcp/device-tools.ts) ──

  /**
   * What the gate decides on, read now. The device is matched by its identity,
   * not its last address. `touches`: the call acts on the screen, so whether
   * a phone is locked counts.
   */
  async facts(chatId: string, mode: RuntimeMode, id: string | null, touches = false): Promise<DeviceFacts> {
    const enabled = this.deps.agentsOn()
    const ready = this.opened && this.tools.installed()
    // Nothing starts, not even adb's own server, for an agent that may not go on.
    const device = enabled && ready && id ? await this.find(id) : undefined
    const locked =
      touches && device && isRealPhone(device.id)
        ? (await readScreen(this.platform!, device, this.exec)).locked === true
        : false
    // Read after the wait, so a Stop or a revoke during it counts.
    const use = id ? this.agents.get(id) : undefined
    return {
      enabled: enabled && this.deps.agentsOn(),
      ready,
      mode,
      device: device && this.closing.has(device.id) ? { ...device, running: false } : device,
      consented: !!id && this.allowed(id, chatId),
      open: use?.chats.has(chatId) ?? false,
      stopped: this.isStopped(id, chatId),
      locked,
      denied: !!id && (this.denied.get(chatId)?.has(id) ?? false),
      takenOver: id ? !!use?.takenFrom : [...this.agents.values()].some((u) => u.takenFrom?.has(chatId)),
    }
  }

  /** A chat allowed again after a Stop goes on; a stored `always` does not come back for the others. */
  private isStopped(id: string | null, chatId: string): boolean {
    const use = id ? this.agents.get(id) : undefined
    return this.stoppedChats.has(chatId) || (!!use?.stopped && !use.once.has(chatId))
  }

  private allowed(id: string, chatId: string): boolean {
    if (this.isStopped(id, chatId)) return false
    return (
      this.consents().some((c) => c.id === id && c.state === 'always') ||
      (this.agents.get(id)?.once.has(chatId) ?? false)
    )
  }

  async listForAgent(chatId: string): Promise<Array<FoundDevice & { open: boolean; allowed: boolean }>> {
    await this.refreshPlatform()
    const { devices } = await this.list()
    return devices.map((d) => ({
      ...d,
      open: this.agents.get(d.id)?.chats.has(chatId) ?? false,
      allowed: this.allowed(d.id, chatId),
    }))
  }

  openForAgent(device: FoundDevice, chatId: string): void {
    const use = this.use(device.id)
    use.chats.add(chatId)
    // The first use in a chat without a card of its own: allowed for every chat before.
    if (!use.told.has(chatId)) this.deps.note(chatId, deviceRow.allowed(device.name, 'always'))
    use.told.add(chatId)
    if (!use.takenFrom) this.drive(device.id, { who: 'agent', chatId, busy: false, at: Date.now() })
  }

  /** The chat is done with it, or ended. The device stays attached while the owner or another chat has it. */
  async closeForAgent(id: string, chatId: string): Promise<void> {
    const use = this.agents.get(id)
    if (!use) return
    use.chats.delete(chatId)
    use.once.delete(chatId)
    this.noLongerDrives(id, chatId)
    await this.release(id)
    // The control tool keeps a device for the chat that used it, also when the owner has it beside the chat.
    // Another chat's session starts again with its next snapshot; one that runs a command is left alone.
    if (![...this.agents.values()].some((other) => other.running.size > 0)) await this.stopControl()
  }

  /** The user pressed Stop in the chat: what it runs on a device ends, and it may go on in a later turn. */
  interruptChat(chatId: string): void {
    this.turns.set(chatId, (this.turns.get(chatId) ?? 0) + 1)
    for (const use of this.agents.values())
      for (const [command, chat] of use.running) if (chat === chatId) command.abort()
  }

  /** The chat was stopped, or `ended`: archived, so the owner's own device goes too. */
  async closeChat(chatId: string, ended = false): Promise<void> {
    this.interruptChat(chatId)
    this.turnEnded(chatId)
    if (ended) {
      this.shots.delete(chatId)
      for (const id of [...this.owned.keys()]) await this.disown(id, chatId)
    }
    for (const [id, use] of this.agents) {
      if (use.chats.has(chatId) || use.once.has(chatId)) await this.closeForAgent(id, chatId)
    }
  }

  async screenshotForAgent(
    device: FoundDevice,
    chatId: string,
  ): Promise<{ data: Buffer; mimeType: string; width: number; height: number }> {
    const png = await takeScreenshot(this.platform!, device, this.exec)
    // A Stop or a revoke while it was taken: the agent does not see it.
    if (!this.mayUse(device.id, chatId)) throw new Error(this.whyNot(device.id))
    const shot = this.deps.shrink(png)
    this.shots.set(chatId, {
      device: device.name,
      data: shot.data.toString('base64'),
      mimeType: shot.mimeType,
      at: Date.now(),
      count: (this.shots.get(chatId)?.count ?? 0) + 1,
    })
    return { ...shot, ...pngSize(png) }
  }

  latestShot(chatId: string): DeviceShot | null {
    return this.shots.get(chatId) ?? null
  }

  /** Shows the owner where an agent tapped: the control tool prints the point. */
  private async showTap(device: FoundDevice, text: string): Promise<void> {
    const view = this.view
    const tap = /^(?:Tapped|Long pressed|Pressed)\b[^\n]*\((\d+), (\d+)\)/m.exec(text)
    if (!tap || view?.device.id !== device.id) return
    const size = await (view.size ??= readScreenSize(this.platform!, device, this.exec))
    if (size) view.emit({ type: 'tap', x: Number(tap[1]), y: Number(tap[2]), ...size })
  }

  private whyNot(id: string): string {
    return this.agents.get(id)?.takenFrom ? OWNER_HAS_DEVICE : 'The user stopped this.'
  }

  private mayUse(id: string, chatId: string): boolean {
    const use = this.agents.get(id)
    return (
      !!use &&
      !use.takenFrom &&
      !this.closing.has(id) &&
      use.chats.has(chatId) &&
      this.allowed(id, chatId) &&
      this.deps.agentsOn()
    )
  }

  async runForAgent(
    device: FoundDevice,
    chatId: string,
    control: DeviceControl,
    signal?: AbortSignal,
  ): Promise<ControlResult> {
    const use = this.use(device.id)
    // The last word, in the same step as the start: a Stop, a revoke or a switch may have come since the gate.
    if (!this.mayUse(device.id, chatId)) return { ok: false, text: this.whyNot(device.id) }
    if (signal?.aborted) return { ok: false, text: 'Stopped before it ran.' }
    this.controlUsed = true
    const command = new AbortController()
    use.running.set(command, chatId)
    const cancel = (): void => command.abort()
    signal?.addEventListener('abort', cancel)
    this.drive(device.id, { who: 'agent', chatId, busy: true, at: Date.now() })
    // The command only: its arguments can hold what is typed into a password field.
    log.info('agent device command', { command: control.command, id: device.id, chatId })
    try {
      const entry = this.tools.controlEntry()
      const run = (next: DeviceControl): Promise<ControlResult> =>
        this.control.run(entry, helperEnv(this.platform!, {}), device, chatId, next, command.signal)
      // The control tool turns auto-rotate off and leaves it off.
      const turns = control.command === 'orientation' && device.kind === 'android-phone'
      if (turns) await this.rememberRotation(device)
      // The waits above and below leave room for a Stop or a close.
      const may = (): boolean => !command.signal.aborted && this.mayUse(device.id, chatId)
      let done = may() ? await run(control) : STOPPED
      // Its session starts with the first snapshot and ends after a minute without use.
      if (!done.ok && NO_SESSION.test(done.text) && may()) {
        const screen = await run({ command: 'snapshot', args: ['-i'], class: 'observe' })
        // An @ref from before could name something else in the new session.
        if (screen.ok && control.args.some((arg) => arg.startsWith('@')))
          done = { ok: false, text: `Nothing was done: the @refs were old. This is the screen now.\n${screen.text}` }
        else if (screen.ok && may()) done = await run(control)
      }
      if (turns) await this.noteTurn(device)
      if (!command.signal.aborted) {
        void this.showTap(device, done.text)
        return done
      }
      return { ok: false, text: use.takenFrom ? OWNER_HAS_DEVICE : 'Stopped before it finished.' }
    } finally {
      signal?.removeEventListener('abort', cancel)
      use.running.delete(command)
      const driver = this.drivers.get(device.id)
      if (driver?.who === 'agent' && driver.chatId === chatId) {
        const running = [...use.running.values()]
        if (running.length > 0 && !running.includes(chatId)) this.noLongerDrives(device.id, chatId)
        else if (running.length === 0) this.drive(device.id, { ...driver, busy: false, at: Date.now() })
      }
      if (this.leaving.has(chatId)) this.letGo(chatId)
    }
  }

  // ─── Lifecycle ────────────────────────────────────────────────

  /** The panel was switched off, or the app quits. */
  async stopAll(): Promise<void> {
    this.stopped++
    this.watch(false)
    this.wireless.cancel()
    this.hide()
    for (const use of this.agents.values()) for (const command of use.running.keys()) command.abort()
    this.agents.clear()
    this.drivers.clear()
    this.owned.clear()
    this.denied.clear()
    this.shots.clear()
    this.opened = false
    this.cancelInstall()
    // Not through the queue: a helper that is still starting would hold up the quit.
    await Promise.all([this.hub.stop(), this.stopControl(), this.stopStarted()])
    await this.inHubQueue(async () => void (this.hubDevice = null))
    for (const id of [...this.turned.keys()]) await this.restoreRotation(id)
  }

  /** The virtual devices Switchboard started end with it. */
  private async stopStarted(): Promise<void> {
    const ids = [...this.started]
    this.started.clear()
    for (const id of ids) {
      try {
        const device = await this.find(id)
        if (device?.running) await shutDownVirtualDevice(this.platform!, device, this.exec)
        else await this.launches.get(id)?.()
      } catch (err) {
        log.warn('a virtual device was not stopped', err)
      }
      this.launches.delete(id)
    }
  }

  private attached(id: string): boolean {
    return this.owned.has(id) || (this.agents.get(id)?.chats.size ?? 0) > 0
  }

  private anyAttached(): boolean {
    return this.owned.size > 0 || [...this.agents.values()].some((use) => use.chats.size > 0)
  }

  private use(id: string): AgentUse {
    let use = this.agents.get(id)
    if (!use) {
      use = { chats: new Set(), once: new Set(), stopped: false, takenFrom: null, running: new Map(), told: new Set() }
      this.agents.set(id, use)
    }
    return use
  }

  /** Announced when who drives changes, not on every touch. */
  private drive(id: string, next: DeviceDriver): void {
    const before = this.drivers.get(id)
    if (next.who === 'agent' && before?.who !== 'agent') this.liftInput(id)
    this.drivers.set(id, next)
    const key = (d?: DeviceDriver): string => (d?.who === 'agent' ? `${d.chatId}:${d.busy}` : (d?.who ?? ''))
    if (key(before) !== key(next)) this.deps.onChanged()
  }

  /** Ends the view and the helpers of a device nobody has attached any more. */
  private async release(id: string): Promise<void> {
    if (!this.attached(id)) {
      if (this.view?.device.id === id) this.hide()
      this.drivers.delete(id)
      await this.restoreRotation(id)
      if (!this.anyAttached()) await this.stopHelpers()
      else if (this.hubDevice?.id === id) await this.stopHub()
    }
    this.deps.onChanged()
  }

  private hide(): void {
    this.shows++
    const view = this.view
    if (!view) return
    this.liftInput(view.device.id)
    this.view = null
    view.stream?.close()
    clearTimeout(this.graceTimer)
    this.graceTimer = setTimeout(() => void this.stopHub(), this.deps.graceMs ?? HUB_GRACE_MS)
  }

  private startHub(wantedBy: View, wanted: DeviceStreamShape): Promise<{ port: number; token: string }> {
    const { device } = wantedBy
    const shape = JSON.stringify(wanted)
    return this.inHubQueue(async () => {
      if (this.view !== wantedBy) throw new Error('Hidden while it waited.')
      // Also by address: a phone that moved from the cable to Wi-Fi needs a helper for the new one.
      const now = this.hubDevice
      if (now?.id === device.id && now.address === device.address && now.shape === shape) return now.endpoint
      this.hubDevice = null
      const env = helperEnv(this.platform!, {})
      const endpoint = await this.hub.start(this.tools.hubEntry(), device, env, wanted, () => {
        this.hubDevice = null
        const view = this.view
        if (view?.device.id !== device.id) return
        view.stream?.close()
        view.stream = null
        view.emit({ type: 'status', status: 'lost', message: 'The video helper stopped.' })
      })
      this.hubDevice = { id: device.id, address: device.address, shape, endpoint }
      return endpoint
    })
  }

  private stopHub(): Promise<void> {
    clearTimeout(this.graceTimer)
    return this.inHubQueue(async () => {
      // A device came on screen while this waited.
      if (this.view) return
      this.hubDevice = null
      await this.hub.stop()
    })
  }

  private inHubQueue<T>(step: () => Promise<T>): Promise<T> {
    const next = this.hubQueue.then(step)
    this.hubQueue = next.catch(() => undefined)
    return next
  }

  private async stopHelpers(): Promise<void> {
    await Promise.all([this.stopHub(), this.stopControl()])
  }

  private async stopControl(): Promise<void> {
    if (!this.controlUsed || !this.platform) return
    this.controlUsed = false
    await this.control.stop(this.tools.controlEntry(), helperEnv(this.platform, {}))
  }

  private async refreshPlatform(): Promise<PlatformTools> {
    this.platform = await (this.deps.findTools ?? (() => findPlatformTools(this.exec)))()
    return this.platform
  }

  private async find(id: string): Promise<FoundDevice | undefined> {
    const { devices } = await (id.startsWith('ios-') ? this.listSimulators() : this.listAndroid())
    const device = devices.find((d) => d.id === id)
    if (device) this.names.set(id, device.name)
    return device
  }

  private async listAndroid(): Promise<DeviceListing> {
    const platform = this.platform ?? (await this.refreshPlatform())
    return listDevices({ ...platform, simctl: false }, this.exec)
  }

  private async listSimulators(): Promise<DeviceListing> {
    const platform = this.platform ?? (await this.refreshPlatform())
    return listDevices({ ...platform, adb: null, emulator: null }, this.exec)
  }

  /** Every device. Simulators that take long are given as last read, and announced when they turn out different. */
  private async list(): Promise<DeviceListing> {
    let late = false
    this.simulatorRead ??= this.listSimulators()
      .then((found) => {
        const changed = JSON.stringify(found) !== JSON.stringify(this.simulators)
        this.simulators = found
        if (late) this.dropGone(found.devices, { android: true, ios: found.problems.length > 0 })
        if (late && changed) this.deps.onChanged()
      })
      .finally(() => {
        this.simulatorRead = null
      })
    const waited = new Promise<void>((resolve) => {
      setTimeout(() => {
        late = true
        resolve()
      }, this.deps.simulatorWaitMs ?? SIMULATOR_WAIT_MS).unref?.()
    })
    const [android] = await Promise.all([this.listAndroid(), Promise.race([this.simulatorRead, waited])])
    // Late simulators are the last ones read: one that started since is not in them.
    this.listingFailed = { android: android.problems.length > 0, ios: late || this.simulators.problems.length > 0 }
    const devices = [...android.devices, ...this.simulators.devices]
    for (const d of devices) this.names.set(d.id, d.name)
    return {
      devices,
      problems: [...android.problems, ...this.simulators.problems],
      unauthorized: android.unauthorized,
    }
  }

  private async connected(id: string): Promise<FoundDevice> {
    const device = await this.find(id)
    if (!device?.running || !this.attached(id)) throw new Error('That device is not attached.')
    return device
  }

  /** A device that was unplugged or shut down is no longer attached. */
  private dropGone(devices: FoundDevice[], unsure = this.listingFailed): void {
    for (const id of new Set([...this.owned.keys(), ...this.agents.keys()])) {
      if (devices.some((d) => d.id === id && d.running)) continue
      // A listing that failed says nothing about what is still there.
      if (id.startsWith('ios-') ? unsure.ios : unsure.android) continue
      this.turned.delete(id)
      void this.detach(id).catch((err: unknown) => log.warn('detaching a gone device failed', err))
    }
  }

  private async restoreRotation(id: string): Promise<void> {
    const entry = this.turned.get(id)
    this.turned.delete(id)
    if (!entry?.before || !this.platform?.adb) return
    try {
      const device = await this.find(id)
      if (!device?.address) return
      const put = ['-s', device.address, 'shell', 'settings', 'put', 'system']
      await this.exec(this.platform.adb, [...put, 'user_rotation', entry.before.turn])
      await this.exec(this.platform.adb, [...put, 'accelerometer_rotation', entry.before.auto])
    } catch (err) {
      log.warn('the rotation was not put back', err)
    }
  }

  private requirePanel(): void {
    if (!this.deps.panelOn()) throw new Error('The Device panel is off. Turn it on in Settings > Labs.')
  }
}

/** What is there and what is missing. An item this OS cannot have is left out. */
export function setupItems(tools: PlatformTools, platform: NodeJS.Platform = process.platform): DeviceSetupItem[] {
  const items: DeviceSetupItem[] = [
    {
      id: 'adb',
      for: 'android',
      label: 'Android platform tools (adb)',
      ok: tools.adb !== null,
      detail: tools.adb
        ? 'Android phones work.'
        : 'Needed for Android phones. Install Android Studio, or only its Platform Tools.',
    },
    {
      id: 'emulator',
      for: 'android',
      label: 'Android emulator',
      ok: tools.emulator !== null,
      detail: tools.emulator ? 'Your virtual devices are listed.' : 'Only for emulators. Add it in Android Studio.',
    },
    {
      id: 'ffmpeg',
      for: 'android',
      label: 'ffmpeg',
      ok: tools.ffmpeg !== null,
      detail: tools.ffmpeg ? 'Emulator screens work.' : 'Only for the screen of an emulator. A phone does not need it.',
    },
  ]
  if (platform === 'darwin')
    items.push({
      id: 'xcode',
      for: 'ios',
      label: 'Xcode',
      ok: tools.simctl,
      detail: tools.simctl ? 'iOS simulators are listed.' : 'Only for iOS simulators. Install it from the App Store.',
    })
  return items
}
