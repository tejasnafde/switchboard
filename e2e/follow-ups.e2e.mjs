/**
 * Codex follow-up suggestions, against the built app (npm run build:fast)
 * with the demo adapter's "next steps" reply and an isolated profile: the
 * directives never show as text, the newest reply shows one chip per
 * suggestion, and a click puts the prompt in the composer without sending.
 * Screenshots in dark and light go to $SB_FOLLOW_UPS_SHOTS (default
 * /tmp/sb-followups). Temp dirs are removed. Takes ~30s.
 */
import { _electron as electron } from 'playwright'
import { mkdirSync, mkdtempSync, rmSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { openLandingProjectPicker, pickChipOption } from './lib/new-chat.mjs'

const repoRoot = fileURLToPath(new URL('..', import.meta.url))
const shots = process.env.SB_FOLLOW_UPS_SHOTS || '/tmp/sb-followups'
mkdirSync(shots, { recursive: true })
const scratch = []
const mk = (p) => {
  const d = mkdtempSync(join(tmpdir(), p))
  scratch.push(d)
  return d
}
process.on('exit', () => {
  for (const d of scratch) {
    // A closing Electron helper can still be writing the profile; retry once it has gone.
    try {
      rmSync(d, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 })
    } catch (err) {
      console.warn(`could not remove ${d}: ${err.code}`)
    }
  }
})
const userData = mk('sb-followups-ud-')
const project = realpathSync(mk('sb-followups-proj-'))
const db = join(userData, 'data', 'switchboard.db')
const q = (sql) => execFileSync('sqlite3', [db, sql]).toString().trim()

async function launch() {
  const app = await electron.launch({
    args: ['.'],
    cwd: repoRoot,
    timeout: 30_000,
    env: { ...process.env, ELECTRON_RUN_AS_NODE: '', SB_USER_DATA: userData, SB_DEMO_ADAPTER: '1', SHELL: '/bin/sh' },
  })
  const win = await app.firstWindow({ timeout: 20_000 })
  await win.waitForFunction(() => !!window.api?.settings, null, { timeout: 20_000 })
  await win.evaluate(() =>
    Promise.all([
      window.api.settings.set('tour.autoplay', 'false'),
      window.api.settings.set('analytics.enabled', 'false'),
      window.api.settings.set('analytics.noticeSeen', 'true'),
      window.api.settings.set('session.defaultEnvMode', 'local'),
    ]),
  )
  const skip = win.getByRole('button', { name: 'Skip tour' })
  if (await skip.isVisible().catch(() => false)) await skip.click()
  return { app, win }
}

let { app, win } = await launch()
await app.close()
q(`INSERT OR REPLACE INTO projects (path, name, added_at, sort_order) VALUES ('${project}', 'demo', ${Date.now()}, 0);`)
;({ app, win } = await launch())

const results = []
const check = (name, ok, detail = '') => {
  results.push({ ok })
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name} ${detail}`)
}

try {
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setSize(1100, 760))
  await win.locator('body').click({ position: { x: 900, y: 400 } })
  await openLandingProjectPicker(win)
  await win.keyboard.press('Enter')
  await win.getByTestId('draft-workspace').waitFor({ timeout: 5000 })
  await pickChipOption(win, win.getByTestId('draft-workspace'), 'project')
  await win.locator('[contenteditable="true"]').last().click()
  await win.keyboard.type('suggest next steps')
  await win.keyboard.press('Enter')
  const row = win.locator('[data-follow-ups]')
  await row.waitFor({ timeout: 60_000 })

  const view = await win.evaluate(() => ({
    labels: [...document.querySelectorAll('[data-follow-ups] button')].map((b) => b.textContent),
    raw: document.body.innerText.includes('codex-followup'),
  }))
  check(
    'one chip per suggestion, by label',
    view.labels.join('|') === 'Review the draft together|Prepare the first applications|Shorten it',
    view.labels.join('|'),
  )
  check('no directive text shows', !view.raw)

  for (const theme of ['dark', 'light']) {
    await win.evaluate((t) => window.api.settings.set('theme', t), theme)
    await win.evaluate((t) => (document.documentElement.className = `theme-${t}`), theme)
    await win.waitForTimeout(300)
    const bubble = win.locator('.message-bubble-row', { has: row })
    await bubble.screenshot({ path: join(shots, `follow-ups-${theme}.png`) })
    await win.screenshot({ path: join(shots, `follow-ups-window-${theme}.png`) })
  }

  await row.getByRole('button', { name: 'Shorten it' }).click()
  await win.waitForTimeout(300)
  const composer = await win.locator('[contenteditable="true"]').last().innerText()
  check(
    'a click fills the composer',
    composer.includes("Cut the draft to one page and keep the 'why now' paragraph."),
    JSON.stringify(composer),
  )
  const userBubbles = await win.locator('.message-bubble-row').filter({ hasText: 'Cut the draft' }).count()
  check('a click does not send', userBubbles === 0)
  await win.screenshot({ path: join(shots, 'follow-ups-composer-light.png') })
} catch (e) {
  check('unexpected error', false, e.message.split('\n')[0])
  await win.screenshot({ path: join(shots, 'follow-ups-error.png') }).catch(() => {})
} finally {
  await app.close().catch(() => {})
}
const failed = results.filter((r) => !r.ok).length
console.log(failed ? `FAILED ${failed}` : 'ALL PASS')
process.exit(failed ? 1 : 0)
