import { useMemo, useRef } from 'react'
import { Popover, PopoverAnchor, PopoverContent } from '../ui/popover'
import { useLayoutStore } from '../../stores/layout-store'
import { createRendererLogger } from '../../logger'
import type { FileMention } from '@shared/tool-results'
import { isHtmlPreviewPath } from '@shared/html-preview'
import { opensInViewer } from '@shared/local-file-link'
import { chatFilesAreLocal, openChatFile, openLocalPath, showInFolderLabel } from '../../services/chat-file-link'
import { resolveMentionPath } from './file-mention'

const log = createRendererLogger('chat:file-mention')

interface FileMentionMenuProps {
  mention: FileMention | null
  /** Finds the chip now: a streaming commit replaces the node the menu opened from. */
  findAnchor: () => HTMLElement | null
  cwd?: string
  /** The chat of an agent's reply, whose files may open outside the editor. */
  sessionId?: string
  onClose: () => void
}

interface MenuItem {
  label: string
  run: () => void
}

/** What to do with a file chip, or a right-clicked file link, in chat prose. */
export function FileMentionMenu({ mention, findAnchor, cwd, sessionId, onClose }: FileMentionMenuProps) {
  const interactedOutsideRef = useRef(false)
  const anchorRef = useMemo(
    () => ({
      current: {
        getBoundingClientRect: () => findAnchor()?.getBoundingClientRect() ?? new DOMRect(),
      },
    }),
    [findAnchor],
  )

  const items = useMemo<MenuItem[]>(() => {
    if (!mention) return []
    const path = resolveMentionPath(mention.path, cwd)
    const showInFolder = showInFolderLabel()
    const local = showInFolder !== null && sessionId !== undefined && chatFilesAreLocal(sessionId)
    const list: MenuItem[] = []
    // The path as written: only then may a bare name be looked up below the chat's folder.
    if (local && (opensInViewer(path) || isHtmlPreviewPath(path))) {
      list.push({ label: 'Open', run: () => void openChatFile(mention.path, sessionId, cwd) })
    }
    list.push({
      label: 'Open in editor',
      run: () => {
        const range = mention.line !== undefined ? { start: mention.line, end: mention.endLine ?? mention.line } : null
        useLayoutStore.getState().openInViewer(path, range)
      },
    })
    if (local) {
      list.push({ label: showInFolder, run: () => void openLocalPath(mention.path, cwd, true) })
    }
    if (typeof navigator.clipboard?.writeText === 'function') {
      list.push({
        label: 'Copy path',
        run: () => {
          navigator.clipboard.writeText(path).catch((error: unknown) => log.warn('copy path failed', error))
        },
      })
    }
    return list
  }, [mention, cwd, sessionId])

  return (
    <Popover
      open={mention !== null && items.length > 0}
      onOpenChange={(next) => {
        if (!next) onClose()
      }}
    >
      <PopoverAnchor virtualRef={anchorRef} />
      <PopoverContent
        align="start"
        sideOffset={4}
        updatePositionStrategy="always"
        aria-label="File actions"
        onOpenAutoFocus={() => {
          interactedOutsideRef.current = false
        }}
        onInteractOutside={(event) => {
          // The chip toggles the menu itself on click.
          if (event.target instanceof Node && findAnchor()?.contains(event.target)) event.preventDefault()
          else interactedOutsideRef.current = true
        }}
        // The chip lives in rendered markdown, not a Popover.Trigger: return focus by hand.
        onCloseAutoFocus={(event) => {
          event.preventDefault()
          if (!interactedOutsideRef.current) findAnchor()?.focus({ preventScroll: true })
        }}
        className="sb-floating-surface z-[1200] min-w-[160px] overflow-hidden rounded-[6px] border border-[var(--border)] py-[4px] shadow-[0_10px_30px_rgba(0,0,0,0.35)]"
      >
        {items.map((item) => (
          <button
            key={item.label}
            type="button"
            onClick={() => {
              item.run()
              onClose()
            }}
            className="flex w-full cursor-pointer items-center border-0 bg-transparent px-[12px] py-[6px] text-left text-[12px] text-[var(--text-primary)] outline-none hover:bg-[var(--bg-hover)] focus-visible:bg-[var(--bg-hover)]"
          >
            {item.label}
          </button>
        ))}
      </PopoverContent>
    </Popover>
  )
}
