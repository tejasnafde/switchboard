/**
 * Suggested next prompt and turn tokens, against the built app (npm run
 * build:fast) with the demo adapter's "suggest a prompt" reply and an isolated
 * profile: the footer shows the turn's tokens, the empty composer shows the
 * suggestion as ghost text, Tab puts it in the draft without sending, and a
 * second suggestion goes away once the user types. Screenshots in dark and
 * light go to $SB_PROMPT_SUGGESTION_SHOTS (default /tmp/sb-prompt-suggestion).
 * Temp dirs are removed. Takes ~30s.
 */
import { _electron as electron } from 'playwright'
import { mkdirSync, mkdtempSync, rmSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { openLandingProjectPicker, pickChipOption } from './lib/new-chat.mjs'

const repoRoot = fileURLToPath(new URL('..', import.meta.url))
const shots = process.env.SB_PROMPT_SUGGESTION_SHOTS || '/tmp/sb-prompt-suggestion'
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
const userData = mk('sb-suggest-ud-')
const project = realpathSync(mk('sb-suggest-proj-'))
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
const SUGGESTION = 'Add a test for the expired state and run the suite'
const composer = () => win.locator('[contenteditable="true"]').last()

try {
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setSize(1100, 760))
  await win.locator('body').click({ position: { x: 900, y: 400 } })
  await openLandingProjectPicker(win)
  await win.keyboard.press('Enter')
  await win.getByTestId('draft-workspace').waitFor({ timeout: 5000 })
  await pickChipOption(win, win.getByTestId('draft-workspace'), 'project')
  await composer().click()
  await win.keyboard.type('suggest a prompt')
  await win.keyboard.press('Enter')
  const ghost = win.getByTestId('composer-suggestion')
  await ghost.waitFor({ timeout: 60_000 })
  check('ghost text shows the suggestion', (await ghost.innerText()).includes(SUGGESTION))
  const tokens = win.getByText('48.2k in · 1.3k out')
  check('footer shows the turn tokens', await tokens.isVisible())

  for (const theme of ['dark', 'light']) {
    await win.evaluate((t) => window.api.settings.set('theme', t), theme)
    await win.evaluate((t) => (document.documentElement.className = `theme-${t}`), theme)
    await win.waitForTimeout(300)
    await win.screenshot({ path: join(shots, `prompt-suggestion-window-${theme}.png`) })
    const rect = await ghost.evaluate((el) => {
      const r = el.closest('.relative')?.parentElement?.getBoundingClientRect() ?? el.getBoundingClientRect()
      return { x: r.x, y: r.y, width: r.width, height: r.height }
    })
    await win.screenshot({
      path: join(shots, `prompt-suggestion-composer-${theme}.png`),
      clip: { x: 0, y: Math.max(0, rect.y - 40), width: 1100, height: Math.min(200, 760 - Math.max(0, rect.y - 40)) },
    })
  }

  await composer().click()
  await win.keyboard.press('Tab')
  await win.waitForTimeout(300)
  check('Tab fills the composer', (await composer().innerText()).includes(SUGGESTION))
  check('Tab does not send', (await win.locator('.message-bubble-row').filter({ hasText: SUGGESTION }).count()) === 0)
  check('the ghost text is gone', !(await ghost.isVisible().catch(() => false)))

  // A second suggestion, then typing: it does not come back once the draft is cleared.
  await win.keyboard.press('Meta+A')
  await win.keyboard.press('Backspace')
  await win.keyboard.type('suggest a prompt')
  await win.keyboard.press('Enter')
  await ghost.waitFor({ timeout: 60_000 })
  await composer().click()
  await win.keyboard.type('x')
  await win.keyboard.press('Backspace')
  await win.waitForTimeout(300)
  check('typing dismisses it for good', !(await ghost.isVisible().catch(() => false)))
} catch (e) {
  check('unexpected error', false, e.message.split('\n')[0])
  await win.screenshot({ path: join(shots, 'prompt-suggestion-error.png') }).catch(() => {})
} finally {
  await app.close().catch(() => {})
}
const failed = results.filter((r) => !r.ok).length
console.log(failed ? `FAILED ${failed}` : 'ALL PASS')
process.exit(failed ? 1 : 0)
