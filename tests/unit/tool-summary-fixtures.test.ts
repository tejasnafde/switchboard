import { readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { summarizeTool } from '../../src/shared/tool-summary'
import cases from '../fixtures/tool-summary-cases.json'

describe('summarizeTool', () => {
  // Android's ToolSummaryFixturesTest reads the same cases.
  it.each(cases.map((c) => [c.id, c] as const))('%s', (_id, c) => {
    const { title, detail } = summarizeTool(c.toolName, c.input)
    expect({ label: title, detail }).toEqual(c.expected)
  })

  it('has a written title for every tool the Switchboard server offers', () => {
    const root = join(__dirname, '../..')
    const files = [
      ...readdirSync(join(root, 'src/main/mcp')).map((f) => `src/main/mcp/${f}`),
      'src/shared/agent-secret-request.ts',
      'src/shared/visual-preview.ts',
    ].filter((f) => f.endsWith('.ts'))
    const source = files.map((f) => readFileSync(join(root, f), 'utf8')).join('\n')
    const names = [...source.matchAll(/(?:_TOOL(?:_NAME)? = |\n {6}name: )'([a-z]+(?:_[a-z]+)+)'/g)].map((m) => m[1])
    expect(names.length).toBeGreaterThan(30)
    expect(names.filter((name) => summarizeTool(`mcp__switchboard__${name}`, {}).title.includes(' · '))).toEqual([])
  })
})
