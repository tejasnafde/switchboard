/**
 * Signs an account in without leaving Settings: a terminal that runs the
 * agent's own login command. The shell exits only when the login worked
 * (`loginTerminalCommand`), and that closes the dialog; a failed login stays
 * on screen until the user closes it.
 */
import { useEffect, useRef } from 'react'
import {
  attachToContainer,
  destroyTerminal,
  focusTerminal,
  getOrCreateTerminal,
} from '../../services/terminal-registry'
import { Button } from '../ui/button'
import { Dialog, DialogContent, DialogDescription, DialogTitle } from '../ui/dialog'

/** Its own component: the dialog's content mounts after the dialog does, so an effect up there finds no container. */
function LoginTerminal({ command, onExit }: { command: string; onExit: (finished: boolean) => void }) {
  const container = useRef<HTMLDivElement>(null)
  const exit = useRef(onExit)
  exit.current = onExit

  useEffect(() => {
    if (!container.current) return
    // A new id per mount: StrictMode mounts twice, and the first terminal's
    // late exit must not end the second one.
    const id = `sign-in-${crypto.randomUUID()}`
    getOrCreateTerminal(id, undefined, command)
    attachToContainer(id, container.current)
    const frame = requestAnimationFrame(() => focusTerminal(id))
    const removeExit = window.api.terminal.onExit((ptyId, exitCode) => {
      if (ptyId === id) exit.current(exitCode === 0)
    })
    return () => {
      cancelAnimationFrame(frame)
      removeExit()
      destroyTerminal(id)
    }
  }, [command])

  return (
    <div
      ref={container}
      className="h-[300px] overflow-hidden rounded-[6px] border border-border bg-[var(--terminal-bg)] p-2"
    />
  )
}

export function SignInDialog({
  name,
  command,
  onClose,
}: {
  name: string
  command: string
  /** `finished` is true when the login command succeeded. */
  onClose: (finished: boolean) => void
}) {
  return (
    <Dialog open onOpenChange={(open) => !open && onClose(false)}>
      <DialogContent
        data-testid="sign-in-dialog"
        overlayClassName="z-[1100] bg-[rgba(0,0,0,0.55)]"
        className="sb-floating-surface inset-x-0 top-[12vh] z-[1100] mx-auto flex w-[min(720px,92vw)] flex-col gap-3 rounded-[10px] border border-border p-5 text-[13px] text-foreground"
        onOpenAutoFocus={(event) => event.preventDefault()}
      >
        <DialogTitle className="m-0 text-[14px] font-[600]">Sign in to {name}</DialogTitle>
        <DialogDescription className="m-0 text-[12.5px] text-[var(--text-secondary)]">
          Your browser opens the sign-in page. Choose the account you want for {name}. This window closes when you are
          signed in.
        </DialogDescription>
        <LoginTerminal command={command} onExit={onClose} />
        <div className="flex justify-end">
          <Button variant="outline" size="sm" onClick={() => onClose(false)}>
            Cancel
          </Button>
        </div>
      </DialogContent>
    </Dialog>
  )
}
