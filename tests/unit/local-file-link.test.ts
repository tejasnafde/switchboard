import { describe, expect, it } from 'vitest'
import { localFileLinkPath, opensWithDefaultApp } from '../../src/shared/local-file-link'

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
    ['file:///C:/work/out.pdf', 'C:/work/out.pdf'],
  ])('%s -> %s', (href, path) => {
    expect(localFileLinkPath(href)).toBe(path)
  })

  it.each([
    'https://example.com/a.pdf',
    'http://example.com',
    'mailto:dev@example.com',
    'tel:123',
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

  // A network path makes the OS contact a host the agent chose (SMB sends credentials).
  it.each([
    'file://evil/share/x.docx',
    'file:/%2Fevil/share/x.docx',
    'file:///%2Fevil/share/x.docx',
    '%2F%2Fevil/share/x.docx',
    '//evil/share/x.docx',
    '\\\\evil\\share\\x.docx',
    '%5C%5Cevil%5Cshare%5Cx.docx',
    'sandbox:/%5C%5Cevil%5Cshare%5Cx.docx',
    '\\\\?\\C:\\x.pdf',
    '\\\\.\\pipe\\x',
    '/net/evil/share/x.pdf',
    'file:///net/evil/x.pdf',
    '/Volumes/../net/evil/x.pdf',
    'file:///%2E%2E/net/evil/x.pdf',
  ])('%s is refused as a network path', (href) => {
    expect(localFileLinkPath(href)).toBeNull()
  })
})

describe('opensWithDefaultApp', () => {
  it.each([
    '/a/report.pdf',
    '/a/report.PDF',
    '/a/data.csv',
    '/a/x.xlsx',
    '/a/deck.pptx',
    '/a/doc.docx',
    '/a/pic.PNG',
    '/a/pic.jpeg',
    '/a/notes.md',
    '/a/out.txt',
    '/a/run.log',
    '/a/data.json',
    '/a/archive.exe.pdf',
    'C:\\a\\Report.Pdf',
  ])('%s opens', (path) => expect(opensWithDefaultApp(path)).toBe(true))

  it.each([
    '/a/dir',
    '/a/Tool.app',
    '/a/Tool.app/',
    '/a/setup.exe',
    '/a/run.sh',
    '/a/run.command',
    '/a/index.js',
    '/a/lib.jar',
    '/a/inst.pkg',
    '/a/disk.dmg',
    '/a/macro.docm',
    '/a/macro.xlsm',
    '/a/macro.pptm',
    '/a/pic.svg',
    '/a/page.html',
    '/a/out.zip',
    '/a/report.pdf.exe',
    'C:\\a\\SETUP.EXE',
    // Windows: alternate data streams, trailing dots and spaces.
    'C:\\a\\evil.exe::$DATA',
    'C:\\a\\report.pdf::$DATA',
    'C:\\a\\report.pdf:stream',
    'C:\\a\\evil.exe.',
    'C:\\a\\evil.pdf.',
    'C:\\a\\evil.pdf ',
    'C:\\a\\evil.exe .pdf ',
  ])('%s is revealed, not opened', (path) => expect(opensWithDefaultApp(path)).toBe(false))
})
