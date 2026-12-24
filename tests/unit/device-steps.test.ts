/** How the timeline words an agent's device tools. */
import { describe, expect, it } from 'vitest'
import type { ToolCall } from '@shared/types'
import {
  deviceStep,
  deviceStepLabel,
  deviceSummary,
  deviceToolOf,
} from '../../src/renderer/components/chat/device-steps'
import { workGroupView } from '../../src/renderer/components/chat/turn-presentation'

const ID = 'android-phone-0a1b'
let n = 0
function call(tool: string, input: object = {}, output?: string): ToolCall {
  return { id: `t${++n}`, name: `mcp__switchboard__device_${tool}`, input: JSON.stringify(input), output } as ToolCall
}
const open = () => call('open', { device: ID }, `Demo Phone is open (id ${ID}). Use device_control ...`)
const control = (command: string, args: string[] = [], output = 'Done.') =>
  call('control', { device: ID, command, args }, output)

describe('device steps', () => {
  it('knows the tools of every agent, and nothing else', () => {
    expect(deviceToolOf({ name: 'mcp__switchboard__device_open' })).toBe('open')
    expect(deviceToolOf({ name: 'switchboard_device_control' })).toBe('control')
    expect(deviceToolOf({ name: 'mcp__other__device_open' })).toBeNull()
    expect(deviceToolOf({ name: 'Bash' })).toBeNull()
  })

  it('says what runs now, and what is done', () => {
    const tap = call('control', { device: ID, command: 'press', args: ['540', '2088'] })
    expect(deviceStepLabel(tap, new Map(), [], true)).toBe('Tapping at 540, 2088')
    expect(deviceStepLabel(tap, new Map(), [], false)).toBe('Tapped at 540, 2088')
    expect(deviceStepLabel({ ...tap, output: 'Done.' }, new Map(), [], true)).toBe('Tapped at 540, 2088')
  })

  it('names a tap after the last snapshot, else by its place', () => {
    const seen = control('snapshot', ['-i'], '@e5 [button] "Sign in"\n@e55 [button] "Skip"')
    expect(deviceStep(control('press', ['@e5', '--settle']), new Map(), [seen]).done).toBe('Tapped Sign in')
    expect(deviceStep(control('press', ['540', '2088']), new Map()).done).toBe('Tapped at 540, 2088')
    expect(deviceStep(control('press', ['@e9']), new Map(), [seen]).done).toBe('Tapped an element')
  })

  it('never shows typed text in the row', () => {
    const step = deviceStep(control('fill', ['@e3', 'hunter2 secret', '--settle']), new Map())
    expect(step.done).toBe('Typed 14 characters')
    expect(deviceStep(control('type', ['abc']), new Map()).done).toBe('Typed 3 characters')
    expect(JSON.stringify(step)).not.toContain('hunter2')
  })

  it('folds a run into one line', () => {
    const calls = [open(), control('snapshot'), control('press', ['1', '2']), call('screenshot', { device: ID })]
    expect(deviceSummary(calls, false)).toBe('Used Demo Phone · 2 actions, 1 screenshot')
    expect(deviceSummary(calls.slice(0, 3), true)).toBe('Using Demo Phone · tapping at 1, 2')
    expect(deviceSummary([control('home')], false, new Map([[ID, 'Known Phone']]))).toBe('Used Known Phone · 1 action')
    expect(deviceSummary([], false)).toBeNull()
  })

  it('stands beside other work in the same group', () => {
    const message = (toolCalls: ToolCall[]) => ({
      id: `m${++n}`,
      role: 'assistant' as const,
      content: '',
      timestamp: 1,
      toolCalls,
    })
    const bash = { id: 'b', name: 'Bash', input: '{"command":"ls"}', output: 'a' } as ToolCall
    const view = workGroupView([message([bash]), message([open(), control('home')])], { live: false })
    expect(view.summary).toBe('Ran 1 command, used Demo Phone · 1 action')
    expect(workGroupView([message([bash])], { live: false }).summary).toBe('Ran 1 command')
  })
})
