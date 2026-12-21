import { useState, useEffect, useRef } from 'react'
import { Button } from '../ui/button'
import type { QuestionAttachment } from '@shared/types'
import { createRendererLogger } from '../../logger'
import { matchShortcut } from '@shared/shortcuts'
import { resolveQuestionAnswers } from '@shared/question-answers'

const log = createRendererLogger('chat:question-card')

interface QuestionCardProps {
  question: QuestionAttachment
  onAnswer?: (answers: string[][]) => void | Promise<void>
}

/**
 * Interactive question UI.
 * - One question shown at a time with "i/N" pagination
 * - Number keys 1-9 select options
 * - Single-select auto-advances 200ms after pick; multi-select waits for Next
 * - Submits all answers once the last question is advanced past
 */
export function QuestionCard({ question, onAnswer }: QuestionCardProps) {
  const answered = question.status === 'answered'
  const [qIdx, setQIdx] = useState(0)
  const [selections, setSelections] = useState<string[][]>(() => question.answers ?? question.questions.map(() => []))
  // Free-text "None of the above" fallback, per question. When a question
  // has a non-empty otherText, that overrides any picked option(s) on
  // submit - the agent sees the typed string as the user's answer.
  const [otherTexts, setOtherTexts] = useState<string[]>(() => question.questions.map(() => ''))
  const [otherOpen, setOtherOpen] = useState<boolean[]>(() => question.questions.map(() => false))
  const autoAdvanceRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const submitRef = useRef(false)
  const [submitting, setSubmitting] = useState(false)

  const activeQ = question.questions[qIdx]
  const isLast = qIdx === question.questions.length - 1
  const activeSelections = selections[qIdx] ?? []
  const activeOther = otherTexts[qIdx] ?? ''
  const activeOtherOpen = otherOpen[qIdx] ?? false

  const submitAll = (all: string[][]) => {
    if (answered || submitting) return
    // `answered` only flips when the question.answered event round-trips, so
    // without this the Submit button and the auto-advance timer can both fire.
    if (submitRef.current) return
    submitRef.current = true
    setSubmitting(true)
    const resolved = resolveQuestionAnswers(all, otherTexts)
    Promise.resolve(onAnswer?.(resolved)).catch((err) => {
      // Parent surfaced the failure in chat; re-enable so the user can retry.
      log.warn('answer submit failed, re-enabling card', err)
      submitRef.current = false
      setSubmitting(false)
    })
  }

  const advance = (all: string[][]) => {
    if (autoAdvanceRef.current) {
      clearTimeout(autoAdvanceRef.current)
      autoAdvanceRef.current = null
    }
    if (isLast) {
      submitAll(all)
    } else {
      setQIdx(qIdx + 1)
    }
  }

  const toggleOption = (label: string) => {
    if (answered || submitting) return
    const q = activeQ
    const currentForQ = selections[qIdx] ?? []
    let nextForQ: string[]
    if (q.multiSelect) {
      nextForQ = currentForQ.includes(label) ? currentForQ.filter((l) => l !== label) : [...currentForQ, label]
    } else {
      nextForQ = [label]
    }
    const nextAll = selections.map((s, i) => (i === qIdx ? nextForQ : s))
    setSelections(nextAll)
    // Clicking a preset option clears any in-progress free-text for that
    // question - user can't "half-type" an Other answer AND pick an option.
    setOtherTexts((prev) => prev.map((t, i) => (i === qIdx ? '' : t)))
    setOtherOpen((prev) => prev.map((v, i) => (i === qIdx ? false : v)))

    // Single-select auto-advances after a short delay
    if (!q.multiSelect && nextForQ.length > 0) {
      if (autoAdvanceRef.current) clearTimeout(autoAdvanceRef.current)
      autoAdvanceRef.current = setTimeout(() => {
        autoAdvanceRef.current = null
        advance(nextAll)
      }, 200)
    }
  }

  // Keyboard shortcut handler - number keys 1-9
  useEffect(() => {
    if (answered || submitting || !activeQ) return
    const handler = (e: KeyboardEvent) => {
      const idx = matchShortcut(e, 'question.pick')
      if (idx < 0) return
      const target = e.target
      if (target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement) return
      if (target instanceof HTMLElement && target.closest('[contenteditable]:not([contenteditable="false"])')) return
      if (idx === activeQ.options.length) {
        // Digit right after the last option opens the "None of the above"
        // free-text row, so the keyboard flow can reach it too.
        e.preventDefault()
        setOtherOpen((prev) => prev.map((v, i) => (i === qIdx ? true : v)))
        setSelections((prev) => prev.map((s, i) => (i === qIdx ? [] : s)))
        if (autoAdvanceRef.current) {
          clearTimeout(autoAdvanceRef.current)
          autoAdvanceRef.current = null
        }
        return
      }
      if (idx > activeQ.options.length) return
      e.preventDefault()
      toggleOption(activeQ.options[idx].label)
    }
    document.addEventListener('keydown', handler)
    return () => document.removeEventListener('keydown', handler)
  }, [qIdx, selections, answered, submitting, activeQ?.id])

  // Cleanup auto-advance timer on unmount
  useEffect(() => {
    return () => {
      if (autoAdvanceRef.current) clearTimeout(autoAdvanceRef.current)
    }
  }, [])

  if (!activeQ) return null

  const totalQuestions = question.questions.length
  // User can advance if they picked ≥1 option OR typed a free-text answer.
  const canAdvance = activeSelections.length > 0 || activeOther.trim().length > 0

  return (
    <div
      style={{
        border: '1px solid var(--border)',
        borderRadius: 'var(--radius)',
        // Full width, so paging between questions of different lengths does not move the buttons.
        width: '100%',
        boxSizing: 'border-box',
        background: 'var(--bg-secondary)',
        overflow: 'hidden',
      }}
    >
      {/* Header */}
      <div
        style={{
          display: 'flex',
          alignItems: 'center',
          gap: '8px',
          padding: '8px 12px',
          borderBottom: '1px solid var(--border)',
        }}
      >
        <svg
          width="13"
          height="13"
          viewBox="0 0 24 24"
          fill="none"
          stroke="var(--warning)"
          strokeWidth="2"
          strokeLinecap="round"
          strokeLinejoin="round"
        >
          <circle cx="12" cy="12" r="10" />
          <path d="M9.09 9a3 3 0 0 1 5.83 1c0 2-3 3-3 3" />
          <line x1="12" y1="17" x2="12.01" y2="17" />
        </svg>
        {totalQuestions > 1 && (
          <span
            style={{
              fontFamily: 'var(--font-mono)',
              fontSize: '10px',
              padding: '1px 6px',
              borderRadius: '3px',
              background: 'var(--bg-tertiary)',
              color: 'var(--text-muted)',
            }}
          >
            {qIdx + 1}/{totalQuestions}
          </span>
        )}
        <span
          style={{
            fontSize: '10.5px',
            fontWeight: 600,
            color: 'var(--text-muted)',
            flex: 1,
            overflow: 'hidden',
            textOverflow: 'ellipsis',
            whiteSpace: 'nowrap',
          }}
        >
          {answered ? 'Answered' : activeQ.header}
        </span>
      </div>

      {/* Question text */}
      <div style={{ padding: '10px 12px 4px' }}>
        {activeQ.question && (
          <div
            style={{
              fontSize: '13px',
              color: 'var(--text-primary)',
              lineHeight: 1.5,
              whiteSpace: 'pre-wrap',
              marginBottom: '4px',
            }}
          >
            {activeQ.question}
          </div>
        )}
        {activeQ.multiSelect && (
          <div style={{ fontSize: '11px', color: 'var(--text-muted)' }}>Select one or more, then click Next.</div>
        )}
      </div>

      {/* Options */}
      <div
        style={{
          padding: '4px 8px 8px',
          display: 'flex',
          flexDirection: 'column',
          gap: '3px',
        }}
      >
        {activeQ.options.map((opt, i) => {
          const selected = activeSelections.includes(opt.label)
          const shortcut = i < 9 ? i + 1 : null

          return (
            <Button
              size="sm"
              variant="ghost"
              key={`${activeQ.id}:${opt.label}`}
              className="sb-tr-quick h-auto justify-start whitespace-normal"
              type="button"
              disabled={answered || submitting}
              onClick={() => toggleOption(opt.label)}
              style={{
                display: 'flex',
                alignItems: 'center',
                gap: '10px',
                width: '100%',
                padding: '7px 10px',
                borderRadius: '6px',
                border: selected ? '1px solid var(--border-focus)' : '1px solid transparent',
                background: selected ? 'var(--accent-subtle)' : 'var(--bg-secondary)',
                color: 'var(--text-primary)',
                cursor: answered ? 'default' : 'pointer',
                textAlign: 'left',
                opacity: answered && !selected ? 0.4 : 1,
              }}
              onMouseEnter={(e) => {
                if (!selected && !answered) {
                  ;(e.currentTarget as HTMLElement).style.background = 'var(--bg-hover)'
                  ;(e.currentTarget as HTMLElement).style.borderColor = 'var(--border)'
                }
              }}
              onMouseLeave={(e) => {
                if (!selected && !answered) {
                  ;(e.currentTarget as HTMLElement).style.background = 'var(--bg-secondary)'
                  ;(e.currentTarget as HTMLElement).style.borderColor = 'transparent'
                }
              }}
            >
              {/* kbd shortcut badge */}
              {shortcut !== null && (
                <kbd
                  style={{
                    display: 'inline-flex',
                    alignItems: 'center',
                    justifyContent: 'center',
                    width: '20px',
                    height: '20px',
                    borderRadius: '4px',
                    fontFamily: 'var(--font-mono)',
                    fontSize: '11px',
                    fontWeight: 500,
                    flexShrink: 0,
                    background: selected ? 'var(--accent-subtle)' : 'var(--bg-tertiary)',
                    color: selected ? 'var(--accent)' : 'var(--text-muted)',
                  }}
                >
                  {shortcut}
                </kbd>
              )}

              <div style={{ flex: 1, minWidth: 0 }}>
                <div
                  style={{
                    fontSize: '12.5px',
                    fontWeight: 500,
                    color: selected ? 'var(--text-primary)' : 'var(--text-primary)',
                  }}
                >
                  {opt.label}
                  {opt.description && opt.description !== opt.label && (
                    <span
                      style={{
                        marginLeft: '8px',
                        fontSize: '11.5px',
                        color: 'var(--text-muted)',
                        fontWeight: 400,
                      }}
                    >
                      {opt.description}
                    </span>
                  )}
                </div>
              </div>

              {/* Check icon when selected */}
              {selected && (
                <svg
                  width="13"
                  height="13"
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="var(--accent)"
                  strokeWidth="3"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  style={{ flexShrink: 0 }}
                >
                  <polyline points="20 6 9 17 4 12" />
                </svg>
              )}
            </Button>
          )
        })}

        {/* "None of the above" free-text escape. Always present so the
            user is never forced into one of the agent's picked options. */}
        {!answered && (
          <OtherOption
            isOpen={activeOtherOpen}
            text={activeOther}
            hasOther={activeOther.trim().length > 0}
            onOpen={() => {
              setOtherOpen((prev) => prev.map((v, i) => (i === qIdx ? true : v)))
              // Clear any picked options when switching to free-text
              setSelections((prev) => prev.map((s, i) => (i === qIdx ? [] : s)))
              // Cancel pending auto-advance if any
              if (autoAdvanceRef.current) {
                clearTimeout(autoAdvanceRef.current)
                autoAdvanceRef.current = null
              }
            }}
            onChange={(text) => {
              setOtherTexts((prev) => prev.map((t, i) => (i === qIdx ? text : t)))
            }}
            onCancel={() => {
              setOtherOpen((prev) => prev.map((v, i) => (i === qIdx ? false : v)))
              setOtherTexts((prev) => prev.map((t, i) => (i === qIdx ? '' : t)))
            }}
            onSubmit={() => advance(selections)}
          />
        )}
      </div>

      {/* Footer - ALWAYS rendered while unanswered. It used to be conditional
          (multi-select / multi-question / free-text in progress), which left
          single single-select questions with zero visible way to proceed
          whenever the auto-advance path wasn't taken. A permanent Submit
          (disabled until a pick or typed answer exists) can't strand anyone. */}
      {!answered && (
        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            gap: '8px',
            padding: '6px 10px',
            borderTop: '1px solid var(--border)',
            background: 'var(--bg-secondary)',
          }}
        >
          <span style={{ fontSize: '10.5px', color: 'var(--text-muted)' }}>
            Press <kbd style={kbdStyle}>1-{Math.min(activeQ.options.length, 9)}</kbd> to pick
            {activeQ.options.length < 9 ? (
              <>
                {' '}
                · <kbd style={kbdStyle}>{activeQ.options.length + 1}</kbd> other
              </>
            ) : (
              ''
            )}
            {activeQ.multiSelect ? ' · toggle to multi-select' : ''}
          </span>
          <span style={{ flex: 1 }} />
          {qIdx > 0 && (
            <Button size="sm" variant="ghost" onClick={() => setQIdx(qIdx - 1)}>
              Back
            </Button>
          )}
          <Button size="sm" onClick={() => advance(selections)} disabled={!canAdvance || submitting}>
            {submitting ? 'Submitting…' : isLast ? 'Submit' : 'Next'}
          </Button>
        </div>
      )}
      {/* An answered card still pages through its questions, so each answer stays readable. */}
      {answered && question.questions.length > 1 && (
        <div
          style={{
            display: 'flex',
            justifyContent: 'flex-end',
            gap: '8px',
            padding: '6px 10px',
            borderTop: '1px solid var(--border)',
            background: 'var(--bg-secondary)',
          }}
        >
          <Button size="sm" variant="ghost" disabled={qIdx === 0} onClick={() => setQIdx(qIdx - 1)}>
            Back
          </Button>
          <Button size="sm" variant="ghost" disabled={isLast} onClick={() => setQIdx(qIdx + 1)}>
            Next
          </Button>
        </div>
      )}
    </div>
  )
}

const kbdStyle: React.CSSProperties = {
  fontFamily: 'var(--font-mono)',
  fontSize: '10px',
  padding: '0 4px',
  borderRadius: '3px',
  background: 'var(--bg-tertiary)',
  color: 'var(--text-secondary)',
}

/**
 * "None of the above" escape hatch.
 *
 * Collapsed state: a dashed-border row labeled "None of the above - let
 * me explain…". Click it to expand.
 *
 * Expanded state: a single-line textarea + a small Cancel (×) button.
 * Typing in the textarea overrides any picked option when the user
 * advances - their typed string becomes the answer the agent sees.
 */
function OtherOption({
  isOpen,
  text,
  hasOther,
  onOpen,
  onChange,
  onCancel,
  onSubmit,
}: {
  isOpen: boolean
  text: string
  hasOther: boolean
  onOpen: () => void
  onChange: (text: string) => void
  onCancel: () => void
  /** Enter (without Shift) submits the typed answer; Shift+Enter inserts a newline. */
  onSubmit?: () => void
}) {
  const inputRef = useRef<HTMLTextAreaElement>(null)

  useEffect(() => {
    if (isOpen) setTimeout(() => inputRef.current?.focus(), 20)
  }, [isOpen])

  if (!isOpen) {
    return (
      <Button
        size="sm"
        variant="ghost"
        type="button"
        className="sb-tr-quick h-auto justify-start whitespace-normal"
        onClick={onOpen}
        style={{
          display: 'flex',
          alignItems: 'center',
          gap: '10px',
          width: '100%',
          padding: '7px 10px',
          borderRadius: '6px',
          border: '1px dashed var(--border)',
          background: 'transparent',
          color: 'var(--text-muted)',
          cursor: 'pointer',
          textAlign: 'left',
          fontSize: '12px',
          fontStyle: 'italic',
        }}
        onMouseEnter={(e) => {
          ;(e.currentTarget as HTMLElement).style.background = 'var(--bg-hover)'
          ;(e.currentTarget as HTMLElement).style.borderStyle = 'solid'
        }}
        onMouseLeave={(e) => {
          ;(e.currentTarget as HTMLElement).style.background = 'transparent'
          ;(e.currentTarget as HTMLElement).style.borderStyle = 'dashed'
        }}
      >
        <span style={{ flexShrink: 0, opacity: 0.7 }}>+</span>
        <span>None of the above - let me explain…</span>
      </Button>
    )
  }

  return (
    <div
      style={{
        display: 'flex',
        alignItems: 'flex-start',
        gap: '6px',
        padding: '4px',
        borderRadius: '6px',
        border: '1px solid var(--border-focus)',
        background: 'var(--accent-subtle)',
      }}
    >
      <textarea
        ref={inputRef}
        value={text}
        onChange={(e) => onChange(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === 'Enter' && !e.shiftKey) {
            e.preventDefault()
            if (text.trim()) onSubmit?.()
          }
        }}
        placeholder="Tell the agent what you'd rather do… (Enter to submit)"
        rows={2}
        style={{
          flex: 1,
          resize: 'none',
          padding: '6px 8px',
          borderRadius: '4px',
          border: '1px solid transparent',
          background: 'transparent',
          color: 'var(--text-primary)',
          fontSize: '12.5px',
          fontFamily: 'var(--font-sans)',
          lineHeight: 1.4,
          outline: 'none',
          minHeight: '36px',
          maxHeight: '140px',
        }}
      />
      <Button
        size="sm"
        variant="ghost"
        type="button"
        onClick={onCancel}
        title="Cancel - back to preset options"
        style={{
          background: 'transparent',
          border: 'none',
          color: 'var(--text-muted)',
          cursor: 'pointer',
          padding: '2px 6px',
          fontSize: '14px',
          lineHeight: 1,
          flexShrink: 0,
        }}
      >
        ×
      </Button>
      {hasOther && (
        <span
          style={{
            position: 'absolute',
            fontSize: '10px',
            color: 'var(--accent)',
            padding: '2px 6px',
            pointerEvents: 'none',
            right: 0,
            bottom: 0,
            visibility: 'hidden', // reserved hook for future "will override" hint
          }}
        >
          Overrides picks
        </span>
      )}
    </div>
  )
}
