// @vitest-environment jsdom
import mermaid from 'mermaid'
import { describe, expect, it } from 'vitest'
import { escapeLabelAngles, renameReservedIds } from '../../src/renderer/components/chat/visuals/flowchart-source'

const parses = async (source: string): Promise<boolean> =>
  Boolean(await mermaid.parse(source, { suppressErrors: true }))

const WORDS = 'call end click style class classDef linkStyle graph flowchart subgraph href interpolate _self'.split(' ')

describe('renameReservedIds', () => {
  it.each(WORDS)('makes a flowchart with the node id "%s" parse', async (word) => {
    const labelled = `flowchart TD\n  subgraph ui["src · NEW"]\n    ${word}["${word}() -> void"]\n  end\n  a -->|"1 · n: number"| ${word}\n  ${word} -->|"2 · x"| b`
    const bare = `flowchart TD\n  a --> ${word}\n  a & ${word} --> b;`
    for (const source of [labelled, bare]) {
      expect(await parses(source)).toBe(false)
      expect(await parses(renameReservedIds(source))).toBe(true)
    }
  })

  it('keeps labels, comments and the end of a subgraph', () => {
    expect(
      renameReservedIds(
        'flowchart TD\n  subgraph s["a --> call"]\n    call["call me"]\n  end\n  %% a --> call\n  a -->|call| call\n  a -- call me --> b\n  style call fill:#fff',
      ),
    ).toBe(
      'flowchart TD\n  subgraph s["a --> call"]\n    call_["call me"]\n  end\n  %% a --> call\n  a -->|call| call_\n  a -- call me --> b\n  style call_ fill:#fff',
    )
  })

  it('shows the original word on a node without a label, and avoids a taken id', () => {
    expect(renameReservedIds('graph TD\n  a --> end\n  end --> end_')).toBe(
      'graph TD\n  a --> end__["end"]\n  end__ --> end_',
    )
  })

  it('renames an id inside a class list, and looks for labels only in node declarations', async () => {
    const out = renameReservedIds('flowchart TD\n  %% end[x]\n  a --> end\n  classDef hot fill:#f00\n  class a,end hot')
    expect(out).toBe('flowchart TD\n  %% end[x]\n  a --> end_["end"]\n  classDef hot fill:#f00\n  class a,end_ hot')
    expect(await parses(out)).toBe(true)
  })

  it('keeps a quoted label that holds a style line', () => {
    expect(renameReservedIds('flowchart TD\n  a["x\nstyle end fill:red"]\n  b --> end')).toBe(
      'flowchart TD\n  a["x\nstyle end fill:red"]\n  b --> end_["end"]',
    )
  })

  it('leaves ordinary flowcharts and other diagram types alone', () => {
    for (const source of [
      'flowchart TD\n  subgraph x\n    recall --> callNode\n  end\n  linkStyle default stroke:#fff\n  classDef hot fill:#f00\n  class recall hot',
      'sequenceDiagram\n  loop x\n    a-->>call: hi\n  end',
    ])
      expect(renameReservedIds(source)).toBe(source)
  })
})

describe('escapeLabelAngles', () => {
  it('keeps arrows and generics in labels, and leaves links, line breaks and comments', async () => {
    const out = escapeLabelAngles(
      'flowchart TD\n  a["f(r) -> Promise<void><br/>x"] -->|"n: Map<string, X>"| b[p -> q]\n  %% "a > b"\n  b --> c>flag]',
    )
    expect(out).toBe(
      'flowchart TD\n  a["f(r) -#gt; Promise#lt;void#gt;<br/>x"] -->|"n: Map#lt;string, X#gt;"| b[p -#gt; q]\n  %% "a > b"\n  b --> c>flag]',
    )
    expect(await parses(out)).toBe(true)
  })

  it('leaves the settings block before the diagram alone', () => {
    const head = '---\ntitle: "A > B"\n---\nflowchart TD\n  '
    expect(escapeLabelAngles(`${head}a["x > y"]`)).toBe(`${head}a["x #gt; y"]`)
  })

  it('leaves other diagram types alone', () => {
    const source = 'sequenceDiagram\n  a->>b: "x > y"'
    expect(escapeLabelAngles(source)).toBe(source)
  })
})
