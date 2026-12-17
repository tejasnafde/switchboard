import { describe, expect, it } from 'vitest'
import {
  acpSecurityWarning,
  decideAcpPermission,
  isReadOnlyAcpCall,
  isReadOnlyCommand,
} from '../../src/main/provider/acp-read-only'

describe('isReadOnlyCommand', () => {
  it.each([
    'ls',
    'ls -la src',
    'pwd',
    'cat a.txt',
    'head -n 20 README.md',
    'tail -5 log.txt',
    'wc -l a.txt',
    'git status',
    'git status --short',
    'git diff',
    'git diff --stat HEAD~1',
    'git log --oneline -10',
    'git show HEAD',
    'git branch',
    'git branch -a',
    'git rev-parse HEAD',
    'git ls-files',
    'git blame a.ts',
    'git remote -v',
    'rg foo src',
    'grep -rn foo .',
    'find . -name "*.ts"',
    'git log --oneline | head -5',
    'ls && git status',
    'tree -L 2',
  ])('allows %s', (cmd) => {
    expect(isReadOnlyCommand(cmd)).toBe(true)
  })

  it.each([
    '',
    'rm a.txt',
    'rm -rf /',
    'echo hi > a.txt',
    'cat a.txt >> b.txt',
    'ls; rm a.txt',
    'ls && rm a.txt',
    'ls | xargs rm',
    'cat $(which rm)',
    'cat `whoami`',
    'ls &',
    'find . -delete',
    'find . -name x -exec rm {} ;',
    'find . -execdir rm {} +',
    'find . -ok rm {} ;',
    'find . -fprint out.txt',
    'git push',
    'git commit -m x',
    'git checkout main',
    'git branch -D main',
    'git branch new-branch',
    'git remote add x y',
    'git -c core.pager=sh log',
    'git -C /tmp status',
    'git diff --output=x.patch',
    'git fetch',
    'rg --pre sh foo',
    'FOO=1 ls',
    'curl https://example.com',
    'npm install',
    'sed -i s/a/b/ a.txt',
    'cd /tmp && ls',
    'ls\nrm a.txt',
    'constructor',
    'toString',
  ])('asks for %s', (cmd) => {
    expect(isReadOnlyCommand(cmd)).toBe(false)
  })
})

describe('isReadOnlyAcpCall', () => {
  it('allows read, search, fetch and think kinds', () => {
    for (const kind of ['read', 'search', 'fetch', 'think']) expect(isReadOnlyAcpCall({ kind })).toBe(true)
  })

  it('asks for edit, delete, move, other and missing kinds', () => {
    for (const kind of ['edit', 'delete', 'move', 'other', 'switch_mode', undefined, null])
      expect(isReadOnlyAcpCall({ kind, title: 'ls' })).toBe(false)
  })

  it('reads the command from the shapes ACP agents send', () => {
    // Antigravity
    expect(isReadOnlyAcpCall({ kind: 'execute', rawInput: { CommandLine: 'git status' } })).toBe(true)
    // Gemini CLI, OpenCode
    expect(isReadOnlyAcpCall({ kind: 'execute', rawInput: { command: 'ls -la' } })).toBe(true)
    // argv form
    expect(isReadOnlyAcpCall({ kind: 'execute', rawInput: { command: ['git', 'log'] } })).toBe(true)
    expect(isReadOnlyAcpCall({ kind: 'execute', rawInput: { cmd: 'rm x' } })).toBe(false)
  })

  it('never trusts the title alone for an execute call', () => {
    expect(isReadOnlyAcpCall({ kind: 'execute', title: 'ls' })).toBe(false)
    expect(isReadOnlyAcpCall({ kind: 'execute', title: 'ls', rawInput: { CommandLine: 'rm -rf .' } })).toBe(false)
  })
})

describe('decideAcpPermission', () => {
  const ls = { kind: 'execute', title: 'ls', rawInput: { CommandLine: 'ls' } }
  const rm = { kind: 'execute', title: 'rm a.txt', rawInput: { CommandLine: 'rm a.txt' } }
  const read = { kind: 'read', title: 'a.txt' }
  const edit = { kind: 'edit', title: 'File b.txt' }

  it('full access allows everything', () => {
    for (const call of [ls, rm, read, edit]) expect(decideAcpPermission('full-access', call.title, call)).toBe('allow')
  })

  it('auto allows read-only calls and asks for the rest', () => {
    expect(decideAcpPermission('auto', ls.title, ls)).toBe('allow')
    expect(decideAcpPermission('auto', read.title, read)).toBe('allow')
    expect(decideAcpPermission('auto', rm.title, rm)).toBe('prompt')
    expect(decideAcpPermission('auto', edit.title, edit)).toBe('prompt')
  })

  it('sandbox and accept-edits still ask for a read-only command', () => {
    expect(decideAcpPermission('sandbox', ls.title, ls)).toBe('prompt')
    expect(decideAcpPermission('accept-edits', ls.title, ls)).toBe('prompt')
  })

  it('never asks for a file read or search, in any mode', () => {
    const search = { kind: 'search', title: 'foo' }
    for (const mode of ['plan', 'sandbox', 'accept-edits', 'auto', 'full-access'] as const) {
      expect(decideAcpPermission(mode, read.title, read)).toBe('allow')
      expect(decideAcpPermission(mode, search.title, search)).toBe('allow')
    }
  })

  it('plan denies commands and edits, even read-only commands', () => {
    for (const call of [ls, rm, edit]) expect(decideAcpPermission('plan', call.title, call)).toBe('deny')
  })
})

describe('acpSecurityWarning', () => {
  it('reads the message, else the title, from any option', () => {
    const opt = (w: unknown) => ({ _meta: { 'agy.security.warning': w } })
    expect(acpSecurityWarning([{}, opt({ message: ' Runs network commands ', title: 'T' })])).toBe(
      'Runs network commands',
    )
    expect(acpSecurityWarning([opt({ title: 'Shell access' })])).toBe('Shell access')
    expect(acpSecurityWarning([{}, { _meta: null }, opt('text'), opt({ message: '' })])).toBeUndefined()
  })

  it('cuts a long warning to 512 characters', () => {
    const text = acpSecurityWarning([{ _meta: { 'agy.security.warning': { message: 'x'.repeat(600) } } }])!
    expect(text).toHaveLength(512)
    expect(text.endsWith('...')).toBe(true)
  })
})
