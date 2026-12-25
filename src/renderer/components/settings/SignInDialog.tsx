/**
 * Signs an account in without leaving the app: a terminal that runs the
 * agent's own login command. The shell exits only when the login worked
 * (`loginTerminalCommand`), and that closes the dialog; a failed login stays
 * on screen until the user cancels it. Minimized, the terminal keeps running
 * behind a small pill.
 */
import { useEffect, useRef, useState } from 'react'
import {
  attachToContainer,
  destroyTerminal,
  focusTerminal,
  getOrCreateTerminal,
} from '../../services/terminal-registry'
import { endSignIn, minimizeSignIn, useSignInStore, type SignInJob } from '../../stores/sign-in-store'
import { CloseIcon, MinimizeIcon } from '../context/panel-icons'
import { Button } from '../ui/button'
import { Dialog, DialogContent, DialogDescription, DialogTitle } from '../ui/dialog'

const DONE_MS = 4000

/** Its own component: the dialog's content mounts after the dialog does, so an effect up there finds no container. */
function LoginTerminal({ id }: { id: string }) {
  const container = useRef<HTMLDivElement>(null)
  useEffect(() => {
    if (!container.current) return
    attachToContainer(id, container.current)
    const frame = requestAnimationFrame(() => focusTerminal(id))
    return () => cancelAnimationFrame(frame)
  }, [id])
  return (
    <div
      ref={container}
      className="h-[300px] overflow-hidden rounded-[6px] border border-border bg-[var(--terminal-bg)] p-2"
    />
  )
}

function SignInJobView({ job }: { job: SignInJob }) {
  const { command, name, minimized } = job
  const [terminalId, setTerminalId] = useState<string | null>(null)

  useEffect(() => {
    // A new id per mount: StrictMode mounts twice, and the first terminal's
    // late exit must not end the second one.
    const id = `sign-in-${crypto.randomUUID()}`
    getOrCreateTerminal(id, undefined, command)
    setTerminalId(id)
    const removeExit = window.api.terminal.onExit((ptyId, exitCode) => {
      if (ptyId === id) endSignIn(command, exitCode === 0)
    })
    return () => {
      removeExit()
      destroyTerminal(id)
    }
  }, [command])

  const cancel = () => endSignIn(command, false)

  if (minimized)
    return (
      <div
        className="sb-glass-toast pointer-events-auto flex items-center gap-2 rounded-[12px] py-2 pr-2 pl-3.5"
        // Settings under it reads a click that reaches the document as one outside it, and closes.
        onPointerDown={(event) => event.stopPropagation()}
      >
        <span className="min-w-0 truncate text-[12.5px]" role="status">
          Signing in to {name}
        </span>
        <Button variant="outline" size="sm" onClick={() => minimizeSignIn(command, false)}>
          Open
        </Button>
        <Button variant="ghost" size="sm" onClick={cancel}>
          Cancel
        </Button>
      </div>
    )
  return (
    // A click outside or Escape minimizes: the login goes on in the browser, where a stray click must not end it.
    <Dialog open onOpenChange={(open) => !open && minimizeSignIn(command, true)}>
      <DialogContent
        data-testid="sign-in-dialog"
        overlayClassName="z-[1100] bg-[rgba(0,0,0,0.55)]"
        className="sb-floating-surface inset-x-0 top-[12vh] z-[1100] mx-auto flex w-[min(720px,92vw)] flex-col gap-3 rounded-[10px] border border-border p-5 text-[13px] text-foreground"
        onOpenAutoFocus={(event) => event.preventDefault()}
      >
        <div className="flex items-center gap-1">
          <DialogTitle className="m-0 min-w-0 flex-1 truncate text-[14px] font-[600]">Sign in to {name}</DialogTitle>
          <Button
            variant="ghost"
            size="icon"
            className="size-[26px] text-[var(--text-secondary)]"
            aria-label="Minimize"
            title="Minimize"
            onClick={() => minimizeSignIn(command, true)}
          >
            <MinimizeIcon />
          </Button>
          <Button
            variant="ghost"
            size="icon"
            className="size-[26px] text-[var(--text-secondary)]"
            aria-label="Cancel sign-in"
            title="Cancel sign-in"
            onClick={cancel}
          >
            <CloseIcon />
          </Button>
        </div>
        <DialogDescription className="m-0 text-[12.5px] text-[var(--text-secondary)]">
          Your browser opens the sign-in page. Choose the account you want for {name}. This window closes when you are
          signed in. You can minimize it and keep working.
        </DialogDescription>
        {terminalId && <LoginTerminal id={terminalId} />}
      </DialogContent>
    </Dialog>
  )
}

/** Mounted once in App. */
export function SignInHost() {
  const { jobs, signedIn } = useSignInStore()
  useEffect(() => {
    if (!signedIn) return
    const timer = setTimeout(() => useSignInStore.setState({ signedIn: null }), DONE_MS)
    return () => clearTimeout(timer)
  }, [signedIn])
  return (
    <div
      data-sign-in-pills
      className="pointer-events-none fixed right-4 bottom-[92px] z-[1050] flex max-w-[360px] flex-col items-end gap-2 text-[var(--text-primary)]"
    >
      {jobs.map((job) => (
        <SignInJobView key={job.command} job={job} />
      ))}
      {signedIn && (
        <div className="sb-glass-toast rounded-[12px] px-3.5 py-2.5 text-[12.5px]" role="status">
          Signed in to {signedIn}
        </div>
      )}
    </div>
  )
}
