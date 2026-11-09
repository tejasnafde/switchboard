import { useMemo } from 'react'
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
  const run = (action: () => void) => () => {
    action()
    onClose()
  }
  return (
    <Menu open onOpenChange={(open) => !open && onClose()}>
      <PopoverAnchor virtualRef={anchorRef} />
      <MenuContent align="start" side="bottom" sideOffset={2} aria-label="Link">
        <MenuItem onClick={run(() => openExternalLink(menu.href))}>Open link</MenuItem>
        <MenuItem onClick={run(() => copy(menu.href.replace(/^mailto:/i, '')))}>
          {menu.href.toLowerCase().startsWith('mailto:') ? 'Copy email address' : 'Copy link'}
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
