/**
 * Status colours (error, warning, success, the destructive fill) are defined once,
 * as tokens in styles/global.css and styles/tailwind.css. Everything else in the
 * renderer reads them through var(--error), var(--text-warning) and so on, so a
 * palette change is a one-place edit. This fails on a hard-coded copy of today's
 * status values, as hex or as an rgb()/rgba() triplet.
 */
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join, relative, resolve, sep } from 'node:path'
import { describe, expect, it } from 'vitest'

const root = resolve(__dirname, '../..')
const renderer = join(root, 'src/renderer')

/**
 * Dark and light values of --error, --warning, --success, --text-*, the bar
 * neutral and the destructive fill: the chosen palette ("C2 fixed", 2026-12-12)
 * and the one before it, so neither may be copied outside the tokens.
 */
const STATUS_HEX = [
  '#34b86c',
  '#f5e08a',
  '#f4691f',
  '#e3c41f',
  '#d14a00',
  '#147739',
  '#7d6200',
  '#b34200',
  '#c2410c',
  '#7d8793',
  '#76808c',
  '#f85149',
  '#d29922',
  '#3fb950',
  '#dc2626',
  '#ca8a04',
  '#16a34a',
  '#b91c1c',
  '#9a6700',
  '#15803d',
  '#da3633',
]

function rgbTriplet(hex: string): string {
  const n = parseInt(hex.slice(1), 16)
  return `${(n >> 16) & 255}\\s*,?\\s*${(n >> 8) & 255}\\s*,?\\s*${n & 255}`
}

const HEX_RE = new RegExp(`(${STATUS_HEX.join('|')})([0-9a-f]{2})?(?![0-9a-f])`, 'i')
const RGB_RE = new RegExp(`rgba?\\(\\s*(${STATUS_HEX.map(rgbTriplet).join('|')})\\b`, 'i')

/** The files that define the tokens. Only custom property declarations may hold a value. */
const TOKEN_FILES = new Set(['src/renderer/styles/global.css', 'src/renderer/styles/tailwind.css'])
const DECLARATION_RE = /^\s*--[\w-]+:\s*[^;]+;\s*$/

/**
 * Files allowed to keep a status value. Terminal ANSI colours are not status
 * colours. The others are owned elsewhere and still have to switch to the token;
 * delete their entry when they do (the last test fails on a stale entry).
 */
const ALLOWLIST: Record<string, string> = {
  'src/renderer/services/terminal-registry.ts': 'terminal ANSI palette, not a status colour',
}

function walk(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name)
    if (statSync(path).isDirectory()) return walk(path)
    return /\.(ts|tsx|css)$/.test(name) ? [path] : []
  })
}

function stripCssComments(text: string): string {
  return text.replace(/\/\*[\s\S]*?\*\//g, (comment) => comment.replace(/[^\n]/g, ' '))
}

function hits(file: string): string[] {
  const rel = relative(root, file).split(sep).join('/')
  let text = readFileSync(file, 'utf8')
  if (TOKEN_FILES.has(rel)) text = stripCssComments(text)
  return text.split('\n').flatMap((line, i) => {
    if (!HEX_RE.test(line) && !RGB_RE.test(line)) return []
    if (TOKEN_FILES.has(rel) && DECLARATION_RE.test(line)) return []
    return [`${rel}:${i + 1}: ${line.trim()}`]
  })
}

const files = walk(renderer)

describe('status colours come from tokens', () => {
  it('the patterns catch hex, hex with alpha, rgba and Tailwind arbitrary values', () => {
    expect(HEX_RE.test("color: 'var(--error, #F85149)'")).toBe(true)
    expect(HEX_RE.test('border-[#d2992280]')).toBe(true)
    expect(HEX_RE.test('text-[#f85149]')).toBe(true)
    expect(RGB_RE.test('rgba(248, 81, 73, 0.08)')).toBe(true)
    expect(RGB_RE.test('bg-[rgba(210,153,34,0.06)]')).toBe(true)
    expect(HEX_RE.test('#f851490')).toBe(false)
    expect(RGB_RE.test('rgba(46,160,67,0.15)')).toBe(false)
  })

  it('no renderer file hard-codes a status colour outside the token definitions', () => {
    const offenders = files.filter((file) => !(relative(root, file).split(sep).join('/') in ALLOWLIST)).flatMap(hits)
    expect(offenders).toEqual([])
  })

  it('every allowlisted file still has one, so a converted file leaves the list', () => {
    const stale = Object.keys(ALLOWLIST).filter((rel) => hits(join(root, rel)).length === 0)
    expect(stale).toEqual([])
  })
})
