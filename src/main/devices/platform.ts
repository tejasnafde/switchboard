/**
 * The platform's own tools: adb, the Android emulator and Xcode's simctl.
 * Listing, screenshots, rotation and starting a virtual device use these
 * directly, so none of them needs a helper process of ours.
 */
import { execFile, spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, readdirSync, realpathSync } from 'node:fs'
import { freemem, homedir, totalmem } from 'node:os'
import { delimiter, dirname, join, posix, win32 } from 'node:path'
import type { DeviceKind, DeviceMemory } from '@shared/device-panel'
import { lookupOnPath } from '../provider/platform-exec'
import { createMainLogger } from '../logger'

const log = createMainLogger('devices:platform')

const COMMAND_TIMEOUT_MS = 15_000
const MAX_OUTPUT_BYTES = 64 * 1024 * 1024

export interface RunOptions {
  timeoutMs?: number
  /** Written to the program's stdin, for what must not be in a process list. */
  input?: string
  /** Answer all it printed whatever its exit code, for a program that explains a failure in words. */
  reply?: boolean
}

/** Runs a program with an argument list, never a shell. Rejects on a non-zero exit, unless `reply`. */
export type Run = (file: string, args: string[], opts?: RunOptions) => Promise<Buffer>

export const run: Run = (file, args, opts) =>
  new Promise((resolve, reject) => {
    const child = execFile(
      file,
      args,
      {
        encoding: 'buffer',
        timeout: opts?.timeoutMs ?? COMMAND_TIMEOUT_MS,
        maxBuffer: MAX_OUTPUT_BYTES,
        windowsHide: true,
      },
      (err, stdout, stderr) => {
        if (opts?.reply && (!err || typeof err.code === 'number')) resolve(Buffer.concat([stdout, stderr]))
        else if (err) reject(new Error(stderr.toString('utf8').trim().slice(0, 500) || err.message))
        else resolve(stdout)
      },
    )
    if (opts?.input !== undefined && child.stdin) {
      child.stdin.on('error', (err) => log.debug('a program did not read its input', err))
      child.stdin.end(opts.input)
    }
  })

export interface PlatformTools {
  /** The Android SDK folder, or null when only a bare adb was found. */
  sdk: string | null
  adb: string | null
  emulator: string | null
  ffmpeg: string | null
  /** Xcode's simctl works. Always false away from macOS. */
  simctl: boolean
}

/**
 * Where package managers put adb. An app started from the desktop often has a
 * short PATH, so these are looked at even though a terminal would find them.
 */
export function installPlaces(
  tool: 'adb' | 'ffmpeg',
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
  list: (dir: string) => string[],
): string[] {
  if (platform === 'darwin') return ['/opt/homebrew/bin', '/usr/local/bin'].map((dir) => posix.join(dir, tool))
  if (platform !== 'win32')
    return [
      `/usr/bin/${tool}`,
      `/usr/local/bin/${tool}`,
      ...(tool === 'adb' ? ['/usr/lib/android-sdk/platform-tools/adb'] : []),
    ]
  const home = env.USERPROFILE ?? homedir()
  const scoops = [env.SCOOP ?? win32.join(home, 'scoop'), env.SCOOP_GLOBAL ?? 'C:\\ProgramData\\scoop']
  const choco = env.ChocolateyInstall ?? 'C:\\ProgramData\\chocolatey'
  const winget = env.LOCALAPPDATA ? win32.join(env.LOCALAPPDATA, 'Microsoft', 'WinGet') : null
  if (tool === 'ffmpeg')
    return [
      ...(winget ? [win32.join(winget, 'Links', 'ffmpeg.exe')] : []),
      ...scoops.map((s) => win32.join(s, 'shims', 'ffmpeg.exe')),
      win32.join(choco, 'bin', 'ffmpeg.exe'),
    ]
  const packages = winget ? win32.join(winget, 'Packages') : null
  // The real file before a shim: the SDK folder is read from where it lies.
  return [
    ...(packages
      ? list(packages)
          .filter((name) => name.startsWith('Google.PlatformTools_'))
          .map((name) => win32.join(packages, name, 'platform-tools', 'adb.exe'))
      : []),
    ...(winget ? [win32.join(winget, 'Links', 'adb.exe')] : []),
    ...scoops.map((s) => win32.join(s, 'apps', 'adb', 'current', 'platform-tools', 'adb.exe')),
    ...scoops.map((s) => win32.join(s, 'shims', 'adb.exe')),
    win32.join(choco, 'lib', 'adb', 'tools', 'platform-tools', 'adb.exe'),
    win32.join(choco, 'bin', 'adb.exe'),
  ]
}

/** An SDK with both tools wins, then one with adb (enough for a phone), then an adb found anywhere else. */
export function findAndroidTools(
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
  exists: (path: string) => boolean,
  pathAdb: string | null,
): Pick<PlatformTools, 'sdk' | 'adb' | 'emulator'> {
  const { dirname, join } = platform === 'win32' ? win32 : posix
  const exe = platform === 'win32' ? '.exe' : ''
  const home = homedir()
  const roots = [
    env.ANDROID_HOME,
    env.ANDROID_SDK_ROOT,
    platform === 'darwin' ? join(home, 'Library/Android/sdk') : undefined,
    platform === 'linux' ? join(home, 'Android/Sdk') : undefined,
    platform === 'win32' && env.LOCALAPPDATA ? join(env.LOCALAPPDATA, 'Android/Sdk') : undefined,
    // <sdk>/platform-tools/adb
    pathAdb ? dirname(dirname(pathAdb)) : undefined,
  ].filter((root): root is string => !!root)
  const found = roots.map((sdk) => {
    const adb = join(sdk, 'platform-tools', `adb${exe}`)
    const emulator = join(sdk, 'emulator', `emulator${exe}`)
    return { sdk, adb: exists(adb) ? adb : null, emulator: exists(emulator) ? emulator : null }
  })
  const best = found.find((f) => f.adb && f.emulator) ?? found.find((f) => f.adb)
  if (best) return best
  if (pathAdb) return { sdk: null, adb: pathAdb, emulator: null }
  return found.find((f) => f.emulator) ?? { sdk: null, adb: null, emulator: null }
}

export async function findPlatformTools(exec: Run = run): Promise<PlatformTools> {
  const env = process.env
  const locate = (tool: 'adb' | 'ffmpeg'): string | null =>
    lookupOnPath(tool, env) ?? installPlaces(tool, env, process.platform, listDir).find((p) => existsSync(p)) ?? null
  let adb = locate('adb')
  try {
    if (adb) adb = realpathSync(adb)
  } catch (err) {
    log.debug('the adb found does not resolve', err)
  }
  const android = findAndroidTools(env, process.platform, existsSync, adb)
  return { ...android, ffmpeg: locate('ffmpeg'), simctl: process.platform === 'darwin' && (await hasSimctl(exec)) }
}

function listDir(dir: string): string[] {
  try {
    return readdirSync(dir)
  } catch (err) {
    log.debug('no such install folder', err)
    return []
  }
}

/** Never `xcrun` here: on a Mac without developer tools it opens an install dialog. */
async function hasSimctl(exec: Run): Promise<boolean> {
  try {
    const dir = process.env.DEVELOPER_DIR || (await exec('xcode-select', ['-p'], { timeoutMs: 3_000 })).toString('utf8')
    return existsSync(join(dir.trim(), 'usr/bin/simctl'))
  } catch (err) {
    log.debug('no Xcode', err)
    return false
  }
}

/** A device as the platform tools see it now. */
export interface FoundDevice {
  id: string
  name: string
  kind: DeviceKind
  version: string
  /** The model Android reports (`ro.product.model`). */
  model?: string
  running: boolean
  /** What a command addresses: an adb serial or a simulator udid. Null for an emulator that is not running. */
  address: string | null
  /** The emulator's AVD name. */
  avd?: string
  /** A phone's cable or Wi-Fi: how `address` reaches it. */
  link?: 'usb' | 'wifi'
  /** Every Wi-Fi address adb has for a phone, also while it is used over USB. */
  wifi?: string[]
}

/** The id shown to windows and agents: it does not hold the serial number, and survives a new adb address. */
export function deviceId(kind: DeviceKind, identity: string): string {
  return `${kind}-${createHash('sha256').update(identity).digest('hex').slice(0, 16)}`
}

/** `adb devices -l`: the serials that are ready, and how many still need an answer on the phone. */
export function parseAdbDevices(output: string): { ready: string[]; unauthorized: number } {
  const ready: string[] = []
  let unauthorized = 0
  for (const line of output.split(/\r?\n/)) {
    // A Wi-Fi name can hold a space: "adb-X (2)._adb-tls-connect._tcp".
    const m = /^(\S.*?)\s+(device|unauthorized)(\s|$)/.exec(line)
    if (m?.[2] === 'device') ready.push(m[1])
    else if (m) unauthorized++
  }
  // The cable first: it is faster, and a phone on both is one device.
  ready.sort((a, b) => Number(isWifi(a)) - Number(isWifi(b)))
  return { ready, unauthorized }
}

const isWifi = (serial: string): boolean => serial.includes(':') || serial.includes('._adb-tls-connect.')

/** A name the device gives itself, for a card and a list: one short line. */
const plainName = (name: string): string =>
  name
    .replace(/[\p{C}\p{Z}]+/gu, ' ')
    .trim()
    .slice(0, 60) || 'Android phone'

export function parseGetprop(output: string): Map<string, string> {
  const props = new Map<string, string>()
  for (const line of output.split(/\r?\n/)) {
    const m = /^\[([^\]]+)\]: \[(.*)\]$/.exec(line)
    if (m) props.set(m[1], m[2])
  }
  return props
}

export function androidDevice(serial: string, props: Map<string, string>, avd: string): FoundDevice | null {
  const release = props.get('ro.build.version.release')
  const version = release ? `Android ${release}` : ''
  if (props.get('ro.kernel.qemu') === '1' || props.get('ro.boot.qemu') === '1') {
    if (!avd) return null
    return {
      id: deviceId('android-emulator', avd),
      name: avd.replaceAll('_', ' '),
      kind: 'android-emulator',
      version,
      model: props.get('ro.product.model'),
      running: true,
      address: serial,
      avd,
    }
  }
  // The hardware serial, not the adb one: a wireless address can later belong to another phone.
  const identity = props.get('ro.serialno')
  if (!identity) return null
  const maker = props.get('ro.product.manufacturer') ?? ''
  const model = props.get('ro.product.model') ?? 'Android phone'
  return {
    id: deviceId('android-phone', identity),
    name: plainName(model.toLowerCase().startsWith(maker.toLowerCase()) ? model : `${maker} ${model}`),
    kind: 'android-phone',
    version,
    model: props.get('ro.product.model'),
    running: true,
    address: serial,
    link: isWifi(serial) ? 'wifi' : 'usb',
    wifi: isWifi(serial) ? [serial] : [],
  }
}

export function parseSimctlList(output: string): FoundDevice[] {
  const parsed = JSON.parse(output) as {
    devices?: Record<string, Array<{ udid: string; name: string; state: string; isAvailable?: boolean }>>
  }
  return Object.entries(parsed.devices ?? {}).flatMap(([runtime, devices]) => {
    const m = /SimRuntime\.(iOS)-(\d+)-(\d+)/.exec(runtime)
    if (!m) return []
    return devices
      .filter((d) => d.isAvailable !== false)
      .map((d) => ({
        id: deviceId('ios-simulator', d.udid),
        name: d.name,
        kind: 'ios-simulator' as const,
        version: `iOS ${m[2]}.${m[3]}`,
        running: d.state === 'Booted',
        address: d.udid,
      }))
  })
}

async function readAndroidDevice(adb: string, serial: string, exec: Run): Promise<FoundDevice | null> {
  const props = parseGetprop((await exec(adb, ['-s', serial, 'shell', 'getprop'])).toString('utf8'))
  let avd = ''
  if (props.get('ro.kernel.qemu') === '1' || props.get('ro.boot.qemu') === '1')
    avd = (await exec(adb, ['-s', serial, 'emu', 'avd', 'name'])).toString('utf8').split(/\r?\n/)[0].trim()
  return androidDevice(serial, props, avd)
}

export interface DeviceListing {
  devices: FoundDevice[]
  problems: string[]
  /** Phones that wait for their owner to allow USB debugging. */
  unauthorized: number
}

/**
 * Every device this computer can reach. Read fresh each time, so the identity
 * behind an address is never an old one. One that fails is named in `problems`.
 */
export async function listDevices(tools: PlatformTools, exec: Run = run): Promise<DeviceListing> {
  const devices: FoundDevice[] = []
  let unauthorized = 0
  const problems: string[] = []
  const attempt = async (what: string, read: () => Promise<void>): Promise<void> => {
    try {
      await read()
    } catch (err) {
      log.warn(`listing failed: ${what}`, err)
      problems.push(`${what}: ${err instanceof Error ? err.message : String(err)}`)
    }
  }
  const { adb, emulator } = tools
  if (adb)
    await attempt('Android devices', async () => {
      const found = parseAdbDevices((await exec(adb, ['devices', '-l'])).toString('utf8'))
      unauthorized = found.unauthorized
      for (const serial of found.ready)
        await attempt('An Android device did not answer', async () => {
          const device = await readAndroidDevice(adb, serial, exec)
          const same = devices.find((d) => d.id === device?.id)
          // USB and Wi-Fi at once is one phone: the first address stays.
          if (same) same.wifi?.push(...(device?.wifi ?? []))
          else if (device) devices.push(device)
        })
    })
  if (emulator)
    await attempt('Emulators', async () => {
      const names = (await exec(emulator, ['-list-avds'])).toString('utf8').split(/\r?\n/)
      for (const avd of names.map((n) => n.trim()).filter((n) => /^[\w.-]+$/.test(n))) {
        const id = deviceId('android-emulator', avd)
        if (devices.some((d) => d.id === id)) continue
        const name = avd.replaceAll('_', ' ')
        devices.push({ id, name, kind: 'android-emulator', version: '', running: false, address: null, avd })
      }
    })
  if (tools.simctl)
    await attempt('Simulators', async () => {
      const out = await exec('xcrun', ['simctl', 'list', 'devices', 'available', '-j'], { timeoutMs: 30_000 })
      devices.push(...parseSimctlList(out.toString('utf8')))
    })
  return { devices, problems, unauthorized }
}

export interface ScreenState {
  locked: boolean | null
  on: boolean | null
}

/** Whether an Android screen is locked and on, from the window manager's own report. Null when it does not say. */
export async function readScreen(tools: PlatformTools, device: FoundDevice, exec: Run = run): Promise<ScreenState> {
  if (device.kind === 'ios-simulator' || !tools.adb || !device.address) return { locked: null, on: null }
  try {
    const out = (await exec(tools.adb, ['-s', device.address, 'shell', 'dumpsys', 'window', 'policy'])).toString('utf8')
    const showing = /KeyguardServiceDelegate[\s\S]*?\bshowing=(true|false)/.exec(out)
    const awake = /\binteractiveState=INTERACTIVE_STATE_(\w+)/.exec(out)
    return {
      locked: showing ? showing[1] === 'true' : null,
      on: awake ? awake[1] === 'AWAKE' || awake[1] === 'WAKING' : null,
    }
  } catch (err) {
    log.debug('could not read whether the screen is locked', err)
    return { locked: null, on: null }
  }
}

/** The addresses a phone has now, to tell whether a paired phone that asks is this one. */
export async function readPhoneAddresses(
  tools: PlatformTools,
  device: FoundDevice,
  exec: Run = run,
): Promise<string[]> {
  if (!tools.adb || !device.address) return []
  try {
    const out = await exec(tools.adb, ['-s', device.address, 'shell', 'ip', '-o', 'addr', 'show'])
    return [...out.toString('utf8').matchAll(/\binet6?\s+([0-9a-fA-F.:]+)\//g)]
      .map((m) => m[1])
      .filter((address) => address !== '127.0.0.1' && address !== '::1')
  } catch (err) {
    log.debug('could not read the addresses of a phone', err)
    return []
  }
}

/** The screen in the units a tap uses, upright. Null when the device does not say. */
export async function readScreenSize(
  tools: PlatformTools,
  device: FoundDevice,
  exec: Run = run,
): Promise<{ width: number; height: number } | null> {
  if (device.kind === 'ios-simulator' || !tools.adb || !device.address) return null
  try {
    const out = (await exec(tools.adb, ['-s', device.address, 'shell', 'wm', 'size'])).toString('utf8')
    const m = /Override size: (\d+)x(\d+)/.exec(out) ?? /Physical size: (\d+)x(\d+)/.exec(out)
    return m ? { width: Number(m[1]), height: Number(m[2]) } : null
  } catch (err) {
    log.debug('could not read the screen size', err)
    return null
  }
}

/** The version adb prints, or '' when it does not answer. */
export async function readAdbVersion(adb: string, exec: Run = run): Promise<string> {
  try {
    const out = (await exec(adb, ['version'])).toString('utf8')
    return /^Version ([\w.]+)/m.exec(out)?.[1] ?? /version ([\d.]+)/.exec(out)?.[1] ?? ''
  } catch (err) {
    log.debug('adb did not print its version', err)
    return ''
  }
}

export async function takeScreenshot(tools: PlatformTools, device: FoundDevice, exec: Run = run): Promise<Buffer> {
  const png =
    device.kind === 'ios-simulator'
      ? await exec('xcrun', ['simctl', 'io', device.address!, 'screenshot', '--type=png', '-'])
      : await exec(tools.adb!, ['-s', device.address!, 'exec-out', 'screencap', '-p'])
  if (png.readUInt32BE(0) !== 0x89504e47) throw new Error('The device did not return an image.')
  return png
}

/**
 * Starts a virtual device. Only the owner's Start button reaches this. `onExit`: an emulator ended.
 * Returns what ends it, which works before adb lists an emulator.
 */
export async function startVirtualDevice(
  tools: PlatformTools,
  device: FoundDevice,
  exec: Run = run,
  onExit: () => void = () => {},
): Promise<() => Promise<void>> {
  if (device.kind === 'ios-simulator') {
    await exec('xcrun', ['simctl', 'boot', device.address!], { timeoutMs: 120_000 })
    return () => shutDownVirtualDevice(tools, device, exec)
  }
  if (device.kind !== 'android-emulator' || !device.avd || !tools.emulator) throw new Error('Nothing to start.')
  // Its own process with its own window, so a crash of Switchboard does not take it along.
  const child = spawn(tools.emulator, ['-avd', device.avd], { detached: true, stdio: 'ignore' })
  await new Promise<void>((resolve, reject) => {
    child.once('error', reject)
    child.once('spawn', resolve)
  })
  child.once('exit', onExit)
  child.unref()
  return async () => void child.kill()
}

export async function shutDownVirtualDevice(tools: PlatformTools, device: FoundDevice, exec: Run = run): Promise<void> {
  if (device.kind === 'ios-simulator') await exec('xcrun', ['simctl', 'shutdown', device.address!])
  else if (device.kind === 'android-emulator') await exec(tools.adb!, ['-s', device.address!, 'emu', 'kill'])
  else throw new Error('A phone is never shut down from here.')
}

/** Below this much free memory the owner is warned before a virtual device starts. */
const LOW_MEMORY_BYTES = 4 * 1024 ** 3

/** macOS counts reclaimable memory apart from free memory, so `os.freemem` reads far too low there. */
export async function readMemory(exec: Run = run): Promise<DeviceMemory> {
  let availableBytes = freemem()
  if (process.platform === 'darwin') {
    try {
      const out = (await exec('memory_pressure', ['-Q'])).toString('utf8')
      const percent = /free percentage: (\d+)%/.exec(out)
      if (percent) availableBytes = (totalmem() * Number(percent[1])) / 100
    } catch (err) {
      log.warn('could not read the memory pressure', err)
    }
  }
  return { availableBytes, totalBytes: totalmem(), low: availableBytes < LOW_MEMORY_BYTES }
}

const PASSED_ENV = [
  'HOME',
  'USER',
  'LOGNAME',
  'LANG',
  'LC_ALL',
  'TMPDIR',
  'DEVELOPER_DIR',
  'ANDROID_AVD_HOME',
  'ANDROID_USER_HOME',
  'ANDROID_ADB_SERVER_PORT',
  'SystemRoot',
  'SystemDrive',
  'USERPROFILE',
  'LOCALAPPDATA',
  'APPDATA',
  'TEMP',
  'TMP',
  'PATHEXT',
]

/**
 * The environment of a helper process: a short list, so no API key, proxy or
 * tool setting of the user's reaches it. Helpers run on the app's own binary
 * as Node.
 */
export function helperEnv(tools: PlatformTools, extra: Record<string, string>): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {}
  for (const name of PASSED_ENV) if (process.env[name] !== undefined) env[name] = process.env[name]
  const dirs = [tools.adb, tools.emulator, tools.ffmpeg].filter((f): f is string => !!f).map((f) => dirname(f))
  env.PATH = [...new Set(dirs), process.env.PATH ?? ''].join(delimiter)
  if (tools.sdk) env.ANDROID_HOME = tools.sdk
  return { ...env, ELECTRON_RUN_AS_NODE: '1', ...extra }
}
