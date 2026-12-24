/**
 * Runs one device command for an agent, from this process.
 *
 * The agent names a command and its arguments; it never gets the control
 * tool's path, session, token or state folder. The tool keeps a daemon of its
 * own while it is used: it listens on 127.0.0.1 behind a token it writes to a
 * 0600 file in our state folder, and ends itself after a minute without use.
 */
import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdir, readFile, realpath, rm } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import type { DeviceControl } from '@shared/device-panel'
import { createMainLogger } from '../logger'
import type { FoundDevice } from './platform'

const log = createMainLogger('devices:control')

const DAEMON_IDLE_MS = 60_000
const COMMAND_TIMEOUT_MS = 150_000
const MAX_REPLY_CHARS = 48 * 1024

export type ControlResult = { ok: boolean; text: string }

export function controlArgs(device: FoundDevice, chatId: string, control: DeviceControl): string[] {
  const session = createHash('sha256').update(`${chatId}\0${device.id}`).digest('hex').slice(0, 24)
  const target =
    device.kind === 'ios-simulator'
      ? ['--platform', 'ios', '--udid', device.address!]
      : ['--platform', 'android', '--serial', device.address!]
  return [control.command, ...control.args, ...target, '--session', `sb-${session}`]
}

export class AgentControl {
  private readonly stateDir: string
  private readonly workDir: string

  constructor(root: string) {
    this.stateDir = join(root, 'control')
    // The tool also reads a config file from its working folder: this one stays empty.
    this.workDir = join(root, 'control-cwd')
  }

  private env(base: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
    return {
      ...base,
      AGENT_DEVICE_HOME: this.stateDir,
      AGENT_DEVICE_STATE_DIR: this.stateDir,
      AGENT_DEVICE_NO_UPDATE_NOTIFIER: '1',
      AGENT_DEVICE_DAEMON_IDLE_TIMEOUT_MS: String(DAEMON_IDLE_MS),
      // Its simulator runner ends with the daemon instead of staying behind for the next one.
      AGENT_DEVICE_IOS_RUNNER_DETACH: '0',
    }
  }

  async run(
    entry: string,
    baseEnv: NodeJS.ProcessEnv,
    device: FoundDevice,
    chatId: string,
    control: DeviceControl,
    signal?: AbortSignal,
  ): Promise<ControlResult> {
    await mkdir(this.stateDir, { recursive: true, mode: 0o700 })
    await mkdir(this.workDir, { recursive: true, mode: 0o700 })
    return this.exec([entry, ...controlArgs(device, chatId, control)], this.env(baseEnv), COMMAND_TIMEOUT_MS, signal)
  }

  /**
   * Ends the daemon at once, so a command it already took stops too. The pid
   * in its file counts only while that process still runs our copy of the tool.
   * Its session logs go too: they can hold what was typed on the device.
   */
  async stop(entry: string, baseEnv: NodeJS.ProcessEnv): Promise<void> {
    const file = join(this.stateDir, 'daemon.json')
    try {
      if (existsSync(file)) {
        if (process.platform === 'win32') {
          await this.exec([entry, 'daemon', 'stop', '--state-dir', this.stateDir], this.env(baseEnv), 4_000)
        } else {
          const { pid } = JSON.parse(await readFile(file, 'utf8')) as { pid: number }
          const command = await commandOf(pid)
          // The daemon runs under its real path, which a symlinked data folder hides.
          if (command.includes(await realpath(dirname(dirname(entry))))) await killTree(pid)
          else if (command) log.warn('the control daemon file names another program', { pid })
        }
      }
      await rm(this.stateDir, { recursive: true, force: true, maxRetries: 3 })
    } catch (err) {
      log.warn('could not stop the control daemon; it ends itself when idle', err)
    }
  }

  private exec(args: string[], env: NodeJS.ProcessEnv, timeout: number, signal?: AbortSignal): Promise<ControlResult> {
    return new Promise((resolve) => {
      execFile(
        process.execPath,
        args,
        { cwd: this.workDir, env, timeout, signal, maxBuffer: 16 * 1024 * 1024, windowsHide: true },
        (err, stdout, stderr) => {
          const text = `${stdout}${stderr ? `\n${stderr}` : ''}`.trim()
          const capped =
            text.length > MAX_REPLY_CHARS
              ? `${text.slice(0, MAX_REPLY_CHARS)}\n[${text.length - MAX_REPLY_CHARS} characters left out]`
              : text
          resolve({ ok: !err, text: capped || (err ? err.message : 'Done.') })
        },
      )
    })
  }
}

/** `pid` and everything below it, leaders of their own group included (the simulator runner is one). */
export function descendants(table: string, pid: number): Array<{ pid: number; leader: boolean }> {
  const rows = table
    .trim()
    .split('\n')
    .map((line) => line.trim().split(/\s+/).map(Number))
  const found = rows.filter((r) => r[0] === pid).map((r) => ({ pid, leader: r[2] === pid }))
  for (let i = 0; i < found.length; i++)
    for (const [child, parent, group] of rows)
      if (parent === found[i].pid && !found.some((f) => f.pid === child))
        found.push({ pid: child, leader: group === child })
  return found
}

/** The daemon first, so it starts nothing more while its children end. */
async function killTree(pid: number): Promise<void> {
  const table = await new Promise<string>((resolve) => {
    execFile('ps', ['-axo', 'pid=,ppid=,pgid='], (err, stdout) => resolve(err ? '' : stdout))
  })
  const tree = descendants(table, pid)
  for (const p of tree.length ? tree : [{ pid, leader: false }]) {
    try {
      process.kill(p.leader ? -p.pid : p.pid, 'SIGKILL')
    } catch (err) {
      log.debug('a control process was already gone', err)
    }
  }
}

/** The command line of a process, or '' when it is gone. */
function commandOf(pid: number): Promise<string> {
  return new Promise((resolve) => {
    execFile('ps', ['-o', 'command=', '-p', String(pid)], (err, stdout) => resolve(err ? '' : stdout))
  })
}
