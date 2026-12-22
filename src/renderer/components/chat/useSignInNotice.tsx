/**
 * The composer line of a chat whose account is signed out: Sign in opens the
 * login here, and the message that could not go is sent once it worked. A
 * login done anywhere else (a terminal, Settings) is noticed too. This
 * computer's accounts only: a remote machine's login needs a browser there.
 */
import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react'
import { loginShellFor, loginTerminalCommand } from '@shared/provider-auth-format'
import type { AgentType } from '@shared/types'
import { createRendererLogger } from '../../logger'
import { resendFailedDraft } from '../../services/composer-registry'
import { isLocalMachine } from '../../services/machine-accounts'
import type { ComposerNotice } from '../../services/composer-notices'
import { runQueuedTurnAction } from '../../services/queued-turn-actions'
import { accountsFor, useProviderInstanceStore } from '../../stores/provider-instance-store'
import { setSignedOut, useSignedOutStore } from '../../stores/signed-out-store'
import { SignInDialog } from '../settings/SignInDialog'

const log = createRendererLogger('chat:sign-in')
const RECHECK_MS = 15_000
/** Each check runs `agy`, which unpacks a large bundle. */
const ANTIGRAVITY_RECHECK_MS = 60_000

/** Null: the check could not tell. */
async function isSignedIn(accountId: string, agentType: AgentType): Promise<boolean | null> {
  if (agentType !== 'antigravity') return (await window.api.providerInstances.test(accountId)).ok
  // Test only looks for the agy binary; its usage reading knows the login.
  const { status } = await window.api.providerInstances.usage(accountId, { force: true })
  return status === 'ok' ? true : status === 'unauthenticated' ? false : null
}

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
  const accountId = account?.id
  const agentType = account?.agentType
  const command = account
    ? loginTerminalCommand(account.agentType, account.effectiveOauthDir ?? '', loginShellFor())
    : ''
  const shown = signedOut && isLocalMachine(machineId) && command !== ''

  // Another account for the same chat: the sign-out was the old one's.
  const last = useRef({ sessionId, accountId })
  useEffect(() => {
    const before = last.current
    last.current = { sessionId, accountId }
    if (sessionId && before.sessionId === sessionId && before.accountId && accountId && before.accountId !== accountId)
      setSignedOut(sessionId, false)
  }, [sessionId, accountId])

  const send = useCallback(async () => {
    if (!sessionId || sending.current) return
    sending.current = true
    setOpen(false)
    // An agent that could not start at all left the message in the composer.
    const failed = !resendFailedDraft(sessionId) && (await runQueuedTurnAction(sessionId, '', 'resume', false)) !== null
    sending.current = false
    setProblem(failed ? 'Signed in. Send your message again.' : null)
  }, [sessionId])

  useEffect(() => {
    setProblem(null)
    setOpen(false)
    if (!shown || !accountId || !agentType) return
    // Only a change from signed out to signed in sends. A login the server
    // refuses can still read as signed in, and would be sent again and again.
    let wasOut = false
    let stopped = false
    const check = async () => {
      if (!document.hasFocus()) return
      try {
        const signedIn = await isSignedIn(accountId, agentType)
        if (stopped || signedIn === null) return
        if (!signedIn) wasOut = true
        else if (wasOut) {
          wasOut = false
          void send()
        }
      } catch (err) {
        log.warn('sign-in check failed', err)
      }
    }
    void check()
    const timer = setInterval(() => void check(), agentType === 'antigravity' ? ANTIGRAVITY_RECHECK_MS : RECHECK_MS)
    window.addEventListener('focus', check)
    return () => {
      stopped = true
      clearInterval(timer)
      window.removeEventListener('focus', check)
    }
  }, [shown, accountId, agentType, send])

  if (!shown || !account) return { notice: null, dialog: null }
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
