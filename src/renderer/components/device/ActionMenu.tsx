/** A "..." button whose menu closes when an item is picked. */
import { useState, type ReactNode } from 'react'
import { Menu, MenuContent, MenuTrigger } from '../ui/menu'
import { MoreIcon, deviceIconButton } from './device-icons'

export function ActionMenu({ label, children }: { label: string; children: ReactNode }) {
  const [open, setOpen] = useState(false)
  return (
    <Menu open={open} onOpenChange={setOpen}>
      <MenuTrigger asChild>
        <button type="button" aria-label={label} title={label} className={deviceIconButton}>
          <MoreIcon />
        </button>
      </MenuTrigger>
      <MenuContent
        aria-label={label}
        className="max-w-[270px]"
        onClick={(e) => {
          if ((e.target as Element).closest('[role^="menuitem"]')) setOpen(false)
        }}
      >
        {children}
      </MenuContent>
    </Menu>
  )
}
