#!/usr/bin/env node
/**
 * The real-app checks a desktop release must pass (docs/releasing.md): what
 * people do all day, which the unit tests cannot see. Runs on a Mac, against
 * `out/` (npm run build:fast first), one script at a time. A script that
 * fails, hangs or cannot start fails the run; every script still runs.
 */
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const SCRIPTS = [
  'chat-switch-scroll', // switching chats, scrolling, full history
  'open-step-stays', // opened steps and live thinking
  'terminal-start-and-end', // shells start and end when they should
  'find-and-terminal-dock', // terminal keys, focus and find
  'composer-clipboard', // copy, cut and paste with chips
  'send-to-pick', // writing and sending a message
]
const TIMEOUT_MS = 10 * 60_000
const cwd = fileURLToPath(new URL('..', import.meta.url))

const failed = SCRIPTS.filter((name) => {
  console.log(`\n=== ${name}`)
  const run = spawnSync(process.execPath, [`e2e/${name}.e2e.mjs`], { cwd, stdio: 'inherit', timeout: TIMEOUT_MS })
  return run.status !== 0
})
console.log(failed.length ? `\nDo not release. Failed: ${failed.join(', ')}` : `\nAll ${SCRIPTS.length} passed.`)
process.exit(failed.length ? 1 : 0)
