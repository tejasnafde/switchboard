/**
 * An agent and a device: a call that is refused, or that the owner has not
 * allowed, never reaches the control tool, adb's screenshot or the helper.
 * The tools, the gate, the service and the approval broker are the real ones;
 * only the processes behind them are fakes.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { RuntimeMode } from '../../src/shared/provider-events'
import { DEVICE_CONSENT_SETTING, parseDeviceConsents, parseDeviceControl } from '../../src/shared/device-panel'
import { labsFlagOn } from '../../src/shared/labs'
import { isSettingReadAllowed, isSettingWriteAllowed } from '../../src/shared/device-auth'
import { parseHostWriteResponse } from '../../src/shared/agent-host-writes'
import { isDevicePlan } from '../../src/main/devices/agent-access'
import { AgentApprovalBroker } from '../../src/main/mcp/agent-approvals'
import { buildDeviceTools, runDevicePlan } from '../../src/main/mcp/device-tools'
import { EMULATOR, PHONE, fakeDevices, settle } from './helpers/fake-devices'

let fake: ReturnType<typeof fakeDevices>
let mode: RuntimeMode
let denied: string[]
let results: Array<{ text: string; isError: boolean }>
let broker: AgentApprovalBroker
let cards: Array<{ requestId: string; detail: string }>

const DESKTOP = { mayApproveHostWrite: true, label: 'desktop' }

beforeEach(async () => {
  fake = fakeDevices()
  mode = 'sandbox'
  denied = []
  results = []
  cards = []
  broker = new AgentApprovalBroker({
    publish: (event) => {
      if (event.type === 'request.opened') cards.push({ requestId: event.requestId, detail: event.detail ?? '' })
    },
    onClosed: (card, close, response) => {
      if (close.kind !== 'approve' || !isDevicePlan(card.plan)) return
      void runDevicePlan(deps(card.chatId), card.plan, response.deviceScope).then((r) =>
        results.push({ text: JSON.stringify(r.content), isError: r.isError === true }),
      )
    },
  })
  await fake.service.state()
  fake.events.length = 0
})
afterEach(() => fake.dispose())

const deps = (chat: string) => ({
  threadId: chat,
  chatId: () => chat,
  runtimeMode: () => mode,
  publish: (event: { type: string }) => void denied.push(event.type),
  devices: fake.service,
  approvals: broker,
})

async function call(name: string, args: Record<string, unknown> = {}, chat = 'chat-a', signal?: AbortSignal) {
  const tool = buildDeviceTools(deps(chat)).find((t) => t.name === name)!
  const result = await tool.call(args, { signal: signal ?? new AbortController().signal })
  const first = result.content[0]
  return { isError: result.isError === true, text: first.type === 'text' ? first.text : first.type }
}
const control = (command: string, args: string[] = [], chat = 'chat-a') =>
  call('device_control', { device: PHONE, command, args }, chat)

async function approve(response: Record<string, unknown> = {}, chat = 'chat-a') {
  const card = cards.at(-1)!
  const answer = broker.respond(chat, card.requestId, 'approve', parseHostWriteResponse(response), DESKTOP)
  await settle()
  return answer
}
async function allow(scope: 'once' | 'always', chat = 'chat-a') {
  await call('device_open', { device: PHONE }, chat)
  await approve({ deviceScope: scope }, chat)
  fake.events.length = 0
}
const touched = () => [...fake.events, ...fake.adb.filter((line) => line.includes('screencap'))]

describe('the switches', () => {
  it('are off by default, and the agent one needs the panel one', () => {
    const on = (rows: Record<string, string>) => (key: string) => rows[key] ?? null
    expect(labsFlagOn('device_panel', {}, on({}))).toBe(false)
    expect(labsFlagOn('device_agents', {}, on({}))).toBe(false)
    expect(labsFlagOn('device_agents', {}, on({ 'labs.device_agents': 'true' }))).toBe(false)
    expect(labsFlagOn('device_agents', {}, on({ 'labs.device_agents': 'true', 'labs.device_panel': 'true' }))).toBe(
      true,
    )
  })

  it('and the consent row cannot be reached by a phone', () => {
    for (const key of ['labs.device_panel', 'labs.device_agents', DEVICE_CONSENT_SETTING])
      expect(isSettingWriteAllowed(['chat'], key)).toBe(false)
    expect(isSettingReadAllowed(['chat'], DEVICE_CONSENT_SETTING)).toBe(false)
  })

  it.each(['device_list', 'device_open', 'device_screenshot', 'device_control', 'device_close'])(
    'refuse %s with agents off, and not even adb runs',
    async (name) => {
      await allow('always')
      fake.agentsOn = false
      fake.adb.length = 0
      expect((await call(name, { device: PHONE, command: 'home' })).isError).toBe(true)
      expect(fake.adb).toEqual([])
      expect(touched()).toEqual([])
    },
  )

  it('nothing runs before the owner opened the Device tab', async () => {
    fake.dispose()
    fake = fakeDevices()
    fake.settings.set(DEVICE_CONSENT_SETTING, JSON.stringify([{ id: PHONE, name: 'x', state: 'always', at: 1 }]))
    expect((await call('device_list')).text).toContain('open the Device tab')
    expect((await call('device_open', { device: PHONE })).isError).toBe(true)
    expect(fake.adb).toEqual([])
  })
})

describe('consent', () => {
  it('a device nobody allowed is never touched, in any mode', async () => {
    for (mode of ['sandbox', 'accept-edits', 'auto', 'full-access'] as const) {
      expect((await control('snapshot')).isError).toBe(true)
      expect((await control('open', ['com.example.app'])).isError).toBe(true)
      expect((await call('device_screenshot', { device: PHONE })).isError).toBe(true)
    }
    expect(cards).toHaveLength(0)
    expect(touched()).toEqual([])
  })

  it('full access still asks, and a deny leaves it closed', async () => {
    mode = 'full-access'
    expect((await call('device_open', { device: PHONE })).text).toContain('Queued')
    expect(cards[0].detail).toContain('Let agents use Acme Demo Phone')
    broker.respond('chat-a', cards[0].requestId, 'deny', {}, DESKTOP)
    await settle()
    expect((await control('snapshot')).isError).toBe(true)
    expect(touched()).toEqual([])
  })

  it('once holds for that chat until it closes the device', async () => {
    await allow('once')
    expect((await control('snapshot')).text).toBe('done')
    expect(fake.settings.has(DEVICE_CONSENT_SETTING)).toBe(false)
    await call('device_open', { device: PHONE }, 'chat-b')
    expect(cards).toHaveLength(2)
    expect((await control('snapshot', [], 'chat-b')).isError).toBe(true)
    await call('device_close', { device: PHONE })
    expect((await control('snapshot')).isError).toBe(true)
    await call('device_open', { device: PHONE })
    expect(cards).toHaveLength(3)
  })

  it('an approval that names no scope is the narrow one', async () => {
    await call('device_open', { device: PHONE })
    await approve()
    expect((await fake.service.state()).devices[0].consent).toBe('once')
  })

  it('always is stored, holds for every chat, and a revoke cuts it', async () => {
    await allow('always')
    expect(parseDeviceConsents(fake.settings.get(DEVICE_CONSENT_SETTING)!)).toMatchObject([
      { id: PHONE, state: 'always' },
    ])
    await call('device_open', { device: PHONE }, 'chat-b')
    expect(cards).toHaveLength(1)
    expect((await control('home', [], 'chat-b')).text).toBe('done')
    await fake.service.revoke(PHONE)
    fake.events.length = 0
    expect((await control('home', [], 'chat-b')).isError).toBe(true)
    expect(touched()).toEqual([])
    expect((await fake.service.state()).devices[0].consent).toBe('revoked')
    await call('device_open', { device: PHONE }, 'chat-b')
    expect(cards).toHaveLength(2)
  })

  it('belongs to the phone, not to its address', async () => {
    await allow('always')
    fake.phones = [{ address: '192.0.2.4:5555', hardware: 'OTHER', model: 'Other' }]
    fake.adb.length = 0
    expect((await control('home')).isError).toBe(true)
    expect((await call('device_screenshot', { device: PHONE })).isError).toBe(true)
    expect(touched()).toEqual([])
  })

  it('cannot be given from a phone', async () => {
    await call('device_open', { device: PHONE })
    const phone = { mayApproveHostWrite: true, mustProveShown: true, label: 'phone' }
    expect(broker.respond('chat-a', cards[0].requestId, 'approve', { deviceScope: 'always' }, phone)).toEqual({
      ok: false,
      message: 'Answer this on your computer.',
    })
    await settle()
    expect((await fake.service.state()).devices[0].consent).toBe('needed')
  })

  it('given after the switch went off opens nothing', async () => {
    await call('device_open', { device: PHONE })
    fake.agentsOn = false
    await approve({ deviceScope: 'always' })
    expect(results[0].isError).toBe(true)
    expect(fake.settings.has(DEVICE_CONSENT_SETTING)).toBe(false)
  })
})

describe('plan mode', () => {
  it('never controls, opens or closes; it may look at what is open', async () => {
    await allow('always')
    mode = 'plan'
    for (const command of ['snapshot', 'press', 'open'])
      expect((await control(command, command === 'snapshot' ? [] : ['x'])).isError).toBe(true)
    expect((await call('device_open', { device: PHONE })).isError).toBe(true)
    expect((await call('device_close', { device: PHONE })).isError).toBe(true)
    expect(fake.events).toEqual([])
    expect(denied).toContain('tool.denied')
    expect((await call('device_screenshot', { device: PHONE })).text).toBe('image')
  })

  it('entered while a card waits stops the approved action', async () => {
    await allow('always')
    await control('open', ['com.example.app'])
    mode = 'plan'
    await approve()
    expect(results.at(-1)?.isError).toBe(true)
    expect(fake.events).toEqual([])
  })
})

describe('apps follow the chat mode like a shell command', () => {
  it.each(['sandbox', 'accept-edits', 'auto'] as const)('%s asks, and the approved command runs once', async (m) => {
    await allow('always')
    mode = m
    for (const [command, args] of [
      ['open', ['com.example.app']],
      ['open', ['https://example.com']],
      ['install', ['/tmp/app.apk']],
    ] as const)
      expect((await control(command, [...args])).text).toContain('Queued')
    expect(fake.events).toEqual([])
    expect(cards.at(-1)!.detail).toContain('install /tmp/app.apk')
    await approve()
    expect(fake.events).toEqual(['control chat-a 192.0.2.4:5555 install /tmp/app.apk'])
  })

  it('full access runs them', async () => {
    await allow('always')
    mode = 'full-access'
    expect((await control('open', ['com.example.app'])).text).toBe('done')
  })

  it('an approval after a revoke runs nothing', async () => {
    await allow('always')
    await control('open', ['com.example.app'])
    await fake.service.revoke(PHONE)
    fake.events.length = 0
    await approve()
    expect(results.at(-1)?.isError).toBe(true)
    expect(fake.events).toEqual([])
  })
})

describe('the owner stops an agent', () => {
  it('ends the running command and the daemon, and refuses the next ones until a new card', async () => {
    await allow('always')
    fake.control = () => new Promise(() => {})
    const running = control('swipe', ['1', '2', '3', '4'])
    await settle()
    expect((await fake.service.state()).devices[0].driver).toMatchObject({ who: 'agent', chatId: 'chat-a', busy: true })
    await fake.service.stopAgents(PHONE)
    expect(await running).toEqual({ isError: true, text: 'Stopped before it finished.' })
    expect(fake.events).toContain('control stop')
    fake.events.length = 0
    expect((await control('home')).text).toContain('The user stopped agents')
    expect(fake.events).toEqual([])
    const [phone] = (await fake.service.state()).devices
    expect(phone).toMatchObject({ agentsStopped: true, driver: null, agentChats: [], consent: 'needed' })
    // `always` is still stored, and still asks.
    fake.control = async () => {}
    expect((await call('device_open', { device: PHONE })).text).toContain('Queued')
    await approve({ deviceScope: 'once' })
    expect((await control('home')).text).toBe('done')
  })

  it('also catches a call that passed the gate just before', async () => {
    await allow('always')
    const facts = await fake.service.facts('chat-a', 'sandbox', PHONE)
    const stopping = fake.service.stopAgents(PHONE)
    const parsed = parseDeviceControl('home', [])
    const late = await fake.service.runForAgent(facts.device!, 'chat-a', parsed.ok ? parsed.control : (null as never))
    await stopping
    expect(late.ok).toBe(false)
    expect(fake.events.filter((e) => e.startsWith('control chat'))).toEqual([])
  })

  it('is refused while the owner shuts the device down', async () => {
    fake.phones = [{ address: 'emulator-5554', hardware: 'E', model: 'sdk', avd: 'Pixel_9' }]
    const open = () => call('device_open', { device: EMULATOR })
    await open()
    await approve({ deviceScope: 'always' })
    let killed = (): void => {}
    fake.kill = () => new Promise((resolve) => (killed = resolve))
    const down = fake.service.shutDown(EMULATOR)
    await vi.waitFor(() => expect(fake.adb.at(-1)).toContain('emu kill'))
    expect(await open()).toMatchObject({ isError: true, text: expect.stringContaining('not running') })
    killed()
    await down
  })

  it('keeps back a screenshot that was being taken', async () => {
    await allow('always')
    const { device } = await fake.service.facts('chat-a', 'sandbox', PHONE)
    const shot = fake.service.screenshotForAgent(device!, 'chat-a')
    void fake.service.stopAgents(PHONE)
    await expect(shot).rejects.toThrow('stopped')
  })

  it("Stop in the chat ends that chat's command only", async () => {
    await allow('always')
    await call('device_open', { device: PHONE }, 'chat-b')
    let release = (): void => {}
    fake.control = () => new Promise((resolve) => (release = resolve))
    const a = control('wait', ['9000'])
    const b = control('wait', ['9000'], 'chat-b')
    await settle()
    fake.service.interruptChat('chat-a')
    expect((await a).isError).toBe(true)
    release()
    expect((await b).isError).toBe(false)
  })
})

describe('what an agent can name', () => {
  it('never starts an emulator', async () => {
    const opened = await call('device_open', { device: EMULATOR })
    expect(opened).toMatchObject({ isError: true })
    expect(opened.text).toContain('Only the user can start it')
    expect(fake.adb.some((line) => line.startsWith('-avd'))).toBe(false)
  })

  it.each([
    ['batch', []],
    ['settings', ['wifi', 'off']],
    ['clipboard', ['read']],
    ['replay', ['/tmp/x.ad']],
    ['connect', []],
    ['daemon', ['stop']],
    ['constructor', []],
    ['snapshot', ['--serial', 'other']],
    ['snapshot', ['--state-dir=/tmp/x']],
    ['snapshot', ['--config', '/tmp/x']],
    ['snapshot', ['--session', 'x']],
    ['snapshot', ['--depth', '--serial']],
    ['snapshot', ['--out', '/tmp/x']],
    ['open', ['app', '--launch-console', '/tmp/x']],
    ['open', ['app', '--launch-args', 'x']],
    ['open', []],
    ['install', ['relative.apk']],
    ['press', 'not-a-list'],
    ['press', [1]],
  ])('%s %j is refused before the gate', async (command, args) => {
    await allow('always')
    mode = 'full-access'
    expect((await call('device_control', { device: PHONE, command, args })).isError).toBe(true)
    expect(fake.events).toEqual([])
  })

  it('takes the ordinary commands', () => {
    for (const [command, args] of [
      ['snapshot', ['-i']],
      ['fill', ['@e3', 'hello', '--settle']],
      ['swipe', ['100', '-20', '100', '900', '--count', '2']],
      ['scroll', ['down', '--timeout=5000']],
    ] as const)
      expect(parseDeviceControl(command, args)).toMatchObject({ ok: true })
  })
})
