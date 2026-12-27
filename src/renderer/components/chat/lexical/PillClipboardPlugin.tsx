/** Copy, cut and paste of composer text with chips, and mouse selection that starts on a chip or a line's first chip. */
import { useLexicalComposerContext } from '@lexical/react/LexicalComposerContext'
import {
  $addUpdateTag,
  $createLineBreakNode,
  $createTextNode,
  $getSelection,
  $insertNodes,
  $isNodeSelection,
  $isRangeSelection,
  CLICK_COMMAND,
  COMMAND_PRIORITY_LOW,
  COPY_COMMAND,
  CUT_COMMAND,
  CUT_TAG,
  mergeRegister,
  PASTE_COMMAND,
  PASTE_TAG,
  type LexicalNode,
} from 'lexical'
import { useEffect, useRef } from 'react'
import type { DraftPill } from '../../../stores/draft-store'
import { parseBodyToSegments } from '../../../services/chat-input-body'
import {
  parseCopiedPills,
  PILL_CLIPBOARD_TYPE,
  readableBody,
  withFreshIds,
  type CopiedPills,
} from '../../../services/pill-clipboard'
import { $createPillNode, $isPillNode } from './PillNode'

function clipboardOf(event: unknown): DataTransfer | null {
  return event instanceof ClipboardEvent ? event.clipboardData : null
}

/**
 * With a chip selected on its own, Lexical stops the browser's copy and passes on
 * only the key press, so this raises the copy event itself. The browser refuses
 * a copy with no text selected unless `beforecopy` is prevented.
 */
function copyEventFromKey(write: (event: ClipboardEvent) => void): boolean {
  let written = false
  const allow = (event: Event): void => event.preventDefault()
  const onCopy = (event: ClipboardEvent): void => {
    event.stopImmediatePropagation()
    write(event)
    written = true
  }
  window.addEventListener('beforecopy', allow, true)
  window.addEventListener('copy', onCopy, true)
  document.execCommand('copy')
  window.removeEventListener('beforecopy', allow, true)
  window.removeEventListener('copy', onCopy, true)
  return written
}

/** Puts the selection on the clipboard when it holds a chip. False leaves it to the plain-text default. */
function $copyPills(event: unknown, pillOf: (id: string) => Partial<DraftPill> | undefined): boolean {
  const selection = $getSelection()
  if (!selection) return false
  const nodes = selection.getNodes().filter($isPillNode)
  if (nodes.length === 0 || ($isRangeSelection(selection) && selection.isCollapsed())) return false
  const body = selection.getTextContent()
  const pills = nodes
    .filter((node) => body.includes(node.getTextContent()))
    .map((node): DraftPill => {
      const id = node.getPillId()
      const { attached: _attached, ...stored } = pillOf(id) ?? {}
      return { content: '', ...stored, id, label: node.getLabel(), kind: node.getKindValue() }
    })
  if (pills.length === 0) return false
  const write = (copy: ClipboardEvent): void => {
    copy.preventDefault()
    copy.clipboardData?.setData('text/plain', readableBody(body, pills))
    copy.clipboardData?.setData(PILL_CLIPBOARD_TYPE, JSON.stringify({ body, pills } satisfies CopiedPills))
  }
  if (event instanceof KeyboardEvent) return copyEventFromKey(write)
  if (!clipboardOf(event)) return false
  write(event as ClipboardEvent)
  return true
}

function $removeSelected(): void {
  const selection = $getSelection()
  if ($isRangeSelection(selection)) selection.removeText()
  else if ($isNodeSelection(selection)) {
    const nodes = selection.getNodes()
    nodes[0]?.selectPrevious()
    for (const node of nodes) node.remove()
  }
}

function $insertBody({ body, pills }: CopiedPills): void {
  const byId = new Map(pills.map((p) => [p.id, p]))
  const nodes: LexicalNode[] = []
  for (const seg of parseBodyToSegments(body)) {
    if (seg.type === 'pill') {
      const pill = byId.get(seg.id)
      if (pill) nodes.push($createPillNode(pill.id, pill.label, pill.kind))
      continue
    }
    seg.text.split('\n').forEach((line, i) => {
      if (i > 0) nodes.push($createLineBreakNode())
      if (line) nodes.push($createTextNode(line))
    })
  }
  const selection = $getSelection()
  if ($isNodeSelection(selection)) selection.getNodes().at(-1)?.selectNext(0, 0)
  if (nodes.length > 0) $insertNodes(nodes)
}

export function PillClipboardPlugin({
  pillOf,
  onPastePills,
}: {
  pillOf: (id: string) => Partial<DraftPill> | undefined
  /** Stores the pasted chips' text, before the chips are inserted. */
  onPastePills?: (pills: DraftPill[]) => void
}): null {
  const [editor] = useLexicalComposerContext()
  // Refs, so the commands register once and keep their order.
  const pillOfRef = useRef(pillOf)
  pillOfRef.current = pillOf
  const onPasteRef = useRef(onPastePills)
  onPasteRef.current = onPastePills
  useEffect(
    () =>
      mergeRegister(
        editor.registerCommand(
          COPY_COMMAND,
          (event) => $copyPills(event, (id) => pillOfRef.current(id)),
          COMMAND_PRIORITY_LOW,
        ),
        editor.registerCommand(
          CUT_COMMAND,
          (event) => {
            if (!$copyPills(event, (id) => pillOfRef.current(id))) return false
            $addUpdateTag(CUT_TAG)
            // The text the chips stand for stays in the draft store, so an undo brings them back whole.
            $removeSelected()
            return true
          },
          COMMAND_PRIORITY_LOW,
        ),
        editor.registerCommand(
          PASTE_COMMAND,
          (event) => {
            const clipboard = clipboardOf(event)
            const copied = parseCopiedPills(clipboard?.getData(PILL_CLIPBOARD_TYPE) || 'null')
            if (!copied || !onPasteRef.current) return false
            event.preventDefault()
            const fresh = withFreshIds(copied, () => crypto.randomUUID())
            onPasteRef.current(fresh.pills)
            $addUpdateTag(PASTE_TAG)
            $insertBody(fresh)
            return true
          },
          COMMAND_PRIORITY_LOW,
        ),
      ),
    [editor],
  )
  return null
}

/** The pointer travel that turns a press on a chip from a click into a selection. */
const DRAG_PX = 4

/**
 * A chip is not selectable text, so the browser starts no selection from a
 * press on it, and a triple click leaves out a chip that starts the line.
 * ponytail: a drag from a chip does not scroll the box at its edge.
 */
export function PillMouseSelectPlugin({ $selectLine }: { $selectLine: () => void }): null {
  const [editor] = useLexicalComposerContext()
  useEffect(() => {
    let stopDrag = (): void => {}
    const onPointerDown = (down: PointerEvent): void => {
      stopDrag()
      const target = down.target instanceof Element ? down.target : null
      if (down.button !== 0 || down.shiftKey || target?.closest('[data-pill-remove]')) return
      const chip = target?.closest('[data-pill-chip]')
      const box = chip?.closest('[data-lexical-decorator]') ?? chip?.parentElement
      const parent = box?.parentNode
      if (!chip || !box || !parent) return
      let dragged = false
      const onMove = (move: PointerEvent): void => {
        if (!dragged && Math.hypot(move.clientX - down.clientX, move.clientY - down.clientY) < DRAG_PX) return
        if (!dragged) editor.getRootElement()?.focus({ preventScroll: true })
        dragged = true
        const index = Array.prototype.indexOf.call(parent.childNodes, box)
        const at = document.caretPositionFromPoint(move.clientX, move.clientY)
        const root = editor.getRootElement()
        if (index < 0 || !at || !root?.contains(at.offsetNode)) return
        // A point on a chip means the side of it the drag comes from is taken in whole.
        const over = (at.offsetNode instanceof Element ? at.offsetNode : at.offsetNode.parentElement)?.closest(
          '[data-lexical-decorator]',
        )
        const chipRange = document.createRange()
        chipRange.selectNode(box)
        const backward = over !== box && chipRange.comparePoint(at.offsetNode, at.offset) < 0
        let node: Node = at.offsetNode
        let offset = at.offset
        if (over?.parentNode) {
          node = over.parentNode
          offset = Array.prototype.indexOf.call(node.childNodes, over) + (backward ? 0 : 1)
        }
        window.getSelection()?.setBaseAndExtent(parent, backward ? index + 1 : index, node, offset)
      }
      const onUp = (): void => {
        stopDrag()
        if (!dragged) return
        // The drag's own click would open the chip's viewer.
        const swallow = (click: MouseEvent): void => click.stopPropagation()
        window.addEventListener('click', swallow, { capture: true, once: true })
        setTimeout(() => window.removeEventListener('click', swallow, true), 0)
      }
      stopDrag = () => {
        window.removeEventListener('pointermove', onMove)
        window.removeEventListener('pointerup', onUp)
        window.removeEventListener('pointercancel', stopDrag)
      }
      window.addEventListener('pointermove', onMove)
      window.addEventListener('pointerup', onUp)
      window.addEventListener('pointercancel', stopDrag)
    }
    return mergeRegister(
      () => stopDrag(),
      editor.registerRootListener((root, previous) => {
        previous?.removeEventListener('pointerdown', onPointerDown)
        root?.addEventListener('pointerdown', onPointerDown)
      }),
      editor.registerCommand(
        CLICK_COMMAND,
        (event) => {
          const onChip = event.target instanceof Element && event.target.closest('[data-pill-chip]')
          if (event.detail === 3 && !onChip) $selectLine()
          return false
        },
        COMMAND_PRIORITY_LOW,
      ),
    )
  }, [editor, $selectLine])
  return null
}
