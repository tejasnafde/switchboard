#!/usr/bin/env node
/**
 * The Device tab in the built app (npm run build:fast first) over a fake
 * device service: every `devices:*` handler is replaced in the main process
 * before the Labs switch goes on, so no adb, helper, phone, emulator or
 * simulator is ever touched. The picture is a drawing this script encodes.
 * SB_SHOTS_DIR=<dir> also writes a picture of each state in dark and light.
 */
import { _electron as electron } from 'playwright'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { makeDemoRepo, makeSideRepo, seedDatabase } from './fixtures/demo-workspace.mjs'

const repoRoot = fileURLToPath(new URL('..', import.meta.url))
const shots = process.env.SB_SHOTS_DIR
const root = mkdtempSync(join(tmpdir(), 'sb-device-panel-'))
process.on('exit', () => rmSync(root, { recursive: true, force: true }))
const userData = join(root, 'ud')
const project = join(root, 'acme-console')
const side = join(root, 'notes-cli')
for (const dir of [userData, project, side]) mkdirSync(dir, { recursive: true })
makeDemoRepo(project)
makeSideRepo(side)

const CHAT = 'promo-context'
const results = []
const check = (name, ok, detail = '') => {
  results.push(ok)
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name} ${ok ? '' : detail}`)
}

async function launch() {
  const app = await electron.launch({
    args: ['.'],
    cwd: repoRoot,
    timeout: 60_000,
    env: { ...process.env, ELECTRON_RUN_AS_NODE: '', SB_USER_DATA: userData, SB_DEMO_ADAPTER: '1', SHELL: '/bin/sh' },
  })
  const win = await app.firstWindow({ timeout: 60_000 })
  win.on('pageerror', (e) => check('no page error', false, e.message))
  await win.waitForFunction(() => !!window.api?.settings, null, { timeout: 60_000 })
  return { app, win }
}

const first = await launch()
await first.win.evaluate(() =>
  Promise.all([
    window.api.settings.set('tour.autoplay', 'false'),
    window.api.settings.set('analytics.enabled', 'false'),
    window.api.settings.set('analytics.noticeSeen', 'true'),
  ]),
)
await first.app.close()
seedDatabase(join(userData, 'data', 'switchboard.db'), project, side)

const { app, win } = await launch()
app.process().on('exit', (code, signal) => console.log(`app exit ${code} ${signal}`))
win.on('crash', () => console.log('renderer crashed'))
await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setSize(1280, 800))

// ─── The fake device service ─────────────────────────────────────

const phone = {
  id: 'android-phone-0a1b',
  name: 'Demo Phone',
  kind: 'android-phone',
  version: 'Android 15',
  running: true,
  attached: false,
  view: 'off',
  viewMessage: null,
  locked: false,
  screenOn: true,
  ownerChats: [],
  startedByUs: false,
  quality: 'auto',
  consent: 'needed',
  agentChats: [],
  driver: null,
  driverChat: null,
  takenOver: false,
  link: 'usb',
  agentsStopped: false,
}
const virtual = { ...phone, kind: 'android-emulator', link: null }
const devices = [
  phone,
  { ...phone, id: 'android-phone-2c3d', name: 'Demo Tablet', version: 'Android 14', link: 'wifi' },
  { ...virtual, id: 'android-emulator-35', name: 'Medium Phone API 35', running: false },
  { ...virtual, id: 'android-emulator-34', name: 'Small Phone API 34', version: 'Android 14' },
  {
    ...virtual,
    id: 'ios-simulator-1',
    name: 'Phone simulator',
    kind: 'ios-simulator',
    version: 'iOS 26.1',
    running: false,
  },
]
const base = {
  tools: { status: 'ready', doneBytes: 0, totalBytes: 22_800_000, error: null },
  setup: [],
  devices: [],
  unauthorized: 0,
  problems: [],
  pairing: { step: 'idle', error: null, message: null, deviceId: null },
  paired: [],
  os: 'mac',
  adb: { path: '/opt/homebrew/bin/adb', version: '37.0.3' },
  simulators: true,
  agentsOn: false,
  chatId: CHAT,
}
const missing = { status: 'missing', doneBytes: 0, totalBytes: 22_800_000, error: null }
const mine = (over = {}) => ({ ...base, devices: [{ ...phone, attached: true, ownerChats: [CHAT], ...over }] })
const driver = {
  agentChats: [CHAT],
  consent: 'once',
  driver: { who: 'agent', chatId: CHAT, busy: true, at: 1 },
  driverChat: { id: CHAT, title: 'Debug auth callback', agent: 'Claude' },
}

await app.evaluate(({ ipcMain, BrowserWindow }, start) => {
  const fake = { state: start, calls: [], frames: null, viewId: null, grants: [], codeResult: null }
  globalThis.__devices = fake
  const send = (channel, ...args) => BrowserWindow.getAllWindows()[0].webContents.send(channel, ...args)
  fake.stream = (message) => fake.viewId && send('devices:stream', fake.viewId, message)
  fake.set = (state) => {
    fake.state = state
    send('devices:changed', true)
  }
  const answers = {
    state: () => fake.state,
    memory: () => ({ availableBytes: 1.2e9, totalBytes: 8e9, low: true }),
    grants: () => fake.grants,
    'pair-qr': () => {
      fake.set({ ...fake.state, pairing: { step: 'waiting', error: null, message: null, deviceId: null } })
      return { payload: 'WIFI:T:ADB;S:demo-pairing;P:not-a-real-code;;', expiresAt: Date.now() + 30_000 }
    },
    'pair-code': () => fake.codeResult,
    'pairing-address': () => null,
    input: () => true,
    capture: () => ({ png: fake.png, width: 1080, height: 2400 }),
    view: (id, viewId) => {
      if (!id) return void (fake.viewId = null)
      fake.viewId = viewId
      fake.stream({ type: 'status', status: 'connecting' })
      if (!fake.frames) return
      fake.stream({ type: 'config', codec: fake.frames.codec })
      fake.stream({ type: 'status', status: 'streaming' })
      for (const f of fake.frames.packets) fake.stream({ type: 'packet', ...f })
    },
  }
  const names =
    'state install-tools install-cancel attach detach view input rotate screenshot capture save-screenshot quality memory start shut-down grants revoke stop-agents watch take-over hand-back pair-qr pair-code pair-cancel connect connect-known pairing-address forget'
  for (const name of names.split(' ')) {
    ipcMain.removeHandler(`devices:${name}`)
    ipcMain.handle(`devices:${name}`, (_e, ...args) => {
      fake.calls.push([name, ...args])
      return answers[name]?.(...args)
    })
  }
}, base)

const set = (state) => app.evaluate((_e, s) => globalThis.__devices.set(s), state)
const calls = (name) => app.evaluate((_e, n) => globalThis.__devices.calls.filter((c) => c[0] === n), name)
const stream = (message) => app.evaluate((_e, m) => globalThis.__devices.stream(m), message)
const event = (e) =>
  app.evaluate(({ BrowserWindow }, x) => BrowserWindow.getAllWindows()[0].webContents.send('provider:event', x), e)

// A made-up app screen, encoded in the page and played back as the device's video.
const drawn = await win.evaluate(async () => {
  const [w, h] = [540, 1200]
  const canvas = document.createElement('canvas')
  canvas.width = w
  canvas.height = h
  const c = canvas.getContext('2d')
  const box = (color, x, y, bw, bh, r) => {
    c.fillStyle = color
    c.beginPath()
    c.roundRect(x, y, bw, bh, r)
    c.fill()
  }
  box('#f4f5f7', 0, 0, w, h, 0)
  c.fillStyle = '#4a5263'
  c.font = '600 20px sans-serif'
  c.fillText('9:41', 32, 42)
  c.fillStyle = '#232936'
  c.font = '700 34px sans-serif'
  c.fillText('Tasks', 32, 112)
  for (let i = 0; i < 6; i++) {
    const y = 150 + i * 118
    box('#ffffff', 28, y, w - 56, 102, 14)
    box('#dde1ea', 52, y + 26, 50, 50, 10)
    box('#c0c6d2', 126, y + 30, 210, 14, 7)
    box('#dde1ea', 126, y + 60, 290, 14, 7)
  }
  box('#4b6cc4', 28, 1050, w - 56, 74, 14)
  c.fillStyle = '#ffffff'
  c.font = '600 24px sans-serif'
  c.fillText('Sign in', w / 2 - 38, 1096)
  box('#8b93a5', w / 2 - 70, 1168, 140, 8, 4)
  const codec = 'avc1.42E01F'
  const packets = []
  const encoder = new VideoEncoder({
    output: (chunk) => {
      const data = new Uint8Array(chunk.byteLength)
      chunk.copyTo(data)
      packets.push({ key: chunk.type === 'key', timestamp: chunk.timestamp, data: [...data] })
    },
    error: (err) => console.error(err),
  })
  encoder.configure({ codec, width: w, height: h, bitrate: 4_000_000, framerate: 30, avc: { format: 'annexb' } })
  for (let i = 0; i < 4; i++) {
    const frame = new VideoFrame(canvas, { timestamp: i * 33_000 })
    encoder.encode(frame, { keyFrame: i === 0 })
    frame.close()
  }
  await encoder.flush()
  const png = new Uint8Array(await (await new Promise((r) => canvas.toBlob(r))).arrayBuffer())
  return { codec, packets, png: [...png] }
})
await app.evaluate((_e, d) => {
  const fake = globalThis.__devices
  fake.frames = { codec: d.codec, packets: d.packets.map((p) => ({ ...p, data: Uint8Array.from(p.data) })) }
  fake.png = Uint8Array.from(d.png)
}, drawn)

// ─── Pictures ────────────────────────────────────────────────────

const setTheme = async (theme) => {
  await win.evaluate((t) => window.api.settings.set('theme', t), theme)
  await win.evaluate((t) => {
    document.documentElement.className = `theme-${t}`
  }, theme)
}
async function shot(name, before) {
  if (!shots) return
  for (const theme of ['dark', 'light']) {
    await setTheme(theme)
    await win.waitForTimeout(250)
    await before?.()
    await win.screenshot({ path: join(shots, `ad-device-${name}-${theme}.png`) })
  }
  await setTheme('dark')
}

try {
  await win.waitForTimeout(800)
  const skip = win.getByRole('button', { name: 'Skip tour' })
  if (await skip.isVisible()) await skip.click()
  await win.getByText('Debug auth callback').first().click()
  await win.getByRole('paragraph').filter({ hasText: 'Two focused tests cover it' }).waitFor()

  // Off by default: no tab, and nothing asked the engine for anything.
  const panel = win.getByTestId('context-panel')
  if (!(await panel.isVisible())) await win.keyboard.press('Meta+Shift+J')
  await panel.waitFor({ timeout: 5_000 })
  check('no Device tab while the Labs switch is off', (await win.getByRole('tab', { name: /^Device/ }).count()) === 0)
  check('and the engine was not asked', (await calls('state')).length === 0)

  await win.evaluate(async () => {
    await window.api.settings.set('labs.device_panel', 'true')
    window.dispatchEvent(new CustomEvent('sb:labs-changed'))
  })
  const tab = win.getByRole('tab', { name: /^Device/ })
  await tab.waitFor()
  check('the tab alone starts nothing', (await calls('state')).length === 0)
  // Back beside the chat, wide enough for both.
  const restore = win.getByRole('button', { name: 'Restore panel' })
  if (await restore.isVisible()) await restore.click()

  await set({ ...base, tools: missing })
  await tab.click()
  await win.getByText('Set up devices').waitFor()
  check('setup names the real download size', await win.getByRole('button', { name: 'Download (23 MB)' }).isVisible())
  check('and nothing was downloaded by itself', (await calls('install-tools')).length === 0)
  await shot('setup')

  await set({ ...base, adb: null })
  await win.getByText('Android needs adb').waitFor()
  await shot('no-adb')
  await win.getByRole('button', { name: 'Ask the agent to set it up' }).click()
  const composer = win.locator('[contenteditable="true"]')
  await win.getByText('Send the request in the message box.').waitFor()
  const asked = composer.filter({ hasText: 'brew install --cask android-platform-tools' })
  await asked.waitFor({ timeout: 5_000 })
  check('the setup request is in the composer, unsent', (await asked.count()) === 1)
  await shot('no-adb-asked')
  await composer.click()
  await win.keyboard.press('Meta+A')
  await win.keyboard.press('Backspace')

  await set(base)
  await win.getByText('Connect a phone').waitFor()
  await shot('connect')
  await win.getByRole('button', { name: 'Pair', exact: true }).click()
  const qr = win.getByAltText('Pairing QR code')
  await qr.waitFor()
  check(
    'the QR code has a white edge in the dark theme',
    (await qr.evaluate((el) => getComputedStyle(el.parentElement).backgroundColor)) === 'rgb(255, 255, 255)',
  )
  await shot('wifi-qr')
  await win.getByRole('button', { name: 'Use a pairing code instead' }).click()
  const code = win.getByLabel('Pairing code')
  check('focus is in the code field', await code.evaluate((el) => el === document.activeElement))
  await win.getByLabel('Address shown on the phone').fill('192.168.1.24:37215')
  await code.fill('123456')
  await app.evaluate(() => {
    globalThis.__devices.codeResult = { step: 'failed', error: 'wrong-code', message: 'x', deviceId: null }
  })
  await code.press('Enter')
  await win.getByRole('alert').filter({ hasText: 'Wrong or expired code' }).waitFor()
  await shot('wifi-code-error')
  await win.getByRole('button', { name: 'Back to devices' }).click()

  await set({
    ...base,
    devices,
    paired: [{ key: 'k1', id: 'android-phone-2c3d', name: 'Demo Tablet', at: 1, connecting: false }],
  })
  await win.getByText('Medium Phone API 35').waitFor()
  await win.waitForTimeout(300)
  check('two ready devices are a choice, not a guess', (await calls('attach')).length === 0)
  await shot('list')
  await win.getByRole('button', { name: 'Start Medium Phone API 35' }).click()
  await win.getByText('Start Medium Phone API 35?').waitFor()
  await shot('low-memory')
  await win.getByRole('button', { name: 'Cancel' }).click()
  check('Cancel starts nothing', (await calls('start')).length === 0)

  await win.getByRole('button', { name: 'Open Demo Phone' }).click()
  await set(mine())
  const screen = win.getByTestId('device-screen')
  await screen.waitFor()
  const status = win.getByTestId('device-status')
  await status.getByText('540 x 1200 · 30 fps').waitFor()
  await shot('attached')
  await win.getByRole('button', { name: 'More device actions' }).click()
  await win.getByText('Save screenshot...').waitFor()
  await shot('menu')
  await win.keyboard.press('Escape')

  // Input: a click taps, keys go to the device, Cmd shortcuts stay with the app.
  const box = await screen.boundingBox()
  await win.mouse.click(box.x + box.width / 2, box.y + box.height / 2)
  await win.keyboard.press('a')
  await win.keyboard.press('Escape')
  const sent = (await calls('input')).map((c) => c[1])
  const begin = sent.find((i) => i.type === 'touch' && i.phase === 'begin')
  check('a click taps where it was', Math.abs(begin.x - 0.5) < 0.02 && Math.abs(begin.y - 0.5) < 0.02)
  check(
    'keys and Escape go to the device',
    ['a', 'Escape'].every((k) => sent.some((i) => i.type === 'key' && i.phase === 'down' && i.key === k)),
  )
  await status.getByText(/Typing goes to the device/).waitFor()
  await shot('typing')
  await win.keyboard.press('Meta+Escape')
  await status
    .getByText('Press Enter to type on the device')
    .waitFor({ timeout: 3_000 })
    .catch(() => {})
  check('Cmd Esc leaves typing', !(await screen.evaluate((el) => el.hasAttribute('data-device-typing'))))

  await win.getByRole('button', { name: 'More device actions' }).click()
  await win.getByText('Point at something').click()
  await status.getByText('Click what to show the agent').waitFor()
  await win.keyboard.press('Escape')
  await status.getByText('Click what to show the agent').waitFor({ state: 'detached', timeout: 3_000 })

  await win.getByRole('button', { name: 'Screenshot to chat' }).click()
  await status.getByText('Screenshot added to the message').waitFor()
  await shot('screenshot')

  // An agent drives: nothing the owner does is sent, and focus goes to Take over.
  await set({ ...mine(driver), agentsOn: true })
  await win.getByText('Claude is using this device').waitFor()
  await event({ type: 'status', threadId: CHAT, status: 'running' })
  await event({
    type: 'tool.started',
    threadId: CHAT,
    toolId: 'd1',
    toolName: 'mcp__switchboard__device_open',
    input: { device: phone.id },
  })
  await event({
    type: 'tool.completed',
    threadId: CHAT,
    toolId: 'd1',
    output: `Demo Phone is open (id ${phone.id}). Use device_control`,
  })
  await event({
    type: 'tool.started',
    threadId: CHAT,
    toolId: 'd2',
    toolName: 'mcp__switchboard__device_control',
    input: { device: phone.id, command: 'press', args: ['540', '2088'] },
  })
  await status.getByText('Watching').waitFor()
  await shot('agent', async () => {
    await stream({ type: 'tap', x: 540, y: 2174, width: 1080, height: 2400 })
    await win.waitForTimeout(80)
  })
  const before = (await calls('input')).length
  await screen.click({ position: { x: 40, y: 200 } })
  await status.getByText('Press Take over to use it yourself.').waitFor()
  check('a click while an agent drives is not sent', (await calls('input')).length === before)
  const takeOver = win.getByRole('button', { name: 'Take over' })
  check('and focus is on Take over', await takeOver.evaluate((el) => el === document.activeElement))
  await screen.focus()
  await win.keyboard.type('a b')
  await screen.focus()
  await win.keyboard.press('Enter')
  check('no key on the screen presses Take over', (await calls('take-over')).length === 0)
  await takeOver.click()
  check('Take over reaches the engine', (await calls('take-over')).length === 1)
  await set({ ...mine({ ...driver, driver: { who: 'owner', at: 2 }, takenOver: true }), agentsOn: true })
  await win.getByText('You have the device').waitFor()
  await shot('taken-over')

  // Elsewhere: a dot on the tab and Watch on the work row, nothing moves.
  await set({ ...mine(driver), agentsOn: true })
  await win.getByRole('tab', { name: 'Hub' }).click()
  check('the tab says an agent is there', (await tab.textContent()).includes('an agent is using a device'))
  const watch = win.getByRole('button', { name: 'Watch' })
  await watch.waitFor()
  const hidden = await app.evaluate(() => globalThis.__devices.viewId)
  check('the video stops while the tab is hidden', hidden === null)
  await shot('elsewhere')
  await watch.click()
  await screen.waitFor()
  check(
    'Watch opens the tab with focus on Take over',
    await takeOver
      .and(win.locator(':focus'))
      .waitFor({ timeout: 3_000 })
      .then(
        () => true,
        () => false,
      ),
  )

  await event({ type: 'tool.completed', threadId: CHAT, toolId: 'd2', output: 'done' })
  await event({ type: 'status', threadId: CHAT, status: 'idle' })
  // The last frame shows before the reopened tab asks for video: until then nobody hears the stream.
  for (let i = 0; i < 50 && !(await app.evaluate(() => globalThis.__devices.viewId)); i++) await win.waitForTimeout(100)
  await stream({ type: 'status', status: 'lost', message: 'The screen connection closed (1006).' })
  await win.getByText('Video stopped').waitFor()
  await shot('lost')
  await set(base)
  await win.getByText('Demo Phone was unplugged').waitFor()
  await shot('unplugged')
  await win.getByRole('button', { name: 'Other devices' }).click()

  // Consent, as the main process sends it.
  const access = {
    deviceId: phone.id,
    device: 'Demo Phone',
    kind: 'android-phone',
    link: 'usb',
    computer: 'demo-mac',
    agent: 'Claude',
    provider: 'Anthropic',
  }
  const ask = (id, over) =>
    event({
      type: 'request.opened',
      threadId: CHAT,
      requestId: `sbmcp_${id}`,
      toolName: 'mcp__switchboard__device_open',
      detail: 'plain text for a client that does not draw it',
      deviceAccess: { ...access, ...over },
    })
  await win.getByRole('button', { name: 'Close panel' }).click()
  await ask('real', {})
  const card = win.getByTestId('device-access-card')
  await card.waitFor()
  check('a real phone has no Always allow', (await card.getByRole('button', { name: 'Always allow' }).count()) === 0)
  check('no button of the card is preselected', await card.evaluate((el) => !el.contains(document.activeElement)))
  await shot('consent-phone')
  await event({ type: 'request.closed', threadId: CHAT, requestId: 'sbmcp_real', decision: 'deny' })
  await ask('virtual', { device: 'Medium Phone API 35', kind: 'android-emulator', link: null })
  await win.getByRole('button', { name: 'Always allow' }).waitFor()
  await shot('consent-emulator')

  // Settings.
  await app.evaluate(() => {
    globalThis.__devices.grants = [
      { id: 'android-emulator-35', name: 'Medium Phone API 35', kind: 'android-emulator', always: true, chats: 0 },
      { id: 'android-phone-0a1b', name: 'Demo Phone', kind: 'android-phone', always: false, chats: 1 },
    ]
  })
  await win.evaluate(async () => {
    await window.api.settings.set('labs.device_agents', 'true')
    window.dispatchEvent(new CustomEvent('sb-open-settings', { detail: 'chat' }))
  })
  const grants = win.getByTestId('device-grants')
  await grants.waitFor()
  await grants.scrollIntoViewIfNeeded()
  await shot('settings')
  await grants.getByRole('button', { name: 'Remove Medium Phone API 35' }).click()
  await grants.getByRole('button', { name: 'Stop Demo Phone' }).click()
  check(
    'Remove takes it back for good, Stop ends the use',
    (await calls('revoke')).length === 1 && (await calls('stop-agents')).length === 1,
  )
  await win.evaluate(() => window.dispatchEvent(new CustomEvent('sb-open-settings', { detail: 'labs' })))
  await win.getByText('A live phone, emulator or simulator screen').scrollIntoViewIfNeeded()
  await shot('settings-labs')
  await win.keyboard.press('Escape')

  // The narrowest panel: nothing wraps, what does not fit is in the menu.
  await win.keyboard.press('Meta+Shift+J')
  await panel.waitFor()
  await win.waitForTimeout(300)
  if (await restore.isVisible()) await restore.click()
  await tab.click()
  await set(mine(driver))
  await screen.waitFor()
  const edge = await panel.boundingBox()
  await win.mouse.move(edge.x - 2, edge.y + 300)
  await win.mouse.down()
  await win.mouse.move(edge.x + 600, edge.y + 300, { steps: 8 })
  await win.mouse.up()
  await win.waitForTimeout(500)
  const width = (await panel.boundingBox()).width
  const overflow = await win
    .getByRole('toolbar', { name: 'Device controls' })
    .evaluate((el) => el.scrollWidth > el.clientWidth || el.clientHeight > 36)
  check('the panel is narrow', width < 400, `${width} px`)
  check(`the toolbar is one row at ${Math.round(width)} px`, !overflow)
  await shot('narrow')

  // The strip scrolls to the selected tab, however it was selected, and nothing else moves.
  const inStrip = (name) =>
    win.getByRole('tab', { name }).evaluate((el) => {
      const strip = el.parentElement
      const [t, s] = [el.getBoundingClientRect(), strip.getBoundingClientRect()]
      const whole = t.left >= s.left - 0.5 && t.right <= s.right + 0.5
      return { whole, scrolls: strip.scrollWidth > strip.clientWidth, page: document.scrollingElement.scrollLeft }
    })
  const device = await inStrip(/^Device/)
  check('the panel getting narrower keeps the selected tab whole', device.whole && device.scrolls, device)
  await win.waitForTimeout(400)
  if (shots) await win.screenshot({ path: join(shots, 'ad-device-narrow-selected-dark.png') })
  await tab.focus()
  await win.keyboard.press('ArrowRight')
  check('keys to the first tab scroll back to it', (await inStrip('Diff')).whole)
  await win.keyboard.press('ArrowLeft')
  check('and to the last one', (await inStrip(/^Device/)).whole && (await inStrip(/^Device/)).page === 0)
} catch (err) {
  check('the script ran to its end', false, err.stack)
  if (shots) await win.screenshot({ path: join(shots, 'ad-device-failure.png') })
} finally {
  await app.close()
}
const failed = results.filter((ok) => !ok).length
console.log(`${results.length - failed} passed, ${failed} failed`)
process.exit(failed ? 1 : 0)
