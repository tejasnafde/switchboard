/**
 * The process list on Windows, which has no `ps`. One PowerShell read of
 * `Win32_Process`, written out in the two `ps` layouts the app parses, so every
 * rule about processes is the same code on each system.
 */
import { execFile } from 'node:child_process'
import { join } from 'node:path'
import { promisify } from 'node:util'

const execFileP = promisify(execFile)
const READ_TIMEOUT_MS = 20_000

export interface WindowsProcess {
  pid: number
  ppid: number
  /** Start time in ms. */
  startedAt: number
  rssKb: number
  /** CPU time used since the start, in ms. */
  cpuMs: number
  /** The program's file name, then its command line when Windows lets us read it. */
  command: string
}

// Tab separated, one process per line. An unreadable start time is 0.
const SCRIPT = [
  "$ErrorActionPreference = 'Stop'",
  '[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)',
  '$epoch = [DateTime]::new(1970, 1, 1, 0, 0, 0, [DateTimeKind]::Utc)',
  '$props = "ProcessId","ParentProcessId","CreationDate","WorkingSetSize","KernelModeTime","UserModeTime","Name","CommandLine"',
  '$out = foreach ($p in Get-CimInstance Win32_Process -Property $props) {',
  '  $start = if ($p.CreationDate) { [long]($p.CreationDate.ToUniversalTime() - $epoch).TotalMilliseconds } else { 0 }',
  '  $cpu = [long](($p.KernelModeTime + $p.UserModeTime) / 10000)',
  '  $command = ("$($p.Name) $($p.CommandLine)" -replace "\\s+", " ").Trim()',
  '  "$($p.ProcessId)`t$($p.ParentProcessId)`t$start`t$([long]($p.WorkingSetSize / 1024))`t$cpu`t$command"',
  '}',
  '[Console]::Out.Write(($out -join "`n"))',
].join('\n')

/**
 * Windows keeps the parent's pid after the parent is gone and may give that
 * pid to a new process, so a parent younger than its child is not its parent.
 * A process with an unknown start keeps its links and counts as started now, so
 * it reads as possible work and keeps its agent.
 */
export function parseWindowsProcesses(out: string): WindowsProcess[] {
  const rows: WindowsProcess[] = []
  for (const line of out.split(/\r?\n/)) {
    const m = /^(\d+)\t(\d+)\t(\d+)\t(\d+)\t(\d+)\t(.*)$/.exec(line)
    if (!m) continue
    const [pid, ppid, startedAt, rssKb, cpuMs] = m.slice(1, 6).map(Number) as [number, number, number, number, number]
    rows.push({ pid, ppid, startedAt, rssKb, cpuMs, command: m[6]! })
  }
  const started = new Map(rows.map((r) => [r.pid, r.startedAt]))
  const now = Date.now()
  return rows.map((r) => {
    if (!r.startedAt) return { ...r, startedAt: now }
    return (started.get(r.ppid) ?? 0) > r.startedAt ? { ...r, ppid: 0 } : r
  })
}

async function readWindowsProcesses(): Promise<WindowsProcess[]> {
  const powershell = join(
    process.env.SystemRoot ?? 'C:\\Windows',
    'System32',
    'WindowsPowerShell',
    'v1.0',
    'powershell.exe',
  )
  const encoded = Buffer.from(SCRIPT, 'utf16le').toString('base64')
  const { stdout } = await execFileP(
    powershell,
    ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', encoded],
    { maxBuffer: 16 * 1024 * 1024, timeout: READ_TIMEOUT_MS, windowsHide: true },
  )
  const rows = parseWindowsProcesses(stdout)
  if (rows.length === 0) throw new Error('Windows returned no process list')
  return rows
}

const DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat']
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']

function lstart(ms: number): string {
  const d = new Date(ms)
  const time = [d.getHours(), d.getMinutes(), d.getSeconds()].map((n) => String(n).padStart(2, '0')).join(':')
  return `${DAYS[d.getDay()]} ${MONTHS[d.getMonth()]} ${d.getDate()} ${time} ${d.getFullYear()}`
}

/** As `ps -A -ww -o pid=,ppid=,lstart=,command=`. */
export function formatCommands(rows: readonly WindowsProcess[]): string {
  return rows.map((r) => `${r.pid} ${r.ppid} ${lstart(r.startedAt)} ${r.command}`).join('\n')
}

interface CpuReading {
  at: number
  cpuMs: Map<string, number>
}

/** As `ps -A -o pid=,ppid=,rss=,%cpu=`. CPU is the share of one core since `prev`, 0 for a process it lacks. */
export function formatUsage(
  rows: readonly WindowsProcess[],
  prev: CpuReading | null,
  at: number,
): { text: string; reading: CpuReading } {
  const cpuMs = new Map(rows.map((r) => [`${r.pid}:${r.startedAt}`, r.cpuMs]))
  const elapsed = prev ? at - prev.at : 0
  const text = rows
    .map((r) => {
      const before = prev?.cpuMs.get(`${r.pid}:${r.startedAt}`)
      const cpu = before === undefined || elapsed <= 0 ? 0 : Math.max(0, ((r.cpuMs - before) / elapsed) * 100)
      return `${r.pid} ${r.ppid} ${r.rssKb} ${cpu.toFixed(1)}`
    })
    .join('\n')
  return { text, reading: { at, cpuMs } }
}

export async function windowsCommandPs(): Promise<string> {
  return formatCommands(await readWindowsProcesses())
}

let lastReading: CpuReading | null = null

export async function windowsUsagePs(): Promise<string> {
  const { text, reading } = formatUsage(await readWindowsProcesses(), lastReading, Date.now())
  lastReading = reading
  return text
}
