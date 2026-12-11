import { describe, expect, it } from 'vitest'
import {
  fileMentionOf,
  parseAnsi,
  parseReadOutput,
  parseSearchOutput,
  toolKindOf,
  toolResultMeta,
} from '../../src/shared/tool-results'

describe('toolKindOf', () => {
  it.each([
    ['Grep', 'search'],
    ['Glob', 'search'],
    ['Read', 'read'],
    ['Bash', 'command'],
    ['Edit', 'edit'],
    ['MultiEdit', 'edit'],
    ['Write', 'write'],
    ['NotebookEdit', 'edit'],
    ['WebFetch', 'web'],
    ['WebSearch', 'web'],
    ['Task', 'agent'],
    ['Agent', 'agent'],
    ['TodoWrite', 'todo'],
    ['shell', 'command'],
    ['local_shell', 'command'],
    ['exec_command', 'command'],
    ['apply_patch', 'edit'],
    ['read_file', 'read'],
    ['list_files', 'search'],
    ['search_files', 'search'],
    ['update_plan', 'todo'],
    ['web_search', 'web'],
    ['read', 'read'],
    ['edit', 'edit'],
    ['delete', 'edit'],
    ['move', 'edit'],
    ['search', 'search'],
    ['execute', 'command'],
    ['think', 'other'],
    ['fetch', 'web'],
    ['other', 'other'],
    ['bash', 'command'],
    ['grep', 'search'],
    ['glob', 'search'],
    ['write', 'write'],
    ['list', 'search'],
    ['webfetch', 'web'],
    ['todowrite', 'todo'],
    ['mcp__switchboard__get_pr_status', 'mcp'],
    ['github:create_issue', 'mcp'],
    ['SomethingElse', 'other'],
  ])('%s is %s', (name, kind) => {
    expect(toolKindOf(name)).toBe(kind)
  })
})

describe('parseSearchOutput', () => {
  it('groups path:line:text hits by file and reads the pattern from input', () => {
    const out = [
      'src/webhooks/billing-sender.ts:12:const retryDelay = 2_000',
      'src/webhooks/billing-sender.ts:38:setTimeout(() => this.deliver(event), retryDelay)',
      'src/webhooks/orders-sender.ts:17:await new Promise((r) => setTimeout(r, 10))',
    ].join('\n')
    const parsed = parseSearchOutput(out, { pattern: 'retryDelay|setTimeout' })
    expect(parsed).toEqual({
      pattern: 'retryDelay|setTimeout',
      matchCount: 3,
      files: [
        {
          path: 'src/webhooks/billing-sender.ts',
          hits: [
            { line: 12, text: 'const retryDelay = 2_000' },
            { line: 38, text: 'setTimeout(() => this.deliver(event), retryDelay)' },
          ],
        },
        {
          path: 'src/webhooks/orders-sender.ts',
          hits: [{ line: 17, text: 'await new Promise((r) => setTimeout(r, 10))' }],
        },
      ],
    })
  })

  it('parses context lines (path-line-text) without counting them as matches', () => {
    const out = ['a/b.ts-11-before', 'a/b.ts:12:match here', 'a/b.ts-13-after', '--', 'c.ts:4:other'].join('\n')
    const parsed = parseSearchOutput(out, { query: 'match' })
    expect(parsed?.matchCount).toBe(2)
    expect(parsed?.pattern).toBe('match')
    expect(parsed?.files.map((f) => f.path)).toEqual(['a/b.ts', 'c.ts'])
    expect(parsed?.files[0].hits).toEqual([{ line: 12, text: 'match here' }])
  })

  it('reads a files_with_matches list with its "Found" header', () => {
    const parsed = parseSearchOutput('Found 3 files\nsrc/a.ts\nsrc/b.ts\nREADME.md\n', { regex: 'x' })
    expect(parsed).toEqual({
      pattern: 'x',
      matchCount: 0,
      files: [
        { path: 'src/a.ts', hits: [] },
        { path: 'src/b.ts', hits: [] },
        { path: 'README.md', hits: [] },
      ],
    })
  })

  it('reads ripgrep heading mode', () => {
    const out = ['src/a.ts', '3:const a = 1', '9:const a2 = 2', '', 'src/b.ts', '1:a()'].join('\n')
    const parsed = parseSearchOutput(out, {})
    expect(parsed?.matchCount).toBe(3)
    expect(parsed?.files).toEqual([
      {
        path: 'src/a.ts',
        hits: [
          { line: 3, text: 'const a = 1' },
          { line: 9, text: 'const a2 = 2' },
        ],
      },
      { path: 'src/b.ts', hits: [{ line: 1, text: 'a()' }] },
    ])
    expect(parsed?.pattern).toBeUndefined()
  })

  it('treats "No matches found" as an empty result', () => {
    expect(parseSearchOutput('No matches found', { pattern: 'x' })).toEqual({ files: [], matchCount: 0, pattern: 'x' })
    expect(parseSearchOutput('No files found', {})).toEqual({ files: [], matchCount: 0 })
  })

  it('keeps Windows drive paths whole', () => {
    const parsed = parseSearchOutput('C:\\repo\\a.ts:4:hit', {})
    expect(parsed?.files[0]).toEqual({ path: 'C:\\repo\\a.ts', hits: [{ line: 4, text: 'hit' }] })
  })

  it('strips ANSI colour from ripgrep output', () => {
    const parsed = parseSearchOutput('\u001b[35msrc/a.ts\u001b[0m:\u001b[32m2\u001b[0m:x', {})
    expect(parsed?.files[0]).toEqual({ path: 'src/a.ts', hits: [{ line: 2, text: 'x' }] })
  })

  it('returns null for prose it cannot read', () => {
    expect(parseSearchOutput('Something went wrong while searching the repository today', {})).toBeNull()
    expect(parseSearchOutput('', {})).toBeNull()
  })
})

describe('parseReadOutput', () => {
  it('reads cat -n with tabs and strips a trailing system reminder', () => {
    const out = '    34\tconst a = 1\n    35\t\n    36\treturn a\n\n<system-reminder>\nbe careful\n</system-reminder>\n'
    expect(parseReadOutput(out, { file_path: '/r/src/a.ts' })).toEqual({
      path: '/r/src/a.ts',
      startLine: 34,
      lines: ['const a = 1', '', 'return a'],
    })
  })

  it('reads the arrow form', () => {
    expect(parseReadOutput('     1→x\n     2→  y', { path: 'a.py' })).toEqual({
      path: 'a.py',
      startLine: 1,
      lines: ['x', '  y'],
    })
  })

  it('reads plain text starting at the input offset', () => {
    expect(parseReadOutput('alpha\nbeta\n', { offset: 10 })).toEqual({ startLine: 10, lines: ['alpha', 'beta'] })
    expect(parseReadOutput('alpha', {})).toEqual({ startLine: 1, lines: ['alpha'] })
  })

  it('returns null for empty output', () => {
    expect(parseReadOutput('  \n', {})).toBeNull()
  })
})

describe('parseAnsi', () => {
  it('splits SGR colour, bold and dim and resets them', () => {
    expect(parseAnsi('a\u001b[31mred\u001b[39m b\u001b[1;92mok\u001b[22m!\u001b[0m\u001b[2mdim\u001b[0m')).toEqual([
      { text: 'a' },
      { text: 'red', fg: 'red' },
      { text: ' b' },
      { text: 'ok', fg: 'green', bold: true },
      { text: '!', fg: 'green' },
      { text: 'dim', dim: true },
    ])
  })

  it('maps black and bright black to gray and the rest by name', () => {
    expect(parseAnsi('\u001b[30ma\u001b[90mb\u001b[33mc\u001b[34md\u001b[35me\u001b[36mf\u001b[37mg')).toEqual([
      { text: 'ab', fg: 'gray' },
      { text: 'c', fg: 'yellow' },
      { text: 'd', fg: 'blue' },
      { text: 'e', fg: 'magenta' },
      { text: 'f', fg: 'cyan' },
      { text: 'g', fg: 'white' },
    ])
  })

  it('strips other escape sequences and skips extended colours', () => {
    expect(parseAnsi('\u001b[2K\u001b[1Gx\u001b]0;title\u0007y\u001b[38;5;196mz\u001b[m')).toEqual([{ text: 'xyz' }])
  })

  it('returns plain text as one segment', () => {
    expect(parseAnsi('hello')).toEqual([{ text: 'hello' }])
    expect(parseAnsi('')).toEqual([])
  })
})

describe('toolResultMeta', () => {
  it('summarises search results', () => {
    const out = 'a.ts:1:x\na.ts:2:x\nb.ts:3:x\nc.ts:4:x\nc.ts:5:x'
    expect(toolResultMeta('Grep', { pattern: 'x' }, out)).toBe('5 matches in 3 files')
    expect(toolResultMeta('Grep', {}, 'a.ts:1:x')).toBe('1 match in 1 file')
    expect(toolResultMeta('Grep', {}, 'Found 1 file\nsrc/a.ts')).toBe('1 file')
    expect(toolResultMeta('Glob', {}, 'src/a.ts\nsrc/b.ts')).toBe('2 files')
    expect(toolResultMeta('Grep', {}, 'No matches found')).toBe('No matches')
    expect(toolResultMeta('Grep', {}, undefined)).toBeNull()
  })

  it('gives a read line range', () => {
    expect(toolResultMeta('Read', { file_path: 'a.ts', offset: 34, limit: 6 }, undefined)).toBe('L34-39')
    const out = '    34\ta\n    35\tb\n    36\tc'
    expect(toolResultMeta('Read', { file_path: 'a.ts', offset: 34, limit: 100 }, out)).toBe('L34-36')
    expect(toolResultMeta('Read', { file_path: 'a.ts', offset: 7, limit: 1 }, undefined)).toBe('L7')
    expect(toolResultMeta('Read', { file_path: 'a.ts' }, '     1\ta\n     2\tb')).toBe('2 lines')
    expect(toolResultMeta('Read', { file_path: 'a.ts' }, undefined)).toBeNull()
  })

  it('reports a non-zero exit for commands', () => {
    expect(toolResultMeta('Bash', { command: 'x' }, 'Exit code 1\nboom', true)).toBe('Exit 1')
    expect(toolResultMeta('shell', { command: 'x' }, 'out\nExit code: 2')).toBe('Exit 2')
    expect(toolResultMeta('Bash', { command: 'x' }, 'Process exited with code 127')).toBe('Exit 127')
    expect(toolResultMeta('Bash', { command: 'x' }, 'Exit code: 0\nfine')).toBeNull()
    expect(toolResultMeta('Bash', { command: 'x' }, 'all good')).toBeNull()
  })

  it('has no meta for other kinds', () => {
    expect(toolResultMeta('Edit', {}, 'ok')).toBeNull()
  })
})

describe('fileMentionOf', () => {
  it.each([
    ['src/main/index.ts', { path: 'src/main/index.ts' }],
    ['src/main/index.ts:42', { path: 'src/main/index.ts', line: 42 }],
    ['src/a.ts:12-20', { path: 'src/a.ts', line: 12, endLine: 20 }],
    ['src/a.ts:12:5', { path: 'src/a.ts', line: 12 }],
    ['/abs/path/file.py#L7', { path: '/abs/path/file.py', line: 7 }],
    ['./x/y.go#L3-L9', { path: './x/y.go', line: 3, endLine: 9 }],
    ['../up/a.rs', { path: '../up/a.rs' }],
    ['~/notes/todo.md', { path: '~/notes/todo.md' }],
    ['package.json', { path: 'package.json' }],
    ['billing-sender.ts:38', { path: 'billing-sender.ts', line: 38 }],
    ['scripts/Dockerfile.dev', { path: 'scripts/Dockerfile.dev' }],
  ])('%s is a file', (text, expected) => {
    expect(fileMentionOf(text)).toEqual(expected)
  })

  it.each([
    'https://example.com/a.ts',
    'www.example.com',
    'retryDelay',
    '1.2.3',
    'v18.2.0',
    'console.log',
    'process.env',
    'useLayoutStore.getState',
    'npm run build',
    'foo(a.ts)',
    'a.ts, b.ts',
    '',
    'src/',
    'mailto:me@example.com',
  ])('%s is not a file', (text) => {
    expect(fileMentionOf(text)).toBeNull()
  })
})
