import { Button } from '../ui/button'
import { ArrowUpIcon } from './chat-icons'

interface ComposerSendButtonProps {
  running: boolean
  empty: boolean
  disabled: boolean
  submitting: boolean
  canSend: boolean
  label: string
  tooltip: string
  onSend: () => void
  onStop?: () => void
}

export function ComposerSendButton({
  running,
  empty,
  disabled,
  submitting,
  canSend,
  label,
  tooltip,
  onSend,
  onStop,
}: ComposerSendButtonProps) {
  const stop = running && empty && !!onStop
  return (
    <Button
      size="icon-round"
      onClick={(event) => {
        if (event.detail > 1) return
        if (stop) onStop?.()
        else onSend()
      }}
      onKeyDown={(event) => {
        if (event.repeat && (event.key === 'Enter' || event.key === ' ')) event.preventDefault()
      }}
      disabled={disabled || submitting || (!stop && !canSend)}
      aria-label={stop ? 'Stop' : label}
      title={stop ? 'Stop the current turn (⌘⌫)' : tooltip}
    >
      {stop ? <span aria-hidden className="size-[10px] rounded-[1px] bg-current" /> : <ArrowUpIcon />}
    </Button>
  )
}
