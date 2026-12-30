import { memo, useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { ActivityIndicator, Pressable, ScrollView, Text, TextInput, View } from 'react-native'
import { Ionicons } from '@expo/vector-icons'
import * as Clipboard from 'expo-clipboard'
import type { Question, UserMessagePillsMeta } from '@shared/provider-events'
import { createLogger } from '@shared/logger'
import { pillBodySegments, pillBodyText } from '@shared/pill-body-text'
import { questionAnswersComplete, resolveQuestionAnswers } from '@shared/question-answers'
import { fmtDuration } from '@shared/format'
import { isDigestOnly, stripDigest } from '@shared/agent-digest'
import { extractFollowUps } from '@shared/codex-directives'
import { summarizeTool, toolIcon } from '@shared/tool-summary'
import { TOOL_OUTPUT_PREVIEW_CHARS } from '@shared/history-tool-previews'
import { hubToolResultLine, type ResultLink } from '@shared/result-copy'
import { colors } from '../theme'
import { HoldPartContext } from '../components/HoldBlock'
import { MessageText, TextMenuContext } from '../components/MessageText'
import type { TextMenuAction } from '../lib/text-menu'
import { Markdown } from '../components/Markdown'
import type { HeldPart } from '../lib/held-part'
import type { MarkdownThread } from '../components/HtmlLiveCard'
import type { FeedItem } from '../stores/chat'
import { styles } from './thread-screen.styles'
import type { HeldTurnActions } from '../lib/held-turns'
import { approvalActions, offersQuiet, quietLabel, quietly } from '../lib/approval-actions'
import { hostWriteTitle, type HostWriteResponse } from '@shared/agent-host-writes'
import { PR_HOST_LABEL } from '@shared/pull-requests'
import { peerUndeliveredHeading } from '@shared/peer-links'
import { AGENT_CARD_LIFETIME_TEXT } from '@shared/agent-approval-cards'
import { ADD_PROJECT_CARD_TOOL } from '@shared/agent-add-project'
import { SECRET_CARD_HEADER, secretAnswerOnMachineText, secretInstructionParts } from '@shared/agent-secret-request'
import { peerUndeliveredReasonText } from '@shared/system-markers'
import { mergeBackRowDetails, mergeBackRowTitle } from '@shared/merge-back'
import { showsTurnDuration } from '../lib/thread-chrome'
import { USAGE_LIMIT_SWITCH_HINT, usageLimitRowText, type UsageLimitRow } from '@shared/usage-limit-row'

const log = createLogger('screen:thread-feed')

// ─── Item renderers ────────────────────────────────────────────

/** A sent message's text, each known `[[pill:id]]` drawn as a chip. A chip does nothing on tap. */
export function UserMessageText({ text, pillsMeta }: { text: string; pillsMeta?: UserMessagePillsMeta }) {
  const segments = useMemo(() => (pillsMeta ? pillBodySegments(text, pillsMeta) : null), [text, pillsMeta])
  if (!segments) return <MessageText style={styles.userText}>{text}</MessageText>
  if (segments.length === 0) return null
  // iOS reads a Text as one element and skips the views inside it, so the chips go in its label.
  return (
    <Text style={styles.userText} accessibilityLabel={pillBodyText(text, pillsMeta)}>
      {segments.map((segment, i) =>
        segment.kind === 'text' ? (
          segment.text
        ) : (
          <View key={i} style={styles.userPill}>
            <Text style={styles.userPillText} numberOfLines={1}>
              {segment.label}
            </Text>
          </View>
        ),
      )}
    </Text>
  )
}

export const TextItem = memo(function TextItem({
  item,
  onLongPress,
  onQuoteWords,
  thread,
  onFollowUp,
}: {
  item: Extract<FeedItem, { kind: 'text' }>
  /** Quotes words selected in the text. */
  onQuoteWords?: (words: string) => void
  /** Gets the text the row shows, and the part of it that was held; `onClosed` runs when its sheet is gone. */
  onLongPress?: (text: string, part?: HeldPart, onClosed?: () => void) => void
  thread?: MarkdownThread
  /** Set on the newest reply with no user message after it: a suggestion tap hands its prompt to the composer. */
  onFollowUp?: (prompt: string) => void
}) {
  const [expanded, setExpanded] = useState(false)
  // <agent_digest> status tags and Codex follow-up suggestions never show in the text.
  const reply = useMemo(
    () => extractFollowUps(stripDigest(item.text, { streaming: !item.done })),
    [item.text, item.done],
  )
  // One function for the row's life, so a new render of the row does not redraw its blocks.
  const latest = useRef({ onLongPress, onQuoteWords, text: reply.text })
  latest.current = { onLongPress, onQuoteWords, text: reply.text }
  // A short turn's "Worked for" shows after a long press, which also offers the fork.
  const [durationShown, setDurationShown] = useState(false)
  const holdPart = useCallback((part: HeldPart, onClosed: () => void) => {
    setDurationShown(true)
    latest.current.onLongPress?.(latest.current.text, part, onClosed)
  }, [])
  const onTextMenu = useCallback((action: TextMenuAction, words: string) => {
    if (action === 'quote') return latest.current.onQuoteWords?.(words)
    setDurationShown(true)
    latest.current.onLongPress?.(latest.current.text)
  }, [])

  const durationVisible = item.done && item.durationMs != null && (durationShown || showsTurnDuration(item.durationMs))

  if (item.stream === 'reasoning') {
    return (
      <View style={styles.itemBlock}>
        <Text style={styles.reasoningText} numberOfLines={expanded ? undefined : 3}>
          {item.text}
        </Text>
        <Pressable onPress={() => setExpanded((v) => !v)}>
          <Text style={styles.toggleText}>{expanded ? 'Show less' : 'Show more'}</Text>
        </Pressable>
      </View>
    )
  }

  // A finished message that holds only <agent_digest> tags (Codex commentary
  // between tool calls) has nothing to show once they are stripped.
  if (item.done && isDigestOnly(item.text) && item.durationMs == null) return null

  if (item.stream === 'plan') {
    return (
      <View style={[styles.itemBlock, styles.planStreamBox]}>
        <Markdown text={item.text} thread={thread} />
      </View>
    )
  }

  return (
    <Pressable
      style={styles.turnBlock}
      onLongPress={() => {
        setDurationShown(true)
        onLongPress?.(reply.text)
      }}
      disabled={!onLongPress && item.durationMs == null}
      accessibilityHint={
        item.done && item.durationMs != null && !durationVisible ? 'Long press to show how long it worked' : undefined
      }
    >
      {/* <agent_digest> status tags drive the thread-list preview, not the
          transcript - stripped here the same way the desktop MessageBubble
          strips them. See @shared/agent-digest. streaming: !item.done, so a
          finished message that merely quotes the tag literally is not
          chopped off - only a message still streaming in hides a trailing
          partial/unclosed tag. */}
      <HoldPartContext.Provider value={onLongPress ? holdPart : undefined}>
        <TextMenuContext.Provider value={onLongPress && onQuoteWords ? onTextMenu : undefined}>
          <Markdown text={reply.text} thread={thread} />
        </TextMenuContext.Provider>
      </HoldPartContext.Provider>
      {onFollowUp && reply.followUps.length > 0 && (
        <View style={styles.followUpRow}>
          {reply.followUps.map((followUp, i) => (
            <Pressable
              key={`${i}-${followUp.label}`}
              onPress={() => onFollowUp(followUp.prompt)}
              accessibilityRole="button"
              accessibilityHint="Puts this in the message box"
              testID="follow-up-suggestion"
              style={({ pressed }) => [styles.settingsChip, pressed && styles.pressed]}
            >
              <Text style={styles.settingsChipText} numberOfLines={1}>
                {followUp.label}
              </Text>
            </Pressable>
          ))}
        </View>
      )}
      {durationVisible && item.durationMs != null && (
        <Text style={styles.durationText}>Worked for {fmtDuration(item.durationMs)}</Text>
      )}
    </Pressable>
  )
})

/** Reads the whole output of a row that arrived as a preview; null when the machine no longer has it. */
export type LoadToolOutput = (item: Extract<FeedItem, { kind: 'tool' }>) => Promise<string | null>

export const ToolItem = memo(function ToolItem({
  item,
  onOpenChat,
  loadOutput,
}: {
  item: Extract<FeedItem, { kind: 'tool' }>
  loadOutput?: LoadToolOutput
  /** Opens a chat a result names (a started child) on this connection. */
  onOpenChat?: (link: ResultLink) => void
}) {
  const [expanded, setExpanded] = useState(false)
  const summary = useMemo(() => summarizeTool(item.toolName, item.input), [item.toolName, item.input])
  const icon = useMemo(() => toolIcon(item.toolName), [item.toolName])
  // start_children and settle_children show the user's one line, never the text the agent read.
  const resultLine = useMemo(
    () => (item.state === 'done' ? hubToolResultLine(item.toolName, item.output, item.isError === true) : null),
    [item.state, item.toolName, item.output, item.isError],
  )
  // The rest of a preview, read when the row opens. Kept while the row is mounted.
  const [rest, setRest] = useState<{ state: 'loading' | 'failed' } | { state: 'loaded'; output: string } | null>(null)
  const output = rest?.state === 'loaded' ? rest.output : (item.output ?? '')
  // `preview` is also set when only a long input was cut; that output is whole.
  const partial = item.preview === true && rest?.state !== 'loaded' && output.length > TOOL_OUTPUT_PREVIEW_CHARS
  const hasOutput = item.state === 'done' && output.length > 0 && resultLine === null
  const lineCount = hasOutput ? output.split('\n').length : 0
  const [copied, setCopied] = useState(false)

  useEffect(() => {
    if (!copied) return
    const timer = setTimeout(() => setCopied(false), 1500)
    return () => clearTimeout(timer)
  }, [copied])

  const loadRest = (): void => {
    if (!partial || !loadOutput || rest?.state === 'loading') return
    setRest({ state: 'loading' })
    loadOutput(item).then(
      (whole) => setRest(whole === null ? { state: 'failed' } : { state: 'loaded', output: whole }),
      (error: unknown) => {
        log.warn('tool output load failed', error)
        setRest({ state: 'failed' })
      },
    )
  }

  const toggle = (): void => {
    if (!hasOutput) return
    if (!expanded) loadRest()
    setExpanded(!expanded)
  }

  const copyOutput = (): void => {
    Clipboard.setStringAsync(output).then(
      () => setCopied(true),
      (error: unknown) => log.warn('tool output copy failed', error),
    )
  }

  // Collapsed to a single quiet line: a turn can hold dozens of these, and the
  // output only matters when the user asks for it.
  return (
    <View style={styles.itemBlock}>
      <Pressable
        onPress={toggle}
        style={({ pressed }) => [styles.toolRow, pressed && hasOutput && styles.pressed]}
        accessibilityRole={hasOutput ? 'button' : undefined}
        accessibilityLabel={`${summary.title} ${summary.detail}`}
      >
        {item.state === 'running' ? (
          <ActivityIndicator size="small" color={colors.accent} style={styles.toolIcon} />
        ) : (
          <Ionicons name={icon as never} size={14} color={colors.textFaint} style={styles.toolIcon} />
        )}
        <Text style={styles.toolTitle} numberOfLines={1}>
          {summary.title}
        </Text>
        {resultLine ? (
          <Text
            style={[styles.toolDetail, resultLine.failed && styles.toolResultFailed]}
            numberOfLines={2}
            testID="tool-result-line"
          >
            {resultLine.text}
          </Text>
        ) : (
          summary.detail.length > 0 && (
            <Text
              style={[styles.toolDetail, summary.mono ? styles.toolDetailMono : null]}
              numberOfLines={1}
              ellipsizeMode={summary.mono ? 'head' : 'tail'}
            >
              {summary.detail}
            </Text>
          )
        )}
        {hasOutput && <Ionicons name={expanded ? 'chevron-up' : 'chevron-down'} size={13} color={colors.textFaint} />}
      </Pressable>

      {onOpenChat && resultLine && resultLine.links.length > 0 && (
        <View style={styles.toolLinks}>
          {resultLine.links.map((link) => (
            <Pressable
              key={link.targetId}
              onPress={() => onOpenChat(link)}
              hitSlop={8}
              accessibilityRole="button"
              accessibilityLabel={`Open ${link.label}`}
              style={({ pressed }) => [styles.toolLink, pressed && styles.pressed]}
            >
              <Text style={styles.toolLinkText} numberOfLines={1}>
                {`Open ${link.label}`}
              </Text>
            </Pressable>
          ))}
        </View>
      )}

      {expanded && hasOutput && (
        <View style={styles.toolOutputBox}>
          {/* Horizontal scroll, not wrapping: tool output is machine-formatted
              and wrapped columns are unreadable. */}
          <ScrollView horizontal showsHorizontalScrollIndicator={false}>
            <Text style={styles.toolOutputText}>{output}</Text>
          </ScrollView>
          <View style={styles.toolOutputFooter}>
            <Text style={styles.toolMeta}>
              {partial
                ? rest?.state === 'loading'
                  ? 'Loading the rest...'
                  : 'Only the start is shown'
                : `${lineCount} ${lineCount === 1 ? 'line' : 'lines'}`}
            </Text>
            {!partial ? (
              <Pressable onPress={copyOutput} hitSlop={12} accessibilityRole="button">
                <Text style={styles.toolCopyText}>{copied ? 'Copied' : 'Copy output'}</Text>
              </Pressable>
            ) : (
              rest?.state !== 'loading' && (
                <Pressable onPress={loadRest} hitSlop={12} accessibilityRole="button">
                  <Text style={styles.toolCopyText}>Load the rest</Text>
                </Pressable>
              )
            )}
          </View>
        </View>
      )}
    </View>
  )
})

export const ApprovalItem = memo(function ApprovalItem({
  item,
  backendTakesPhoneApproval,
  backendAsyncApproval = false,
  machineLabel,
  onDecide,
}: {
  item: Extract<FeedItem, { kind: 'approval' }>
  backendTakesPhoneApproval: boolean
  backendAsyncApproval?: boolean
  machineLabel?: string
  onDecide: (requestId: string, decision: 'approve' | 'deny', response?: HostWriteResponse) => void
}) {
  const pending = item.state === 'pending'
  const card = item.hostWrite
  const actions = useMemo(() => approvalActions(item, backendTakesPhoneApproval), [item, backendTakesPhoneApproval])
  const [expanded, setExpanded] = useState(false)
  const quietOffered = offersQuiet(item, backendAsyncApproval)
  const [quiet, setQuiet] = useState(false)
  // A long draft starts collapsed, and nothing is approved until it has been opened.
  const hidden = actions.kind === 'host-write' && actions.preview.long && !expanded
  return (
    <View style={[styles.itemBlock, styles.approvalCard, !pending && styles.cardResolved]}>
      <Text style={styles.approvalTitle}>
        {pending ? 'Approval needed' : item.state === 'approve' ? 'Approved' : 'Denied'}
      </Text>
      {card ? (
        <>
          <Text style={styles.hostWriteTitle}>{hostWriteTitle(card)}</Text>
          <Text style={styles.toolName}>
            {[PR_HOST_LABEL[card.host], card.prLabel, card.location].filter(Boolean).join(' · ')}
          </Text>
        </>
      ) : (
        <Text style={styles.toolName}>{item.toolName}</Text>
      )}
      {item.reason ? (
        <Text style={styles.toolOutput} testID="approval-reason">
          Reason: {item.reason}
        </Text>
      ) : null}
      {actions.kind === 'host-write' ? (
        <>
          <View style={hidden && styles.hostWritePreviewCollapsed} testID="host-write-preview">
            {actions.preview.sections.map((section, i) => (
              <View key={i} style={styles.hostWriteSection}>
                <Text style={styles.toolName}>{section.label}</Text>
                <Text style={styles.hostWriteText} selectable>
                  {section.text}
                </Text>
              </View>
            ))}
          </View>
          {actions.preview.long && (
            <Pressable onPress={() => setExpanded((v) => !v)} accessibilityState={{ expanded }}>
              <Text style={styles.toggleText}>{expanded ? 'Show less' : 'Show the full draft'}</Text>
            </Pressable>
          )}
        </>
      ) : item.permissions ? (
        // Never cut: an approval grants every path listed here.
        <View testID="approval-permissions">
          <Text style={styles.toolOutput}>Codex asks for these permissions for this turn.</Text>
          {item.permissions.reason ? <Text style={styles.toolOutput}>Reason: {item.permissions.reason}</Text> : null}
          {item.permissions.sections.map((section, i) => (
            <View key={i} style={styles.hostWriteSection}>
              <Text style={styles.toolName}>
                {section.label} ({section.items.length})
              </Text>
              <Text style={styles.hostWriteText} selectable>
                {section.items.join('\n')}
              </Text>
            </View>
          ))}
        </View>
      ) : (
        // An added project's folder is never cut: approving adds what is read here.
        <Text
          style={styles.toolOutput}
          numberOfLines={item.toolName === ADD_PROJECT_CARD_TOOL ? undefined : card ? 24 : 6}
        >
          {item.detail}
        </Text>
      )}
      {pending && actions.kind === 'deny-only' && (
        <Text style={styles.toolOutput}>
          {`Approve this on ${machineLabel?.trim() || 'the desktop'}. You can deny it here.`}
        </Text>
      )}
      {pending && actions.kind === 'host-write' && <Text style={styles.toolOutput}>{AGENT_CARD_LIFETIME_TEXT}</Text>}
      {pending && actions.kind === 'host-write' && (
        <Text style={styles.toolOutput}>
          {hidden ? 'Show the full draft to approve it.' : 'Posts as shown. Edit on the desktop.'}
        </Text>
      )}
      {pending &&
        actions.kind === 'host-write' &&
        actions.buttons.map(
          (b) =>
            b.problem && (
              <Text key={b.id} style={styles.toolOutput}>
                {b.label}: {b.problem}
              </Text>
            ),
        )}
      {pending && quietOffered && (
        <Pressable
          testID="approval-quiet"
          accessibilityRole="checkbox"
          accessibilityState={{ checked: quiet }}
          onPress={() => setQuiet((v) => !v)}
        >
          <Text style={styles.toggleText}>{quiet ? '☑' : '☐'} Don't wake the agent</Text>
        </Pressable>
      )}
      {pending && (
        <View style={styles.buttonRowWrap}>
          {actions.kind === 'plain' && (
            <Pressable
              style={[styles.actionButton, styles.approveButton]}
              onPress={() => onDecide(item.requestId, 'approve', quietly(undefined, quiet))}
            >
              <Text style={styles.actionLabel}>{quietLabel('Approve', 'approve', quiet)}</Text>
            </Pressable>
          )}
          {actions.kind === 'host-write' &&
            actions.buttons.map((b) => (
              <Pressable
                key={b.id}
                disabled={hidden || b.problem !== null}
                accessibilityState={{ disabled: hidden || b.problem !== null }}
                style={[
                  styles.actionButton,
                  b.primary ? styles.approveButton : styles.secondaryButton,
                  (hidden || b.problem !== null) && styles.buttonDisabled,
                ]}
                onPress={() => onDecide(item.requestId, 'approve', quietly(b.response, quiet))}
              >
                <Text style={styles.actionLabel}>{quietLabel(b.label, 'approve', quiet)}</Text>
              </Pressable>
            ))}
          <Pressable
            style={[styles.actionButton, styles.denyButton]}
            onPress={() => onDecide(item.requestId, 'deny', quietly(undefined, quiet))}
          >
            <Text style={styles.actionLabel}>{quietLabel('Deny', 'deny', quiet)}</Text>
          </Pressable>
        </View>
      )}
    </View>
  )
})

/** Secret cards this phone declined, so their closed line reads Declined until the result row replaces it. */
const secretsDeclinedHere = new Set<string>()

/**
 * An agent's secret request, read-only: the phone shows what was asked and
 * can decline it, never take the value. Decline goes through the ordinary
 * approval answer as a deny with no response.
 */
export const SecretRequestItem = memo(function SecretRequestItem({
  item,
  machineLabel,
  onDecide,
}: {
  item: Extract<FeedItem, { kind: 'approval' }>
  machineLabel?: string
  onDecide: (requestId: string, decision: 'approve' | 'deny') => void
}) {
  const card = item.secretRequest
  if (!card) return null
  if (item.state !== 'pending') {
    // Until the result row replaces it. A close that is not a save also arrives as a deny
    // (expiry, withdraw, archive), so Declined only for this phone's own tap.
    const state = item.state === 'approve' ? 'saved' : secretsDeclinedHere.has(item.requestId) ? 'declined' : 'closed'
    return <SecretLine name={card.name} state={state} />
  }
  return (
    <View style={[styles.itemBlock, styles.secretCard]} testID="secret-request-card">
      <View style={styles.secretHead}>
        <Ionicons name="terminal-outline" size={13} color={colors.textDim} />
        <Text style={styles.secretWho}>{SECRET_CARD_HEADER}</Text>
      </View>
      <View style={styles.secretBody}>
        <Text style={styles.hostWriteTitle}>{card.title}</Text>
        <Text style={styles.secretText}>
          {secretInstructionParts(card.instructions).map((part, i) =>
            part.kind === 'text' ? (
              part.text
            ) : (
              <Text key={i}>
                <Text style={styles.secretHost}>{part.host}</Text>
                {part.rest}
              </Text>
            ),
          )}
        </Text>
      </View>
      <Text style={styles.secretNote}>{secretAnswerOnMachineText(card.machineLabel ?? machineLabel)}</Text>
      <View style={styles.secretActions}>
        <Pressable
          accessibilityRole="button"
          style={[styles.actionButton, styles.outlineButton]}
          onPress={() => {
            secretsDeclinedHere.add(item.requestId)
            onDecide(item.requestId, 'deny')
          }}
        >
          <Text style={styles.outlineLabel}>Decline</Text>
        </Pressable>
      </View>
    </View>
  )
})

/** A closed secret card as one line, as on the desktop but with no Extend or Delete now. */
export function SecretLine({ name, state }: { name: string; state: 'saved' | 'declined' | 'expired' | 'closed' }) {
  const nameEl = <Text style={styles.secretName}>{name}</Text>
  return (
    <View style={[styles.itemBlock, styles.secretLine]} testID="secret-line">
      <Text style={[styles.secretLineText, state === 'saved' && styles.secretLineSaved]}>
        {state === 'saved' && <>Saved {nameEl}</>}
        {state === 'declined' && <>Declined {nameEl}</>}
        {state === 'expired' && <>{nameEl} expired</>}
        {state === 'closed' && <>{nameEl} closed</>}
      </Text>
    </View>
  )
}

export const QuestionItem = memo(function QuestionItem({
  item,
  onSubmit,
}: {
  item: Extract<FeedItem, { kind: 'question' }>
  onSubmit: (requestId: string, answers: string[][]) => void
}) {
  const answered = item.answers != null
  // One selection array per question - submitted together as string[][],
  // matching the desktop QuestionCard wire shape.
  const [selections, setSelections] = useState<string[][]>(() => item.answers ?? item.questions.map(() => []))

  // Typed "None of the above" text per question, as on the desktop: it
  // replaces the picks, and picking an option clears it.
  const [otherTexts, setOtherTexts] = useState<string[]>(() => item.questions.map(() => ''))
  const setOther = (qIdx: number, text: string) => {
    setOtherTexts((prev) => prev.map((t, i) => (i === qIdx ? text : t)))
    setSelections((prev) => prev.map((picks, i) => (i === qIdx ? [] : picks)))
  }

  const toggle = (qIdx: number, q: Question, label: string) => {
    if (answered) return
    setOtherTexts((prev) => prev.map((t, i) => (i === qIdx ? '' : t)))
    setSelections((prev) =>
      prev.map((picks, i) => {
        if (i !== qIdx) return picks
        if (q.multiSelect) {
          return picks.includes(label) ? picks.filter((l) => l !== label) : [...picks, label]
        }
        return [label]
      }),
    )
  }

  const shown = item.answers ?? selections
  const canSubmit = !answered && questionAnswersComplete(selections, otherTexts, item.questions.length)

  return (
    <View style={[styles.itemBlock, styles.questionCard]}>
      <Text style={styles.questionHeader}>{answered ? 'Answered' : 'Question'}</Text>
      {item.questions.map((q, qIdx) => (
        <View key={q.id} style={styles.questionBlock}>
          {q.header ? <Text style={styles.questionSubHeader}>{q.header}</Text> : null}
          <Text style={styles.questionText}>{q.question}</Text>
          {q.multiSelect && !answered && <Text style={styles.questionHint}>Select one or more.</Text>}
          {q.options.map((opt, i) => {
            const selected = (shown[qIdx] ?? []).includes(opt.label)
            return (
              <Pressable
                key={`${q.id}:${opt.label}`}
                disabled={answered}
                onPress={() => toggle(qIdx, q, opt.label)}
                accessibilityRole={q.multiSelect ? 'checkbox' : 'radio'}
                accessibilityState={{ checked: selected, disabled: answered }}
                testID={`question-option-${qIdx}-${i}`}
                style={[
                  styles.optionRow,
                  selected && styles.optionRowSelected,
                  answered && !selected && styles.optionRowDimmed,
                ]}
              >
                <View style={[styles.optionNum, selected && styles.optionNumSelected]}>
                  <Text style={[styles.optionNumText, selected && styles.optionNumTextSelected]}>{i + 1}</Text>
                </View>
                <View style={styles.optionBody}>
                  <Text style={styles.optionLabel}>{opt.label}</Text>
                  {opt.description && opt.description !== opt.label ? (
                    <Text style={styles.optionDesc}>{opt.description}</Text>
                  ) : null}
                </View>
                {selected && <Text style={styles.optionCheck}>{'[x]'}</Text>}
              </Pressable>
            )
          })}
          {answered ? (
            (shown[qIdx] ?? [])
              .filter((a) => !q.options.some((o) => o.label === a))
              .map((typed) => (
                <Text key={typed} style={styles.optionLabel}>
                  {typed}
                </Text>
              ))
          ) : (
            <TextInput
              value={otherTexts[qIdx]}
              onChangeText={(text) => setOther(qIdx, text)}
              placeholder="None of the above - let me explain…"
              placeholderTextColor={colors.textFaint}
              multiline
              testID={`question-other-${qIdx}`}
              style={styles.questionOther}
            />
          )}
        </View>
      ))}
      {!answered && (
        <Pressable
          style={[styles.actionButton, styles.submitButton, !canSubmit && styles.submitDisabled]}
          disabled={!canSubmit}
          testID="question-submit"
          onPress={() => onSubmit(item.requestId, resolveQuestionAnswers(selections, otherTexts))}
        >
          <Text style={styles.actionLabel}>Submit</Text>
        </Pressable>
      )}
    </View>
  )
})

export const PlanItem = memo(function PlanItem({
  item,
  onImplement,
  onIterate,
}: {
  item: Extract<FeedItem, { kind: 'plan' }>
  onImplement: () => void
  onIterate: () => void
}) {
  return (
    <View style={[styles.itemBlock, styles.planCard]}>
      <Text style={styles.planHeader}>Proposed Plan</Text>
      <Markdown text={item.markdown} />
      <View style={styles.buttonRow}>
        <Pressable style={[styles.actionButton, styles.implementButton]} onPress={onImplement}>
          <Text style={styles.actionLabel}>Implement Plan</Text>
        </Pressable>
        <Pressable style={[styles.actionButton, styles.iterateButton]} onPress={onIterate}>
          <Text style={styles.iterateLabel}>Iterate</Text>
        </Pressable>
      </View>
    </View>
  )
})

/**
 * The foot of a user bubble the backend holds until the running turn ends:
 * a Queued chip, Send now (steer it in) and Cancel (text back to the composer).
 */
/** Past this the message starts clamped, with Show more. */
const UNDELIVERED_CLAMP_LINES = 4

/**
 * A message a session link refused. Send delivers it as the user's own send
 * (which renews the link); the backend then marks the row sent on every client.
 */
export function PeerUndeliveredItem({
  item,
  sending,
  error,
  onSend,
}: {
  item: Extract<FeedItem, { kind: 'undelivered' }>
  sending: boolean
  error?: string
  onSend: () => void
}) {
  const { row } = item
  const [expanded, setExpanded] = useState(false)
  const long = row.text.length > 200 || row.text.split('\n').length > UNDELIVERED_CLAMP_LINES
  return (
    <View style={styles.undeliveredCard} testID="peer-undelivered-row">
      <Text style={styles.undeliveredTitle}>
        {row.sent || row.held ? peerUndeliveredHeading(row) : `Not delivered to ${row.toLabel}`}
      </Text>
      {!row.sent && <Text style={styles.undeliveredReason}>{peerUndeliveredReasonText(row)}</Text>}
      <Text
        style={styles.undeliveredText}
        numberOfLines={long && !expanded ? UNDELIVERED_CLAMP_LINES : undefined}
        selectable
      >
        {row.text}
      </Text>
      {long && (
        <Pressable onPress={() => setExpanded((v) => !v)} accessibilityRole="button">
          <Text style={styles.toggleText}>{expanded ? 'Show less' : 'Show more'}</Text>
        </Pressable>
      )}
      {error !== undefined && (
        <Text style={[styles.undeliveredReason, styles.deliveryFailed]} accessibilityLiveRegion="polite">
          {error}
        </Text>
      )}
      {!row.sent && (
        <View style={styles.buttonRow}>
          <Pressable
            onPress={onSend}
            disabled={sending}
            accessibilityRole="button"
            accessibilityLabel={`Send to ${row.toLabel}`}
            accessibilityState={{ disabled: sending }}
            testID="peer-undelivered-send"
            style={[styles.actionButton, styles.secondaryButton, sending && styles.buttonDisabled]}
          >
            <Text style={styles.undeliveredSendText}>{sending ? 'Sending…' : 'Send'}</Text>
          </Pressable>
        </View>
      )}
    </View>
  )
}

/**
 * A fork's summary in this (parent) chat. Pending, Edit and Discard act on it
 * when the backend takes them (`canAct`); delivered, it says it went with
 * that message. The backend's merge-back.row event updates or removes it.
 */
export function MergeBackItem({
  item,
  canAct,
  busy,
  error,
  onEdit,
  onDiscard,
}: {
  item: Extract<FeedItem, { kind: 'mergeBack' }>
  canAct: boolean
  busy: boolean
  error?: string
  onEdit: () => void
  onDiscard: () => void
}) {
  const { row } = item
  const [expanded, setExpanded] = useState(false)
  const pending = row.state === 'pending'
  return (
    <View style={styles.undeliveredCard} testID="merge-back-row">
      <Text style={styles.undeliveredTitle}>{mergeBackRowTitle(row)}</Text>
      {pending ? (
        mergeBackRowDetails(row).map((line, i) => (
          <Text key={`${i}-${line}`} style={styles.undeliveredReason}>
            {line}
          </Text>
        ))
      ) : (
        <>
          {expanded && (
            <Text style={styles.undeliveredText} selectable>
              {row.text}
            </Text>
          )}
          <Pressable onPress={() => setExpanded((v) => !v)} accessibilityRole="button">
            <Text style={styles.toggleText}>{expanded ? 'Hide summary' : 'Show summary'}</Text>
          </Pressable>
        </>
      )}
      {error !== undefined && (
        <Text style={[styles.undeliveredReason, styles.deliveryFailed]} accessibilityLiveRegion="polite">
          {error}
        </Text>
      )}
      {pending && canAct && (
        <>
          <View style={styles.buttonRow}>
            {(['Edit', 'Discard'] as const).map((label) => (
              <Pressable
                key={label}
                onPress={label === 'Edit' ? onEdit : onDiscard}
                disabled={busy}
                accessibilityRole="button"
                accessibilityState={{ disabled: busy }}
                testID={`merge-back-${label.toLowerCase()}`}
                style={[styles.actionButton, styles.secondaryButton, busy && styles.buttonDisabled]}
              >
                <Text style={styles.undeliveredSendText}>{label}</Text>
              </Pressable>
            ))}
          </View>
          <Text style={styles.undeliveredReason}>Goes to the agent with your next message.</Text>
        </>
      )}
    </View>
  )
}

export function HeldTurnBar({
  actions,
  error,
  onPromote,
  onResume,
  onCancel,
}: {
  actions: HeldTurnActions
  /** Why the last Send now / Cancel was refused, shown in place of the hint. */
  error?: string
  onPromote: () => void
  onResume?: () => void
  onCancel: () => void
}) {
  return (
    <View style={styles.heldBar}>
      <View style={styles.heldChip}>
        <Ionicons name="time-outline" size={11} color={colors.textDim} />
        <Text style={styles.heldChipText}>{actions.label}</Text>
      </View>
      <Text
        style={[styles.heldHint, error !== undefined && styles.deliveryFailed]}
        numberOfLines={2}
        accessibilityLiveRegion="polite"
      >
        {error ?? actions.hint}
      </Text>
      {actions.canResume ? (
        <Pressable
          onPress={onResume}
          accessibilityRole="button"
          accessibilityLabel="Resume"
          testID="held-resume"
          hitSlop={8}
          style={styles.heldAction}
        >
          <Ionicons name="arrow-up" size={15} color={colors.textDim} />
        </Pressable>
      ) : (
        actions.label === 'Queued' && (
          <Pressable
            onPress={onPromote}
            disabled={!actions.canPromote}
            accessibilityRole="button"
            accessibilityLabel="Send now"
            accessibilityState={{ disabled: !actions.canPromote }}
            testID="held-send-now"
            hitSlop={8}
            style={[styles.heldAction, !actions.canPromote && styles.heldActionDisabled]}
          >
            <Ionicons name="arrow-up" size={15} color={colors.textDim} />
          </Pressable>
        )
      )}
      <Pressable
        onPress={onCancel}
        accessibilityRole="button"
        accessibilityLabel="Cancel"
        testID="held-cancel"
        hitSlop={8}
        style={styles.heldAction}
      >
        <Ionicons name="close" size={15} color={colors.textDim} />
      </Pressable>
    </View>
  )
}

/** A usage limit with a known reset: one plain line, the agent's text behind Details, and the switch hint. */
export function UsageLimitItem({
  row,
  onSwitchAgent,
  outlook,
}: {
  row: UsageLimitRow
  /** Opens the agent and profile picker; absent when nothing else can take the next message. */
  onSwitchAgent?: () => void
  /** The chat's last limit row says whether it resumes by itself. */
  outlook?: ReactNode
}) {
  const [details, setDetails] = useState(false)
  return (
    <View style={styles.usageLimitRow} testID="usage-limit-row">
      <Text style={styles.errorText}>{usageLimitRowText(row, Date.now())}</Text>
      {outlook}
      {onSwitchAgent && (
        <Pressable onPress={onSwitchAgent} accessibilityRole="button" hitSlop={8}>
          <Text style={styles.usageLimitHint}>{USAGE_LIMIT_SWITCH_HINT}</Text>
        </Pressable>
      )}
      <Pressable onPress={() => setDetails((v) => !v)} accessibilityRole="button" hitSlop={8}>
        <Text style={styles.usageLimitDetailsToggle}>{details ? 'Hide details' : 'Details'}</Text>
      </Pressable>
      {details && (
        <Text style={styles.usageLimitDetails} selectable>
          {row.message}
        </Text>
      )}
    </View>
  )
}
