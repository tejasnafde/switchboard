import { mkdirSync, mkdtempSync, rmSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import { acpSecurityWarning, decideAcpPermission } from '../../src/main/provider/adapters/acp/acp-permission'

const root = mkdtempSync(path.join(tmpdir(), 'sb-acp-permission-'))
const cwd = path.join(root, 'project')
const outside = mkdtempSync(path.join(tmpdir(), 'sb-acp-permission-out-'))
mkdirSync(cwd)
symlinkSync(outside, path.join(cwd, 'link'))
afterAll(() => {
  rmSync(root, { recursive: true, force: true })
  rmSync(outside, { recursive: true, force: true })
})

const command = { kind: 'execute' as const, rawInput: { CommandLine: 'rm a.txt' } }
const read = { kind: 'read' as const }
const search = { kind: 'search' as const }
const edit = (p: string) => ({ kind: 'edit' as const, rawInput: { Path: p } })
const MODES = ['plan', 'sandbox', 'accept-edits', 'auto', 'full-access'] as const

describe('decideAcpPermission', () => {
  it('never asks for a file read or search, in any mode', () => {
    for (const mode of MODES) {
      expect(decideAcpPermission(mode, 'a.txt', read, cwd)).toBe('allow')
      expect(decideAcpPermission(mode, 'foo', search, cwd)).toBe('allow')
    }
  })

  it('allows everything in auto and full access', () => {
    for (const mode of ['auto', 'full-access'] as const) {
      expect(decideAcpPermission(mode, 'rm a.txt', command, cwd)).toBe('allow')
      expect(decideAcpPermission(mode, 'File x', edit('/etc/hosts'), cwd)).toBe('allow')
    }
  })

  it('asks in sandbox and denies in plan for commands and edits', () => {
    expect(decideAcpPermission('sandbox', 'rm a.txt', command, cwd)).toBe('prompt')
    expect(decideAcpPermission('sandbox', 'File b', edit(path.join(cwd, 'b.txt')), cwd)).toBe('prompt')
    expect(decideAcpPermission('plan', 'rm a.txt', command, cwd)).toBe('deny')
    expect(decideAcpPermission('plan', 'File b', edit(path.join(cwd, 'b.txt')), cwd)).toBe('deny')
  })

  describe('accept-edits', () => {
    const decide = (call: Parameters<typeof decideAcpPermission>[2]) =>
      decideAcpPermission('accept-edits', 'File', call, cwd)

    it('allows an edit inside the chat folder, from rawInput or locations', () => {
      expect(decide(edit(path.join(cwd, 'b.txt')))).toBe('allow')
      expect(decide(edit(path.join(cwd, 'new/dir/c.txt')))).toBe('allow')
      expect(decide({ kind: 'edit', locations: [{ path: path.join(cwd, 'b.txt') }] })).toBe('allow')
    })

    it('asks for an edit outside the folder, through a link out, with .., relative or with no path', () => {
      expect(decide(edit('/etc/hosts'))).toBe('prompt')
      expect(decide(edit(path.join(cwd, 'link', 'x.txt')))).toBe('prompt')
      expect(decide(edit(`${cwd}/../escape.txt`))).toBe('prompt')
      expect(decide(edit('b.txt'))).toBe('prompt')
      expect(decide({ kind: 'edit' })).toBe('prompt')
      expect(
        decide({ kind: 'edit', locations: [{ path: path.join(cwd, 'b.txt') }], rawInput: { Path: '/etc/hosts' } }),
      ).toBe('prompt')
    })

    it('asks for commands, deletes and moves', () => {
      expect(decide(command)).toBe('prompt')
      expect(decide({ kind: 'delete', rawInput: { Path: path.join(cwd, 'b.txt') } })).toBe('prompt')
      expect(decide({ kind: 'move', rawInput: { Path: path.join(cwd, 'b.txt') } })).toBe('prompt')
    })
  })
})

describe('acpSecurityWarning', () => {
  const opt = (w: unknown) => ({ _meta: { 'agy.security.warning': w } })

  it('reads the message, else the title, from any option', () => {
    expect(acpSecurityWarning([{}, opt({ message: ' Runs network commands ', title: 'T' })])).toBe(
      'Runs network commands',
    )
    expect(acpSecurityWarning([opt({ title: 'Shell access' })])).toBe('Shell access')
    expect(acpSecurityWarning([{}, { _meta: null }, opt('text'), opt({ message: '' })])).toBeUndefined()
  })

  it('cuts a long warning to 512 characters', () => {
    const text = acpSecurityWarning([opt({ message: 'x'.repeat(600) })])!
    expect(text).toHaveLength(512)
    expect(text.endsWith('...')).toBe(true)
  })
})
