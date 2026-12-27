#!/usr/bin/env node
/**
 * A chat runs no shell until its terminals are shown, and none after it is
 * settled. Counts the app's real shell processes. Built app (npm run
 * build:fast first), demo adapter, isolated profile. Temp dirs are removed on exit.
 */
import { _electron as electron } from 'playwright'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { makeDemoRepo, makeSideRepo, seedDatabase } from './fixtures/demo-workspace.mjs'

const repoRoot = fileURLToPath(new URL('..', import.meta.url))
const root = mkdtempSync(join(tmpdir(), 'sb-term-life-'))
process.on('exit', () => rmSync(root, { recursive: true, force: true }))
const userData = join(root, 'ud')
const project = join(root, 'acme-console')
const side = join(root, 'notes-cli')
makeDemoRepo(project)
makeSideRepo(side)

async function launch() {
  const app = await electron.launch({
    args: ['.'],
    cwd: repoRoot,
    env: {
      ...process.env,
      ELECTRON_RUN_AS_NODE: '',
      SB_USER_DATA: userData,
      SB_DEMO_ADAPTER: '1',
      SB_E2E_BACKGROUND: '1',
      SHELL: '/bin/sh',
    },
  })
  const child = app.process()
  process.on('exit', () => child.kill('SIGKILL'))
  const win = await app.firstWindow({ timeout: 20_000 })
  await win.waitForFunction(() => !!window.api?.settings, null, { timeout: 20_000 })
  await win.evaluate(() =>
    Promise.all(
      Object.entries({ 'tour.autoplay': 'false', 'analytics.enabled': 'false', 'analytics.noticeSeen': 'true' }).map(
        ([k, v]) => window.api.settings.set(k, v),
      ),
    ),
  )
  return { app, win }
}

let { app, win } = await launch()
await app.close()
seedDatabase(join(userData, 'data', 'switchboard.db'), project, side)
;({ app, win } = await launch())

let failed = 0
const check = (name, ok, detail = '') => {
  if (!ok) failed++
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${ok ? '' : ` (${JSON.stringify(detail)})`}`)
}
/** Shells on a terminal that the app's main process started. */
const shells = () =>
  execFileSync('ps', ['-A', '-o', 'pid=,ppid=,tty=,command='], { encoding: 'utf8' })
    .split('\n')
    .map((l) => l.trim().split(/\s+/))
    .filter(([, ppid, tty]) => Number(ppid) === app.process().pid && !tty?.startsWith('?'))
    .map(([pid]) => pid)
async function until(count, ms = 5000) {
  const end = Date.now() + ms
  while (Date.now() < end && shells().length !== count) await win.waitForTimeout(100)
  return shells().length
}
const open = async (title) => {
  await win.getByText(title, { exact: true }).first().click()
  await win.waitForTimeout(1200)
}
const drawer = () => win.keyboard.press('Meta+j')

try {
  await open('Debug auth callback')
  await open('Compare retry strategies')
  await open('Prepare release notes')
  check('opening three chats starts no shell', shells().length === 0, shells())

  await drawer()
  check('Cmd+J starts one', (await until(1)) === 1, shells())
  await drawer()
  await open('Compare retry strategies')
  check('it keeps running with the terminals closed and another chat open', shells().length === 1, shells())

  await win.evaluate(() => window.api.app.settleConversation('promo-release'))
  await win.waitForTimeout(7000)
  check('it still runs while Undo is offered', shells().length === 1, shells())
  check('settling the chat ends it', (await until(0, 10_000)) === 0, shells())

  await open('Prepare release notes')
  await drawer()
  const start = win.locator('[data-terminal-strip]').getByRole('button', { name: /start/i }).first()
  await start.waitFor({ timeout: 5000 })
  check('opened again, it waits for Start', shells().length === 0, shells())
  await start.click()
  check('Start runs it', (await until(1)) === 1, shells())
} catch (err) {
  check('ran to the end', false, String(err?.message ?? err).split('\n')[0])
} finally {
  await app.close()
}
console.log(failed ? `${failed} failed` : 'all passed')
process.exit(failed ? 1 : 0)
