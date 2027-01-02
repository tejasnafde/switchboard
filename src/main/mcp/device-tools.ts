/**
 * The device tools on the Switchboard MCP server (Labs flag `device_agents`).
 *
 * Every call reads the facts now and asks `authorizeDeviceCall`; only its
 * `allow` reaches the service. A card runs the same path again on approval, so
 * a switch turned off, a consent taken back or a move to plan mode in between
 * still stops it.
 */
import { DEVICE_CONTROL_COMMANDS, DEVICE_KIND_LABEL, parseDeviceControl } from '@shared/device-panel'
import type { DeviceAccessCard } from '@shared/device-panel'
import type { RuntimeEvent, RuntimeMode } from '@shared/provider-events'
import {
  DEVICE_CLOSE_TOOL,
  DEVICE_CONTROL_TOOL,
  DEVICE_LIST_TOOL,
  DEVICE_OPEN_TOOL,
  DEVICE_SCREENSHOT_TOOL,
  appCardText,
  authorizeDeviceCall,
  consentCardText,
  type DeviceAction,
  type DevicePlan,
} from '../devices/agent-access'
import { createMainLogger } from '../logger'
import type { DeviceService } from '../devices/device-service'
import type { FoundDevice } from '../devices/platform'
import type { AgentApprovalBroker } from './agent-approvals'
import { toolText, type McpTool, type McpToolResult } from './mcp-session'

const log = createMainLogger('mcp:devices')

export const DEVICE_INSTRUCTIONS =
  'The device_* tools show and control a phone, emulator or simulator the user lets you use. Call device_list, then ' +
  'device_open (the user is asked once per device), then device_control with "snapshot" and args ["-i"] to read the ' +
  'screen, and act on the @refs it returns. The user watches the same screen beside the chat. Use these tools rather ' +
  'than adb or simctl for anything on the screen.'

let service: DeviceService | null = null

/** Set once by the desktop; the headless server leaves it null, so it has no device tools. */
export function setDeviceService(next: DeviceService | null): void {
  service = next
}

export function deviceService(): DeviceService | null {
  return service
}

export type AgentDevices = Pick<
  DeviceService,
  | 'computer'
  | 'facts'
  | 'grant'
  | 'letGo'
  | 'mark'
  | 'turnEnded'
  | 'listForAgent'
  | 'openForAgent'
  | 'screenshotForAgent'
  | 'runForAgent'
  | 'closeForAgent'
>

export interface DeviceToolDeps {
  threadId: string
  chatId: () => string
  runtimeMode: () => RuntimeMode
  publish: (event: RuntimeEvent) => void
  devices: AgentDevices
  approvals: Pick<AgentApprovalBroker, 'open'>
  /** Who asks, and who gets the screenshots, for the card. */
  agent: () => { label: string; provider: string }
}

type DevicePlanDeps = Omit<DeviceToolDeps, 'approvals' | 'agent'>

const STOPPED = 'The user stopped this before it ran.'

type Gate = { ok: true; device: FoundDevice } | { ok: false; result: McpToolResult }

async function pass(
  deps: DevicePlanDeps,
  toolName: string,
  action: DeviceAction,
  id: string,
  approved: boolean,
  ask: (about: 'device' | 'app', device: FoundDevice) => McpToolResult,
): Promise<Gate> {
  const mark = deps.devices.mark(deps.chatId(), !approved)
  const facts = await deps.devices.facts(deps.chatId(), deps.runtimeMode(), id, action === 'input' || action === 'app')
  // The turn ended or the owner stopped the chat meanwhile: going on would take the device from them.
  if (deps.devices.mark(deps.chatId(), !approved) !== mark) return { ok: false, result: toolText(STOPPED, true) }
  // The mode again: reading the facts took a moment, and the user may have changed it.
  const mode = deps.runtimeMode()
  const verdict = authorizeDeviceCall(action, { ...facts, mode }, approved)
  if (verdict.decision === 'refuse') {
    if (mode === 'plan')
      deps.publish({
        type: 'tool.denied',
        threadId: deps.threadId,
        toolName: `mcp__switchboard__${toolName}`,
        reason: verdict.message,
        mode,
      })
    return { ok: false, result: toolText(verdict.message, true) }
  }
  // `authorizeDeviceCall` refuses every action on a device without one.
  const device = facts.device!
  if (verdict.decision === 'ask') return { ok: false, result: ask(verdict.about, device) }
  return { ok: true, device }
}

export function devicePlanSummary(plan: DevicePlan): string {
  return plan.kind === 'device-consent'
    ? `the request to use ${plan.deviceName}`
    : `the command "${plan.command}" on ${plan.deviceName}`
}

/** The write behind an approved card. */
export async function runDevicePlan(
  deps: DevicePlanDeps,
  plan: DevicePlan,
  scope: 'once' | 'always' = 'once',
  /** The chat has a turn, whose end gives the device back. */
  turnRunning: () => boolean = () => false,
): Promise<McpToolResult> {
  const askedTwice = (): McpToolResult => toolText('That needs another approval. Ask again.', true)
  if (plan.kind === 'device-consent') {
    const gate = await pass(deps, DEVICE_OPEN_TOOL, 'open', plan.deviceId, true, askedTwice)
    if (!gate.ok) return gate.result
    deps.devices.grant(gate.device, deps.chatId(), scope)
    deps.devices.openForAgent(gate.device, deps.chatId())
    deps.devices.letGo(deps.chatId())
    return toolText(openedText(gate.device))
  }
  const parsed = parseDeviceControl(plan.command, plan.args)
  if (!parsed.ok) return toolText(parsed.error, true)
  const gate = await pass(deps, DEVICE_CONTROL_TOOL, parsed.control.class, plan.deviceId, true, askedTwice)
  if (!gate.ok) return gate.result
  const done = await deps.devices.runForAgent(gate.device, deps.chatId(), parsed.control)
  if (turnRunning()) deps.devices.letGo(deps.chatId())
  else deps.devices.turnEnded(deps.chatId())
  return toolText(done.text, !done.ok)
}

function openedText(device: FoundDevice): string {
  return `${device.name} is open (id ${device.id}). Use device_control with "snapshot" and args ["-i"] to read the screen.`
}

/** Set for the consent card, plain text and data alike. */
function accessCard(deps: DeviceToolDeps, device: FoundDevice): DeviceAccessCard {
  const agent = deps.agent()
  return {
    deviceId: device.id,
    device: device.name,
    kind: device.kind,
    link: device.link ?? null,
    computer: deps.devices.computer,
    agent: agent.label,
    provider: agent.provider,
  }
}

const DEVICE_ARG = { type: 'string', description: 'A device id from device_list.' }

export function buildDeviceTools(deps: DeviceToolDeps): McpTool[] {
  const openCard = (toolName: string, detail: string, plan: DevicePlan): McpToolResult => {
    const opened = deps.approvals.open({ threadId: deps.threadId, chatId: deps.chatId(), toolName, detail, plan })
    if (!opened.ok) return toolText(opened.message, true)
    return toolText(
      `Queued for the user's approval (card ${opened.requestId}). You get the result as a message. Do not ask again.`,
    )
  }
  const idOf = (args: Record<string, unknown>): string => (typeof args.device === 'string' ? args.device : '')
  const noCard = (): McpToolResult => toolText('That is not allowed.', true)

  return [
    {
      name: DEVICE_LIST_TOOL,
      description: 'List the phones, emulators and simulators on this computer, and which ones you may use.',
      inputSchema: { type: 'object', properties: {}, additionalProperties: false },
      annotations: { title: 'List devices', readOnlyHint: true, openWorldHint: false },
      async call() {
        const verdict = authorizeDeviceCall('list', await deps.devices.facts(deps.chatId(), deps.runtimeMode(), null))
        if (verdict.decision !== 'allow') return toolText(verdict.decision === 'refuse' ? verdict.message : '', true)
        const devices = await deps.devices.listForAgent(deps.chatId())
        if (devices.length === 0) return toolText('No device is connected. Ask the user to plug one in or start one.')
        return toolText(
          devices
            .map((d) =>
              [
                `${d.id}: ${d.name} (${[DEVICE_KIND_LABEL[d.kind], d.version].filter(Boolean).join(', ')})`,
                d.running ? 'running' : 'not running, only the user can start it',
                d.open ? 'open' : 'not open',
                d.allowed ? 'you may use it' : 'device_open asks the user',
              ].join('; '),
            )
            .join('\n'),
        )
      },
    },
    {
      name: DEVICE_OPEN_TOOL,
      description:
        'Open a running device beside the chat so you can use it. The first time for each device the user is asked. ' +
        'It never starts an emulator or simulator.',
      inputSchema: {
        type: 'object',
        properties: { device: DEVICE_ARG },
        required: ['device'],
        additionalProperties: false,
      },
      annotations: { title: 'Open a device', readOnlyHint: false, openWorldHint: false },
      async call(args) {
        const gate = await pass(deps, DEVICE_OPEN_TOOL, 'open', idOf(args), false, (_about, device) => {
          const access = accessCard(deps, device)
          return openCard(DEVICE_OPEN_TOOL, consentCardText(access), {
            kind: 'device-consent',
            deviceId: device.id,
            deviceName: device.name,
            access,
          })
        })
        if (!gate.ok) return gate.result
        deps.devices.openForAgent(gate.device, deps.chatId())
        return toolText(openedText(gate.device))
      },
    },
    {
      name: DEVICE_SCREENSHOT_TOOL,
      description: 'Take a picture of an open device to look at it. To act on it, read a snapshot with device_control.',
      inputSchema: {
        type: 'object',
        properties: { device: DEVICE_ARG },
        required: ['device'],
        additionalProperties: false,
      },
      annotations: { title: 'Screenshot a device', readOnlyHint: true, openWorldHint: false },
      async call(args) {
        const gate = await pass(deps, DEVICE_SCREENSHOT_TOOL, 'screenshot', idOf(args), false, noCard)
        if (!gate.ok) return gate.result
        try {
          const shot = await deps.devices.screenshotForAgent(gate.device, deps.chatId())
          const image = { type: 'image' as const, data: shot.data.toString('base64'), mimeType: shot.mimeType }
          // A simulator is tapped in points, so its pixels would mislead.
          if (gate.device.kind === 'ios-simulator' || !shot.width) return { content: [image] }
          const text = `The screen is ${shot.width} x ${shot.height}; taps and swipes use those pixels. The picture may be smaller.`
          return { content: [image, { type: 'text', text }] }
        } catch (err) {
          log.warn('a screenshot for an agent failed', err)
          return toolText(`No screenshot: ${err instanceof Error ? err.message : String(err)}`, true)
        }
      },
    },
    {
      name: DEVICE_CONTROL_TOOL,
      description:
        'Run one command on an open device. Start with "snapshot" and args ["-i"]: it lists what is on screen with ' +
        '@refs. Then for example press ["@e5","--settle"], fill ["@e3","text","--settle"], type ["text"], ' +
        'scroll ["down"], swipe [x1,y1,x2,y2], back, home, wait ["text","Done"], apps, open ["com.example.app"]. ' +
        'Every action makes the @refs old: take a new snapshot before the next one. ' +
        'open, install and reinstall may ask the user first.',
      inputSchema: {
        type: 'object',
        properties: {
          device: DEVICE_ARG,
          command: { type: 'string', enum: [...DEVICE_CONTROL_COMMANDS] },
          args: { type: 'array', items: { type: 'string' }, description: 'One string per argument, no shell quoting.' },
        },
        required: ['device', 'command'],
        additionalProperties: false,
      },
      annotations: { title: 'Control a device', readOnlyHint: false, destructiveHint: true, openWorldHint: true },
      async call(args, ctx) {
        const parsed = parseDeviceControl(args.command, args.args)
        if (!parsed.ok) return toolText(parsed.error, true)
        const { control } = parsed
        const gate = await pass(deps, DEVICE_CONTROL_TOOL, control.class, idOf(args), false, (_about, device) => {
          const plan = {
            kind: 'device-app' as const,
            deviceId: device.id,
            deviceName: device.name,
            computer: deps.devices.computer,
            command: control.command,
            args: control.args,
          }
          return openCard(DEVICE_CONTROL_TOOL, appCardText(plan), plan)
        })
        if (!gate.ok) return gate.result
        const done = await deps.devices.runForAgent(gate.device, deps.chatId(), control, ctx.signal)
        return toolText(done.text, !done.ok)
      },
    },
    {
      name: DEVICE_CLOSE_TOOL,
      description: 'Close a device when you are done with it. It keeps running; only the view and your control end.',
      inputSchema: {
        type: 'object',
        properties: { device: DEVICE_ARG },
        required: ['device'],
        additionalProperties: false,
      },
      annotations: { title: 'Close a device', readOnlyHint: false, idempotentHint: true, openWorldHint: false },
      async call(args) {
        const gate = await pass(deps, DEVICE_CLOSE_TOOL, 'close', idOf(args), false, noCard)
        if (!gate.ok) return gate.result
        await deps.devices.closeForAgent(gate.device.id, deps.chatId())
        return toolText(`${gate.device.name} is closed.`)
      },
    },
  ]
}
