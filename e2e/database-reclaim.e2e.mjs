/**
 * Settings > Storage & data > Database against the built app (npm run
 * build:fast) with made-up chats and an isolated profile: reclaim, go back to
 * the backup, delete it, then a power cut and a quit in the middle of a run.
 *
 * The app restarts itself, so the script attaches over a debugging port rather
 * than through Playwright's own launch. SB_PACKAGED_EXECUTABLE runs a packaged
 * app instead, SB_E2E_TMP moves the profile, SB_SHOTS_DIR saves screenshots.
 */
import { chromium } from 'playwright'
import { execFileSync, spawn, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { seedDatabase } from './fixtures/demo-workspace.mjs'

const repoRoot = fileURLToPath(new URL('..', import.meta.url))
const root = realpathSync(mkdtempSync(join(process.env.SB_E2E_TMP ?? tmpdir(), 'sb-reclaim-e2e-')))
const userData = join(root, 'profile')
const data = join(userData, 'data')
const db = join(data, 'switchboard.db')
const PORT = Number(process.env.SB_E2E_PORT ?? 9377)
const shots = process.env.SB_SHOTS_DIR
for (const dir of ['project', 'side']) mkdirSync(join(root, dir))

const results = []
const check = (name, ok, detail = '') => {
  results.push(Boolean(ok))
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name} ${detail}`)
}
const wait = (ms) => new Promise((r) => setTimeout(r, ms))
const q = (sql, file = db) =>
  execFileSync('sqlite3', [file, sql], { maxBuffer: 1 << 28 })
    .toString()
    .trim()
const state = () => JSON.parse(readFileSync(join(data, 'storage-reclaim.json'), 'utf8'))
/** Same rows, and the size of the file before any reclaim, give or take what the app itself writes. */
const isOld = (file) => {
  const seen = q(COUNTS, file)
  const size = statSync(file).size
  const ok = seen === counts && Math.abs(size - fullSize) < fullSize / 100
  return { ok, detail: `rows ${seen === counts ? 'equal' : `${seen} not ${counts}`}, ${size} bytes, was ${fullSize}` }
}
const leftovers = () => readdirSync(data).filter((name) => name.includes('.reclaim-'))

async function until(what, probe, ms = 60_000) {
  const end = Date.now() + ms
  for (;;) {
    const value = await probe()
    if (value) return value
    if (Date.now() > end) throw new Error(`timed out: ${what}`)
    await wait(100)
  }
}

function appPid() {
  try {
    return (
      Number(
        execFileSync('lsof', ['-tiTCP:' + PORT, '-sTCP:LISTEN'])
          .toString()
          .trim()
          .split('\n')[0],
      ) || null
    )
  } catch {
    return null
  }
}
/** Every app on this run's port, also one that failed before it listened and shows an error dialog. */
const killApps = () => spawnSync('pkill', ['-9', '-f', `remote-debugging-port=${PORT}`])
process.on('exit', () => {
  killApps()
  rmSync(root, { recursive: true, force: true })
})
for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(signal, () => process.exit(1))

async function start() {
  const packaged = process.env.SB_PACKAGED_EXECUTABLE
  const bin = packaged ?? join(repoRoot, 'node_modules', '.bin', 'electron')
  const env = { ...process.env, SB_USER_DATA: userData, SB_DEMO_ADAPTER: '1', SHELL: '/bin/sh' }
  delete env.ELECTRON_RUN_AS_NODE
  spawn(bin, [...(packaged ? [] : ['.']), `--remote-debugging-port=${PORT}`], { cwd: repoRoot, env, stdio: 'ignore' })
  await until('the app to start', appPid, 30_000)
}

let browser = null
/** The page whose URL matches, in the app that runs now. */
async function page(match, ms) {
  return until(
    'a window',
    async () => {
      try {
        if (!browser?.isConnected()) browser = await chromium.connectOverCDP(`http://127.0.0.1:${PORT}`)
        return browser
          .contexts()
          .flatMap((c) => c.pages())
          .find((p) => match(p.url()))
      } catch {
        browser = null
        return null
      }
    },
    ms,
  )
}
const isProgress = (url) => url.startsWith('data:')
const isApp = (url) => url.includes('index.html')

const showsAStep = (win) =>
  win
    .getByText(/Step [2-6] of 6/)
    .waitFor({ timeout: 60_000 })
    .then(
      () => true,
      () => false,
    )

async function appWindow() {
  const win = await page(isApp, 120_000)
  await win.waitForFunction(() => !!window.api?.settings, null, { timeout: 30_000 })
  return win
}
async function quit() {
  const pid = appPid()
  if (pid) process.kill(pid, 'SIGTERM')
  await until('the app to quit', () => !appPid(), 20_000)
  browser = null
}
async function shot(win, name) {
  if (!shots) return
  await wait(300)
  await win.screenshot({ path: join(shots, `r-${name}.png`) })
}
async function openCard(win) {
  await win.getByTitle('Settings').click()
  await win.getByRole('dialog', { name: 'Settings' }).locator('nav').getByText('Storage & data').click()
  const card = win.getByRole('button', { name: 'Reclaim space' })
  await card.scrollIntoViewIfNeeded()
  return card
}
/** The card in both themes, and with `button` the question it asks. */
async function shotCard(win, name, button, confirmLabel, dialogName) {
  for (const theme of ['light', 'dark']) {
    await win.evaluate((t) => window.api.settings.set('theme', t), theme)
    await win.reload()
    await win.waitForFunction(() => !!window.api?.settings)
    await openCard(win)
    await win.getByText('Go back to it').waitFor()
    await shot(win, `${name}-${theme}`)
    await win.getByRole('button', { name: button }).click()
    await win.getByRole('button', { name: confirmLabel, exact: true }).waitFor()
    await shot(win, `${dialogName}-${theme}`)
    await win.getByRole('button', { name: 'Cancel' }).click()
  }
}
/** Clicks, confirms, and waits for the app to go away. */
async function restartWith(win, button, confirmLabel, shotName) {
  const pid = appPid()
  await button.click()
  const yes = win.getByRole('button', { name: confirmLabel })
  await yes.waitFor()
  if (shotName) await shot(win, shotName)
  await yes.click()
  await until('the restart', () => appPid() !== pid, 30_000)
  browser = null
}

await start()
let win = await appWindow()
await win.evaluate(() =>
  Promise.all([
    window.api.settings.set('tour.autoplay', 'false'),
    window.api.settings.set('analytics.enabled', 'false'),
    window.api.settings.set('analytics.noticeSeen', 'true'),
  ]),
)
await quit()
seedDatabase(db, join(root, 'project'), join(root, 'side'))
q(`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 6000)
   INSERT INTO messages (id, conversation_id, role, content, tool_calls, timestamp)
   SELECT 'made-' || i, (SELECT id FROM conversations ORDER BY id LIMIT 1), 'assistant', 'made up row ' || i,
     '[{"id":"t' || i || '","name":"Bash","input":{"command":"ls"},"output":"' ||
       replace(hex(zeroblob(1500)), '00', hex(randomblob(8)) || ' made up ') || '"}]', i FROM n`)
const COUNTS = `SELECT (SELECT count(*) FROM messages) || ' ' || (SELECT sum(length(content)) FROM messages) || ' ' || (SELECT count(*) FROM messages_fts)`
const counts = q(COUNTS)
const fullSize = statSync(db).size

// ── Reclaim ──
await start()
win = await appWindow()
for (const theme of ['light', 'dark']) {
  await win.evaluate((t) => window.api.settings.set('theme', t), theme)
  await win.reload()
  await win.waitForFunction(() => !!window.api?.settings)
  const button = await openCard(win)
  await win.getByText(/can be freed\./).waitFor({ timeout: 30_000 })
  await shot(win, `page-${theme}`)
  await button.click()
  await win.getByRole('button', { name: 'Restart and reclaim' }).waitFor()
  await shot(win, `confirm-${theme}`)
  await win.getByRole('button', { name: 'Cancel' }).click()
}
await restartWith(win, win.getByRole('button', { name: 'Reclaim space' }), 'Restart and reclaim')
const progress = await page(isProgress)
const progressShown = await showsAStep(progress)
await shot(progress, 'progress-dark')
check('the progress window shows while the database is closed', progressShown)
win = await appWindow()
await win.getByText(/The database went from/).waitFor({ timeout: 30_000 })
check('the app opens again and says how it ended', true)
await shotCard(win, 'done', 'Go back to it', 'Restart and go back', 'restore')
check('the file is smaller', statSync(db).size < fullSize / 2, `${fullSize} to ${statSync(db).size}`)
check('every row is there', q(COUNTS) === counts)
check('freed pages will return by themselves', q('PRAGMA auto_vacuum') === '2')
check('no work files are left', leftovers().length === 0, leftovers().join(' '))
const firstBackup = join(data, state().backup.file)
const checkOld = (name, file = db) => check(name, isOld(file).ok, isOld(file).detail)
checkOld('the backup is the old file', firstBackup)
const shown = await win.evaluate(async () => (await window.api.storage.database.status()).backup?.path)
check('the card names the backup file', shown === firstBackup)

// ── Go back to it ──
await restartWith(win, win.getByRole('button', { name: 'Go back to it' }), 'Restart and go back')
win = await appWindow()
await win.getByText('You are back on the backup.').waitFor({ timeout: 30_000 })
checkOld('the backup is in use again')
check('the reclaimed database is the backup now', state().backup.kind === 'before-restore' && !existsSync(firstBackup))
const only = await win.evaluate(async () => (await window.api.storage.database.status()).backup?.deletesAfter)
check('it never goes by itself', only === null)
await shotCard(win, 'restored', 'Delete backup now', 'Delete backup', 'delete')
await win.getByRole('button', { name: 'Delete backup now' }).click()
await win.getByRole('button', { name: 'Delete backup', exact: true }).click()
await until('the backup to go', () => !readdirSync(data).some((name) => name.includes('.backup-')))
check('Delete backup now deletes it', true)

// ── A power cut in the middle ──
await win.getByText(/can be freed\./).waitFor({ timeout: 30_000 })
await restartWith(win, win.getByRole('button', { name: 'Reclaim space' }), 'Restart and reclaim')
await until('work to begin', () => leftovers().some((name) => name.endsWith('-work')))
await wait(500)
process.kill(appPid(), 'SIGKILL')
await until('the app to die', () => !appPid())
browser = null
await wait(500)
await start()
win = await appWindow()
await win.getByText(/Space was not reclaimed/).waitFor({ timeout: 30_000 })
checkOld('after a power cut the old database is in use')
check('and nothing half done is left', leftovers().length === 0, leftovers().join(' '))
for (const theme of ['light', 'dark']) {
  await win.evaluate((t) => window.api.settings.set('theme', t), theme)
  await win.reload()
  await win.waitForFunction(() => !!window.api?.settings)
  await openCard(win)
  await win.getByText(/can be freed\./).waitFor({ timeout: 30_000 })
  await shot(win, `failure-${theme}`)
}

// ── Quit in the middle ──
await win.evaluate(() => window.api.settings.set('theme', 'light'))
await restartWith(win, win.getByRole('button', { name: 'Reclaim space' }), 'Restart and reclaim')
const second = await page(isProgress)
const secondShown = await showsAStep(second)
await shot(second, 'progress-light')
check('it runs again with its progress shown', secondShown)
await quit()
check('Quit stops it before the swap', !readdirSync(data).some((name) => name.includes('.backup-')))
await start()
win = await appWindow()
await win.getByText(/Space was not reclaimed/).waitFor({ timeout: 30_000 })
checkOld('and the old database is in use')
check('with nothing half done left', leftovers().length === 0)
await quit()

const failed = results.filter((ok) => !ok).length
console.log(`${results.length - failed} of ${results.length} passed`)
process.exit(failed ? 1 : 0)
