#!/usr/bin/env node
/**
 * Usage > Monthly recap in the built app (npm run build:fast first), over this
 * computer's seeded month and a stand-in backend over WebSocket.
 * SB_SHOTS_DIR=<dir> also writes a picture of every slide.
 */
import { _electron as electron } from 'playwright'
import { WebSocketServer } from 'ws'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { makeDemoRepo, makeSideRepo, seedDatabase } from './fixtures/demo-workspace.mjs'

const repoRoot = fileURLToPath(new URL('..', import.meta.url))
const shots = process.env.SB_SHOTS_DIR
const root = mkdtempSync(join(tmpdir(), 'sb-recap-'))
process.on('exit', () => rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }))
const userData = join(root, 'ud')
const project = join(root, 'acme-console')
const side = join(root, 'notes-cli')
for (const dir of [userData, project, side]) mkdirSync(dir, { recursive: true })
makeDemoRepo(project)
makeSideRepo(side)

let failed = 0
const check = (name, ok, detail = '') => {
  if (!ok) failed++
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name} ${ok ? '' : detail}`)
}

const now = new Date()
const month = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`
const days = new Date(now.getFullYear(), now.getMonth() + 1, 0).getDate()
const wave = (length, f) => Array.from({ length }, (_, i) => Math.max(0, Math.round(f(i))))
const remoteMonth = {
  month,
  days: wave(days, (i) => (i % 9 === 4 ? 0 : 40 + 38 * Math.sin(i))),
  hours: wave(24, (h) => (h > 2 && h < 9 ? 0 : 50 + 40 * Math.sin(h / 3))),
  agents: { 'claude-code': 700, codex: 260, antigravity: 120, opencode: 45 },
  chats: 61,
  projects: 7,
  phone: 210,
  topChat: { title: 'Rebuild the promo pipeline', prompts: 132, days: 9 },
  childChats: 47,
  merged: 58,
  models: { 'claude-opus-5-6': 420, 'gpt-6.1-sol': 190, 'gemini-4-neon': 80 },
  tokens: { input: 9e6, output: 14e6, cacheRead: 2.1e9, cacheWrite: 1.1e8 },
  costUsd: 1840.4,
  tokensSince: null,
}
let broken = false
const remote = new WebSocketServer({ port: 0 })
remote.on('connection', (sock) =>
  sock.on('message', (data) => {
    const f = JSON.parse(data.toString())
    if (f.k !== 'req') return
    const answers = {
      'provider-instances:month': f.args?.[0] === month ? remoteMonth : { ...remoteMonth, days: wave(days, () => 0) },
    }
    if (broken && f.ch === 'provider-instances:month')
      return sock.send(JSON.stringify({ k: 'res', id: f.id, ok: false, error: 'demo failure' }))
    sock.send(JSON.stringify({ k: 'res', id: f.id, ok: true, result: answers[f.ch] ?? [] }))
  }),
)
await new Promise((resolve) => remote.on('listening', resolve))

async function launch() {
  const app = await electron.launch({
    args: ['.'],
    cwd: repoRoot,
    env: { ...process.env, ELECTRON_RUN_AS_NODE: '', SB_USER_DATA: userData, SB_DEMO_ADAPTER: '1', SHELL: '/bin/sh' },
  })
  const win = await app.firstWindow()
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
const db = join(userData, 'data', 'switchboard.db')
seedDatabase(db, project, side)
execFileSync('sqlite3', [
  db,
  `INSERT INTO mobile_turn_acceptances (client_scope, thread_id, origin, payload_hash, state, accepted_at)
   VALUES ('electron:x', 'promo-context', 'o1', 'h', 'completed', ${Date.now()}),
          ('unscoped-local:x', 'promo-context', 'o2', 'h', 'completed', ${Date.now()})`,
])

const { app, win } = await launch()
try {
  await app.evaluate(({ BrowserWindow, ipcMain }, port) => {
    BrowserWindow.getAllWindows()[0].setSize(1280, 800)
    const machine = (id, name) => ({ id, name, kind: 'ssh', host: 'demo-vm-1', projects: [] })
    ipcMain.removeHandler('machines:list')
    ipcMain.handle('machines:list', () => [machine('studio', 'studio'), machine('attic', 'attic')])
    ipcMain.removeHandler('machines:get-statuses')
    ipcMain.handle('machines:get-statuses', () => ({
      studio: { status: 'connected', url: `ws://127.0.0.1:${port}` },
      attic: { status: 'disconnected' },
    }))
  }, remote.address().port)
  await win.reload()
  await win.waitForFunction(() => !!window.api?.settings)
  await win.waitForTimeout(1_500)
  await win.keyboard.press('Meta+Shift+U')
  const chip = win.getByRole('button', { name: /^Machine:/ })
  await win.getByRole('radio', { name: 'Monthly recap' }).click()
  const slide = win.locator('[data-slide]')
  const title = async () => (await slide.locator('svg').getAttribute('aria-label')) ?? ''
  await slide.waitFor()
  check('one device: only the message the user sent', /^You sent 1 message /.test(await title()), await title())
  await chip.click()
  await win.getByRole('option', { name: 'All devices', exact: true }).click()
  await win.locator('[data-slide] svg[aria-label*="messages"]').waitFor()
  const total = remoteMonth.days.reduce((a, b) => a + b, 0) + 1
  check('every device is added up', (await title()).includes(total.toLocaleString('en-US')), await title())

  const next = win.getByRole('button', { name: 'Next', exact: true })
  const seen = []
  for (;;) {
    const key = await slide.getAttribute('data-slide')
    seen.push(key)
    const wide = await slide
      .locator('text')
      .evaluateAll((all) =>
        all
          .filter(
            (t) =>
              t.getBBox().x < 0 ||
              t.getBBox().x + t.getBBox().width > 1590 ||
              t.getBBox().y < 0 ||
              t.getBBox().y + t.getBBox().height > 900,
          )
          .map((t) => t.textContent),
      )
    check(`${key}: no text leaves the slide`, wide.length === 0, wide.join(' | '))
    const clash = await slide.locator('text').evaluateAll((all) => {
      const boxes = all.map((t) => [t.textContent, t.getBBox()])
      const over = (a, b) => a.x < b.x + b.width && b.x < a.x + a.width
      // Baselines at least this far apart are separate lines, whatever the line boxes say.
      const line = (a, b) => Math.abs(a.y + a.height - b.y - b.height) < 12
      return boxes.flatMap(([ta, a], i) =>
        boxes.slice(i + 1).flatMap(([tb, b]) => (over(a, b) && line(a, b) ? [`${ta} / ${tb}`] : [])),
      )
    })
    check(`${key}: no text runs into another`, clash.length === 0, clash.join(' | '))
    if (shots) await slide.screenshot({ path: join(shots, `${String(seen.length).padStart(2, '0')}-${key}.png`) })
    if (await next.isDisabled()) break
    await next.click()
  }
  check('every slide shows', seen.length === 11, seen.join(' '))
  check('the last slide can be saved', await win.getByRole('button', { name: 'Save image' }).isVisible())
  await app.evaluate(({ ipcMain }) => {
    ipcMain.removeHandler('app:save-image')
    ipcMain.handle('app:save-image', (_e, p) => {
      globalThis.saved = p
      return { ok: true, path: '/tmp/x.png' }
    })
  })
  await win.getByRole('button', { name: 'Save image' }).click()
  await win.getByText('Saved.').waitFor()
  const saved = await app.evaluate(() => globalThis.saved)
  check('the image is a PNG named after the month', saved.suggestedFilename === `switchboard-${month}.png`)
  if (shots) writeFileSync(join(shots, 'saved-card.png'), Buffer.from(saved.dataUrl.split(',')[1], 'base64'))
  await slide.locator('xpath=..').focus()
  await win.keyboard.press('ArrowLeft')
  check('the arrow keys turn the slides', (await slide.getAttribute('data-slide')) === 'chat')
  for (const theme of shots ? ['dark', 'light'] : []) {
    await win.evaluate((t) => {
      document.documentElement.classList.remove('theme-dark', 'theme-light', 'theme-translucent')
      document.documentElement.classList.add(`theme-${t}`)
    }, theme)
    await win.waitForTimeout(300)
    await win.screenshot({ path: join(shots, `app-${theme}.png`) })
  }

  await win.getByRole('button', { name: 'Previous month' }).click()
  await win.getByText(/^No messages stored for/).waitFor()
  check('an empty month says so', true)
  broken = true
  await win.getByRole('button', { name: 'Next month' }).click()
  await win.getByText(/studio \(needs an update/).waitFor()
  check('a device that fails leaves the others', /^You sent 1 message /.test(await title()), await title())
} catch (err) {
  check('the script ran to its end', false, err.message)
} finally {
  await app.close()
  remote.close()
}
process.exit(failed ? 1 : 0)
