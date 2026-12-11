import { describe, expect, it } from 'vitest'
import { highlightLines, languageOfPath } from '../../src/renderer/components/chat/tool-results/highlight'

describe('languageOfPath', () => {
  it.each([
    ['src/a.ts', 'ts'],
    ['a.TSX', 'ts'],
    ['x.mjs', 'ts'],
    ['main.py', 'py'],
    ['main.go', 'go'],
    ['lib.rs', 'rs'],
    ['A.kt', 'kt'],
    ['A.java', 'java'],
    ['run.sh', 'sh'],
    ['package.json', 'json'],
    ['app.css', 'css'],
    ['README.md', null],
    [undefined, null],
  ])('%s -> %s', (path, lang) => {
    expect(languageOfPath(path)).toBe(lang)
  })
})

describe('highlightLines', () => {
  it('marks keywords, strings, numbers and line comments', () => {
    const [line] = highlightLines(['export const a = "x" + 42 // note'], 'ts')
    expect(line).toEqual([
      { text: 'export', kind: 'keyword' },
      { text: ' ' },
      { text: 'const', kind: 'keyword' },
      { text: ' a = ' },
      { text: '"x"', kind: 'string' },
      { text: ' + ' },
      { text: '42', kind: 'number' },
      { text: ' ' },
      { text: '// note', kind: 'comment' },
    ])
  })

  it('keeps every character, so the text reads back unchanged', () => {
    const src = ['def f(x):', "    return x * 2  # double 'it'", 'print(f"{x}")']
    const out = highlightLines(src, 'py')
    expect(out.map((l) => l.map((t) => t.text).join(''))).toEqual(src)
    expect(out[1].find((t) => t.kind === 'comment')?.text).toBe("# double 'it'")
  })

  it('carries a block comment across lines', () => {
    const out = highlightLines(['a /* start', 'middle', 'end */ b'], 'ts')
    expect(out[0]).toEqual([{ text: 'a ' }, { text: '/* start', kind: 'comment' }])
    expect(out[1]).toEqual([{ text: 'middle', kind: 'comment' }])
    expect(out[2]).toEqual([{ text: 'end */', kind: 'comment' }, { text: ' b' }])
  })

  it('does not take a word inside an identifier as a keyword', () => {
    expect(highlightLines(['constant iffy'], 'ts')[0]).toEqual([{ text: 'constant iffy' }])
  })

  it('leaves unknown languages plain', () => {
    expect(highlightLines(['const x = 1'], null)).toEqual([[{ text: 'const x = 1' }]])
  })

  it('treats a shell $VAR and # comment', () => {
    const [line] = highlightLines(['if [ -n "$X" ]; then echo 1; fi # done'], 'sh')
    expect(line[0]).toEqual({ text: 'if', kind: 'keyword' })
    expect(line[line.length - 1]).toEqual({ text: '# done', kind: 'comment' })
  })
})
