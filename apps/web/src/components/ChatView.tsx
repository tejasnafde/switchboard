import { useMemo, useState } from 'react'
import { marked } from 'marked'
import DOMPurify from 'dompurify'
import type { PendingBlockingEvent } from '@shared/pending-requests'
import type { RuntimeMode } from '@shared/provider-events'
import { useWebStore } from '../lib/fleet'
import { buildSandboxedVisualSrcDoc, extractVisualBlocks } from '../lib/sandbox-visual'

function MarkdownBody({ text, theme }: { text: string; theme: 'dark' | 'light' }) {
  const { strippedMarkdown, blocks } = useMemo(() => extractVisualBlocks(text), [text])
  const safeHtml = useMemo(() => {
    const raw = marked.parse(strippedMarkdown, { async: false }) as string
    return DOMPurify.sanitize(raw)
  }, [strippedMarkdown])

  return (
    <div>
      <div className="sb-markdown text-[13.5px] leading-[1.55]" dangerouslySetInnerHTML={{ __html: safeHtml }} />
      {blocks.map((block, idx) => (
        <div key={idx} className="mt-2 overflow-hidden rounded-[8px] border border-[var(--border)]">
          {block.title && (
            <div className="border-b border-[var(--border)] bg-[var(--bg-secondary)] px-3 py-1 text-[11px] font-[500] text-[var(--text-muted)]">
              {block.title}
            </div>
          )}
          <iframe
            title={block.title ?? `visual-${block.kind}`}
            sandbox="allow-scripts"
            srcDoc={buildSandboxedVisualSrcDoc(block, theme)}
            className="h-[280px] w-full border-0 bg-[var(--bg-secondary)]"
          />
        </div>
      ))}
    </div>
  )
}

function PendingCard({ chatKey, evt }: { chatKey: string; evt: PendingBlockingEvent }) {
  const respondApproval = useWebStore((s) => s.respondApproval)
  const answerQuestion = useWebStore((s) => s.answerQuestion)
  const [reply, setReply] = useState('')

  if (evt.type === 'request.opened') {
    const isSecret = Boolean(evt.secretRequest)
    return (
      <div className="rounded-[10px] border border-[var(--border)] bg-[var(--bg-surface)] p-3.5">
        <div className="text-[12.5px] font-[600] text-[var(--text-primary)]">Approval requested: {evt.toolName}</div>
        {evt.detail && (
          <pre className="mt-1.5 max-h-40 overflow-auto rounded bg-[var(--bg-secondary)] p-2 font-mono text-[11.5px] text-[var(--text-secondary)]">
            {evt.detail}
          </pre>
        )}
        <div className="mt-2.5 flex items-center gap-2">
          {!isSecret && (
            <button
              type="button"
              onClick={() => void respondApproval(chatKey, evt.requestId, 'approve')}
              className="rounded-[6px] bg-[var(--color-primary-fill)] px-3 py-1.5 text-[12px] font-[500] text-white"
            >
              Approve
            </button>
          )}
          <button
            type="button"
            onClick={() => void respondApproval(chatKey, evt.requestId, 'deny')}
            className="rounded-[6px] bg-[var(--color-destructive-fill)] px-3 py-1.5 text-[12px] font-[500] text-white"
          >
            {isSecret ? 'Decline (answer on desktop)' : 'Deny'}
          </button>
        </div>
      </div>
    )
  }

  if (evt.type === 'question.asked') {
    const firstQ = evt.questions[0]
    return (
      <div className="rounded-[10px] border border-[var(--border)] bg-[var(--bg-surface)] p-3.5">
        <div className="text-[12.5px] font-[600] text-[var(--text-primary)]">Question from agent</div>
        <p className="mt-1 text-[13px] text-[var(--text-secondary)]">{firstQ?.question ?? 'Please answer:'}</p>
        {firstQ?.options && firstQ.options.length > 0 && (
          <div className="mt-2 flex flex-wrap gap-1.5">
            {firstQ.options.map((opt) => (
              <button
                key={opt.label}
                type="button"
                onClick={() => void answerQuestion(chatKey, evt.requestId, [[opt.label]])}
                className="rounded-[6px] border border-[var(--border)] bg-[var(--bg-secondary)] px-2.5 py-1 text-[12px] text-[var(--text-primary)] hover:bg-[var(--bg-hover)]"
              >
                {opt.label}
              </button>
            ))}
          </div>
        )}
        <div className="mt-2 flex gap-2">
          <input
            type="text"
            value={reply}
            onChange={(e) => setReply(e.target.value)}
            placeholder="Type a custom answer..."
            className="flex-1 rounded-[6px] border border-[var(--border)] bg-[var(--bg-primary)] px-2.5 py-1.5 text-[12px] text-[var(--text-primary)]"
          />
          <button
            type="button"
            onClick={() => {
              if (!reply.trim()) return
              void answerQuestion(chatKey, evt.requestId, [[reply.trim()]])
              setReply('')
            }}
            className="rounded-[6px] bg-[var(--color-primary-fill)] px-3 py-1.5 text-[12px] font-[500] text-white"
          >
            Send
          </button>
        </div>
      </div>
    )
  }

  if (evt.type === 'plan.proposed') {
    return (
      <div className="rounded-[10px] border border-[var(--border)] bg-[var(--bg-surface)] p-3.5">
        <div className="text-[12.5px] font-[600] text-[var(--text-primary)]">Proposed plan</div>
        <pre className="mt-1.5 max-h-48 overflow-auto whitespace-pre-wrap rounded bg-[var(--bg-secondary)] p-2 font-mono text-[11.5px] text-[var(--text-secondary)]">
          {evt.planMarkdown}
        </pre>
      </div>
    )
  }

  return null
}

const RUNTIME_MODES: Array<{ value: RuntimeMode; label: string }> = [
  { value: 'plan', label: 'Plan' },
  { value: 'sandbox', label: 'Supervised' },
  { value: 'accept-edits', label: 'Auto-accept edits' },
  { value: 'auto', label: 'Auto' },
  { value: 'full-access', label: 'Full access' },
]

export function ChatView() {
  const selectedChatKey = useWebStore((s) => s.selectedChatKey)
  const openChats = useWebStore((s) => s.openChats)
  const machines = useWebStore((s) => s.machines)
  const theme = useWebStore((s) => s.theme)
  const sendTurn = useWebStore((s) => s.sendTurn)
  const stopTurn = useWebStore((s) => s.stopTurn)
  const loadOlderMessages = useWebStore((s) => s.loadOlderMessages)
  const setChatModel = useWebStore((s) => s.setChatModel)
  const setChatInstance = useWebStore((s) => s.setChatInstance)
  const setChatRuntimeMode = useWebStore((s) => s.setChatRuntimeMode)
  const snoozeChat = useWebStore((s) => s.snoozeChat)
  const [draft, setDraft] = useState('')

  const chat = selectedChatKey ? openChats[selectedChatKey] : null
  const machine = chat ? machines[chat.machineId] : null

  if (!chat || !selectedChatKey) {
    return (
      <div className="flex flex-1 items-center justify-center text-[13px] text-[var(--text-muted)]">
        Select a chat from the sidebar or start a new one.
      </div>
    )
  }

  const isConnected = machine?.status === 'connected'
  const isAsleep = machine?.status === 'asleep'
  const machineLabel = machine?.meta.label ?? chat.machineId

  return (
    <div className="flex h-full flex-1 flex-col bg-[var(--bg-primary)]">
      <header className="flex items-center justify-between gap-3 border-b border-[var(--border)] px-4 py-2.5">
        <div className="min-w-0">
          <div className="truncate text-[14px] font-[600] text-[var(--text-primary)]">{chat.title}</div>
          <div className="mt-0.5 flex items-center gap-2 text-[11px] text-[var(--text-muted)]">
            <span className="rounded bg-[var(--bg-secondary)] px-1.5 py-0.5">{machineLabel}</span>
            <span className="truncate">{chat.projectPath}</span>
            {chat.fromCache && <span className="rounded bg-[var(--bg-hover)] px-1.5 py-0.5">Cached</span>}
          </div>
        </div>
        {isConnected && (
          <button
            type="button"
            onClick={() => void snoozeChat(chat.machineId, chat.conversationId, Date.now() + 60 * 60_000)}
            className="shrink-0 rounded-[6px] border border-[var(--border)] px-2.5 py-1 text-[11.5px] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)]"
          >
            Snooze 1h
          </button>
        )}
      </header>

      <div className="flex-1 overflow-y-auto px-4 py-4">
        <div className="mx-auto flex max-w-[760px] flex-col gap-3">
          {chat.nextBeforeId && isConnected && (
            <button
              type="button"
              disabled={chat.loadingOlder}
              onClick={() => void loadOlderMessages(selectedChatKey)}
              className="self-center rounded-[6px] border border-[var(--border)] bg-[var(--bg-secondary)] px-3 py-1 text-[12px] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)]"
            >
              {chat.loadingOlder ? 'Loading older messages...' : 'Load older messages'}
            </button>
          )}

          {chat.messages.map((msg) => (
            <div
              key={msg.id}
              className={`rounded-[10px] px-3.5 py-2.5 ${
                msg.role === 'user'
                  ? 'ml-10 border border-[var(--border)] bg-[var(--bg-surface)]'
                  : 'mr-4 bg-transparent'
              }`}
            >
              <div className="mb-1 text-[10.5px] font-[600] uppercase tracking-wide text-[var(--text-muted)]">
                {msg.role}
              </div>
              <MarkdownBody text={msg.content} theme={theme} />
              {msg.toolCalls && msg.toolCalls.length > 0 && (
                <div className="mt-2 flex flex-col gap-1.5">
                  {msg.toolCalls.map((tc) => (
                    <details
                      key={tc.id}
                      className="rounded-[6px] border border-[var(--border)] bg-[var(--bg-secondary)] px-2.5 py-1.5 text-[12px]"
                    >
                      <summary className="cursor-pointer font-mono text-[11.5px] text-[var(--text-secondary)]">
                        {tc.name}
                        {tc.isError ? ' (error)' : ''}
                      </summary>
                      {tc.output && (
                        <pre className="mt-1.5 max-h-48 overflow-auto whitespace-pre-wrap font-mono text-[11px] text-[var(--text-muted)]">
                          {tc.output}
                        </pre>
                      )}
                    </details>
                  ))}
                </div>
              )}
            </div>
          ))}

          {chat.streamingText && (
            <div className="mr-4 rounded-[10px] px-3.5 py-2.5">
              <div className="mb-1 text-[10.5px] font-[600] uppercase tracking-wide text-[var(--text-muted)]">
                assistant (streaming)
              </div>
              <MarkdownBody text={chat.streamingText} theme={theme} />
            </div>
          )}

          {chat.pendingRequests.map((evt, idx) => (
            <PendingCard key={idx} chatKey={selectedChatKey} evt={evt} />
          ))}
        </div>
      </div>

      <footer className="border-t border-[var(--border)] bg-[var(--bg-secondary)] px-4 py-3">
        <div className="mx-auto max-w-[760px]">
          {!isConnected ? (
            <div className="rounded-[8px] border border-[var(--border)] bg-[var(--bg-surface)] px-3.5 py-2.5 text-[12.5px] text-[var(--text-secondary)]">
              {isAsleep
                ? `Asleep: wake ${machineLabel} to reply.`
                : `${machineLabel} is unreachable right now. Viewing cached history read-only.`}
            </div>
          ) : (
            <>
              <div className="mb-2 flex flex-wrap items-center gap-2 text-[11.5px]">
                <label className="flex items-center gap-1 text-[var(--text-muted)]">
                  Mode
                  <select
                    value={chat.runtimeMode}
                    onChange={(e) => void setChatRuntimeMode(selectedChatKey, e.target.value as RuntimeMode)}
                    className="rounded border border-[var(--border)] bg-[var(--bg-primary)] px-2 py-0.5 text-[11.5px] text-[var(--text-primary)]"
                  >
                    {RUNTIME_MODES.map((m) => (
                      <option key={m.value} value={m.value}>
                        {m.label}
                      </option>
                    ))}
                  </select>
                </label>

                {chat.models.length > 0 && (
                  <label className="flex items-center gap-1 text-[var(--text-muted)]">
                    Model
                    <select
                      value={chat.selectedModel}
                      onChange={(e) => void setChatModel(selectedChatKey, e.target.value)}
                      className="rounded border border-[var(--border)] bg-[var(--bg-primary)] px-2 py-0.5 text-[11.5px] text-[var(--text-primary)]"
                    >
                      {chat.models.map((m) => (
                        <option key={m.id} value={m.id}>
                          {m.label ?? m.id}
                        </option>
                      ))}
                    </select>
                  </label>
                )}

                {machine && machine.instances.length > 0 && (
                  <label className="flex items-center gap-1 text-[var(--text-muted)]">
                    Account
                    <select
                      value={chat.selectedInstanceId}
                      onChange={(e) => void setChatInstance(selectedChatKey, e.target.value)}
                      className="rounded border border-[var(--border)] bg-[var(--bg-primary)] px-2 py-0.5 text-[11.5px] text-[var(--text-primary)]"
                    >
                      {machine.instances
                        .filter((i) => i.enabled)
                        .map((i) => (
                          <option key={i.id} value={i.id}>
                            {i.displayName}
                          </option>
                        ))}
                    </select>
                  </label>
                )}
              </div>

              <form
                onSubmit={(e) => {
                  e.preventDefault()
                  if (!draft.trim()) return
                  const next = draft
                  setDraft('')
                  void sendTurn(selectedChatKey, next)
                }}
                className="flex items-end gap-2"
              >
                <textarea
                  rows={2}
                  value={draft}
                  onChange={(e) => setDraft(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' && !e.shiftKey) {
                      e.preventDefault()
                      if (!draft.trim()) return
                      const next = draft
                      setDraft('')
                      void sendTurn(selectedChatKey, next)
                    }
                  }}
                  placeholder={`Message ${machineLabel}...`}
                  className="flex-1 resize-none rounded-[8px] border border-[var(--border)] bg-[var(--bg-primary)] px-3 py-2 text-[13px] text-[var(--text-primary)] outline-none focus:border-[var(--border-focus)]"
                />
                {chat.busy ? (
                  <button
                    type="button"
                    onClick={() => void stopTurn(selectedChatKey)}
                    className="rounded-[8px] bg-[var(--color-destructive-fill)] px-4 py-2 text-[12.5px] font-[500] text-white"
                  >
                    Stop
                  </button>
                ) : (
                  <button
                    type="submit"
                    disabled={!draft.trim()}
                    className="rounded-[8px] bg-[var(--color-primary-fill)] px-4 py-2 text-[12.5px] font-[500] text-white disabled:opacity-50"
                  >
                    Send
                  </button>
                )}
              </form>
            </>
          )}
        </div>
      </footer>
    </div>
  )
}
