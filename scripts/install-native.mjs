#!/usr/bin/env node
// Runs the dependency install scripts this repo needs, and only those.
//
// `.npmrc` sets `ignore-scripts=true`, so `npm ci` runs no package's
// preinstall, install or postinstall script: a compromised dependency cannot
// run code on a developer machine or a CI runner just by being installed.
// This script then runs the allowlisted ones by name. `npm run setup` calls it
// and then `npm run rebuild`; CI calls it directly after `npm ci`.
//
// It also fails when either lockfile holds a package with an install script
// that is on neither list below, so a new one is a deliberate decision.

import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')

/** Install scripts that run, with the reason each one is needed. */
export const RUN = {
  // Picks the prebuilt binary or compiles one (Linux has no prebuild), and on
  // Windows moves conpty.dll next to it. Terminals do not start without it.
  'node-pty': 'native PTY binary',
  // Checks that the platform binary from @esbuild/<platform> matches the JS
  // API version. Vite and electron-vite build with it.
  esbuild: 'platform binary check',
}

/** Packages that declare an install script that does not need to run. */
export const SKIP = {
  // An implicit `node-gyp rebuild` (binding.gyp). The package ships N-API
  // prebuilds for every platform we run on; `npm run rebuild` and
  // electron-builder compile it for Electron without npm scripts.
  'better-sqlite3': 'ships prebuilds',
  // An implicit `node-gyp rebuild`; the package ships its binary.
  fsevents: 'ships its binary',
  // Picks a 7-Zip binary for Squirrel.Windows. We package NSIS and zip.
  'electron-winstaller': 'Squirrel only, not used',
}

const LOCKFILES = ['package-lock.json', 'apps/mobile/package-lock.json']

/** Package names in a lockfile that declare an install script. */
export function packagesWithInstallScripts(lock) {
  const names = new Set()
  for (const [key, entry] of Object.entries(lock.packages ?? {})) {
    if (!entry.hasInstallScript || key === '') continue
    names.add(key.slice(key.lastIndexOf('node_modules/') + 'node_modules/'.length))
  }
  return [...names].sort()
}

export function unreviewed(names) {
  return names.filter((name) => !(name in RUN) && !(name in SKIP))
}

function run(cmd, args) {
  console.log(`[install-native] ${cmd} ${args.join(' ')}`)
  // A shell on Windows, where npm is npm.cmd.
  const result = spawnSync(cmd, args, { cwd: repoRoot, stdio: 'inherit', shell: process.platform === 'win32' })
  if (result.status !== 0) {
    console.error(`[install-native] failed: ${cmd} ${args.join(' ')}`)
    process.exit(result.status ?? 1)
  }
}

function main() {
  const unknown = new Set()
  for (const file of LOCKFILES) {
    const path = resolve(repoRoot, file)
    if (!existsSync(path)) continue
    for (const name of unreviewed(packagesWithInstallScripts(JSON.parse(readFileSync(path, 'utf8'))))) {
      unknown.add(`${name} (${file})`)
    }
  }
  if (unknown.size > 0) {
    console.error(
      `[install-native] these packages declare an install script that is not reviewed:\n  ${[...unknown].join('\n  ')}\n` +
        'Add each one to RUN or SKIP in scripts/install-native.mjs with the reason (docs/security.md).',
    )
    process.exit(1)
  }

  run('npm', ['rebuild', ...Object.keys(RUN), '--ignore-scripts=false', '--foreground-scripts'])
  // Electron 43 has no postinstall: it downloads its binary on first use. Do it
  // here, checked against the checksums the package ships, so a test or the
  // smoke run does not download it under a timeout.
  run('node', ['node_modules/electron/install.js'])
  run('node', ['scripts/install-hooks.mjs'])
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main()
