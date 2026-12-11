/**
 * "Triage an issue" asks which agent to run on before it starts: the composer's
 * agent, account and model picker, preselected with the last pick (the backend
 * remembers it, so the phones start on it too). The chat always runs Supervised.
 *
 * One host (`TriageAgentHost`, in App) serves the palette and Settings > About:
 * each opens it through `runTriage`.
 */
import { useEffect, useState } from 'react'
import { create } from 'zustand'
import {
  DEFAULT_TRIAGE_AGENT,
  TRIAGE_AGENT_SETTING,
  parseTriageAgentChoice,
  type TriageAgentChoice,
} from '@shared/triage'
import { Dialog, DialogContent, DialogDescription, DialogTitle } from './ui/dialog'
import { Button } from './ui/button'
import { UnifiedProviderPicker } from './chat/UnifiedProviderPicker'
import { createRendererLogger } from '../logger'

const log = createRendererLogger('triage:dialog')

/** The choice without empty fields: an absent account or model means the default one. */
function compact(choice: TriageAgentChoice): TriageAgentChoice {
  return {
    agentType: choice.agentType,
    ...(choice.instanceId ? { instanceId: choice.instanceId } : {}),
    ...(choice.model ? { model: choice.model } : {}),
  }
}

function TriageAgentDialog({
  onStart,
  onCancel,
}: {
  onStart: (choice: TriageAgentChoice) => void
  onCancel: () => void
}) {
  const [choice, setChoice] = useState<TriageAgentChoice | null>(null)

  useEffect(() => {
    let live = true
    Promise.resolve(window.api.settings.get(TRIAGE_AGENT_SETTING))
      .then((stored: unknown) => parseTriageAgentChoice(stored))
      .catch((err: unknown) => {
        log.warn('reading the last triage agent failed; Claude is preselected', err)
        return null
      })
      .then((stored) => {
        if (live) setChoice(stored ?? DEFAULT_TRIAGE_AGENT)
      })
    return () => {
      live = false
    }
  }, [])

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) onCancel()
      }}
    >
      {/* Below the picker's popover (z-1200), which opens over it. */}
      <DialogContent
        overlayClassName="z-[1100]"
        className="sb-floating-surface inset-x-0 top-[18vh] z-[1100] mx-auto w-[360px] rounded-[10px] border border-[var(--border-strong)] p-[14px] text-[12px] text-[var(--text-primary)]"
      >
        <DialogTitle className="mb-[4px] text-[13px] font-[500]">Triage an issue</DialogTitle>
        <DialogDescription className="mb-[12px] text-[12px] text-[var(--text-secondary)]">
          Pick the agent that reads the logs and the database. It runs Supervised: every tool call asks first.
        </DialogDescription>
        <div className="min-h-[26px]">
          {choice && (
            <UnifiedProviderPicker
              agentType={choice.agentType}
              // Another agent starts on its own default account and model.
              onAgentTypeChange={(agentType) => setChoice({ agentType })}
              canChangeAgent
              instanceId={choice.instanceId}
              onInstanceChange={(instanceId) => setChoice((c) => c && { ...c, instanceId })}
              model={choice.model ?? ''}
              onModelChange={(model) => setChoice((c) => c && { ...c, model })}
            />
          )}
        </div>
        <div className="mt-[14px] flex justify-end gap-[6px]">
          <Button size="sm" variant="secondary" onClick={onCancel}>
            Cancel
          </Button>
          <Button size="sm" disabled={!choice} onClick={() => choice && onStart(compact(choice))}>
            Start triage
          </Button>
        </div>
      </DialogContent>
    </Dialog>
  )
}

// ---------------------------------------------------------------- host

interface TriageAgentRequest {
  onStart: (choice: TriageAgentChoice) => void
}

const useTriageAgentRequest = create<{ request: TriageAgentRequest | null; opens: number }>(() => ({
  request: null,
  opens: 0,
}))

export function openTriageAgentDialog(request: TriageAgentRequest): void {
  useTriageAgentRequest.setState((s) => ({ request, opens: s.opens + 1 }))
}

export function TriageAgentHost() {
  const { request, opens } = useTriageAgentRequest()
  if (!request) return null
  const close = () => useTriageAgentRequest.setState({ request: null })
  return (
    <TriageAgentDialog
      key={opens}
      onStart={(choice) => {
        close()
        request.onStart(choice)
      }}
      onCancel={close}
    />
  )
}
