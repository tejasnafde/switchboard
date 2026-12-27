/**
 * The composer line of a chat whose account is signed out: Sign in opens the
 * login here, and the message that could not go is sent once it worked. A
 * login done anywhere else (a terminal, Settings) is noticed too. This
 * computer's accounts only: a remote machine's login needs a browser there.
 */
import { useCallback, useEffect, useRef, useState } from 'react'
import { loginShellFor, loginTerminalCommand } from '@shared/provider-auth-format'
import type { AgentType } from '@shared/types'
import { createRendererLogger } from '../../logger'
import { resendFailedDraft } from '../../services/composer-registry'
import { isLocalMachine } from '../../services/machine-accounts'
import type { ComposerNotice } from '../../services/composer-notices'
import { runQueuedTurnAction } from '../../services/queued-turn-actions'
import { accountsFor, useProviderInstanceStore } from '../../stores/provider-instance-store'
import { setSignedOut, useSignedOutStore } from '../../stores/signed-out-store'
import { endSignIn, startSignIn } from '../../stores/sign-in-store'

const log = createRendererLogger('chat:sign-in')
const RECHECK_MS = 15_000
/** Test only looks for these agents' binary; their usage reading knows the login. Each one starts a large CLI. */
const READS_LOGIN_FROM_USAGE: readonly AgentType[] = ['antigravity', 'copilot']
const USAGE_RECHECK_MS = 60_000

/** Null: the check could not tell. */
async function isSignedIn(accountId: string, agentType: AgentType): Promise<boolean | null> {
  if (!READS_LOGIN_FROM_USAGE.includes(agentType)) return (await window.api.providerInstances.test(accountId)).ok
  const { status } = await window.api.providerInstances.usage(accountId, { force: true })
  return status === 'ok' || status === 'not-applicable' ? true : status === 'unauthenticated' ? false : null
}

export function useSignInNotice(
  sessionId: string | null,
  instanceId: string | undefined,
  machineId: string | undefined,
): ComposerNotice | null {
  const signedOut = useSignedOutStore((s) => Boolean(sessionId && s.chats[sessionId]))
  const account = useProviderInstanceStore((s) => accountsFor(s, machineId).instances.find((i) => i.id === instanceId))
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
    // An agent that could not start at all left the message in the composer.
    const failed = !resendFailedDraft(sessionId) && (await runQueuedTurnAction(sessionId, '', 'resume', false)) !== null
    sending.current = false
    // The login can end after the user moved to another chat, which this line must not talk to.
    if (last.current.sessionId === sessionId) setProblem(failed ? 'Signed in. Send your message again.' : null)
    else if (failed) setSignedOut(sessionId, false)
  }, [sessionId])

  useEffect(() => {
    setProblem(null)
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
          endSignIn(command, true)
          void send()
        }
      } catch (err) {
        log.warn('sign-in check failed', err)
      }
    }
    void check()
    const timer = setInterval(
      () => void check(),
      READS_LOGIN_FROM_USAGE.includes(agentType) ? USAGE_RECHECK_MS : RECHECK_MS,
    )
    window.addEventListener('focus', check)
    return () => {
      stopped = true
      clearInterval(timer)
      window.removeEventListener('focus', check)
    }
  }, [shown, accountId, agentType, command, send])

  if (!shown || !account) return null
  return {
    id: 'signed-out',
    priority: 5,
    alert: true,
    text: problem ?? `${account.displayName} is signed out. Your message is sent when you sign in.`,
    actions: [
      {
        label: 'Sign in',
        onClick: () =>
          startSignIn({
            command,
            name: account.displayName,
            caller: `chat:${sessionId}`,
            onDone: (finished) => finished && void send(),
          }),
      },
    ],
  }
}
