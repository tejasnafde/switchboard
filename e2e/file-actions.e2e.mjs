/**
 * The file menu in a chat (a chip, a right-clicked file link) and a project's
 * Show in Finder, against the built app (npm run build:fast) with an isolated
 * profile. The OS calls are recorded, so no Preview or Finder window opens. The clipboard text is put back.
 * SB_SHOTS_DIR=<folder> also saves v-*.png in Dark and Light.
 */
import { _electron as electron } from 'playwright'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { prepareElectronTestRuntime } from './electron-runtime.mjs'

const repoRoot = fileURLToPath(new URL('..', import.meta.url))
const root = realpathSync(mkdtempSync(join(tmpdir(), 'sb-file-actions-')))
let runtime
process.on('exit', () => {
  runtime?.cleanup()
  rmSync(root, { recursive: true, force: true })
})
const userData = join(root, 'user-data')
const project = join(root, 'acme-app')
mkdirSync(userData)
mkdirSync(join(project, 'output', 'samples'), { recursive: true })
const image = join(project, 'output', 'samples', 'cover_ref.jpg')
writeFileSync(image, 'jpg')
writeFileSync(join(project, 'notes.md'), '# Notes')
const twins = ['a', 'b'].map((dir) => join(project, 'output', dir, 'twin_ref.png'))
for (const dir of ['a', 'b']) mkdirSync(join(project, 'output', dir))
for (const twin of twins) writeFileSync(twin, 'png')
const otherProject = join(root, 'demo-site')
const elsewhere = join(otherProject, 'art', 'sb_e2e_elsewhere.png')
mkdirSync(join(otherProject, 'art'), { recursive: true })
writeFileSync(elsewhere, 'png')

let failed = 0
const check = (name, ok, detail = '') => {
  if (!ok) failed++
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${ok ? '' : ` (${JSON.stringify(detail)})`}`)
}

runtime = await prepareElectronTestRuntime({ repoRoot, tempRoot: root })
async function launch() {
  const app = await electron.launch({
    args: [runtime.appPath],
    cwd: runtime.appPath,
    timeout: 30_000,
    env: { ...process.env, ELECTRON_RUN_AS_NODE: '', SB_USER_DATA: userData, SB_DEMO_ADAPTER: '1', HOME: root },
  })
  const win = await app.firstWindow({ timeout: 20_000 })
  await win.waitForFunction(() => !!window.api?.settings, null, { timeout: 20_000 })
  await win.evaluate(() =>
    Promise.all([
      window.api.settings.set('tour.autoplay', 'false'),
      window.api.settings.set('analytics.enabled', 'false'),
      window.api.settings.set('analytics.noticeSeen', 'true'),
    ]),
  )
  const skip = win.getByRole('button', { name: 'Skip tour' })
  if (await skip.isVisible().catch(() => false)) await skip.click()
  return { app, win }
}

let { app, win } = await launch()
await app.close()
const now = Date.now()
const reply = `The cover is ready: \`cover_ref.jpg\` is usable, and \`notes.md\` says why.\n\nAlso as a link: [the cover](${image}). Two drafts are named \`twin_ref.png\`, and \`sb_e2e_elsewhere.png\` is in another project.`
writeFileSync(
  join(root, 'seed.sql'),
  `INSERT OR REPLACE INTO projects (path, name, added_at, sort_order) VALUES ('${project}', 'acme-app', ${now}, 0);
INSERT OR REPLACE INTO projects (path, name, added_at, sort_order) VALUES ('${otherProject}', 'demo-site', ${now}, 1);
INSERT INTO conversations (id, project_path, agent_type, title, created_at, updated_at) VALUES ('files-chat', '${project}', 'claude-code', 'Cover art', ${now}, ${now});
INSERT INTO messages (id, conversation_id, role, content, timestamp) VALUES ('m0', 'files-chat', 'user', 'Make a cover.', ${now - 2000});
INSERT INTO messages (id, conversation_id, role, content, timestamp) VALUES ('m1', 'files-chat', 'assistant', '${reply}', ${now - 1000});`,
)
execFileSync('sqlite3', [join(userData, 'data', 'switchboard.db'), `.read ${join(root, 'seed.sql')}`])
;({ app, win } = await launch())

try {
  await app.evaluate(({ shell }) => {
    globalThis.osCalls = []
    shell.openPath = async (path) => (globalThis.osCalls.push(['open', path]), '')
    shell.showItemInFolder = (path) => void globalThis.osCalls.push(['reveal', path])
  })
  const clipboardBefore = await app.evaluate(({ clipboard }) => clipboard.readText())
  const osCalls = async () => {
    await win.waitForTimeout(400)
    return app.evaluate(() => globalThis.osCalls.splice(0))
  }
  const same = (calls, ...want) => JSON.stringify(calls) === JSON.stringify([want])
  const menu = win.getByRole('dialog', { name: 'File actions' })
  const labels = () => menu.getByRole('button').allTextContents()
  const revealLabel = process.platform === 'darwin' ? 'Show in Finder' : 'Show in folder'

  await win.getByTestId('app-sidebar').getByText('Cover art', { exact: true }).first().click()
  const imageChip = win.locator('[data-file-mention="cover_ref.jpg"]')
  await imageChip.waitFor()

  await imageChip.click()
  check(
    'an image chip offers every action',
    (await labels()).join() === `Open,Open in editor,${revealLabel},Copy path`,
    await labels(),
  )
  const shots = async (name) => {
    if (!process.env.SB_SHOTS_DIR) return
    for (const theme of ['dark', 'light']) {
      await win.evaluate((t) => (document.documentElement.className = `theme-${t}`), theme)
      await win.waitForTimeout(300)
      await win.screenshot({ path: join(process.env.SB_SHOTS_DIR, `${name}-${theme}.png`) })
    }
  }
  await shots('v-file-menu')
  await menu.getByRole('button', { name: 'Open', exact: true }).click()
  let calls = await osCalls()
  check('Open shows the image outside the editor, found by its name', same(calls, 'open', image), calls)
  check('Open leaves the side panel closed', !(await win.getByTestId('context-panel').isVisible()))

  await imageChip.click()
  await menu.getByRole('button', { name: revealLabel }).click()
  calls = await osCalls()
  check(`${revealLabel} shows the image`, same(calls, 'reveal', image), calls)

  await win.locator('[data-file-mention="notes.md"]').click({ button: 'right' })
  check(
    'a text file opens in the editor only',
    (await labels()).join() === `Open in editor,${revealLabel},Copy path`,
    await labels(),
  )
  await win.keyboard.press('Escape')

  await win.getByRole('link', { name: 'the cover' }).click({ button: 'right' })
  await menu.getByRole('button', { name: revealLabel }).click()
  calls = await osCalls()
  check('a file link has the menu on a right click', same(calls, 'reveal', image), calls)

  await win.locator('[data-file-mention="twin_ref.png"]').click()
  await menu.getByRole('button', { name: revealLabel }).click()
  await menu.getByText(`${revealLabel}: which twin_ref.png?`).waitFor({ timeout: 8000 })
  await shots('v-file-choice')
  await menu.getByRole('button', { name: 'output/b/twin_ref.png' }).click()
  calls = await osCalls()
  check('several files with the name: the menu asks which', same(calls, 'reveal', twins[1]), calls)

  await win.locator('[data-file-mention="sb_e2e_elsewhere.png"]').click()
  await menu.getByRole('button', { name: 'Open', exact: true }).click()
  await menu.waitFor({ state: 'detached', timeout: 15_000 })
  calls = await osCalls()
  check('a file in another project opens', same(calls, 'open', elsewhere), calls)

  await win.locator('[data-file-mention="sb_e2e_elsewhere.png"]').click()
  await menu.getByRole('button', { name: 'Copy path' }).click()
  await menu.waitFor({ state: 'detached', timeout: 15_000 })
  await win.waitForTimeout(200)
  const copied = await app.evaluate(({ clipboard }) => clipboard.readText())
  check('Copy path copies where the file is', copied === elsewhere, copied)
  await app.evaluate(({ clipboard }, text) => clipboard.writeText(text), clipboardBefore)

  const row = win.getByTestId('app-sidebar').getByText('acme-app', { exact: true })
  if (!(await row.last().isVisible())) await win.getByText('This Mac', { exact: true }).first().click()
  await row.last().click({ button: 'right' })
  await win.getByText(revealLabel, { exact: true }).click({ timeout: 5000 })
  calls = await osCalls()
  check('a project shows in the file manager', same(calls, 'reveal', project), calls)
} catch (err) {
  check('ran to the end', false, String(err?.message ?? err).slice(0, 400))
} finally {
  await app.close()
}
process.exit(failed ? 1 : 0)
