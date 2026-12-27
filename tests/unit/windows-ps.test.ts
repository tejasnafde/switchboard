/** The Windows process list, in the `ps` layouts the app parses. */
import { spawn } from 'node:child_process'
import { describe, expect, it } from 'vitest'
import { parsePs as parseUsage, treeUsage } from '../../src/main/hub/hub-measure'
import { parseAgentPs, unknownProcesses } from '../../src/main/provider/idle-agents'
import {
  formatCommands,
  formatUsage,
  parseWindowsProcesses,
  windowsCommandPs,
  windowsUsagePs,
} from '../../src/main/windows-ps'

const T = Date.UTC(2026, 11, 25, 10, 0, 0)
const at = (s: number) => T + s * 1000
const line = (pid: number, ppid: number, s: number, command: string, cpu = 0) =>
  [pid, ppid, at(s), 2048, cpu, command].join('\t')
const BRIDGE = 'Switchboard.exe "C:\\Apps\\Switchboard.exe" "C:\\Apps\\resources\\switchboard-mcp.cjs"'

describe('the Windows process list', () => {
  it('drops a parent that is younger than its child: Windows gave its pid to a new process', () => {
    const rows = parseWindowsProcesses([line(10, 5, 0, 'a.exe'), line(5, 1, 60, 'b.exe'), 'garbage'].join('\r\n'))
    expect(rows.map((r) => [r.pid, r.ppid])).toEqual([
      [10, 0],
      [5, 1],
    ])
  })

  it('keeps the links of a process whose start time cannot be read, and counts it as new', () => {
    const rows = parseWindowsProcesses(
      [line(10, 1, 0, 'a.exe'), [11, 10, 0, 1, 0, 'b.exe'].join('\t'), line(12, 11, 5, 'c.exe')].join('\n'),
    )
    expect(rows.map((r) => r.ppid)).toEqual([1, 10, 11])
    expect(rows[1]!.startedAt).toBeGreaterThan(at(5))
  })

  it('keeps a command line with spaces and its start time', () => {
    const text = formatCommands(parseWindowsProcesses(line(10, 5, 0, 'claude.exe "C:\\My Apps\\claude.exe" -p')))
    expect(parseAgentPs(text)).toEqual([
      { pid: 10, ppid: 5, startedAt: T, command: 'claude.exe "C:\\My Apps\\claude.exe" -p' },
    ])
  })

  it('tells a running command from the helpers of an agent', () => {
    const base = [line(10, 1, 0, 'claude.exe'), line(11, 10, 0, 'conhost.exe'), line(12, 10, 90, BRIDGE)]
    const tree = (lines: string[]) =>
      unknownProcesses(parseAgentPs(formatCommands(parseWindowsProcesses(lines.join('\n')))), 10, [at(30)])
    expect(tree(base)).toEqual({ tree: [10, 11, 12], unknown: [] })
    expect(tree([...base, line(13, 10, 60, 'bash.exe -c "npm run dev"')])!.unknown).toEqual([13])
  })

  it('counts CPU since the reading before, and memory', () => {
    const first = formatUsage(parseWindowsProcesses(line(10, 1, 0, 'a.exe', 1000)), null, 0)
    expect(parseUsage(first.text)).toEqual([{ pid: 10, ppid: 1, rssKb: 2048, cpu: 0 }])
    const next = formatUsage(parseWindowsProcesses(line(10, 1, 0, 'a.exe', 6000)), first.reading, 10_000)
    expect(parseUsage(next.text)[0]!.cpu).toBe(50)
  })
})

describe.runIf(process.platform === 'win32')('on Windows itself', { timeout: 60_000 }, () => {
  it('finds a real process tree, its start time and its memory', async () => {
    const before = Date.now()
    const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)', '--', 'sb-marker'], { stdio: 'ignore' })
    try {
      const rows = parseAgentPs(await windowsCommandPs())
      const found = rows.find((r) => r.pid === child.pid)
      expect(found).toMatchObject({ ppid: process.pid })
      expect(found!.command).toContain('sb-marker')
      expect(Math.abs(found!.startedAt - before)).toBeLessThan(10_000)
      expect(unknownProcesses(rows, process.pid, [before - 5_000])!.unknown).toContain(child.pid)
      expect(treeUsage(parseUsage(await windowsUsagePs()), child.pid!)!.rssBytes).toBeGreaterThan(1024 * 1024)
    } finally {
      child.kill()
    }
  })
})
