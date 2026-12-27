#!/usr/bin/env node
/**
 * Usage > Spend & tokens > All devices in the built app (npm run build:fast
 * first), with a stand-in backend over WebSocket as the second machine and a
 * third one that is off. SB_SHOTS_DIR=<dir> also writes pictures.
 */
import { _electron as electron } from 'playwright'
import { WebSocketServer } from 'ws'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { makeDemoRepo, makeSideRepo, seedDatabase } from './fixtures/demo-workspace.mjs'

const repoRoot = fileURLToPath(new URL('..', import.meta.url))
const shots = process.env.SB_SHOTS_DIR
const root = mkdtempSync(join(tmpdir(), 'sb-usage-all-'))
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

const DAY = 86_400_000
const account = (id, agentType, displayName) => ({ id, agentType, displayName, enabled: true, updatedAt: 1 })
const spend = (agentType, instanceId, turns, n, costUsd) => ({
  agentType,
  instanceId,
  turns,
  tokenTurns: turns,
  inputTokens: n,
  outputTokens: n * 2,
  cacheReadTokens: n * 40,
  cacheWriteTokens: n * 4,
  costUsd,
})
let broken = false
const remote = new WebSocketServer({ port: 0 })
remote.on('connection', (sock) =>
  sock.on('message', (data) => {
    const f = JSON.parse(data.toString())
    if (f.k !== 'req') return
    const answers = {
      'provider-instances:list': [account('claude-code-default', 'claude-code', 'Studio login')],
      'provider-instances:spend': {
        rows: [
          spend('claude-code', 'claude-code-default', 40, 9_000, 12.5),
          spend('codex', 'codex-default', 6, 900, null),
        ],
        since: Date.now() - 12 * DAY,
      },
    }
    if (broken && f.ch === 'provider-instances:spend')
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
  `INSERT INTO turn_spend (conversation_id, agent_type, instance_id, at, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, cost_usd)
   VALUES ('promo-context', 'claude-code', 'claude-code-default', ${Date.now() - DAY}, 3000, 6000, 120000, 12000, 4.25)`,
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
  const pick = async (name) => {
    await chip.click()
    await win.getByRole('option', { name, exact: true }).click()
  }
  await chip.click()
  check('Limits has no All devices', (await win.getByRole('option', { name: 'All devices' }).count()) === 0)
  await win.keyboard.press('Escape')

  await win.getByRole('radio', { name: 'Spend & tokens' }).click()
  await chip.click()
  await win.getByRole('option', { name: 'All devices', exact: true }).waitFor()
  await win.waitForTimeout(shots ? 300 : 0)
  if (shots) await win.screenshot({ path: join(shots, 'usage-all-menu.png') })
  await win.getByRole('option', { name: 'All devices', exact: true }).click()
  const rows = win.locator('tbody tr')
  await win.getByRole('columnheader', { name: 'Device' }).waitFor()
  const text = async () => (await rows.allInnerTexts()).map((r) => r.replace(/\s+/g, ' ').trim())
  await win.getByRole('cell', { name: 'Studio login' }).waitFor()
  const all = await text()
  check(
    'every device has its own rows, largest cost first',
    all.length === 4 && /^Claude Code studio Studio login 40 /.test(all[0]) && /This Mac/.test(all[1]),
    JSON.stringify(all),
  )
  check('the total is over both', /^Total 47 /.test(all[3]) && /\$16\.75$/.test(all[3]), all[3])
  check('a device that is off is named', await win.getByText('Not counted: attic (not connected).').isVisible())
  for (const theme of shots ? ['dark', 'light'] : []) {
    await win.evaluate((t) => {
      document.documentElement.classList.remove('theme-dark', 'theme-light', 'theme-translucent')
      document.documentElement.classList.add(`theme-${t}`)
    }, theme)
    await win.waitForTimeout(300)
    await win.screenshot({ path: join(shots, `usage-all-${theme}.png`) })
  }

  await win.getByRole('radio', { name: 'Limits' }).click()
  check('Limits goes back to one device', /This Mac|This PC|This computer/.test(await chip.innerText()))
  await win.getByRole('radio', { name: 'Spend & tokens' }).click()
  await win.getByRole('columnheader', { name: 'Device' }).waitFor()
  await pick('studio')
  await win.getByRole('columnheader', { name: 'Device' }).waitFor({ state: 'detached' })
  await win.getByRole('cell', { name: 'Studio login' }).waitFor()
  check('one device has no Device column', (await text()).length === 3)

  broken = true
  await pick('All devices')
  await win.getByText(/studio \(could not be read\)/).waitFor()
  check('a device that fails leaves the others', (await text()).length === 2)
} catch (err) {
  check('the script ran to its end', false, err.message)
} finally {
  await app.close()
  remote.close()
}
process.exit(failed ? 1 : 0)
