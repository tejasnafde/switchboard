/**
 * The two helper tools the Device panel runs, downloaded when the owner asks.
 *
 * Every file is pinned to one version and one hash. Packages come straight
 * from the npm registry as tarballs, so npm is not needed and no package
 * script ever runs. The list holds only what the video helper loads at
 * runtime: its optional image and WebRTC packages stay out. The Android screen
 * server is pinned here too, because the helper would otherwise fetch it
 * itself with no hash check.
 */
import { createHash } from 'node:crypto'
import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdir, readdir, rename, rm, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { promisify } from 'node:util'
import { createMainLogger } from '../logger'

const log = createMainLogger('devices:tools')
const execFileP = promisify(execFile)

export interface PinnedFile {
  url: string
  /** `sha512-<base64>` or `sha256-<base64>`. */
  integrity: string
  bytes: number
  /** Where it goes under the install folder. A `.tgz` is unpacked there. */
  target: string
}

const npm = (name: string, version: string, bytes: number, integrity: string): PinnedFile => ({
  url: `https://registry.npmjs.org/${name}/-/${name.split('/').pop()}-${version}.tgz`,
  integrity,
  bytes,
  target: `node_modules/${name}`,
})

export const DEVICE_TOOL_PINS: readonly PinnedFile[] = [
  npm(
    'expo-device-hub',
    '0.26.1',
    18_209_373,
    'sha512-TpGCGXt8iOpAI0JJ1kiMGiYjy9pc06LrytZDJx+toQF7qy/utTGUblCUgr5wLr8PN11fQ7c9ZSQzMqP5Ff7OOg==',
  ),
  npm(
    'ws',
    '8.23.4',
    36_752,
    'sha512-fCvBW950sCPQdxt9hnxMvBNfEuoVX+yoX47AfFV1lrNkH2UVa51ek9M44MbNYqJ8yL6akB3JNdzSYGjeDv3DMw==',
  ),
  npm(
    '@fastify/busboy',
    '3.2.7',
    56_934,
    'sha512-IVR+ecpSAJX1VOn0VsDccT8dIqgekrpzxgDrZxdZoz+DCYh3OyYyaBS52zsz+qu6ruPeMrFo2fjZoMvp8SLYnQ==',
  ),
  npm(
    'mediabunny',
    '1.55.3',
    2_080_650,
    'sha512-kpBhMiJHGmerizzObAT1XLZDyImO4ZEKXaxjjfxGVkycQ0U5of/xlLepm1Izp3P+3jlaedFSRI5fJnv3Q5xV6A==',
  ),
  npm(
    'agent-device',
    '0.22.0',
    1_665_350,
    'sha512-NFcWfsypSHlH1uZ7AejwtC5RLzmYTHyvPoqNezdgr5ONB/tie5ZeFni8Di5ZXkKSMf0EegM8BnjkcUercghngg==',
  ),
  {
    url: 'https://github.com/Genymobile/scrcpy/releases/download/v4.0/scrcpy-server-v4.0',
    integrity: `sha256-${Buffer.from('84924bd564a1eb6089c872c7521f968058977f91f5ff02514a8c74aff3210f3a', 'hex').toString('base64')}`,
    bytes: 732_226,
    target: 'node_modules/expo-device-hub/vendor/serve-emu/vendor/scrcpy-server-v4.0',
  },
]

export const DEVICE_TOOLS_DOWNLOAD_BYTES = DEVICE_TOOL_PINS.reduce((sum, pin) => sum + pin.bytes, 0)

const DOWNLOAD_TIMEOUT_MS = 5 * 60_000

export function matchesIntegrity(data: Buffer, integrity: string): boolean {
  const dash = integrity.indexOf('-')
  const algorithm = integrity.slice(0, dash)
  if (algorithm !== 'sha512' && algorithm !== 'sha256') return false
  return createHash(algorithm).update(data).digest('base64') === integrity.slice(dash + 1)
}

export type Download = (url: string, signal: AbortSignal, onBytes: (bytes: number) => void) => Promise<Buffer>

const download: Download = async (url, signal, onBytes) => {
  const response = await fetch(url, { signal })
  if (!response.ok || !response.body) throw new Error(`${new URL(url).host} answered ${response.status}.`)
  const parts: Uint8Array[] = []
  for await (const part of response.body as unknown as AsyncIterable<Uint8Array>) {
    parts.push(part)
    onBytes(part.length)
  }
  return Buffer.concat(parts)
}

export class DeviceTools {
  private readonly dir: string

  constructor(
    private readonly root: string,
    private readonly fetchFile: Download = download,
    private readonly pins: readonly PinnedFile[] = DEVICE_TOOL_PINS,
  ) {
    // A changed pin is another folder, so an update never mixes versions.
    const key = createHash('sha256')
      .update(pins.map((p) => p.integrity).join())
      .digest('hex')
    this.dir = join(root, `tools-${key.slice(0, 12)}`)
  }

  installed(): boolean {
    return existsSync(this.dir)
  }

  hubEntry(): string {
    return join(this.dir, 'node_modules/expo-device-hub/dist/server/cli.mjs')
  }

  controlEntry(): string {
    return join(this.dir, 'node_modules/agent-device/bin/agent-device.mjs')
  }

  /** Download, check and unpack everything beside the final folder, then move it in place in one step. */
  async install(onProgress: (doneBytes: number) => void = () => {}, signal?: AbortSignal): Promise<void> {
    if (this.installed()) return
    const staging = `${this.dir}.partial`
    await rm(staging, { recursive: true, force: true })
    let done = 0
    try {
      for (const pin of this.pins) {
        const timeout = AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS)
        let part = 0
        const data = await this.fetchFile(pin.url, signal ? AbortSignal.any([signal, timeout]) : timeout, (bytes) =>
          onProgress(done + (part += bytes)),
        )
        signal?.throwIfAborted()
        if (!matchesIntegrity(data, pin.integrity))
          throw new Error(`${pin.url} does not match its pinned hash, so nothing was installed.`)
        onProgress((done += pin.bytes))
        const target = join(staging, pin.target)
        if (!pin.url.endsWith('.tgz')) {
          await mkdir(dirname(target), { recursive: true })
          await writeFile(target, data)
          continue
        }
        await mkdir(target, { recursive: true })
        const archive = `${target}.tgz`
        await writeFile(archive, data)
        await execFileP('tar', ['-xzf', archive, '-C', target, '--strip-components=1'], { windowsHide: true })
        await rm(archive)
      }
      await rename(staging, this.dir)
    } finally {
      await rm(staging, { recursive: true, force: true })
    }
    for (const name of await readdir(this.root)) {
      const path = join(this.root, name)
      if (name.startsWith('tools-') && path !== this.dir) await rm(path, { recursive: true, force: true })
    }
    log.info('device tools installed', { files: this.pins.length })
  }
}
