/**
 * Close and reopen the window (macOS keeps the app alive), against the built
 * app (npm run build:fast) with the demo adapter and an isolated profile: a
 * chat live before the close is still live after it, and the new window can
 * send it a turn and hears it end.
 */
import { _electron as electron } from 'playwright'
import { mkdtempSync } from 'node:fs'
import { rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { prepareElectronTestRuntime } from './electron-runtime.mjs'

const repoRoot = fileURLToPath(new URL('..', import.meta.url))
const userData = mkdtempSync(join(tmpdir(), 'sb-reopen-ud-'))
const cwd = mkdtempSync(join(tmpdir(), 'sb-reopen-proj-'))
const runtime = await prepareElectronTestRuntime({ repoRoot })
process.on('exit', () => runtime.cleanup())

let failures = 0
const check = (name, ok, detail = '') => {
  if (!ok) failures++
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name} ${detail}`)
}
const ready = (win) => win.waitForFunction(() => !!window.api?.provider, null, { timeout: 20_000 })
const threads = (win) => win.evaluate(async () => (await window.api.provider.listSessions()).map((s) => s.threadId))

const app = await electron.launch({
  args: [runtime.appPath],
  cwd: repoRoot,
  timeout: 30_000,
  env: { ...process.env, ELECTRON_RUN_AS_NODE: '', SB_USER_DATA: userData, SB_DEMO_ADAPTER: '1' },
})
try {
  const first = await app.firstWindow({ timeout: 20_000 })
  await ready(first)
  const threadId = 'agent_reopen_test'
  await first.evaluate((opts) => window.api.provider.startSession(opts), {
    threadId,
    provider: 'claude',
    cwd,
    runtimeMode: 'sandbox',
  })
  check('the chat is live before the close', (await threads(first)).includes(threadId))

  const closed = first.waitForEvent('close')
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].close())
  await closed
  const reopened = app.waitForEvent('window', { timeout: 20_000 })
  await app.evaluate(({ app: electronApp }) => electronApp.emit('activate'))
  const second = await reopened
  await ready(second)
  check('the chat is still live in the new window', (await threads(second)).includes(threadId))

  const ended = await second.evaluate(
    (id) =>
      new Promise((resolve) => {
        const timer = setTimeout(() => resolve(false), 30_000)
        window.api.provider.onEvent((e) => {
          if (e.type !== 'turn.completed' || e.threadId !== id) return
          clearTimeout(timer)
          resolve(true)
        })
        window.api.provider.sendTurn(id, 'hello', 'sandbox')
      }),
    threadId,
  )
  check('the new window sends it a turn and hears it end', ended)
} finally {
  await app.close()
  // Electron's helpers can still write for a moment after the close.
  for (const dir of [userData, cwd]) await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 })
}
process.exit(failures ? 1 : 0)
