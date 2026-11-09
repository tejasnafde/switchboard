import { useMemo, useState } from 'react'
import { PopoverAnchor } from '../ui/popover'
import { Menu, MenuContent, MenuItem, MenuSeparator } from '../ui/menu'
import { openExternalLink } from '../../services/external-link'
import { createRendererLogger } from '../../logger'

const log = createRendererLogger('chat:link-menu')

export interface LinkMenuState {
  x: number
  y: number
  href: string
  /** Text the user had selected at the right-click, if any. */
  selection: string
}

function copy(text: string): void {
  navigator.clipboard.writeText(text).catch((err) => log.warn('copy failed', err))
}

/** Right-click menu for a link in a chat message, anchored at the pointer. */
export function LinkContextMenu({ menu, onClose }: { menu: LinkMenuState; onClose: () => void }) {
  const anchorRef = useMemo(
    () => ({ current: { getBoundingClientRect: () => new DOMRect(menu.x, menu.y, 0, 0) } }),
    [menu.x, menu.y],
  )
  // No Popover.Trigger, so give focus back to whatever had it at the right-click.
  const [returnFocus] = useState(() => document.activeElement as HTMLElement | null)
  const mailAddress = useMemo(() => {
    const url = new URL(menu.href)
    if (url.protocol !== 'mailto:') return null
    try {
      return decodeURIComponent(url.pathname)
    } catch {
      return url.pathname
    }
  }, [menu.href])
  const run = (action: () => void) => () => {
    action()
    onClose()
  }
  return (
    <Menu open onOpenChange={(open) => !open && onClose()}>
      <PopoverAnchor virtualRef={anchorRef} />
      <MenuContent
        align="start"
        side="bottom"
        sideOffset={2}
        aria-label="Link"
        // The menu is a React child of the message row: keep a right-click on it from opening the fork menu.
        onContextMenu={(e) => {
          e.preventDefault()
          e.stopPropagation()
        }}
        onCloseAutoFocus={(e) => {
          e.preventDefault()
          // Leave focus alone when the user moved it, or when a streamed update replaced the element.
          if (returnFocus?.isConnected && document.activeElement === document.body)
            returnFocus.focus({ preventScroll: true })
        }}
      >
        <MenuItem onClick={run(() => openExternalLink(menu.href))}>Open link</MenuItem>
        <MenuItem onClick={run(() => copy(mailAddress ?? menu.href))}>
          {mailAddress ? 'Copy email address' : 'Copy link'}
        </MenuItem>
        {menu.selection && (
          <>
            <MenuSeparator />
            <MenuItem onClick={run(() => copy(menu.selection))}>Copy text</MenuItem>
          </>
        )}
      </MenuContent>
    </Menu>
  )
}
