import type { HubChatRef } from '@shared/hub'
import { Button } from '../ui/button'
import { nudgeChild, openHubChat } from './hub-actions'

/**
 * Sits above an open child's chat input: whose child it is, and that a
 * message typed here goes to the child itself. The hub hears of it in the
 * child's next update.
 */
export function ChildBanner({ parent, child }: { parent: HubChatRef; child: HubChatRef }) {
  return (
    <div
      role="note"
      data-testid="hub-child-banner"
      className="mx-6 mb-2 flex items-center gap-[10px] rounded-[10px] border border-[var(--border)] bg-[var(--bg-secondary)] px-3 py-2 text-[12px] text-[var(--text-secondary)]"
    >
      <span aria-hidden className="size-[10px] shrink-0 rounded-[3px] border-[1.5px] border-[var(--text-secondary)]" />
      <div className="min-w-0 flex-1">
        <b className="font-[600] text-[var(--text-primary)]">
          A child of{' '}
          <button
            type="button"
            className="cursor-pointer border-0 bg-transparent p-0 [font:inherit] text-[var(--accent)] hover:underline"
            onClick={() => void openHubChat(parent, child)}
          >
            {parent.title}
          </button>
          .
        </b>{' '}
        What you send here goes to this chat; the hub sees it in the next update.
      </div>
      <div className="flex shrink-0 gap-[6px]">
        <Button variant="outline" size="sm" onClick={() => void nudgeChild(parent, child)}>
          Message the hub
        </Button>
      </div>
    </div>
  )
}
