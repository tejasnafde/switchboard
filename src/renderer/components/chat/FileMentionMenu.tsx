import { useMemo, useRef, useState } from 'react'
import { Popover, PopoverAnchor, PopoverContent } from '../ui/popover'
import { useLayoutStore } from '../../stores/layout-store'
import { createRendererLogger } from '../../logger'
import type { FileMention } from '@shared/tool-results'
import { isHtmlPreviewPath } from '@shared/html-preview'
import { opensInViewer } from '@shared/local-file-link'
import {
  chatFilesAreLocal,
  fileNotFound,
  findChatFile,
  openChatFile,
  openLocalPath,
  showInFolderLabel,
} from '../../services/chat-file-link'
import { resolveMentionPath, splitPath } from './file-mention'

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
  /** `path` is where the file is, or null when it was not found. */
  run: (path: string | null) => void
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

  const showInFolder = showInFolderLabel()
  const local = showInFolder !== null && sessionId !== undefined && chatFilesAreLocal(sessionId)
  const [finding, setFinding] = useState(false)
  // The name fits several files: the menu asks which one the action is for.
  const [choice, setChoice] = useState<{ item: MenuItem; paths: string[] } | null>(null)
  const closedRef = useRef(false)
  const close = () => {
    closedRef.current = true
    onClose()
  }

  const items = useMemo<MenuItem[]>(() => {
    if (!mention) return []
    const written = resolveMentionPath(mention.path, cwd)
    const list: MenuItem[] = []
    if (local && (opensInViewer(written) || isHtmlPreviewPath(written))) {
      list.push({
        label: 'Open',
        run: (path) => (path ? void openChatFile(path, sessionId, cwd) : fileNotFound(mention.path)),
      })
    }
    list.push({
      label: 'Open in editor',
      run: (path) => {
        const range = mention.line !== undefined ? { start: mention.line, end: mention.endLine ?? mention.line } : null
        useLayoutStore.getState().openInViewer(path ?? written, range)
      },
    })
    if (local) {
      list.push({
        label: showInFolder,
        run: (path) => (path ? void openLocalPath(path, undefined, true) : fileNotFound(mention.path)),
      })
    }
    if (typeof navigator.clipboard?.writeText === 'function') {
      list.push({
        label: 'Copy path',
        run: (path) => {
          navigator.clipboard.writeText(path ?? written).catch((error: unknown) => log.warn('copy path failed', error))
        },
      })
    }
    return list
  }, [mention, cwd, sessionId, local, showInFolder])

  const pick = async (item: MenuItem) => {
    if (!mention || finding) return
    let paths: string[] = []
    if (local) {
      setFinding(true)
      paths = await findChatFile(mention.path, cwd)
      if (closedRef.current) return
      setFinding(false)
    }
    if (paths.length > 1) {
      setChoice({ item, paths })
      return
    }
    close()
    item.run(paths[0] ?? null)
  }

  const rows = choice
    ? choice.paths.map((path) => ({
        key: path,
        title: path,
        text: cwd && path.startsWith(`${cwd}/`) ? path.slice(cwd.length + 1) : path,
        run: () => {
          close()
          choice.item.run(path)
        },
      }))
    : items.map((item) => ({ key: item.label, title: undefined, text: item.label, run: () => void pick(item) }))

  return (
    <Popover
      open={mention !== null && items.length > 0}
      onOpenChange={(next) => {
        if (!next) close()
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
        {choice && (
          <div className="px-[12px] pt-[4px] pb-[6px] text-[11px] text-[var(--text-muted)]">
            {choice.item.label}: which {splitPath(choice.paths[0]).base}?
          </div>
        )}
        {rows.map((row) => (
          <button
            key={row.key}
            type="button"
            title={row.title}
            disabled={finding}
            onClick={row.run}
            className="flex w-full max-w-[460px] cursor-pointer items-center border-0 bg-transparent px-[12px] py-[6px] text-left text-[12px] [overflow-wrap:anywhere] text-[var(--text-primary)] outline-none hover:bg-[var(--bg-hover)] focus-visible:bg-[var(--bg-hover)] disabled:cursor-progress disabled:opacity-60"
          >
            {row.text}
          </button>
        ))}
      </PopoverContent>
    </Popover>
  )
}
