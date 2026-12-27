/** How the timeline words an agent's device tools. Desktop only, so the shared work log stays as the phones have it. */
import type { ToolCall } from '@shared/types'

const DEVICE_TOOL = /^(?:mcp__switchboard__|switchboard[_:.])device_(list|open|control|screenshot|close)$/

type DeviceTool = 'list' | 'open' | 'control' | 'screenshot' | 'close'

export function deviceToolOf(call: Pick<ToolCall, 'name'>): DeviceTool | null {
  return (DEVICE_TOOL.exec(call.name)?.[1] as DeviceTool | undefined) ?? null
}

interface Input {
  device?: string
  command?: string
  args: string[]
}

function inputOf(call: ToolCall): Input {
  try {
    const raw = JSON.parse(call.input) as Record<string, unknown> | null
    return {
      device: typeof raw?.device === 'string' ? raw.device : undefined,
      command: typeof raw?.command === 'string' ? raw.command : undefined,
      args: Array.isArray(raw?.args) ? raw.args.filter((a): a is string => typeof a === 'string') : [],
    }
  } catch {
    // Input still streaming in: the row reads without its detail.
    return { args: [] }
  }
}

/** Names by device id, from what the tools answered: "NAME is open (id ID)" and the list's "ID: NAME (...)". */
export function deviceNames(calls: readonly ToolCall[]): Map<string, string> {
  const names = new Map<string, string>()
  for (const call of calls) {
    const tool = deviceToolOf(call)
    if (!tool || !call.output) continue
    if (tool === 'open') {
      const m = /^(.+) is open \(id ([\w-]+)\)/m.exec(call.output)
      if (m) names.set(m[2], m[1])
    }
    if (tool === 'list')
      for (const m of call.output.matchAll(/^((?:android|ios)-[\w-]+): (.+) \([^)]*\);/gm)) names.set(m[1], m[2])
  }
  return names
}

/** Arguments that are not options or an option's value. */
function words(args: readonly string[]): string[] {
  const at = args.findIndex((a) => a.startsWith('-') && !/^-\d/.test(a))
  return at < 0 ? [...args] : args.slice(0, at)
}

/** What "@e5" was called in the newest snapshot before it. */
function labelOf(ref: string, earlier: readonly ToolCall[]): string | null {
  for (let i = earlier.length - 1; i >= 0; i--) {
    const output = earlier[i].output
    if (!output || deviceToolOf(earlier[i]) !== 'control') continue
    const line = output.split('\n').find((l) => l.split(/[\s[\]:,]+/).includes(ref))
    const label = line && /"([^"]{1,60})"/.exec(line)?.[1]
    if (label) return label
  }
  return null
}

/** A step's own row in the work log. */
export function deviceStepLabel(
  call: ToolCall,
  names: ReadonlyMap<string, string>,
  earlier: readonly ToolCall[],
  live: boolean,
): string {
  const { done, doing } = deviceStep(call, names, earlier)
  return live && call.output === undefined ? doing[0].toUpperCase() + doing.slice(1) : done
}

/** One step: `done` for a finished one, `doing` while it runs. */
export function deviceStep(
  call: ToolCall,
  names: ReadonlyMap<string, string>,
  earlier: readonly ToolCall[] = [],
): { done: string; doing: string } {
  const tool = deviceToolOf(call)
  const { device, command, args } = inputOf(call)
  const name = (device && names.get(device)) || 'the device'
  const pair = (done: string, doing: string) => ({ done, doing })
  if (tool === 'list') return pair('Listed devices', 'listing devices')
  if (tool === 'open') return pair(`Opened ${name}`, 'opening it')
  if (tool === 'close') return pair(`Closed ${name}`, 'closing it')
  if (tool === 'screenshot') return pair('Took a screenshot', 'taking a screenshot')
  const [first, second] = words(args)
  const point = /^\d+$/.test(first ?? '') && /^\d+$/.test(second ?? '') ? `at ${first}, ${second}` : null
  const target = point ?? (first?.startsWith('@') ? (labelOf(first, earlier) ?? 'an element') : (first ?? 'the screen'))
  switch (command) {
    case 'press':
    case 'click':
      return pair(`Tapped ${target}`, `tapping ${target}`)
    case 'longpress':
      return pair(`Long pressed ${target}`, `long pressing ${target}`)
    case 'fill': {
      const n = (second ?? '').length
      return pair(`Typed ${n} characters`, 'typing')
    }
    case 'type':
      return pair(`Typed ${(first ?? '').length} characters`, 'typing')
    case 'scroll':
      return pair(`Scrolled ${first ?? ''}`.trim(), 'scrolling')
    case 'swipe':
      return pair('Swiped', 'swiping')
    case 'back':
      return pair('Pressed Back', 'pressing Back')
    case 'home':
      return pair('Pressed Home', 'pressing Home')
    case 'app-switcher':
      return pair('Opened recent apps', 'opening recent apps')
    case 'open':
      return pair(`Opened ${first ?? 'an app'}`, `opening ${first ?? 'an app'}`)
    case 'install':
    case 'reinstall':
      return pair('Installed an app', 'installing an app')
    case 'snapshot':
      return pair('Read the screen', 'reading the screen')
    case 'wait':
      return pair('Waited', 'waiting')
    default:
      return pair(command ? `Ran ${command}` : 'Used the device', command ? `running ${command}` : 'working')
  }
}

/** "Used Demo Phone · 9 actions, 3 screenshots", or what it does now. Null when the group has no device step. */
export function deviceSummary(
  calls: readonly ToolCall[],
  live: boolean,
  known: ReadonlyMap<string, string> = new Map(),
): string | null {
  const steps = calls.filter((c) => deviceToolOf(c))
  if (steps.length === 0) return null
  const names = new Map([...known, ...deviceNames(calls)])
  const used = [...new Set(steps.map((c) => inputOf(c).device).filter((id): id is string => !!id))]
  const what =
    used.length === 1 ? (names.get(used[0]) ?? 'a device') : used.length > 1 ? `${used.length} devices` : 'devices'
  if (live) {
    const now = steps[steps.length - 1]
    return `Using ${what} · ${deviceStep(now, names, steps.slice(0, -1)).doing}`
  }
  if (used.length === 0) return 'Listed devices'
  const count = (tool: DeviceTool) => steps.filter((c) => deviceToolOf(c) === tool).length
  const actions = count('control')
  const shots = count('screenshot')
  const parts = [
    actions > 0 && `${actions} ${actions === 1 ? 'action' : 'actions'}`,
    shots > 0 && `${shots} ${shots === 1 ? 'screenshot' : 'screenshots'}`,
  ].filter(Boolean)
  return parts.length > 0 ? `Used ${what} · ${parts.join(', ')}` : `Used ${what}`
}
