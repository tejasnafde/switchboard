import { describe, expect, it } from 'vitest'
import { localFileLinkPath, opensWithDefaultApp, resolveLocalFileLink } from '../../src/shared/local-file-link'

describe('localFileLinkPath', () => {
  it.each([
    // Codex and Claude: absolute paths, sometimes with a line suffix.
    ['/Users/dev/acme/out/demo.pdf', '/Users/dev/acme/out/demo.pdf'],
    ['/Users/dev/acme/web/index.html:3', '/Users/dev/acme/web/index.html'],
    ['/Users/dev/acme/src/a.ts#L12-L20', '/Users/dev/acme/src/a.ts'],
    ['/Users/dev/acme/out/my%20report.csv', '/Users/dev/acme/out/my report.csv'],
    // Antigravity: file URLs.
    ['file:///Users/dev/acme/out/demo.pdf', '/Users/dev/acme/out/demo.pdf'],
    ['file:///tmp/a%20b.csv', '/tmp/a b.csv'],
    // Hosted-sandbox style and other unknown schemes whose rest is a path.
    ['sandbox:/workspace/out/data.csv', '/workspace/out/data.csv'],
    ['computer:///tmp/out.zip', '/tmp/out.zip'],
    // Relative to the chat's folder.
    ['out/demo.pdf', 'out/demo.pdf'],
    ['./out/demo.pdf', './out/demo.pdf'],
    ['../shared/a.csv', '../shared/a.csv'],
    ['C:\\work\\out.pdf', 'C:\\work\\out.pdf'],
  ])('%s -> %s', (href, path) => {
    expect(localFileLinkPath(href)).toBe(path)
  })

  it.each([
    'https://example.com/a.pdf',
    'http://example.com',
    'mailto:dev@example.com',
    '#section',
    '',
    'javascript:alert(1)',
    'javascript:/x/',
    'JavaScript:/x/',
    'vbscript:x',
    'data:text/html,hi',
    'sandbox:',
    'file://',
  ])('%s is not a local file link', (href) => {
    expect(localFileLinkPath(href)).toBeNull()
  })
})

describe('resolveLocalFileLink', () => {
  it('keeps an absolute path', () => {
    expect(resolveLocalFileLink('/tmp/a.pdf', '/Users/dev/acme')).toBe('/tmp/a.pdf')
  })
  it('joins a relative path to the chat folder', () => {
    expect(resolveLocalFileLink('./out/a.pdf', '/Users/dev/acme/')).toBe('/Users/dev/acme/out/a.pdf')
    expect(resolveLocalFileLink('../b.csv', '/Users/dev/acme')).toBe('/Users/dev/b.csv')
  })
  it('has nothing to join a relative path to without a folder', () => {
    expect(resolveLocalFileLink('out/a.pdf', undefined)).toBeNull()
  })
})

describe('opensWithDefaultApp', () => {
  it.each(['/a/report.pdf', '/a/data.csv', '/a/x.xlsx', '/a/out.zip', '/a/pic.PNG', '/a/notes.md', '/a/dir'])(
    '%s opens',
    (path) => expect(opensWithDefaultApp(path)).toBe(true),
  )
  it.each([
    '/a/Tool.app',
    '/a/setup.exe',
    '/a/run.bat',
    '/a/run.cmd',
    '/a/run.sh',
    '/a/run.command',
    '/a/run.ps1',
    '/a/index.js',
    '/a/lib.jar',
    '/a/inst.pkg',
    '/a/disk.dmg',
    '/a/inst.msi',
    '/a/link.webloc',
    '/a/do.scpt',
    '/a/do.workflow',
    '/a/x.py',
    'C:\\a\\SETUP.EXE',
    '/a/Tool.app/',
  ])('%s is revealed, not opened', (path) => expect(opensWithDefaultApp(path)).toBe(false))
})
