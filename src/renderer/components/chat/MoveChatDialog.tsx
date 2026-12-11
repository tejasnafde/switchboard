/**
 * Move a chat to another machine (Labs `multi_device_move`). Asks the chat's
 * own machine (`chat-move:prepare`), which asks the target, so this dialog
 * never talks to the target itself and the bundle never passes through here.
 *
 * Target machine, then the account (confirmed with a Change link when the
 * provider-reported identity matched, else a highlighted picker set to the
 * remembered or default account), the project there, and what moves and
 * stays. Start shows progress until the chat departs, then opens the moved
 * chat. Cancel works while the move waits for a turn.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  ChatMoveChannels,
  moveAccountNeedsPicker,
  type ChatMoveChatStatus,
  type ChatMovePrepareResult,
  type ChatMoveStartRequest,
  type ChatMoveStatus,
  type ChatMoveTargetPrep,
} from '@shared/chat-move'
import { agentLabel, isAgentProvider } from '@shared/types'
import { Dialog, DialogContent, DialogDescription, DialogTitle } from '../ui/dialog'
import { Button } from '../ui/button'
import { Checkbox } from '../ui/checkbox'
import { Combobox } from '../ui/combobox'
import { moveProgressText, moveScope, moveSummary, newMoveId, openMovedChat } from '../../services/chat-move'
import { useMachineStore } from '../../stores/machine-store'
import { createRendererLogger } from '../../logger'

const log = createRendererLogger('chat:move-dialog')

const MODE_LABELS: Record<string, string> = {
  plan: 'Plan',
  sandbox: 'Supervised',
  'accept-edits': 'Accept edits',
  auto: 'Auto',
  'full-access': 'Full access',
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

export interface MoveChatTarget {
  /** The machine the chat is on, as this desktop names it. */
  machineId: string
  conversationId: string
  title: string
}

export function MoveChatDialog({ chat, onClose }: { chat: MoveChatTarget; onClose: () => void }) {
  const invoke = useCallback(
    <T,>(channel: string, ...args: unknown[]) => window.api.routing.invokeOn<T>(chat.machineId, channel, ...args),
    [chat.machineId],
  )
  const sourceName = useMachineStore((s) =>
    chat.machineId === 'local'
      ? 'this computer'
      : (s.remotes.find((m) => m.id === chat.machineId)?.name ?? 'that machine'),
  )
  const [prep, setPrep] = useState<ChatMovePrepareResult | null>(null)
  const [targetId, setTargetId] = useState('')
  const [targetPrep, setTargetPrep] = useState<ChatMoveTargetPrep | null>(null)
  const [targetError, setTargetError] = useState<string | null>(null)
  const [instanceId, setInstanceId] = useState('')
  const [changingAccount, setChangingAccount] = useState(false)
  const [projectPath, setProjectPath] = useState('')
  const [filesStay, setFilesStay] = useState(false)
  const [status, setStatus] = useState<ChatMoveStatus | null>(null)
  const [moveId, setMoveId] = useState(() => newMoveId())
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  // The chat side: what moves, the machines, and an unfinished move to resume watching.
  useEffect(() => {
    let live = true
    invoke<ChatMovePrepareResult>(ChatMoveChannels.PREPARE, { conversationId: chat.conversationId })
      .then((result) => {
        if (!live) return
        setPrep(result)
        if (result.open) {
          setStatus(result.open)
          setMoveId(result.open.moveId)
        }
        const first = result.targets.find((t) => t.connected)
        if (first) setTargetId(first.machineId)
      })
      .catch((err: unknown) => {
        log.warn('preparing the move failed', err)
        if (live) setError(errorText(err))
      })
    return () => {
      live = false
    }
  }, [invoke, chat.conversationId])

  // The target side, asked through the chat's machine.
  useEffect(() => {
    if (!targetId) return
    let live = true
    setTargetPrep(null)
    setTargetError(null)
    invoke<ChatMovePrepareResult>(ChatMoveChannels.PREPARE, {
      conversationId: chat.conversationId,
      targetMachineId: targetId,
    })
      .then((result) => {
        if (!live) return
        const target = result.target
        if (!target || 'error' in target) {
          setTargetError(target && 'error' in target ? target.error : 'The target machine did not answer.')
          return
        }
        setTargetPrep(target)
        setInstanceId(target.pick.kind === 'missing-agent' ? '' : target.pick.instanceId)
        setChangingAccount(false)
        setProjectPath(target.projects.find((p) => p.matches)?.path ?? '')
      })
      .catch((err: unknown) => {
        log.warn('asking the target failed', err)
        if (live) setTargetError(errorText(err))
      })
    return () => {
      live = false
    }
  }, [invoke, chat.conversationId, targetId])

  // Progress: the chat's machine is asked once a second while a move is open.
  const watching = status?.state === 'pending' || status?.state === 'departing'
  useEffect(() => {
    if (!watching) return
    const timer = setInterval(() => {
      invoke<ChatMoveChatStatus>(ChatMoveChannels.STATUS, chat.conversationId)
        .then((s) => {
          if (s.open) setStatus(s.open)
          else if (s.move?.state === 'departed') setStatus((prev) => (prev ? { ...prev, state: 'departed' } : prev))
          else
            setStatus((prev) => (prev ? { ...prev, state: prev.state === 'pending' ? 'cancelled' : 'failed' } : prev))
        })
        .catch((err: unknown) => log.warn('reading the move status failed', err))
    }, 1000)
    return () => clearInterval(timer)
  }, [watching, invoke, chat.conversationId])

  // Done: open the moved chat on the target, then close, once.
  const finished = useRef(false)
  useEffect(() => {
    if (status?.state !== 'departed' || finished.current) return
    finished.current = true
    void (async () => {
      const s = await invoke<ChatMoveChatStatus>(ChatMoveChannels.STATUS, chat.conversationId).catch(() => null)
      const targetConversation = s?.move?.movedTo?.conversationId ?? status.targetConversationId
      if (targetConversation && chat.machineId === 'local') await openMovedChat(targetId, targetConversation)
      onClose()
    })()
  }, [status?.state, status?.targetConversationId, invoke, chat.conversationId, chat.machineId, targetId, onClose])

  const project = targetPrep?.projects.find((p) => p.path === projectPath) ?? null
  const scope = prep ? moveScope(prep, project) : 'conversation'
  const targetName = prep?.targets.find((t) => t.machineId === targetId)?.label ?? ''
  const summary = useMemo(() => (prep ? moveSummary(prep, scope, sourceName) : null), [prep, scope, sourceName])
  const accounts = targetPrep?.accounts.filter((a) => a.enabled && a.agentType === prep?.agentType) ?? []
  const chosen = accounts.find((a) => a.instanceId === instanceId) ?? null
  const agentName = prep && isAgentProvider(prep.agentType) ? agentLabel(prep.agentType) : (prep?.agentType ?? '')
  const missingAgent = targetPrep?.pick.kind === 'missing-agent'
  const needsPicker = targetPrep ? moveAccountNeedsPicker(targetPrep.pick) || changingAccount : false
  const needsFilesConfirm = scope === 'conversation' && prep?.isGit === false
  const startDisabled =
    busy ||
    !prep ||
    prep.blocker !== null ||
    !targetPrep ||
    missingAgent ||
    !chosen ||
    !projectPath ||
    (needsFilesConfirm && !filesStay) ||
    watching

  const start = async () => {
    if (startDisabled || !targetPrep) return
    setBusy(true)
    setError(null)
    try {
      const request: ChatMoveStartRequest = {
        moveId,
        conversationId: chat.conversationId,
        targetMachineId: targetId,
        targetInstanceId: instanceId,
        targetProjectPath: projectPath,
        scope,
      }
      setStatus(await invoke<ChatMoveStatus>(ChatMoveChannels.START, request))
    } catch (err) {
      log.warn('starting the move failed', err)
      setError(errorText(err))
    } finally {
      setBusy(false)
    }
  }

  const cancel = async () => {
    if (!status) return
    try {
      const next = await invoke<ChatMoveStatus | null>(ChatMoveChannels.CANCEL, status.moveId)
      if (next) setStatus(next)
    } catch (err) {
      log.warn('cancelling the move failed', err)
      setError(errorText(err))
    }
  }

  return (
    <Dialog open onOpenChange={(open) => !open && !busy && onClose()}>
      <DialogContent
        data-testid="move-chat-dialog"
        overlayClassName="z-[1300]"
        className="sb-floating-surface inset-x-0 top-[12vh] z-[1300] mx-auto flex max-h-[76vh] w-[min(560px,92vw)] flex-col overflow-hidden rounded-[var(--radius)] border border-[var(--border)]"
      >
        <DialogTitle className="border-b border-[var(--border)] px-[14px] py-[10px] text-[12px] font-[600] text-[var(--text-secondary)]">
          Move "{chat.title}" to another machine
        </DialogTitle>
        <div className="flex min-h-0 flex-1 flex-col gap-[8px] overflow-y-auto px-[14px] py-[10px] text-[12px]">
          {!prep && !error && <div className="text-[var(--text-muted)]">Reading the chat...</div>}
          {prep?.blocker && (
            <div role="alert" className="text-[var(--text-secondary)]">
              {prep.blocker}
            </div>
          )}
          {status ? (
            <div role="status" className="text-[var(--text-secondary)]">
              {moveProgressText(status)}
            </div>
          ) : prep && !prep.blocker && prep.targets.length === 0 ? (
            <DialogDescription className="text-[var(--text-muted)]">
              No other machine is paired with {sourceName}. Pair a laptop in Settings &gt; Devices, then try again.
            </DialogDescription>
          ) : (
            prep &&
            !prep.blocker && (
              <>
                <div className="flex items-center gap-[8px]">
                  <span className="w-[64px] shrink-0 text-[var(--text-secondary)]">Machine</span>
                  <Combobox
                    aria-label="Machine to move the chat to"
                    searchable={false}
                    value={targetId}
                    options={prep.targets.map((t) => ({
                      value: t.machineId,
                      label: t.label,
                      hint: t.connected ? undefined : t.asleep ? 'Asleep' : 'Offline',
                    }))}
                    onValueChange={(id) => {
                      if (prep.targets.find((t) => t.machineId === id)?.connected) setTargetId(id)
                    }}
                  />
                </div>
                {targetError && (
                  <div role="alert" className="text-[var(--text-secondary)]">
                    {targetError}
                  </div>
                )}
                {targetId && !targetPrep && !targetError && (
                  <div className="text-[var(--text-muted)]">Asking {targetName}...</div>
                )}
                {targetPrep && missingAgent && (
                  <div role="alert" className="text-[var(--text-secondary)]">
                    {targetName} has no enabled {agentName} account. Add one in Settings &gt; Accounts there, then move
                    again.
                  </div>
                )}
                {targetPrep && !missingAgent && (
                  <>
                    <div className="flex items-center gap-[8px]">
                      <span className="w-[64px] shrink-0 text-[var(--text-secondary)]">Account</span>
                      {needsPicker ? (
                        <Combobox
                          aria-label={`${agentName} account on ${targetName}`}
                          searchable={false}
                          className="ring-1 ring-[var(--accent)]"
                          value={instanceId}
                          options={accounts.map((a) => ({
                            value: a.instanceId,
                            label: a.displayName,
                            hint: a.identityLabel ?? undefined,
                          }))}
                          onValueChange={setInstanceId}
                        />
                      ) : (
                        <span className="flex items-center gap-[6px] text-[var(--text-primary)]">
                          {chosen?.displayName}
                          <span className="text-[var(--text-muted)]">Matched by {chosen?.identityLabel}</span>
                          <Button variant="ghost" size="sm" onClick={() => setChangingAccount(true)}>
                            Change
                          </Button>
                        </span>
                      )}
                    </div>
                    {needsPicker && targetPrep.pick.kind !== 'matched' && (
                      <div className="text-[var(--text-muted)]">
                        No account on {targetName} reports the same email or organization
                        {prep.identityLabel ? ` (${prep.identityLabel})` : ''}. Pick the one to continue with; it is
                        remembered for this pair of machines.
                      </div>
                    )}
                    {targetPrep.modelNote && <div className="text-[var(--text-muted)]">{targetPrep.modelNote}</div>}
                    <div className="flex items-center gap-[8px]">
                      <span className="w-[64px] shrink-0 text-[var(--text-secondary)]">Project</span>
                      <Combobox
                        aria-label={`Project on ${targetName}`}
                        value={projectPath}
                        placeholder="Pick a project"
                        options={targetPrep.projects.map((p) => ({
                          value: p.path,
                          label: p.name,
                          hint: p.matches ? 'Same repository' : p.path,
                          keywords: [p.path],
                        }))}
                        onValueChange={setProjectPath}
                      />
                    </div>
                    {prep.isGit && !targetPrep.projects.some((p) => p.matches) && (
                      <div className="text-[var(--text-muted)]">
                        This repository is not open on {targetName}. Open it there first with Open on another machine in
                        the project menu, or pick a folder to move the conversation only.
                      </div>
                    )}
                    <div className="text-[var(--text-muted)]">
                      It arrives in {MODE_LABELS[targetPrep.mode] ?? targetPrep.mode} mode
                      {prep.runtimeMode && prep.runtimeMode !== targetPrep.mode
                        ? `, the most ${targetName} allows for a moved chat`
                        : ''}
                      . The agent there starts fresh with the conversation so far.
                    </div>
                    {summary && (
                      <div className="grid grid-cols-2 gap-[8px]">
                        <div>
                          <div className="text-[var(--text-secondary)]">Moves</div>
                          <ul className="m-0 pl-[16px] text-[var(--text-primary)]">
                            {summary.moves.map((line) => (
                              <li key={line}>{line}</li>
                            ))}
                          </ul>
                        </div>
                        <div>
                          <div className="text-[var(--text-secondary)]">Stays on {sourceName}</div>
                          <ul className="m-0 pl-[16px] text-[var(--text-primary)]">
                            {summary.stays.map((line) => (
                              <li key={line}>{line}</li>
                            ))}
                          </ul>
                        </div>
                      </div>
                    )}
                    {needsFilesConfirm && (
                      <label className="flex cursor-pointer items-center gap-[8px]">
                        <Checkbox checked={filesStay} onCheckedChange={(v) => setFilesStay(v === true)} />
                        <span className="text-[var(--text-primary)]">
                          Move the conversation only. This folder is not a git repository, so its files stay on{' '}
                          {sourceName}.
                        </span>
                      </label>
                    )}
                    {prep.running && (
                      <div className="text-[var(--text-muted)]">A turn is running. The move waits for it to end.</div>
                    )}
                  </>
                )}
              </>
            )
          )}
          {error && (
            <div role="alert" className="text-[var(--error)]">
              {error}
            </div>
          )}
        </div>
        <div className="flex justify-end gap-[6px] border-t border-[var(--border)] px-[14px] py-[10px]">
          {status?.state === 'pending' && (
            <Button variant="outline" size="sm" onClick={() => void cancel()}>
              Cancel move
            </Button>
          )}
          <Button variant="outline" size="sm" disabled={busy} onClick={onClose}>
            {watching ? 'Close, keep moving' : 'Close'}
          </Button>
          {status?.state === 'failed' && (
            <Button size="sm" onClick={() => setStatus(null)}>
              Try again
            </Button>
          )}
          {status?.state === 'cancelled' && (
            <Button
              size="sm"
              onClick={() => {
                setStatus(null)
                setMoveId(newMoveId())
              }}
            >
              Start over
            </Button>
          )}
          {!status && (
            <Button size="sm" disabled={startDisabled} onClick={() => void start()}>
              {busy ? 'Starting...' : targetName ? `Move to ${targetName}` : 'Move'}
            </Button>
          )}
        </div>
      </DialogContent>
    </Dialog>
  )
}
