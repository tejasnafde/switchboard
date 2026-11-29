// @vitest-environment jsdom
/**
 * A long paste collapsed into a chip: undo right after turns the chip back
 * into the pasted text and tells the host to drop the pill; any other edit
 * first leaves undo to the editor's history.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { act, createElement, createRef } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { $getRoot, $isParagraphNode, UNDO_COMMAND, type LexicalEditor } from 'lexical'
import {
  RichChatTextarea,
  type RichChatTextareaHandle,
} from '../../src/renderer/components/chat/lexical/RichChatTextarea'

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
const pill = { id: 'paste1', kind: 'terminal' as const, label: 'Pasted text (3 lines)', content: text }

let root: Root
let container: HTMLDivElement
let value: string
let removed: string[]
const ref = createRef<RichChatTextareaHandle>()
const onRemoveEvent = (e: Event) => removed.push((e as CustomEvent<{ id: string }>).detail.id)

function editorOf(): LexicalEditor {
  const el = container.querySelector('[contenteditable="true"]') as HTMLElement & { __lexicalEditor?: LexicalEditor }
  if (!el.__lexicalEditor) throw new Error('no editor')
  return el.__lexicalEditor
}

async function collapseAtEnd(): Promise<void> {
  await act(async () => {
    editorOf().update(() => $getRoot().selectEnd(), { discrete: true })
  })
  await act(async () => {
    ref.current!.insertCollapsedPaste(pill, text)
  })
}

async function undo(): Promise<boolean> {
  let handled = false
  await act(async () => {
    handled = editorOf().dispatchCommand(UNDO_COMMAND, undefined)
  })
  return handled
}

beforeEach(async () => {
  value = 'see'
  removed = []
  window.addEventListener('sb-pill-remove', onRemoveEvent)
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
        pillsById: { paste1: pill },
      }),
    ),
  )
})

afterEach(() => {
  act(() => root.unmount())
  container.remove()
  window.removeEventListener('sb-pill-remove', onRemoveEvent)
})

describe('collapsed paste undo', () => {
  it('inserts the chip in place of the text', async () => {
    await collapseAtEnd()
    expect(value).toBe('see [[pill:paste1]] ')
  })

  it('expands the chip back into the pasted text on the next undo', async () => {
    await collapseAtEnd()
    expect(await undo()).toBe(true)
    expect(value).toBe(`see${text}`)
    expect(removed).toEqual(['paste1'])
  })

  it('removes the paste on a second undo, never bringing the chip back', async () => {
    await collapseAtEnd()
    await undo()
    await undo()
    expect(value).toBe('see')
  })

  it('leaves undo to the history after another edit', async () => {
    await collapseAtEnd()
    await act(async () => {
      editorOf().update(
        () => {
          const paragraph = $getRoot().getFirstChild()
          if ($isParagraphNode(paragraph)) paragraph.selectEnd().insertText('x')
        },
        { discrete: true },
      )
    })
    expect(value).toBe('see [[pill:paste1]] x')
    await undo()
    expect(removed).toEqual([])
    expect(value).not.toContain(text)
  })
})
