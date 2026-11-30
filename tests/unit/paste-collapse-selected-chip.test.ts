// @vitest-environment jsdom
/**
 * A long paste while a chip is selected (Left/Right next to a chip makes a
 * node selection) lands right after that chip. When the selection has no
 * place for a chip, `insertCollapsedPaste` says so and changes nothing, so
 * the host does not keep an orphan pill and the default paste runs.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { act, createElement, createRef } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import {
  $createNodeSelection,
  $getRoot,
  $setSelection,
  PASTE_COMMAND,
  UNDO_COMMAND,
  type LexicalEditor,
  type LexicalNode,
} from 'lexical'
import {
  RichChatTextarea,
  type RichChatTextareaHandle,
} from '../../src/renderer/components/chat/lexical/RichChatTextarea'
import { $isPillNode } from '../../src/renderer/components/chat/lexical/PillNode'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
globalThis.ResizeObserver ??= class {
  observe() {}
  unobserve() {}
  disconnect() {}
} as unknown as typeof ResizeObserver
const emptyRect = () =>
  ({ x: 0, y: 0, width: 0, height: 0, top: 0, left: 0, right: 0, bottom: 0, toJSON: () => ({}) }) as DOMRect
Range.prototype.getBoundingClientRect ??= emptyRect
;(Text.prototype as { getBoundingClientRect?: () => DOMRect }).getBoundingClientRect ??= emptyRect

const text = 'line 1\nline 2\nline 3'
const filePill = { id: 'file1', kind: 'file' as const, label: 'a.ts', content: 'x' }
const pastePill = { id: 'paste1', kind: 'terminal' as const, label: 'Pasted text (3 lines)', content: text }

let root: Root
let container: HTMLDivElement
let value: string
let accepted: boolean[]
const ref = createRef<RichChatTextareaHandle>()

function editorOf(): LexicalEditor {
  const el = container.querySelector('[contenteditable="true"]') as HTMLElement & { __lexicalEditor?: LexicalEditor }
  if (!el.__lexicalEditor) throw new Error('no editor')
  return el.__lexicalEditor
}

function findPill(node: LexicalNode): LexicalNode | null {
  if ($isPillNode(node)) return node
  const children = 'getChildren' in node ? (node as { getChildren: () => LexicalNode[] }).getChildren() : []
  for (const child of children) {
    const found = findPill(child)
    if (found) return found
  }
  return null
}

async function selectChip(): Promise<void> {
  await act(async () => {
    editorOf().update(
      () => {
        const chip = findPill($getRoot())
        if (!chip) throw new Error('no chip')
        const sel = $createNodeSelection()
        sel.add(chip.getKey())
        $setSelection(sel)
      },
      { discrete: true },
    )
  })
}

/** Dispatches a paste the way Cmd+V does; the host collapses it as ChatInput does. */
async function paste(): Promise<boolean> {
  const event = new Event('paste', { cancelable: true }) as ClipboardEvent
  Object.defineProperty(event, 'clipboardData', {
    value: { files: [], items: [], getData: (type: string) => (type === 'text/plain' ? text : '') },
  })
  let handled = false
  await act(async () => {
    handled = editorOf().dispatchCommand(PASTE_COMMAND, event)
  })
  return handled
}

beforeEach(async () => {
  value = 'see [[pill:file1]] tail'
  accepted = []
  container = document.createElement('div')
  document.body.append(container)
  root = createRoot(container)
  await act(async () =>
    root.render(
      createElement(RichChatTextarea, {
        ref,
        value,
        onChange: (next: string) => {
          value = next
        },
        onPasteText: (pasted: string) => {
          const ok = ref.current!.insertCollapsedPaste(pastePill, pasted)
          accepted.push(ok)
          return ok
        },
        pillsById: { file1: filePill, paste1: pastePill },
      }),
    ),
  )
})

afterEach(() => {
  act(() => root.unmount())
  container.remove()
})

describe('collapsed paste with a selected chip', () => {
  it('inserts the paste chip right after the selected chip', async () => {
    await selectChip()
    expect(await paste()).toBe(true)
    expect(accepted).toEqual([true])
    expect(value).toBe('see [[pill:file1]] [[pill:paste1]]  tail')
  })

  it('still expands back into the text on undo', async () => {
    await selectChip()
    await paste()
    await act(async () => {
      editorOf().dispatchCommand(UNDO_COMMAND, undefined)
    })
    expect(value).toBe(`see [[pill:file1]]${text} tail`)
  })

  it('reports false and changes nothing when there is no selection', async () => {
    await act(async () => {
      editorOf().update(() => $setSelection(null), { discrete: true })
    })
    let ok = true
    await act(async () => {
      ok = ref.current!.insertCollapsedPaste(pastePill, text)
    })
    expect(ok).toBe(false)
    expect(value).toBe('see [[pill:file1]] tail')
  })
})
