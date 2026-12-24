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
  parseDeviceConsents,
  type DeviceConsent,
  type DeviceConsentState,
  type DeviceControl,
  type DeviceDriver,
  type DeviceInfo,
  type DeviceInput,
  type DevicePanelState,
  type DeviceSetupItem,
  type DeviceStreamMessage,
  type DeviceViewState,
} from '@shared/device-panel'
import type { RuntimeMode } from '@shared/provider-events'
import { createMainLogger } from '../logger'
import type { DeviceFacts } from './agent-access'
import { AgentControl, type ControlResult } from './agent-control'
import { HubProcess, openDeviceStream, type DeviceStream } from './hub'
import {
  findPlatformTools,
  helperEnv,
  listDevices,
  readLocked,
  readMemory,
  run,
  shutDownVirtualDevice,
  startVirtualDevice,
  takeScreenshot,
  type FoundDevice,
  type PlatformTools,
  type Run,
} from './platform'
import { DEVICE_TOOLS_DOWNLOAD_BYTES, DeviceTools } from './tools'

const log = createMainLogger('devices:service')

/** Switching tabs and back keeps the helper; leaving the tab stops it. */
const HUB_GRACE_MS = 5_000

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
}

interface View {
  device: FoundDevice
  stream: DeviceStream | null
  emit: (message: DeviceStreamMessage) => void
  state: DeviceViewState
  message: string | null
}

/** What agents do on one device, in memory: a restart ends all of it. */
interface AgentUse {
  /** Root ids of the chats that opened it. */
  chats: Set<string>
  /** Chats the owner allowed once. */
  once: Set<string>
  /** The owner pressed Stop. */
  stopped: boolean
  /** Commands on their way or running, by the chat that sent them. */
  running: Map<AbortController, string>
}

export class DeviceService {
  private readonly tools: DeviceTools
  private readonly hub: Pick<HubProcess, 'start' | 'stop'>
  private readonly control: Pick<AgentControl, 'run' | 'stop'>
  private readonly exec: Run
  private platform: PlatformTools | null = null
  /** The owner opened the Device tab in this run. */
  private opened = false
  /** Devices the owner attached. An agent's own are in `agents`. */
  private readonly owned = new Set<string>()
  private readonly agents = new Map<string, AgentUse>()
  private readonly drivers = new Map<string, DeviceDriver>()
  private view: View | null = null
  /** Counts changes of what is shown, so a slow `show` that was overtaken starts nothing. */
  private shows = 0
  /** Devices the owner is shutting down: an agent command now could start one again. */
  private readonly closing = new Set<string>()
  /** The device the running video helper serves. */
  private hubDevice: { id: string; endpoint: { port: number; token: string } } | null = null
  private graceTimer: ReturnType<typeof setTimeout> | undefined
  /** Hub starts and stops, one at a time. */
  private hubQueue: Promise<unknown> = Promise.resolve()
  private installing: Promise<void> | null = null
  private installError: string | null = null
  private installedBytes = 0
  private controlUsed = false
  /** Phones this panel turned: the turn, and whether auto-rotate was on before. */
  private readonly turned = new Map<string, { turn: number; auto: boolean }>()

  constructor(private readonly deps: DeviceServiceDeps) {
    this.tools = deps.tools ?? new DeviceTools(deps.root)
    this.hub = deps.hub ?? new HubProcess(`${deps.root}/hub`)
    this.control = deps.control ?? new AgentControl(deps.root)
    this.exec = deps.exec ?? run
  }

  // ─── The panel ────────────────────────────────────────────────

  /** Reads the setup and the devices. The Device tab calls it, which is what lets anything start. */
  async state(): Promise<DevicePanelState> {
    this.requirePanel()
    this.opened = true
    const platform = await this.refreshPlatform()
    const { devices, problems, unauthorized } = await listDevices(platform, this.exec)
    // A listing that failed says nothing about what is still there.
    if (problems.length === 0) this.dropGone(devices)
    const infos: DeviceInfo[] = []
    for (const d of devices) {
      const attached = this.attached(d.id)
      const shown = this.view?.device.id === d.id ? this.view : null
      const use = this.agents.get(d.id)
      infos.push({
        id: d.id,
        name: d.name,
        kind: d.kind,
        version: d.version,
        running: d.running,
        attached,
        view: shown?.state ?? (attached ? 'paused' : 'off'),
        viewMessage: shown?.message ?? null,
        locked: attached ? await readLocked(platform, d, this.exec) : null,
        consent: this.consentState(d.id),
        agentChats: [...(use?.chats ?? [])],
        driver: this.drivers.get(d.id) ?? null,
        agentsStopped: use?.stopped ?? false,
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
    }
  }

  async installTools(): Promise<void> {
    this.requirePanel()
    this.installError = null
    this.installing ??= this.tools
      .install((bytes) => {
        this.installedBytes = bytes
        this.deps.onChanged()
      })
      .catch((err: unknown) => {
        log.warn('device tools were not installed', err)
        this.installError = err instanceof Error ? err.message : String(err)
      })
      .finally(() => {
        this.installing = null
        this.installedBytes = 0
        this.deps.onChanged()
      })
    this.deps.onChanged()
    await this.installing
  }

  async attach(id: string): Promise<void> {
    this.requirePanel()
    const device = await this.find(id)
    if (!device?.running) throw new Error('That device is not connected.')
    this.owned.add(id)
    this.deps.onChanged()
  }

  /** The owner's detach: agents lose the device too. */
  async detach(id: string): Promise<void> {
    this.owned.delete(id)
    const use = this.agents.get(id)
    if (use) {
      for (const command of use.running.keys()) command.abort()
      use.chats.clear()
      use.once.clear()
    }
    await this.release(id)
  }

  /** Puts a device on screen, or none. Only one is ever captured. */
  async show(id: string | null, emit: (message: DeviceStreamMessage) => void): Promise<void> {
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
      const endpoint = await this.startHub(device)
      if (this.view !== view) return
      view.stream = (this.deps.openStream ?? openDeviceStream)(endpoint, device, view.emit)
    } catch (err) {
      log.warn('the device screen did not start', err)
      view.emit({ type: 'status', status: 'lost', message: err instanceof Error ? err.message : String(err) })
    }
  }

  input(input: DeviceInput): void {
    const view = this.view
    if (!view?.stream) return
    view.stream.input(input)
    if (input.type !== 'keyframe') this.drive(view.device.id, { who: 'owner', at: Date.now() })
  }

  async rotate(id: string): Promise<void> {
    this.requirePanel()
    const device = await this.connected(id)
    if (device.kind === 'ios-simulator') {
      if (this.view?.device.id !== id || !this.view.stream?.rotate()) throw new Error('Show the simulator first.')
      return
    }
    const adb = this.platform!.adb!
    const shell = (...args: string[]): Promise<Buffer> => this.exec(adb, ['-s', device.address!, 'shell', ...args])
    if (device.kind === 'android-emulator') {
      const turn = ((this.turned.get(id)?.turn ?? 0) + 1) % 4
      this.turned.set(id, { turn, auto: false })
      // An emulator turns by its sensor, so apps see a real rotation.
      const gravity = ['0:9.81:0', '9.81:0:0', '0:-9.81:0', '-9.81:0:0'][turn]
      await shell('cmd', 'window', 'user-rotation', 'free')
      await this.exec(adb, ['-s', device.address!, 'emu', 'sensor', 'set', 'acceleration', gravity])
      return
    }
    let entry = this.turned.get(id)
    if (!entry) {
      const auto = (await shell('settings', 'get', 'system', 'accelerometer_rotation')).toString('utf8').trim() === '1'
      entry = { turn: 0, auto }
    }
    const turn = (entry.turn + 1) % 4
    this.turned.set(id, { turn, auto: entry.auto })
    await shell('cmd', 'window', 'user-rotation', 'lock', String(turn))
  }

  /** The owner's screenshot, full size. */
  async screenshot(id: string): Promise<Buffer> {
    this.requirePanel()
    return takeScreenshot(this.platform!, await this.connected(id), this.exec)
  }

  memory(): ReturnType<typeof readMemory> {
    return readMemory(this.exec)
  }

  /** Only the owner's button calls this: no agent path does. */
  async start(id: string): Promise<void> {
    this.requirePanel()
    const device = await this.find(id)
    if (!device || device.running) throw new Error('That device is already running or gone.')
    await startVirtualDevice(this.platform!, device, this.exec)
  }

  async shutDown(id: string): Promise<void> {
    this.requirePanel()
    const device = await this.find(id)
    if (!device?.running) return
    this.closing.add(id)
    try {
      await this.detach(id)
      await shutDownVirtualDevice(this.platform!, device, this.exec)
    } finally {
      this.closing.delete(id)
    }
  }

  // ─── Consent ──────────────────────────────────────────────────

  consents(): DeviceConsent[] {
    return parseDeviceConsents(this.deps.getSetting(DEVICE_CONSENT_SETTING))
  }

  private consentState(id: string): DeviceConsentState {
    if (this.agents.get(id)?.stopped) return 'needed'
    const stored = this.consents().find((c) => c.id === id)?.state
    if (stored === 'always') return 'always'
    if (this.agents.get(id)?.once.size) return 'once'
    return stored ?? 'needed'
  }

  private store(entry: DeviceConsent): void {
    const next = [...this.consents().filter((c) => c.id !== entry.id), entry]
    this.deps.setSetting(DEVICE_CONSENT_SETTING, JSON.stringify(next))
  }

  /** The owner approved a device card: for this chat until it closes the device, or for every chat. */
  grant(device: FoundDevice, chatId: string, scope: 'once' | 'always'): void {
    const use = this.use(device.id)
    use.stopped = false
    if (scope === 'always') this.store({ id: device.id, name: device.name, state: 'always', at: Date.now() })
    else use.once.add(chatId)
    log.info('the owner let agents use a device', { id: device.id, scope })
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

  /** The agents' switch, or the panel's, went off. */
  async settingChanged(): Promise<void> {
    if (!this.deps.panelOn()) await this.stopAll()
    else if (!this.deps.agentsOn()) await Promise.all([...this.agents.keys()].map((id) => this.cutAgents(id)))
  }

  private async cutAgents(id: string): Promise<void> {
    const use = this.agents.get(id)
    if (use) {
      for (const command of use.running.keys()) command.abort()
      use.running.clear()
      use.chats.clear()
      use.once.clear()
    }
    if (this.drivers.get(id)?.who === 'agent') this.drivers.delete(id)
    await this.stopControl()
    await this.release(id)
  }

  // ─── Agents (every call is authorized in mcp/device-tools.ts) ──

  /** What the gate decides on, read now. The device is matched by its identity, not its last address. */
  async facts(chatId: string, mode: RuntimeMode, id: string | null): Promise<DeviceFacts> {
    const enabled = this.deps.agentsOn()
    const ready = this.opened && this.tools.installed()
    // Nothing starts, not even adb's own server, for an agent that may not go on.
    const device = enabled && ready && id ? await this.find(id) : undefined
    // Read after the wait, so a Stop or a revoke during it counts.
    const use = id ? this.agents.get(id) : undefined
    return {
      enabled: enabled && this.deps.agentsOn(),
      ready,
      mode,
      device: device && this.closing.has(device.id) ? { ...device, running: false } : device,
      consented: !!id && this.allowed(id, chatId),
      open: use?.chats.has(chatId) ?? false,
      stopped: use?.stopped ?? false,
    }
  }

  private allowed(id: string, chatId: string): boolean {
    return (
      this.consents().some((c) => c.id === id && c.state === 'always') ||
      (this.agents.get(id)?.once.has(chatId) ?? false)
    )
  }

  async listForAgent(chatId: string): Promise<Array<FoundDevice & { open: boolean; allowed: boolean }>> {
    const { devices } = await listDevices(await this.refreshPlatform(), this.exec)
    return devices.map((d) => ({
      ...d,
      open: this.agents.get(d.id)?.chats.has(chatId) ?? false,
      allowed: this.allowed(d.id, chatId) && !this.agents.get(d.id)?.stopped,
    }))
  }

  openForAgent(device: FoundDevice, chatId: string): void {
    this.use(device.id).chats.add(chatId)
    this.drive(device.id, { who: 'agent', chatId, busy: false, at: Date.now() })
  }

  /** The chat is done with it, or ended. The device stays attached while the owner or another chat has it. */
  async closeForAgent(id: string, chatId: string): Promise<void> {
    const use = this.agents.get(id)
    if (!use) return
    use.chats.delete(chatId)
    use.once.delete(chatId)
    const driver = this.drivers.get(id)
    if (driver?.who === 'agent' && driver.chatId === chatId) this.drivers.delete(id)
    await this.release(id)
  }

  /** The user pressed Stop in the chat: what it runs on a device ends, and it may go on in a later turn. */
  interruptChat(chatId: string): void {
    for (const use of this.agents.values())
      for (const [command, chat] of use.running) if (chat === chatId) command.abort()
  }

  /** The chat ended or was archived. */
  async closeChat(chatId: string): Promise<void> {
    this.interruptChat(chatId)
    for (const [id, use] of this.agents) {
      if (use.chats.has(chatId) || use.once.has(chatId)) await this.closeForAgent(id, chatId)
    }
  }

  async screenshotForAgent(device: FoundDevice, chatId: string): Promise<{ data: Buffer; mimeType: string }> {
    const png = await takeScreenshot(this.platform!, device, this.exec)
    // A Stop or a revoke while it was taken: the agent does not see it.
    if (!this.mayUse(device.id, chatId)) throw new Error('The user stopped this.')
    return this.deps.shrink(png)
  }

  private mayUse(id: string, chatId: string): boolean {
    const use = this.agents.get(id)
    return (
      !!use &&
      !use.stopped &&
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
    if (!this.mayUse(device.id, chatId)) return { ok: false, text: 'The user stopped this before it ran.' }
    this.controlUsed = true
    const command = new AbortController()
    use.running.set(command, chatId)
    const cancel = (): void => command.abort()
    signal?.addEventListener('abort', cancel)
    if (signal?.aborted) cancel()
    this.drive(device.id, { who: 'agent', chatId, busy: true, at: Date.now() })
    // The command only: its arguments can hold what is typed into a password field.
    log.info('agent device command', { command: control.command, id: device.id, chatId })
    try {
      const entry = this.tools.controlEntry()
      const done = await this.control.run(entry, helperEnv(this.platform!, {}), device, chatId, control, command.signal)
      return command.signal.aborted ? { ok: false, text: 'Stopped before it finished.' } : done
    } finally {
      signal?.removeEventListener('abort', cancel)
      use.running.delete(command)
      const driver = this.drivers.get(device.id)
      if (driver?.who === 'agent' && driver.chatId === chatId)
        this.drive(device.id, { ...driver, busy: false, at: Date.now() })
    }
  }

  // ─── Lifecycle ────────────────────────────────────────────────

  /** The panel was switched off, or the app quits. */
  async stopAll(): Promise<void> {
    this.hide()
    for (const use of this.agents.values()) for (const command of use.running.keys()) command.abort()
    this.agents.clear()
    this.drivers.clear()
    this.owned.clear()
    this.opened = false
    // Not through the queue: a helper that is still starting would hold up the quit.
    await Promise.all([this.hub.stop(), this.stopControl()])
    await this.inHubQueue(async () => void (this.hubDevice = null))
    for (const id of [...this.turned.keys()]) await this.restoreRotation(id)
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
      use = { chats: new Set(), once: new Set(), stopped: false, running: new Map() }
      this.agents.set(id, use)
    }
    return use
  }

  /** Announced when who drives changes, not on every touch. */
  private drive(id: string, next: DeviceDriver): void {
    const before = this.drivers.get(id)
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
    this.view = null
    view.stream?.close()
    clearTimeout(this.graceTimer)
    this.graceTimer = setTimeout(() => void this.stopHub(), this.deps.graceMs ?? HUB_GRACE_MS)
  }

  private startHub(device: FoundDevice): Promise<{ port: number; token: string }> {
    return this.inHubQueue(async () => {
      if (this.hubDevice?.id === device.id) return this.hubDevice.endpoint
      this.hubDevice = null
      const env = helperEnv(this.platform!, {})
      const endpoint = await this.hub.start(this.tools.hubEntry(), device, env, () => {
        this.hubDevice = null
        const view = this.view
        if (view?.device.id !== device.id) return
        view.stream?.close()
        view.stream = null
        view.emit({ type: 'status', status: 'lost', message: 'The video helper stopped.' })
      })
      this.hubDevice = { id: device.id, endpoint }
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
    const { devices } = await listDevices(this.platform ?? (await this.refreshPlatform()), this.exec)
    return devices.find((d) => d.id === id)
  }

  private async connected(id: string): Promise<FoundDevice> {
    const device = await this.find(id)
    if (!device?.running || !this.attached(id)) throw new Error('That device is not attached.')
    return device
  }

  /** A device that was unplugged or shut down is no longer attached. */
  private dropGone(devices: FoundDevice[]): void {
    for (const id of new Set([...this.owned, ...this.agents.keys()])) {
      if (devices.some((d) => d.id === id && d.running)) continue
      this.turned.delete(id)
      void this.detach(id).catch((err: unknown) => log.warn('detaching a gone device failed', err))
    }
  }

  private async restoreRotation(id: string): Promise<void> {
    const entry = this.turned.get(id)
    this.turned.delete(id)
    if (!entry?.auto || !this.platform?.adb) return
    try {
      const device = await this.find(id)
      if (device?.address)
        await this.exec(this.platform.adb, ['-s', device.address, 'shell', 'cmd', 'window', 'user-rotation', 'free'])
    } catch (err) {
      log.warn('auto-rotate was not turned back on', err)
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
      label: 'Android platform tools (adb)',
      ok: tools.adb !== null,
      detail: tools.adb
        ? 'Android phones work.'
        : 'Needed for Android phones. Install Android Studio, or only its Platform Tools.',
    },
    {
      id: 'emulator',
      label: 'Android emulator',
      ok: tools.emulator !== null,
      detail: tools.emulator ? 'Your virtual devices are listed.' : 'Only for emulators. Add it in Android Studio.',
    },
    {
      id: 'ffmpeg',
      label: 'ffmpeg',
      ok: tools.ffmpeg !== null,
      detail: tools.ffmpeg ? 'Emulator screens work.' : 'Only for the screen of an emulator. A phone does not need it.',
    },
  ]
  if (platform === 'darwin')
    items.push({
      id: 'xcode',
      label: 'Xcode',
      ok: tools.simctl,
      detail: tools.simctl ? 'iOS simulators are listed.' : 'Only for iOS simulators. Install it from the App Store.',
    })
  return items
}
