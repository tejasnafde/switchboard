/**
 * Pictures in a reply, against the built app (npm run build:fast) with the
 * demo adapter and an isolated profile: a stored reply that points at a
 * picture file draws it, a missing one says so, and a click opens it.
 * Screenshots go to $SB_REPLY_PICTURES_SHOTS (default /tmp/sb-reply-pics).
 * Temp dirs are removed. Takes ~30s.
 */
import { _electron as electron } from 'playwright'
import { mkdirSync, mkdtempSync, rmSync, realpathSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { openLandingProjectPicker, pickChipOption } from './lib/new-chat.mjs'

const repoRoot = fileURLToPath(new URL('..', import.meta.url))
const shots = process.env.SB_REPLY_PICTURES_SHOTS || '/tmp/sb-reply-pics'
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
const userData = mk('sb-reply-pics-ud-')
const project = realpathSync(mk('sb-reply-pics-proj-'))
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
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setSize(1100, 900))
  // Any page drawn by the app does as the agent's screenshot.
  writeFileSync(join(project, 'login page.png'), await win.screenshot())
  await win.locator('body').click({ position: { x: 900, y: 400 } })
  await openLandingProjectPicker(win)
  await win.keyboard.press('Enter')
  await win.getByTestId('draft-workspace').waitFor({ timeout: 5000 })
  await pickChipOption(win, win.getByTestId('draft-workspace'), 'project')
  await win.locator('[contenteditable="true"]').last().click()
  await win.keyboard.type('suggest next steps')
  await win.keyboard.press('Enter')
  await win.locator('[data-follow-ups]').waitFor({ timeout: 60_000 })
  await win.waitForTimeout(1000)
  await app.close()

  const reply = 'The new page:\n\n![Login page](<login page.png>)\n\nThe old one:\n\n![Old page](/tmp/sb-no-such.png)'
  q(`UPDATE messages SET content = '${reply}' WHERE role = 'assistant';`)
  ;({ app, win } = await launch())
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setSize(1100, 900))
  const picture = win.locator('img[data-reply-image="login page.png"]')
  await win.getByTestId('app-sidebar').getByText('suggest next steps').first().click()
  await picture.waitFor({ timeout: 20_000 })
  await win.waitForFunction(() => (document.querySelector('img[data-reply-image]')?.naturalWidth ?? 0) > 0, null, {
    timeout: 10_000,
  })
  check('the picture file is drawn', true)
  await win.waitForTimeout(500)
  const old = win.locator('img[data-reply-image="/tmp/sb-no-such.png"]')
  check('a missing file says so', (await old.getAttribute('alt')) === 'Old page is not on the computer any more')
  for (const theme of ['dark', 'light']) {
    await win.evaluate((t) => (document.documentElement.className = `theme-${t}`), theme)
    await win.waitForTimeout(300)
    await win.screenshot({ path: join(shots, `reply-picture-${theme}.png`) })
  }
  await picture.click()
  await win.getByText('Click to close').waitFor({ timeout: 5000 })
  check('a click opens it full size', true)
} catch (e) {
  check('unexpected error', false, e.message.split('\n')[0])
  await win.screenshot({ path: join(shots, 'reply-picture-error.png') }).catch(() => {})
} finally {
  await app.close().catch(() => {})
}
const failed = results.filter((r) => !r.ok).length
console.log(failed ? `FAILED ${failed}` : 'ALL PASS')
process.exit(failed ? 1 : 0)
