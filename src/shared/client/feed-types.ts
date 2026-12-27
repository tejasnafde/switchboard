/**
 * Flat chat feed item union shared by the Expo iOS app and the static web client.
 * Mirrors the desktop agent-store semantics in a transport-agnostic, React-free shape.
 */
import type { HostWriteCard } from '../agent-host-writes'
import type { CodexPermissionView } from '../codex-permission-request'
import type { SecretRequestCard } from '../agent-secret-request'
import type { OverageScope } from '../claude-rate-limit'
import type { MergeBackRow } from '../merge-back'
import type { PeerUndelivered } from '../peer-links'
import type { PeerMessageInitiator } from '../peer-messaging'
import type { FileDiffOmission, Question, TodoItem, UserMessagePillsMeta } from '../provider-events'
import type { SyntheticUserPart } from '../synthetic-message'
import type { UsageLimitRow } from '../usage-limit-row'

export type FeedItem =
  | {
      kind: 'user'
      id: string
      text: string
      at: number
      images?: string[]
      pillsMeta?: UserMessagePillsMeta
    }
  | {
      kind: 'text'
      id: string
      text: string
      stream: 'assistant' | 'reasoning' | 'plan'
      done: boolean
      durationMs?: number
      parentToolCallId?: string
    }
  | {
      kind: 'tool'
      id: string
      toolName: string
      input: unknown
      output?: string
      /** Part of the call was left out; `loadToolCall` serves the whole. */
      preview?: true
      state: 'running' | 'done'
      parentToolCallId?: string
      isError?: boolean
    }
  | { kind: 'denial'; id: string; toolName: string; reason: string }
  | {
      kind: 'approval'
      id: string
      requestId: string
      toolName: string
      detail: string
      requestType: string
      state: 'pending' | 'approve' | 'deny'
      reason?: string
      hostWrite?: HostWriteCard
      permissions?: CodexPermissionView
      secretRequest?: SecretRequestCard
      desktopOnly?: boolean
      closed?: true
    }
  | { kind: 'question'; id: string; requestId: string; questions: Question[]; answers?: string[][] }
  | { kind: 'plan'; id: string; planId: string; markdown: string }
  | {
      kind: 'fileEdit'
      id: string
      relPath: string
      changeKind: 'add' | 'modify' | 'delete'
      oldContent: string
      newContent: string
      diffOmitted?: FileDiffOmission
    }
  | { kind: 'error'; id: string; message: string }
  /** A usage limit with a known reset (`shared/usage-limit-row.ts`); the agent's text is `row.message`. */
  | { kind: 'usageLimit'; id: string; row: UsageLimitRow }
  | {
      kind: 'secretLine'
      id: string
      messageId: string
      requestId: string
      name: string
      state: 'saved' | 'declined' | 'expired'
    }
  | {
      kind: 'notice'
      id: string
      text: string
      switchMarker?: string
    }
  | { kind: 'synthetic'; id: string; part: SyntheticUserPart; at?: number }
  | { kind: 'undelivered'; id: string; messageId: string; row: PeerUndelivered }
  | { kind: 'mergeBack'; id: string; messageId: string; row: MergeBackRow }
  | { kind: 'retry'; id: string; turnId: string; message: string; active: boolean }
  | { kind: 'drift'; id: string; worktreePath: string; branch: string }
  | {
      kind: 'spendBlocked'
      id: string
      instanceId: string | null
      model: string | null
      reason: string | null
      scope: OverageScope
      resetsAtMs: number | null
    }
  | {
      kind: 'peer'
      id: string
      direction: 'sent' | 'received'
      initiator: PeerMessageInitiator
      peerThreadId: string
      peerLabel: string
      text: string
      at: number
    }
  | { kind: 'todo'; id: string; todoId: string; items: TodoItem[] }
