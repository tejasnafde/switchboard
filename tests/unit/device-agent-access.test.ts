/**
 * An agent and a device: a call that is refused, or that the owner has not
 * allowed, never reaches the control tool, adb's screenshot or the helper.
 * The tools, the gate, the service and the approval broker are the real ones;
 * only the processes behind them are fakes.
 */
import { readFileSync, readdirSync } from 'node:fs'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { RuntimeMode } from '../../src/shared/provider-events'
import {
  DEVICE_CONSENT_SETTING,
  DEVICE_WIRELESS_SETTING,
  isDeviceRow,
  parseDeviceConsents,
  parseDeviceControl,
} from '../../src/shared/device-panel'
import { labsFlagOn } from '../../src/shared/labs'
import { isSettingReadAllowed, isSettingWriteAllowed } from '../../src/shared/device-auth'
import { parseHostWriteResponse } from '../../src/shared/agent-host-writes'
import { sameDevice } from '../../src/main/devices/same-phone'
import { appCardText, consentCardText, isDevicePlan } from '../../src/main/devices/agent-access'
import { AgentApprovalBroker } from '../../src/main/mcp/agent-approvals'
import { buildDeviceTools, runDevicePlan } from '../../src/main/mcp/device-tools'
import { EMULATOR, PHONE, fakeDevices, settle } from './helpers/fake-devices'

let fake: ReturnType<typeof fakeDevices>
let mode: RuntimeMode
let denied: string[]
let results: Array<{ text: string; isError: boolean }>
let broker: AgentApprovalBroker
let cards: Array<{ requestId: string; detail: string }>

const VIRTUAL = { address: 'emulator-5554', hardware: 'E', model: 'sdk', avd: 'Pixel_9' }
const REAL = { address: 'HW1', hardware: 'HW1', model: 'Demo Phone' }
const DESKTOP = { mayApproveHostWrite: true, label: 'desktop' }

beforeEach(async () => {
  fake = fakeDevices()
  fake.phones = [VIRTUAL]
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
  agent: () => ({ label: 'Claude Code', provider: 'Anthropic' }),
})

async function call(name: string, args: Record<string, unknown> = {}, chat = 'chat-a', signal?: AbortSignal) {
  const tool = buildDeviceTools(deps(chat)).find((t) => t.name === name)!
  const result = await tool.call(args, { signal: signal ?? new AbortController().signal })
  const first = result.content[0]
  return { isError: result.isError === true, text: first.type === 'text' ? first.text : first.type }
}
const control = (command: string, args: string[] = [], chat = 'chat-a') =>
  call('device_control', { device: EMULATOR, command, args }, chat)

async function approve(response: Record<string, unknown> = {}, chat = 'chat-a') {
  const card = cards.at(-1)!
  const answer = broker.respond(chat, card.requestId, 'approve', parseHostWriteResponse(response), DESKTOP)
  await settle()
  return answer
}
async function allow(scope: 'once' | 'always', chat = 'chat-a') {
  await call('device_open', { device: EMULATOR }, chat)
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
      expect((await call(name, { device: EMULATOR, command: 'home' })).isError).toBe(true)
      expect(fake.adb).toEqual([])
      expect(touched()).toEqual([])
    },
  )

  it('nothing runs before the owner opened the Device tab', async () => {
    fake.dispose()
    fake = fakeDevices()
    fake.settings.set(DEVICE_CONSENT_SETTING, JSON.stringify([{ id: EMULATOR, name: 'x', state: 'always', at: 1 }]))
    expect((await call('device_list')).text).toContain('open the Device tab')
    expect((await call('device_open', { device: EMULATOR })).isError).toBe(true)
    expect(fake.adb).toEqual([])
  })
})

describe('consent', () => {
  it('a device nobody allowed is never touched, in any mode', async () => {
    for (mode of ['sandbox', 'accept-edits', 'auto', 'full-access'] as const) {
      expect((await control('snapshot')).isError).toBe(true)
      expect((await control('open', ['com.example.app'])).isError).toBe(true)
      expect((await call('device_screenshot', { device: EMULATOR })).isError).toBe(true)
    }
    expect(cards).toHaveLength(0)
    expect(touched()).toEqual([])
  })

  it('full access still asks, and a deny leaves it closed', async () => {
    mode = 'full-access'
    expect((await call('device_open', { device: EMULATOR })).text).toContain('Queued')
    expect(cards[0].detail).toContain('Claude Code wants to use Pixel 9, an Android emulator on demo-mac.')
    broker.respond('chat-a', cards[0].requestId, 'deny', {}, DESKTOP)
    await settle()
    expect((await control('snapshot')).isError).toBe(true)
    expect(touched()).toEqual([])
  })

  it('once holds for that chat until it closes the device', async () => {
    await allow('once')
    expect((await control('snapshot')).text).toBe('done')
    expect(fake.settings.has(DEVICE_CONSENT_SETTING)).toBe(false)
    await call('device_open', { device: EMULATOR }, 'chat-b')
    expect(cards).toHaveLength(2)
    expect((await control('snapshot', [], 'chat-b')).isError).toBe(true)
    await call('device_close', { device: EMULATOR })
    expect((await control('snapshot')).isError).toBe(true)
    await call('device_open', { device: EMULATOR })
    expect(cards).toHaveLength(3)
  })

  it('an approval that names no scope is the narrow one', async () => {
    await call('device_open', { device: EMULATOR })
    await approve()
    expect((await fake.service.state()).devices[0].consent).toBe('once')
  })

  it('always is stored, holds for every chat, and a revoke cuts it', async () => {
    await allow('always')
    expect(parseDeviceConsents(fake.settings.get(DEVICE_CONSENT_SETTING)!)).toMatchObject([
      { id: EMULATOR, state: 'always' },
    ])
    await call('device_open', { device: EMULATOR }, 'chat-b')
    expect(cards).toHaveLength(1)
    expect((await control('home', [], 'chat-b')).text).toBe('done')
    await fake.service.revoke(EMULATOR)
    fake.events.length = 0
    expect((await control('home', [], 'chat-b')).isError).toBe(true)
    expect(touched()).toEqual([])
    expect((await fake.service.state()).devices[0].consent).toBe('revoked')
    await call('device_open', { device: EMULATOR }, 'chat-b')
    expect(cards).toHaveLength(2)
  })

  it('belongs to the device, not to its address', async () => {
    await allow('always')
    fake.phones = [{ ...VIRTUAL, avd: 'Other' }]
    fake.adb.length = 0
    expect((await control('home')).isError).toBe(true)
    expect((await call('device_screenshot', { device: EMULATOR })).isError).toBe(true)
    expect(touched()).toEqual([])
  })

  it('given after the switch went off opens nothing', async () => {
    await call('device_open', { device: EMULATOR })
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
    expect((await call('device_open', { device: EMULATOR })).isError).toBe(true)
    expect((await call('device_close', { device: EMULATOR })).isError).toBe(true)
    expect(fake.events).toEqual([])
    expect(denied).toContain('tool.denied')
    expect((await call('device_screenshot', { device: EMULATOR })).text).toBe('image')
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
    expect(cards.at(-1)!.detail).toContain('Install the app /tmp/app.apk')
    await approve()
    expect(fake.events).toEqual(['control chat-a emulator-5554 install /tmp/app.apk'])
  })

  it('full access runs them', async () => {
    await allow('always')
    mode = 'full-access'
    expect((await control('open', ['com.example.app'])).text).toBe('done')
  })

  it('an approval after a revoke runs nothing', async () => {
    await allow('always')
    await control('open', ['com.example.app'])
    await fake.service.revoke(EMULATOR)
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
    await fake.service.stopAgents(EMULATOR)
    expect(await running).toEqual({ isError: true, text: 'Stopped before it finished.' })
    expect(fake.events).toContain('control stop')
    fake.events.length = 0
    expect((await control('home')).text).toContain('Device access was taken back by the owner')
    expect(fake.events).toEqual([])
    const [phone] = (await fake.service.state()).devices
    expect(phone).toMatchObject({ agentsStopped: true, driver: null, agentChats: [], consent: 'needed' })
    // `always` is still stored, and still asks.
    fake.control = async () => {}
    expect((await call('device_open', { device: EMULATOR })).text).toContain('Queued')
    await approve({ deviceScope: 'once' })
    expect((await control('home')).text).toBe('done')
  })

  it('also catches a call that passed the gate just before', async () => {
    await allow('always')
    const facts = await fake.service.facts('chat-a', 'sandbox', EMULATOR)
    const stopping = fake.service.stopAgents(EMULATOR)
    const parsed = parseDeviceControl('home', [])
    const late = await fake.service.runForAgent(facts.device!, 'chat-a', parsed.ok ? parsed.control : (null as never))
    await stopping
    expect(late.ok).toBe(false)
    expect(fake.events.filter((e) => e.startsWith('control chat'))).toEqual([])
  })

  it('is refused while the owner shuts the device down', async () => {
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
    const { device } = await fake.service.facts('chat-a', 'sandbox', EMULATOR)
    const shot = fake.service.screenshotForAgent(device!, 'chat-a')
    void fake.service.stopAgents(EMULATOR)
    await expect(shot).rejects.toThrow('stopped')
  })

  it("Stop in the chat ends that chat's command only", async () => {
    await allow('always')
    await call('device_open', { device: EMULATOR }, 'chat-b')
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

describe('a real phone is never allowed for good', () => {
  const open = (chat = 'chat-a') => call('device_open', { device: PHONE }, chat)
  beforeEach(() => {
    fake.phones = [REAL]
  })

  it('an "always" answer holds for this chat only and is not stored', async () => {
    await open()
    await approve({ deviceScope: 'always' })
    expect(fake.settings.has(DEVICE_CONSENT_SETTING)).toBe(false)
    expect((await fake.service.state()).devices.find((d) => d.id === PHONE)?.consent).toBe('once')
    expect((await open('chat-b')).text).toContain('Queued')
    await call('device_close', { device: PHONE })
    expect((await open()).text).toContain('Queued')
  })

  it('a stored "always" is ignored', async () => {
    fake.settings.set(DEVICE_CONSENT_SETTING, JSON.stringify([{ id: PHONE, name: 'x', state: 'always', at: 1 }]))
    mode = 'full-access'
    expect((await open()).text).toContain('Queued')
    expect((await call('device_control', { device: PHONE, command: 'home' })).isError).toBe(true)
    expect(fake.service.consents()).toEqual([])
    expect(touched()).toEqual([])
  })
})

describe('an answer from another device', () => {
  const PAIRED = { mayApproveHostWrite: true, mustProveShown: true, remote: true, label: 'phone' }
  const BROWSER = { ...PAIRED, mustProveShown: false }
  const answer = async (
    response: Record<string, unknown>,
    by: typeof PAIRED,
    decision: 'approve' | 'deny' = 'approve',
  ) => {
    const result = broker.respond('chat-a', cards.at(-1)!.requestId, decision, parseHostWriteResponse(response), by)
    await settle()
    return result
  }

  it('allows the device for this chat, and the card names the device and the computer', async () => {
    fake.phones = [REAL]
    await call('device_open', { device: PHONE })
    // An iPhone shows six lines.
    const seen = cards[0].detail.split('\n').slice(0, 1).join('')
    expect(seen).toContain('Acme Demo Phone')
    expect(seen).toContain('demo-mac')
    // Exactly what the phone apps send today: no scope and no digest.
    expect(await answer({}, PAIRED)).toMatchObject({ ok: true })
    expect((await call('device_control', { device: PHONE, command: 'home' })).text).toBe('done')
  })

  it.each([PAIRED, BROWSER])('never allows always, not even for a virtual device', async (by) => {
    await call('device_open', { device: EMULATOR })
    expect(await answer({ deviceScope: 'always' }, by)).toMatchObject({ ok: true })
    expect(fake.settings.has(DEVICE_CONSENT_SETTING)).toBe(false)
    expect((await call('device_open', { device: EMULATOR }, 'chat-b')).text).toContain('Queued')
  })

  it('may deny', async () => {
    await call('device_open', { device: EMULATOR })
    expect(await answer({}, PAIRED, 'deny')).toMatchObject({ ok: true })
    expect((await control('home')).isError).toBe(true)
    expect(touched()).toEqual([])
  })

  it('is refused without the chat scope', async () => {
    await call('device_open', { device: EMULATOR })
    expect(await answer({}, { ...PAIRED, mayApproveHostWrite: false })).toMatchObject({ ok: false })
    expect((await control('home')).isError).toBe(true)
  })

  describe('an app command', () => {
    const APP: Array<[string, string[], string]> = [
      ['open', ['com.example.app'], 'Open the app com.example.app'],
      ['open', ['https://example.com/a?b=c'], 'Open the URL https://example.com/a?b=c'],
      ['open', ['com.example.app', 'demo://x'], 'Open com.example.app demo://x'],
      ['install', ['/tmp/demo app.apk'], 'Install the app "/tmp/demo app.apk"'],
      ['reinstall', ['com.example.app', '/tmp/a.apk'], 'Reinstall the app com.example.app /tmp/a.apk'],
    ]
    beforeEach(() => allow('once'))

    it.each(APP)('%s %j may be approved, and the card names all of it', async (command, args, action) => {
      await control(command, args)
      const [first, second] = cards.at(-1)!.detail.split('\n')
      expect(first).toBe(action)
      expect(second).toMatch(/^Once, on .+ through demo-mac\.$/)
      expect(fake.events).toEqual([])
      expect(await answer({}, PAIRED)).toEqual({ ok: true })
      expect(results).toMatchObject([{ isError: false }, { isError: false }])
      expect(fake.events).toHaveLength(1)
    })

    it.each([PAIRED, BROWSER])('is approved once: the same command asks again, and nothing is stored', async (by) => {
      await control('open', ['com.example.app'])
      expect(await answer({ deviceScope: 'always' }, by)).toEqual({ ok: true })
      expect(fake.settings.has(DEVICE_CONSENT_SETTING)).toBe(false)
      fake.events.length = 0
      expect((await control('open', ['com.example.app'])).text).toContain('Queued')
      expect((await control('open', ['com.example.other'])).text).toContain('Queued')
      expect((await call('device_open', { device: EMULATOR }, 'chat-b')).text).toContain('Queued')
      expect(fake.events).toEqual([])
    })

    it('may be denied', async () => {
      await control('open', ['com.example.app'])
      expect(await answer({}, PAIRED, 'deny')).toEqual({ ok: true })
      expect(fake.events).toEqual([])
    })

    it('can only be denied on the phone it is about', async () => {
      const itself = { ...PAIRED, sameDevice: 'yes' as const }
      await control('open', ['com.example.app'])
      expect(await answer({}, itself)).toMatchObject({ ok: false, message: expect.stringContaining('in your hand') })
      expect(fake.events).toEqual([])
      expect(await answer({}, itself, 'deny')).toEqual({ ok: true })
      expect(fake.events).toEqual([])
    })

    it('is refused without the chat scope', async () => {
      await control('open', ['com.example.app'])
      expect(await answer({}, { ...PAIRED, mayApproveHostWrite: false })).toMatchObject({ ok: false })
      expect(fake.events).toEqual([])
    })

    it('that a phone cannot show in full is left to the computer', async () => {
      await control('open', [`https://example.com/${'a'.repeat(200)}`])
      expect(cards.at(-1)!.detail).toContain('Too long to show in full on a phone')
      expect(await answer({}, PAIRED)).toMatchObject({ ok: false, message: expect.stringContaining('Too long') })
      expect(fake.events).toEqual([])
      expect(await approve()).toEqual({ ok: true })
      expect(fake.events).toHaveLength(1)
    })

    it('approved after access was taken back or in plan mode does not run', async () => {
      await control('open', ['com.example.app'])
      mode = 'plan'
      expect(await answer({}, PAIRED)).toEqual({ ok: true })
      expect(results.at(-1)).toMatchObject({ isError: true })
      mode = 'sandbox'
      await control('open', ['com.example.app'])
      await fake.service.stopAgents(EMULATOR)
      fake.events.length = 0
      await answer({}, PAIRED)
      expect(results.at(-1)).toMatchObject({ isError: true })
      expect(fake.events).toEqual([])
    })

    it('cannot hide part of itself', () => {
      const plan = { kind: 'device-app' as const, deviceId: PHONE, deviceName: 'Acme', computer: 'demo-mac' }
      const text = appCardText({ ...plan, command: 'open', args: ['https://a.example/\u202Egpj\nOnce, on Other'] })
      expect(text.split('\n')[0]).toBe('Open the URL "https://a.example/\\u{202e}gpj\\nOnce, on Other"')
    })
  })

  it('reaches no settings row, and no pairing, input or take-over channel', () => {
    // Every scope a paired phone, browser or laptop can be given.
    const scopes = ['chat', 'move', 'terminal', 'pr-write'] as const
    for (const key of ['labs.device_panel', 'labs.device_agents', DEVICE_CONSENT_SETTING, DEVICE_WIRELESS_SETTING])
      expect(isSettingWriteAllowed(scopes, key)).toBe(false)
    expect(isSettingReadAllowed(scopes, DEVICE_WIRELESS_SETTING)).toBe(false)
    // `devices:` channels are only on the window's own ipcMain.
    const main = readdirSync('src/main', { recursive: true, encoding: 'utf8' }).filter((f) => f.endsWith('.ts'))
    const users = main.filter((f) => readFileSync(`src/main/${f}`, 'utf8').includes('DeviceChannels.'))
    expect(users.map((f) => f.replaceAll('\\', '/'))).toEqual(['devices/ipc.ts'])
    expect(readFileSync('src/main/devices/ipc.ts', 'utf8')).toContain('ipcMain.handle(')
  })

  it('may stop what this chat uses, and nothing else', async () => {
    await allow('once')
    await call('device_open', { device: EMULATOR }, 'chat-b')
    await fake.service.stopChat('chat-b')
    expect((await control('home')).text).toBe('done')
    await fake.service.stopChat('chat-a')
    expect((await control('home')).text).toContain('taken back by the owner')
    expect((await call('device_open', { device: EMULATOR })).text).toContain('Queued')
  })
})

describe('a Stop holds', () => {
  const PAIRED = { mayApproveHostWrite: true, mustProveShown: true, remote: true, label: 'phone' }

  it('allowing one chat again from a phone does not bring a stored always back for the others', async () => {
    await allow('always')
    await fake.service.stopAgents(EMULATOR)
    await call('device_open', { device: EMULATOR })
    broker.respond('chat-a', cards.at(-1)!.requestId, 'approve', {}, PAIRED)
    await settle()
    expect((await control('home')).text).toBe('done')
    expect((await call('device_open', { device: EMULATOR }, 'chat-b')).text).toContain('Queued')
    expect((await call('device_control', { device: EMULATOR, command: 'home' }, 'chat-b')).isError).toBe(true)
  })

  it("a chat's stop counts for an always device that is closed", async () => {
    await allow('always')
    await call('device_close', { device: EMULATOR })
    await fake.service.stopChat('chat-a')
    expect((await call('device_open', { device: EMULATOR })).text).toContain('Queued')
    expect((await call('device_open', { device: EMULATOR }, 'chat-b')).text).toContain('is open')
  })

  it('a stop while an approved card looks the device up wins', async () => {
    await call('device_open', { device: EMULATOR })
    broker.respond('chat-a', cards[0].requestId, 'approve', {}, PAIRED)
    await fake.service.stopChat('chat-a')
    await settle()
    expect(results).toMatchObject([{ isError: true }])
    expect((await control('home')).isError).toBe(true)
  })

  it.each(['device_open', 'device_control'])('%s that waited while its turn was stopped does nothing', async (name) => {
    await allow('always')
    fake.service.letGo('chat-a')
    const late = call(name, { device: EMULATOR, command: 'home' })
    fake.service.interruptChat('chat-a')
    fake.service.turnEnded('chat-a')
    expect((await late).isError).toBe(true)
    expect(fake.events).toEqual([])
    expect((await fake.service.state()).devices[0].driver).toBeNull()
  })
})

describe('take over and hand back', () => {
  const HELD = 'The owner is using the device. Wait until it is handed back.'
  const info = async () => (await fake.service.state()).devices.find((d) => d.id === EMULATOR)!

  it('ends the gesture in flight and refuses every device tool until hand back', async () => {
    await allow('always')
    fake.control = () => new Promise(() => {})
    const running = control('swipe', ['1', '2', '3', '4'])
    await settle()
    await fake.service.takeOver(EMULATOR)
    expect(await running).toEqual({ isError: true, text: HELD })
    expect(await info()).toMatchObject({ takenOver: true, driver: { who: 'owner' }, agentChats: ['chat-a'] })
    fake.events.length = 0
    fake.adb.length = 0
    mode = 'full-access'
    for (const [name, args] of [
      ['device_list', {}],
      ['device_open', { device: EMULATOR }],
      ['device_screenshot', { device: EMULATOR }],
      ['device_control', { device: EMULATOR, command: 'home' }],
      ['device_close', { device: EMULATOR }],
    ] as const)
      expect(await call(name, args)).toEqual({ isError: true, text: HELD })
    // Another chat does not get around it.
    expect((await call('device_screenshot', { device: EMULATOR }, 'chat-b')).text).toBe(HELD)
    expect(touched()).toEqual([])
    fake.control = async () => {}
    fake.service.handBack(EMULATOR)
    expect(await info()).toMatchObject({ takenOver: false, driver: { who: 'agent', chatId: 'chat-a' } })
    expect((await control('home')).text).toBe('done')
  })

  it("lasts until the end of that agent's turn, not of another one", async () => {
    await allow('always')
    await control('home')
    await fake.service.takeOver(EMULATOR)
    fake.service.turnEnded('chat-b')
    expect((await control('home')).text).toBe(HELD)
    fake.service.turnEnded('chat-a')
    expect((await info()).takenOver).toBe(false)
    expect((await control('home')).text).toBe('done')
  })

  it('catches a call and a screenshot that passed the gate just before', async () => {
    await allow('always')
    await control('home')
    const { device } = await fake.service.facts('chat-a', 'sandbox', EMULATOR)
    const shot = fake.service.screenshotForAgent(device!, 'chat-a')
    void fake.service.takeOver(EMULATOR)
    fake.events.length = 0
    await expect(shot).rejects.toThrow(HELD)
    const parsed = parseDeviceControl('home', [])
    if (!parsed.ok) throw new Error('unexpected')
    expect(await fake.service.runForAgent(device!, 'chat-a', parsed.control)).toEqual({ ok: false, text: HELD })
    expect(fake.events).toEqual([])
  })

  it('survives a detach, so an agent cannot open it again in the same turn', async () => {
    await allow('always')
    await control('home')
    await fake.service.takeOver(EMULATOR)
    await fake.service.detach(EMULATOR)
    expect((await call('device_open', { device: EMULATOR })).text).toBe(HELD)
  })

  it('needs an agent that drives', async () => {
    await expect(fake.service.takeOver(EMULATOR)).rejects.toThrow('No agent')
  })

  it("refuses the owner's input and rotation while an agent drives", async () => {
    await allow('always')
    fake.service.letGo('chat-a')
    await fake.service.show(EMULATOR, () => {})
    const tap = { type: 'touch', phase: 'begin', x: 0.5, y: 0.5 } as const
    expect(fake.service.input(tap)).toBe(true)
    fake.events.length = 0
    await control('home')
    // The finger the owner still had down is lifted first.
    expect(fake.events).toEqual(['input touch end', 'control chat-a emulator-5554 home'])
    fake.events.length = 0
    expect(fake.service.input(tap)).toBe(false)
    expect(fake.service.input({ type: 'text', text: 'x' })).toBe(false)
    await expect(fake.service.rotate(EMULATOR)).rejects.toThrow('Take over first')
    expect(fake.events).toEqual([])
    await fake.service.takeOver(EMULATOR)
    expect(fake.service.input(tap)).toBe(true)
  })

  it('of an approved command with no turn ends with that command', async () => {
    await allow('always')
    await control('open', ['com.example.app'])
    fake.service.turnEnded('chat-a')
    fake.control = () => new Promise(() => {})
    await approve()
    expect((await info()).driver).toMatchObject({ who: 'agent', busy: true })
    await fake.service.takeOver(EMULATOR)
    await settle()
    expect(await info()).toMatchObject({ takenOver: false, driver: { who: 'owner' } })
  })

  it('works while another chat, whose turn ended, used the device last', async () => {
    await allow('always')
    await call('device_open', { device: EMULATOR }, 'chat-b')
    fake.control = () => new Promise(() => {})
    const running = control('wait', ['9000'])
    await settle()
    fake.control = async () => {}
    await control('home', [], 'chat-b')
    fake.service.turnEnded('chat-b')
    expect((await info()).driver).toMatchObject({ who: 'agent', chatId: 'chat-a', busy: true })
    await fake.service.takeOver(EMULATOR)
    expect((await running).text).toBe(HELD)
  })

  it('a turn that ends while an approved command still runs gives the device back after it', async () => {
    await allow('always')
    let release = (): void => {}
    fake.control = () => new Promise((resolve) => (release = resolve))
    const running = control('wait', ['9000'])
    await settle()
    fake.service.turnEnded('chat-a')
    expect((await info()).driver).toMatchObject({ who: 'agent', busy: true })
    release()
    await running
    expect((await info()).driver).toBeNull()
  })
})

it('agents have no pairing or connect tool', () => {
  expect(buildDeviceTools(deps('chat-a')).map((t) => t.name)).toEqual([
    'device_list',
    'device_open',
    'device_screenshot',
    'device_control',
    'device_close',
  ])
})

describe('what an agent can name', () => {
  it('never starts an emulator', async () => {
    fake.phones = []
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
    expect((await call('device_control', { device: EMULATOR, command, args })).isError).toBe(true)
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

describe('what the owner sees', () => {
  const rows = () => fake.notes.map(([, text]) => text)

  it('a row for each change of who may use the device', async () => {
    await allow('always')
    await call('device_open', { device: EMULATOR }, 'chat-b')
    await fake.service.takeOver(EMULATOR)
    fake.service.handBack(EMULATOR)
    await fake.service.stopAgents(EMULATOR)
    expect(fake.notes).toEqual([
      ['chat-b', 'Device access allowed · Pixel 9, always'],
      ['chat-b', 'You took over Pixel 9'],
      ['chat-b', 'You handed back Pixel 9'],
      ['chat-a', 'Device access stopped · Pixel 9'],
      ['chat-b', 'Device access stopped · Pixel 9'],
    ])
    for (const row of rows()) expect(isDeviceRow('device_1_2', row)).toBe(true)
    expect(isDeviceRow('user_1', rows()[0])).toBe(false)
  })

  it('names the phone that stopped it', async () => {
    await allow('once')
    await fake.service.stopChat('chat-a', 'My phone')
    expect(rows()).toEqual(['Device access stopped · by you, from My phone'])
    expect((await control('home')).isError).toBe(true)
  })

  it('the grants, with the chats that use each', async () => {
    fake.phones = [VIRTUAL, REAL]
    await allow('always')
    await call('device_open', { device: PHONE }, 'chat-b')
    await approve({}, 'chat-b')
    expect(fake.service.grants()).toMatchObject([
      { id: EMULATOR, always: true, chats: 1 },
      { id: PHONE, always: false, chats: 1, kind: 'android-phone' },
    ])
  })

  it('the latest screenshot of the chat only, until the chat is archived', async () => {
    await allow('always')
    await call('device_screenshot', { device: EMULATOR })
    await call('device_screenshot', { device: EMULATOR })
    expect(fake.service.latestShot('chat-a')).toMatchObject({ device: 'Pixel 9', count: 2 })
    expect(fake.service.latestShot('chat-b')).toBeNull()
    await fake.service.closeChat('chat-a', true)
    expect(fake.service.latestShot('chat-a')).toBeNull()
  })

  it('where the agent tapped', async () => {
    await allow('always')
    await fake.service.show(EMULATOR, (m) => fake.messages.push(m))
    fake.says = 'Tapped @e5 (540, 1200)\nmore'
    await control('press', ['@e5'])
    await settle()
    expect(fake.messages.at(-1)).toEqual({ type: 'tap', x: 540, y: 1200, width: 1080, height: 2400 })
  })
})

it('a locked real phone takes no input, but can be looked at', async () => {
  fake.phones = [REAL]
  await call('device_open', { device: PHONE })
  await approve()
  fake.locked = true
  fake.events.length = 0
  const on = (command: string) => call('device_control', { device: PHONE, command, args: ['x'] })
  expect((await on('press')).text).toContain('is locked')
  expect((await on('open')).text).toContain('is locked')
  expect(fake.events).toEqual([])
  expect((await on('snapshot')).text).toBe('done')
})

describe('the same phone', () => {
  const real = { id: PHONE, kind: 'android-phone' as const, name: 'Acme Demo', model: 'Demo' }
  const addresses = ['192.0.2.4']
  it.each([
    ['both match', { platform: 'android', model: 'Demo', address: '192.0.2.4' }, 'yes'],
    ['neither', { platform: 'android', model: 'Other', address: '192.0.2.9' }, 'no'],
    ['only the model', { platform: 'android', model: 'demo', address: '192.0.2.9' }, 'unknown'],
    ['only the address', { platform: 'android', model: 'Other', address: '192.0.2.4' }, 'unknown'],
    ['no address, a tunnel', { platform: 'android', model: 'Demo', fromHere: true }, 'unknown'],
    ['an older app that says nothing', {}, 'unknown'],
    ['a browser', { platform: 'web', address: '192.0.2.4' }, 'unknown'],
    ['an iPhone', { platform: 'ios', model: 'Demo', address: '192.0.2.4' }, 'no'],
  ] as const)('%s', (_name, requester, expected) => {
    expect(sameDevice(real, addresses, requester)).toBe(expected)
  })
  it('a virtual device that runs the app is itself too', () => {
    const emulator = { id: EMULATOR, kind: 'android-emulator' as const, name: 'Pixel 9', model: 'sdk_gphone64' }
    expect(sameDevice(emulator, [], { platform: 'android', model: 'sdk_gphone64', fromHere: true })).toBe('yes')
    expect(sameDevice(emulator, [], { platform: 'android', model: 'Demo' })).toBe('no')
  })
})

it('the card says what matters in the six lines an iPhone shows', () => {
  const access = {
    deviceId: PHONE,
    device: 'Acme Demo',
    kind: 'android-phone' as const,
    link: 'usb' as const,
    computer: 'demo-mac',
    agent: 'Claude Code',
    provider: 'Anthropic',
  }
  expect(consentCardText(access).split('\n').slice(0, 6)).toEqual([
    'Claude Code wants to use Acme Demo, a real phone attached to demo-mac.',
    'It sees the screen, taps and types.',
    'Screenshots go to Anthropic, notifications included.',
    'Real phone: sign out of personal accounts first.',
    'Check that this is not the phone in your hand.',
    'Approve allows this chat only.',
  ])
  expect(consentCardText(access, 'no')).not.toContain('in your hand')
})

describe('a command on a device', () => {
  const NO_SESSION = { ok: false, text: 'Error (SESSION_NOT_FOUND): No active session "sb-1". Not dispatched.' }

  it('starts the session itself when the control tool has none, then runs once more', async () => {
    await allow('always')
    fake.replies = [NO_SESSION]
    expect(await control('home')).toEqual({ isError: false, text: 'done' })
    expect(fake.events.map((e) => e.split(' ').slice(3).join(' '))).toEqual(['home', 'snapshot -i', 'home'])
  })

  it('is not run again after any other failure, or when the session does not start', async () => {
    await allow('always')
    fake.replies = [{ ok: false, text: 'Error (COMMAND_FAILED): lost the device' }]
    expect((await control('home')).isError).toBe(true)
    expect(fake.events).toHaveLength(1)
    fake.events.length = 0
    fake.replies = [NO_SESSION, { ok: false, text: 'no snapshot' }]
    expect((await control('home')).text).toBe(NO_SESSION.text)
    expect(fake.events).toHaveLength(2)
  })

  it('does not act on an old @ref in a new session, and shows the screen instead', async () => {
    await allow('always')
    fake.replies = [NO_SESSION, { ok: true, text: '@e5 Delete' }]
    const pressed = await control('press', ['@e5'])
    expect(pressed.isError).toBe(true)
    expect(pressed.text).toContain('Nothing was done')
    expect(pressed.text).toContain('@e5 Delete')
    expect(fake.events.filter((e) => e.includes(' press '))).toHaveLength(1)
  })

  it('lets go of a device the owner has open too, so the next chat can use it', async () => {
    await fake.service.attach(EMULATOR)
    await allow('always')
    await control('home')
    fake.events.length = 0
    await call('device_close', { device: EMULATOR })
    expect(fake.events).toEqual(['control stop'])
  })

  it('does not turn a phone that was closed while its rotation was read', async () => {
    fake.phones = [REAL]
    const phone = (await fake.service.state()).devices[0].id
    await call('device_open', { device: phone })
    await approve({ deviceScope: 'once' })
    const { device } = await fake.service.facts('chat-a', 'sandbox', phone)
    const parsed = parseDeviceControl('orientation', ['landscape-left'])
    if (!parsed.ok) throw new Error('unexpected')
    fake.events.length = 0
    const turning = fake.service.runForAgent(device!, 'chat-a', parsed.control)
    await fake.service.closeForAgent(phone, 'chat-a')
    expect((await turning).ok).toBe(false)
    expect(fake.events.filter((e) => e.startsWith('control chat-a'))).toEqual([])
  })

  it('gives a phone its auto-rotate back after an agent turned it', async () => {
    fake.phones = [REAL]
    const phone = (await fake.service.state()).devices[0].id
    await call('device_open', { device: phone })
    await approve({ deviceScope: 'once' })
    await call('device_control', { device: phone, command: 'orientation', args: ['landscape-left'] })
    fake.adb.length = 0
    await call('device_close', { device: phone })
    expect(fake.adb.filter((line) => line.includes('settings put'))).toEqual([
      '-s HW1 shell settings put system user_rotation 0',
      '-s HW1 shell settings put system accelerometer_rotation 1',
    ])
  })
})
