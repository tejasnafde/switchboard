/**
 * Which buttons a pull request write card shows, which one is primary, and
 * what each sends back. Pure, so the rules are tested without React.
 */
import {
  checkReplyText,
  type HostWriteCard,
  type HostWriteResponse,
  type HostWriteReview,
} from '@shared/agent-host-writes'
import { checkPrDescription, checkPrTitle } from '@shared/agent-pr-create'
import { checkCommentText, reviewVerdictProblem } from '@shared/agent-pr-review'
import { REVIEW_EVENT_LABEL, type ReviewEvent } from '@shared/pull-request-writes'
import { PR_HOST_LABEL } from '@shared/pull-requests'
import type { DeviceScope } from '@shared/device-auth'
import { hostWriteShownDigest } from '@shared/host-write-phone'

export interface HostWriteButton {
  id: 'deny' | 'create' | 'post' | 'post-resolve' | 'resolve' | 'rerun' | 'comment' | ReviewEvent
  label: string
  primary: boolean
  decision: 'approve' | 'deny'
  /** A draft review's buttons: the verdict each one submits. */
  verdict?: ReviewEvent
}

/** The order a review's verdict buttons appear in, mildest first. */
const VERDICT_ORDER: readonly ReviewEvent[] = ['comment', 'request_changes', 'approve']

export function hostWriteButtons(card: HostWriteCard): HostWriteButton[] {
  const deny: HostWriteButton = { id: 'deny', label: 'Deny', primary: false, decision: 'deny' }
  if (card.action === 'create') {
    return [
      deny,
      {
        id: 'create',
        label: card.create?.draft ? 'Open draft' : 'Open pull request',
        primary: true,
        decision: 'approve',
      },
    ]
  }
  if (card.action === 'resolve') return [deny, { id: 'resolve', label: 'Resolve', primary: true, decision: 'approve' }]
  if (card.action === 'rerun') return [deny, { id: 'rerun', label: 'Re-run', primary: true, decision: 'approve' }]
  if (card.action === 'comment')
    return [deny, { id: 'comment', label: 'Post comment', primary: true, decision: 'approve' }]
  if (card.action === 'review') {
    // No verdict is primary: the user picks one, the agent never suggests it.
    const offered = card.review?.verdicts ?? []
    return [
      deny,
      ...VERDICT_ORDER.filter((v) => offered.includes(v)).map((v) => ({
        id: v,
        label: REVIEW_EVENT_LABEL[v],
        primary: false,
        decision: 'approve' as const,
        verdict: v,
      })),
    ]
  }
  const resolveFirst = card.suggestResolve === true
  return [
    deny,
    { id: 'post', label: 'Post only', primary: !resolveFirst, decision: 'approve' },
    { id: 'post-resolve', label: 'Post and resolve', primary: resolveFirst, decision: 'approve' },
  ]
}

/**
 * A button's label when the user chose not to wake the agent: Deny closes the
 * card unannounced (Dismiss), an approval runs the write without a result turn.
 */
export function hostWriteButtonLabel(button: HostWriteButton, quiet: boolean): string {
  if (!quiet) return button.label
  return button.decision === 'deny' ? 'Dismiss' : `${button.label} quietly`
}

/** A draft review as the user is editing it in the card. */
export interface ReviewDraftState {
  summary: string
  comments: Array<{ id: string; text: string; removed: boolean }>
}

export function initialReviewDraft(review: HostWriteReview | undefined): ReviewDraftState {
  return {
    summary: review?.summary ?? '',
    comments: (review?.comments ?? []).map((c) => ({ id: c.id, text: c.text, removed: false })),
  }
}

const keptComments = (draft: ReviewDraftState) => draft.comments.filter((c) => !c.removed)

/** A pull request to open, as the user is editing it in the card. */
export interface CreateDraftState {
  title: string
  description: string
  /** Ids of the card's reviewers the user removed. */
  removedReviewers: string[]
}

export function initialCreateDraft(card: HostWriteCard | undefined): CreateDraftState {
  return { title: card?.create?.title ?? '', description: card?.create?.description ?? '', removedReviewers: [] }
}

/** Removes the reviewer, or restores one already removed. */
export function toggleReviewer(draft: CreateDraftState, id: string): CreateDraftState {
  const removed = draft.removedReviewers.includes(id)
  return {
    ...draft,
    removedReviewers: removed ? draft.removedReviewers.filter((r) => r !== id) : [...draft.removedReviewers, id],
  }
}

/** Why the pull request cannot be opened as the user left it, or null. The rules the backend applies again. */
export function createDraftProblem(draft: CreateDraftState): string | null {
  const title = checkPrTitle(draft.title)
  if (!title.ok) return title.message
  const description = checkPrDescription(draft.description)
  return description.ok ? null : description.message
}

/**
 * What an approval sends back. `text` is the card's textarea as the user left
 * it; `draft` the review and `create` the pull request as the user left them.
 */
export function hostWriteResponse(
  card: HostWriteCard,
  button: HostWriteButton,
  text: string,
  draft: ReviewDraftState,
  create?: CreateDraftState,
): HostWriteResponse {
  if (card.action === 'create') {
    if (!create) return {}
    const reviewers = card.create?.reviewers
    return {
      title: create.title,
      description: create.description,
      ...(reviewers
        ? { reviewers: reviewers.filter((r) => !create.removedReviewers.includes(r.id)).map((r) => r.id) }
        : {}),
    }
  }
  if (card.action === 'comment') return { text }
  if (card.action === 'review') {
    if (!button.verdict) return {}
    return {
      verdict: button.verdict,
      summary: draft.summary,
      comments: keptComments(draft).map((c) => ({ id: c.id, text: c.text })),
    }
  }
  if (card.action !== 'reply') return {}
  return { text, resolve: button.id === 'post-resolve' }
}

/** Why this verdict cannot be submitted with the draft as it stands, or null. The rule the backend applies again. */
export function reviewButtonProblem(card: HostWriteCard, verdict: ReviewEvent, draft: ReviewDraftState): string | null {
  if (!card.review) return 'This card has no review.'
  return reviewVerdictProblem(card.host, card.review, verdict, draft.summary, keptComments(draft))
}

/** Null when the reply or comment may be posted, else why not. The same rule the backend applies. */
export function replyTextProblem(card: HostWriteCard, text: string): string | null {
  if (card.action === 'comment') {
    const comment = checkCommentText(text)
    return comment.ok ? null : comment.message
  }
  if (card.action !== 'reply') return null
  const check = checkReplyText(text)
  return check.ok ? null : check.message
}

/** "Bitbucket · web-app #612 · sync/worker.py:88", or "GitHub · acme/app" for a pull request to open. */
export function hostWriteContext(card: HostWriteCard): string {
  return [PR_HOST_LABEL[card.host], card.prLabel, card.location].filter(Boolean).join(' · ')
}

export interface HostWriteScopePolicy {
  /** Whether the user can edit the draft before approving (`admin` scope). */
  canEdit: boolean
  /** Whether Approve buttons are enabled (`chat` scope plus a valid `shown` digest when not `admin`). */
  canApprove: boolean
  /** Digest sent with a non-admin approval so the backend broker verifies the full draft was shown. */
  shownDigest: string | null
  /** Inline guidance shown when a scope is absent, or null for an `admin` peer. */
  scopePrompt: string | null
}

/**
 * Pure scope rules for `HostWriteApprovalCard` on local and remote peers.
 * Admin peers (local desktop, SSH/admin servers) edit and approve freely.
 * Scoped remote peers (paired laptops) approve the exact draft with `shown`
 * and see an inline prompt explaining how to edit or enable PR writes.
 */
export function hostWriteScopePolicy(
  requestId: string,
  card: HostWriteCard,
  scopes: readonly DeviceScope[] | null,
  machineLabel?: string | null,
): HostWriteScopePolicy {
  if (scopes === null) {
    return { canEdit: false, canApprove: false, shownDigest: null, scopePrompt: null }
  }
  const where = machineLabel?.trim() || 'the owning computer'
  if (scopes.includes('admin')) {
    return { canEdit: true, canApprove: true, shownDigest: null, scopePrompt: null }
  }
  if (!scopes.includes('chat')) {
    return {
      canEdit: false,
      canApprove: false,
      shownDigest: null,
      scopePrompt: `Enable PR writes in Settings > Devices or answer on ${where}.`,
    }
  }
  const shownDigest = hostWriteShownDigest(requestId, card)
  if (!shownDigest) {
    return {
      canEdit: false,
      canApprove: false,
      shownDigest: null,
      scopePrompt: `Answer on ${where}. You can deny it here.`,
    }
  }
  const scopePrompt = scopes.includes('pr-write')
    ? `Posts as drafted. Edit on ${where}.`
    : `Posts as drafted. Edit on ${where}, or enable PR writes in Settings > Devices to write directly.`
  return { canEdit: false, canApprove: true, shownDigest, scopePrompt }
}
