#!/usr/bin/env node
// Builds resources/icons/switchboard.ico (the Windows exe, installer and
// shortcut icon) from resources/icons/switchboard-logo-1024.png. The ICO holds
// one PNG image per size, 16 to 256 px, which Windows Vista and later read.
// Resizing uses macOS `sips`, so run it on a Mac after the logo changes:
//   node scripts/make-win-icon.mjs
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const WIN_ICON_SIZES = [16, 24, 32, 48, 64, 128, 256]

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const source = path.join(root, 'resources/icons/switchboard-logo-1024.png')
const target = path.join(root, 'resources/icons/switchboard.ico')

function encodeIco(images) {
  const header = Buffer.alloc(6)
  header.writeUInt16LE(0, 0) // reserved
  header.writeUInt16LE(1, 2) // type: icon
  header.writeUInt16LE(images.length, 4)
  const entries = []
  let offset = 6 + 16 * images.length
  for (const { size, png } of images) {
    const entry = Buffer.alloc(16)
    entry.writeUInt8(size >= 256 ? 0 : size, 0) // width, 0 means 256
    entry.writeUInt8(size >= 256 ? 0 : size, 1) // height
    entry.writeUInt8(0, 2) // palette colours
    entry.writeUInt8(0, 3) // reserved
    entry.writeUInt16LE(1, 4) // colour planes
    entry.writeUInt16LE(32, 6) // bits per pixel
    entry.writeUInt32LE(png.length, 8)
    entry.writeUInt32LE(offset, 12)
    offset += png.length
    entries.push(entry)
  }
  return Buffer.concat([header, ...entries, ...images.map((image) => image.png)])
}

const scratch = mkdtempSync(path.join(tmpdir(), 'sb-win-icon-'))
try {
  const images = WIN_ICON_SIZES.map((size) => {
    const out = path.join(scratch, `${size}.png`)
    execFileSync('sips', ['-z', String(size), String(size), source, '--out', out], { stdio: 'ignore' })
    return { size, png: readFileSync(out) }
  })
  writeFileSync(target, encodeIco(images))
  console.log(`wrote ${path.relative(root, target)} (${WIN_ICON_SIZES.join(', ')} px)`)
} finally {
  rmSync(scratch, { recursive: true, force: true })
}
