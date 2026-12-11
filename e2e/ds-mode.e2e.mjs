#!/usr/bin/env node
/**
 * Maximized Context Panel e2e (what data scientist mode became on 2026-12-11):
 * cmd+shift+J maximizes the panel over the chat column with every pane staying
 * mounted, the toggle persists via settings, and the IDE boot auto-seeds the
 * Jupyter extension stack from Open VSX.
 *
 * Reuses the machine's already-downloaded code-server binary (symlinked into
 * the temp user-data dir) so only the two extensions download (~60MB once):
 *   node e2e/ds-mode.e2e.mjs
 */
import { _electron as electron } from 'playwright'
import { mkdtempSync, rmSync, writeFileSync, mkdirSync, symlinkSync, existsSync, readdirSync } from 'node:fs'
import { tmpdir, homedir } from 'node:os'
import { join } from 'node:path'

const repoRoot = process.cwd()
if (!existsSync(join(repoRoot, 'out/main/index.js'))) {
  console.error('✗ out/main/index.js missing - run `npm run build` first')
  process.exit(1)
}

let failures = 0
const check = (cond, msg) => {
  console.log(`${cond ? '✓' : '✗'} ${msg}`)
  if (!cond) failures++
}

const tempDirs = []
process.on('exit', () => {
  for (const dir of tempDirs) {
    try {
      rmSync(dir, { recursive: true, force: true })
    } catch {
      /* best effort on exit */
    }
  }
})

const project = mkdtempSync(join(tmpdir(), 'sb-dsmode-e2e-'))
tempDirs.push(project)
writeFileSync(join(project, 'notes.ipynb'), JSON.stringify({ cells: [], metadata: {}, nbformat: 4, nbformat_minor: 5 }))

const userDataDir = mkdtempSync(join(tmpdir(), 'sb-dsmode-e2e-ud-'))
tempDirs.push(userDataDir)

// Reuse the real code-server binary; extensions dir starts EMPTY so the
// Jupyter seed path is exercised.
const realCs = join(homedir(), 'Library/Application Support/switchboard/code-server/4.127.0')
if (existsSync(realCs)) {
  mkdirSync(join(userDataDir, 'code-server'), { recursive: true })
  symlinkSync(realCs, join(userDataDir, 'code-server/4.127.0'))
}

const app = await electron.launch({
  args: ['.', `--user-data-dir=${userDataDir}`],
  cwd: repoRoot,
  env: { ...process.env, ELECTRON_RUN_AS_NODE: '', ELECTRON_DISABLE_SECURITY_WARNINGS: '1' },
})

const layoutProbe = (win) =>
  win.evaluate(() => {
    const handle = document.querySelector('[data-handle-id="context-panel"]')
    if (!handle) return null
    const kids = [...handle.parentElement.children]
    const idx = kids.indexOf(handle)
    const cs = (el) => getComputedStyle(el)
    // DOM order: chat column (chat over the terminal drawer), handle, Context Panel.
    return {
      chatDisplay: cs(kids[idx - 1]).display,
      panelGrow: cs(kids[idx + 1]).flexGrow,
      panelWidth: kids[idx + 1].getBoundingClientRect().width,
    }
  })

try {
  const win = await app.firstWindow()
  await win.waitForFunction(() => !!window.api?.settings, null, { timeout: 20_000 })
  await win.waitForTimeout(1500) // let hydration settle

  const before = await layoutProbe(win)
  check(before !== null, 'layout probe found the context panel handle')
  check(before?.chatDisplay === 'flex' && before?.panelWidth === 0, 'default layout: chat wide, panel closed')

  await win.evaluate(() => document.body.focus())
  await win.keyboard.press('Meta+Shift+J')
  await win.waitForTimeout(300)

  const ds = await layoutProbe(win)
  check(ds?.panelGrow === '1', 'maximized: the panel fills the chat column (flex-grow 1)')
  check(ds?.chatDisplay === 'none', 'maximized: the chat column is hidden, still mounted')

  const persisted = await win.evaluate(() => window.api.settings.get('layout.contextMaximized'))
  check(persisted === 'true', 'maximized panel persisted to settings')

  // Jupyter seeding: boot the IDE against the notebook project and verify
  // the extension stack lands in the fresh extensions dir.
  if (existsSync(realCs)) {
    const ensure = await win.evaluate((folder) => window.api.ide.ensure(folder), project)
    check(ensure?.ok === true, `ide booted (${JSON.stringify(ensure)})`)
    const extDir = join(userDataDir, 'code-server/extensions')
    const entries = existsSync(extDir) ? readdirSync(extDir) : []
    check(
      entries.some((e) => e.startsWith('ms-toolsai.jupyter-')),
      `jupyter extension seeded on boot (${entries.filter((e) => e.startsWith('ms-')).join(', ') || 'none'})`,
    )
    check(
      entries.some((e) => e.startsWith('ms-python.python-')),
      'python extension seeded on boot',
    )
  } else {
    console.log('  (skipped seed check - no local code-server binary to reuse)')
  }

  await win.keyboard.press('Meta+Shift+J')
  await win.waitForTimeout(300)
  const restored = await layoutProbe(win)
  check(restored?.chatDisplay === 'flex' && restored?.panelGrow === '0', 'toggling off puts the panel beside the chat')
} finally {
  await app.close()
}

console.log(failures ? `\n${failures} check(s) failed` : '\nall checks passed')
process.exit(failures ? 1 : 0)
