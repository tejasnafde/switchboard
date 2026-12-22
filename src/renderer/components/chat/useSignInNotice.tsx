/**
 * The composer line of a chat whose account is signed out: Sign in opens the
 * login here, and the message that could not go is sent once it worked. A
 * login done anywhere else (a terminal, Settings) is noticed too. This
 * computer's accounts only: a remote machine's login needs a browser there.
 */
import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react'
import { loginShellFor, loginTerminalCommand } from '@shared/provider-auth-format'
import { createRendererLogger } from '../../logger'
import { isLocalMachine } from '../../services/machine-accounts'
import type { ComposerNotice } from '../../services/composer-notices'
import { runQueuedTurnAction } from '../../services/queued-turn-actions'
import { accountsFor, useProviderInstanceStore } from '../../stores/provider-instance-store'
import { useSignedOutStore } from '../../stores/signed-out-store'
import { SignInDialog } from '../settings/SignInDialog'

const log = createRendererLogger('chat:sign-in')
const RECHECK_MS = 15_000

export function useSignInNotice(
  sessionId: string | null,
  instanceId: string | undefined,
  machineId: string | undefined,
): { notice: ComposerNotice | null; dialog: ReactNode } {
  const signedOut = useSignedOutStore((s) => Boolean(sessionId && s.chats[sessionId]))
  const account = useProviderInstanceStore((s) => accountsFor(s, machineId).instances.find((i) => i.id === instanceId))
  const [open, setOpen] = useState(false)
  const [problem, setProblem] = useState<string | null>(null)
  const sending = useRef(false)
  const shown = signedOut && isLocalMachine(machineId) && account !== undefined
  const accountId = account?.id

  const send = useCallback(async () => {
    if (!sessionId || sending.current) return
    sending.current = true
    const failed = await runQueuedTurnAction(sessionId, '', 'resume', false)
    sending.current = false
    setProblem(failed && 'Signed in. Send your message again.')
  }, [sessionId])

  useEffect(() => {
    setProblem(null)
    setOpen(false)
    if (!shown || !accountId) return
    // Only a change from signed out to signed in sends. A login the server
    // refuses can still read as signed in, and would be sent again and again.
    let wasOut = false
    let stopped = false
    const check = async () => {
      if (!document.hasFocus()) return
      try {
        const { ok } = await window.api.providerInstances.test(accountId)
        if (stopped) return
        if (!ok) wasOut = true
        else if (wasOut) {
          wasOut = false
          void send()
        }
      } catch (err) {
        log.warn('sign-in check failed', err)
      }
    }
    void check()
    const timer = setInterval(() => void check(), RECHECK_MS)
    window.addEventListener('focus', check)
    return () => {
      stopped = true
      clearInterval(timer)
      window.removeEventListener('focus', check)
    }
  }, [shown, accountId, send])

  if (!shown) return { notice: null, dialog: null }
  const command = loginTerminalCommand(account.agentType, account.effectiveOauthDir ?? '', loginShellFor())
  return {
    notice: {
      id: 'signed-out',
      priority: 5,
      alert: true,
      text: problem ?? `${account.displayName} is signed out. Your message is sent when you sign in.`,
      actions: [{ label: 'Sign in', onClick: () => setOpen(true) }],
    },
    dialog: open && (
      <SignInDialog
        name={account.displayName}
        command={command}
        onClose={(finished) => {
          setOpen(false)
          if (finished) void send()
        }}
      />
    ),
  }
}
