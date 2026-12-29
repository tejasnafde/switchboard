/**
 * A part of a message a hold picks as one. `name` is its chip and the first
 * line the agent reads, `source` the Markdown it was written as, `imageUrl` a
 * picture to attach again. Same names and text as Android's `HeldPart`.
 */
import type { VisualKind } from '@shared/chat-visuals'
import type { Block } from './markdown'

export interface HeldPart {
  name: string
  source?: string
  imageUrl?: string
}

const counted = (name: string, count: number, unit: string): string =>
  `${name}, ${count} ${unit}${count === 1 ? '' : 's'}`

/** `source` in a fence longer than any run of backticks in it. */
function fenced(language: string, source: string): string {
  const longest = Math.max(0, ...(source.match(/`+/g) ?? []).map((run) => run.length))
  const fence = '`'.repeat(Math.max(3, longest + 1))
  return `${fence}${language}\n${source}\n${fence}`
}

export const heldTable = (block: Extract<Block, { kind: 'table' }>): HeldPart => ({
  name: counted('Table', block.rows.length, 'row'),
  source: block.source,
})

export const heldCode = (block: Extract<Block, { kind: 'code' }>): HeldPart => ({
  name: counted('Code', block.text.split('\n').length, 'line'),
  source: fenced(block.lang ?? '', block.text),
})

export const heldVisual = (kind: VisualKind, source: string): HeldPart => ({
  name: kind === 'mermaid' ? 'Diagram' : 'Chart',
  source: fenced(kind, source),
})

export function heldText(part: HeldPart): string {
  return part.source === undefined ? part.name : `${part.name}\n\n${part.source}`
}
