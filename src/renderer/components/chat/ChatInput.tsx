import { useChatWaitStore } from '../../stores/chat-wait-store'
import { createPortal } from 'react-dom'
import { useState, useCallback, useMemo, useRef, useEffect, type ReactNode } from 'react'
import { cn } from '../../lib/utils'
import { createRendererLogger } from '../../logger'

const log = createRendererLogger('chat:input')
import { ContextWindowMeter, type ContextWindowUsage } from './ContextWindowMeter'
import {
  discardDetachedDraftPayload,
  draftPayloadEquals,
  useDraftStore,
  type DraftPayload,
  type ImageAttachment,
  type DraftPill,
} from '../../stores/draft-store'
import { coversFor, reconcileSelectedModel } from '@shared/model-reconcile'
import { followUpDelivery, sendAction, waitsForIdle, type TurnDelivery } from '@shared/turn-delivery'
import { followOffNotice, followSuggestionView, type FollowSuggestionMode } from '@shared/follow-suggestions'
import { useFollowUpDefault } from '../../services/effective-settings'
import { CloseIcon, PaperclipIcon } from './chat-icons'
import {
  attachmentLabel,
  hasMismatchedMachineAttachment,
  LARGE_PASTE_BYTES,
  MAX_ATTACHMENT_BYTES,
  MAX_UPLOAD_ATTACHMENT_BYTES,
  ONLY_ON_THIS_MAC,
  saveAttachmentForMachine,
  sortAttachments,
  UPLOAD_FAILED,
  type AttachmentRefusal,
} from '../../services/attachment-intake'
import { AttachmentRefusalTile } from './AttachmentRefusalTile'
import { ComposerNoticeLine } from './ComposerNoticeLine'
import { ComposerSendButton } from './ComposerSendButton'
import type { ComposerNotice } from '../../services/composer-notices'
import { longMessageState, typedText } from '../../services/composer-status'
import { attachmentPromptLine, nextPastedTextName, type AttachmentKind } from '@shared/attachments'
import { PillChipVisual } from './lexical/PillChipVisual'
import { useChatDropZone } from './useChatDropZone'
import { Dialog, DialogContent, DialogTitle } from '../ui/dialog'
import { modelsForAgent, type ModelOption, type ReasoningEffort } from '@shared/models'
import { effortControlFor, effortPick } from '@shared/effort'
import { sessionCostLabel, turnTokensLabel } from '@shared/format'
import { defaultInstanceId, type AgentType, type ProviderSkill } from '@shared/types'
import { useAgentStore } from '../../stores/agent-store'
import { useShallow } from 'zustand/react/shallow'
import { describeRelocationOutcome } from '../../services/execution-root-relocation'
import type { RelocationReason } from '@shared/execution-root-relocation'
import { UnifiedProviderPicker } from './UnifiedProviderPicker'
import { useSkillStore } from '../../stores/skill-store'
import { useSpendBlockStore } from '../../stores/spend-block-store'
import { describeSpendBlock, findSpendBlock } from '@shared/spend-block'
import { SlashCommandMenu } from './SlashCommandMenu'
import { resolvePickerKeydown } from './picker-keydown'
import {
  detectSlashTrigger,
  filterSlashCommands,
  mergeWithAgentSkills,
  commandInsertion,
  SLASH_COMMANDS,
  supportsCompact,
  type SlashCommand,
  type SlashCommandContext,
} from './slash-commands'
import { detectAtTrigger, detectSkillTrigger, filterAtMatches } from './at-mention'
import {
  detectPeerPickTrigger,
  peerPickReplacement,
  pinSendToTarget,
  SEND_TO_EMPTY_MESSAGE,
  sendToPickAfterSend,
  sendToPickerItems,
  sendToPickInsertion,
  type PeerPickCommand,
} from './send-to-command'
import { pinLinkTarget } from './link-command'
import { fuzzyScore } from '../../services/fuzzy-score'
import { AtMentionMenu } from './AtMentionMenu'
import { ComposerFooter } from './ComposerFooter'
import type { ComposerActivity } from './ComposerWorkingIndicator'
import { QueuedFollowUps } from './QueuedFollowUps'
import {
  droppedFolders,
  RICH_TEXTAREA_MIN_HEIGHT,
  RichChatTextarea,
  type RichChatTextareaHandle,
} from './lexical/RichChatTextarea'
import { serializeBodyWithPills } from '../../services/chat-input-body'
import { pasteLabel, shouldCollapsePaste } from '../../services/paste-collapse'
import {
  desktopComposerRecoveryAction,
  desktopComposerFingerprint,
  desktopPreparedTurns,
  desktopTurnAttempts,
} from '../../services/desktop-turn-submission'
import { onUserTurnAccepted } from '../../services/session-events'
import { registerComposer } from '../../services/composer-registry'
import type { RuntimeMode, UserMessagePillsMeta } from '@shared/provider-events'
import { Button } from '../ui/button'
import { confirm } from '../ui/confirm'
import { useRenderCount } from '../../services/render-counter'
import { toComposerImage } from '../../services/image-intake'
import { modelsCacheKeyFor } from '../../services/machine-accounts'
import { ipcErrorMessage } from '../../services/ipc-error'

export type ChatSendResult =
  | { accepted: true }
  | {
      accepted: false
      error: string
      delivery?: 'rejected' | 'ambiguous'
      recoveryOrigin?: string
    }

interface ComposerRecovery {
  sessionId: string
  origin?: string
  fingerprint: string
  payload: DraftPayload
  error: string
  ambiguous: boolean
  restored: boolean
  collisionPayload?: DraftPayload
  collisionFingerprint?: string
  collisionOrigin?: string
  /** The user closed the banner. The recovery itself still guards the next send. */
  dismissed?: boolean
}

export function shouldFetchLiveModels(
  agentType: AgentType,
  sessionId: string | null | undefined,
  sessionIsActive: boolean,
): boolean {
  if (!sessionId) return false
  // OpenCode's catalog belongs to the binary, so the backend can answer from
  // another open OpenCode session before this one has started.
  return sessionIsActive || agentType === 'opencode'
}

interface ChatInputProps {
  sessionId?: string | null
  onSend: (
    message: string,
    mode?: string,
    images?: ImageAttachment[],
    extras?: {
      origin?: string
      confirmedRecoveryOrigin?: string
      displayBody?: string
      pillsMeta?: UserMessagePillsMeta
      draft?: DraftPayload
    },
  ) => Promise<ChatSendResult>
  disabled?: boolean
  placeholder?: string
  agentType: AgentType
  onAgentTypeChange: (type: AgentType) => void
  canChangeAgent: boolean
  /** Selected provider-instance id. Falls back to default in main. */
  instanceId?: string
  onInstanceChange?: (instanceId: string | undefined) => void
  runtimeMode?: RuntimeMode
  onRuntimeModeChange?: (mode: RuntimeMode) => void
  contextUsage?: ContextWindowUsage
  model?: string
  onModelChange?: (model: string) => void
  /** Model the backend resolved to, when the user pinned nothing. */
  resolvedModel?: string
  /** Current reasoning-effort tier (Codex only). */
  reasoningEffort?: ReasoningEffort
  onReasoningEffortChange?: (effort: ReasoningEffort) => void
  /** True when the agent is currently generating a response */
  isRunning?: boolean
  /** Stops the running turn from the empty draft's Stop button or `/stop`. */
  onInterrupt?: () => void
  /** Announced while working, sending, or creating a chat. */
  activity?: ComposerActivity | null
  /** Clear all messages in the current session (for /clear slash command) */
  onClearMessages?: () => void
  /** Archive the current conversation (for /archive slash command) */
  onArchive?: () => void
  /** Show slash-command help overlay */
  onShowSlashHelp?: () => void
  /** `/merge-back`: open the dialog that sends this fork's work to its parent. */
  onMergeBack?: () => void
  /** `/compact` and the button by the context meter. */
  onCompact?: () => void
  /** Rendered first in the footer bar (the landing screen's project chip). */
  leadingControl?: ReactNode
  notices?: ComposerNotice[]
  actionTray?: ReactNode
  turnBlocked?: boolean
}

/** A refused file shown as a tile until it is removed, retried, sent past or the chat changes. */
type RefusalTile = AttachmentRefusal & { id: string; retrying?: boolean }

let refusalSeq = 0
function refusalTiles(refused: AttachmentRefusal[]): RefusalTile[] {
  return refused.map((r) => ({ ...r, id: `refusal_${++refusalSeq}` }))
}

/** A Pasted text chip for `text`; the composer's paste path and Make it a chip share it. */
function newPastePill(text: string) {
  return {
    id: `paste_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
    kind: 'terminal' as const,
    label: pasteLabel(text),
    content: text,
  }
}

const LIGHTBOX_KBD = 'rounded-[3px] bg-[rgba(255,255,255,0.14)] px-[4px] text-[11px] text-[#fff]'

/** The machine id a session runs on (`'local'` for this Mac). */
function machineIdOf(sessionId: string): string {
  return useAgentStore.getState().sessions.find((s) => s.id === sessionId)?.machineId ?? 'local'
}

/** Copy an image, by its object URL, to the clipboard as a PNG. */
function copyImageToClipboard(url: string): void {
  const imgEl = document.createElement('img')
  imgEl.src = url
  imgEl.onload = () => {
    const canvas = document.createElement('canvas')
    canvas.width = imgEl.naturalWidth
    canvas.height = imgEl.naturalHeight
    canvas.getContext('2d')?.drawImage(imgEl, 0, 0)
    canvas.toBlob((blob) => {
      if (!blob) return
      navigator.clipboard.write([new ClipboardItem({ 'image/png': blob })]).catch((err) => {
        log.warn('failed to copy preview image to clipboard', err)
      })
    }, 'image/png')
  }
}

// Attach/Send sit inside the input box at its bottom-right, inset so they are
// centred on a one-line draft and stay pinned to the corner as it grows.
// The size is Button's `icon-round`.
const COMPOSER_ACTION_SIZE = '24px'
const COMPOSER_ACTION_INSET = `calc((${RICH_TEXTAREA_MIN_HEIGHT}px - ${COMPOSER_ACTION_SIZE}) / 2)`
const COMPOSER_ACTION_GAP = 6
const COMPOSER_TEXT_GAP = 8

const COMPOSER_ACTIONS_INSET = `calc(${COMPOSER_ACTION_INSET} + 2 * ${COMPOSER_ACTION_SIZE} + ${COMPOSER_ACTION_GAP + COMPOSER_TEXT_GAP}px)`
/** Room for the "48.2k" counter left of Attach (up to "999k" at 11px, its margin and the gap). */
const COMPOSER_COUNTER_WIDTH = 40
const COMPOSER_ACTIONS_COUNTER_INSET = `calc(${COMPOSER_ACTIONS_INSET} + ${COMPOSER_COUNTER_WIDTH}px)`

// Module-level constant - referential equality across renders so the
// `pills` selector doesn't fabricate a new array when a session has
// no pills yet. Without this, every render produced a fresh `[]` and
// downstream memos invalidated.
const EMPTY_PILLS: DraftPill[] = []
const EMPTY_IMAGES: import('../../stores/draft-store').ImageAttachment[] = []
const EMPTY_VARIANTS: string[] = []

export function ChatInput({
  sessionId,
  onSend,
  disabled = false,
  placeholder = 'Message the agent...',
  agentType,
  onAgentTypeChange,
  canChangeAgent,
  instanceId,
  onInstanceChange,
  runtimeMode,
  onRuntimeModeChange,
  contextUsage,
  model,
  onModelChange,
  resolvedModel,
  reasoningEffort,
  onReasoningEffortChange,
  isRunning = false,
  onInterrupt,
  activity = null,
  onClearMessages,
  onArchive,
  onShowSlashHelp,
  onMergeBack,
  onCompact,
  leadingControl,
  notices = [],
  actionTray,
  turnBlocked = false,
}: ChatInputProps) {
  useRenderCount('ChatInput')
  // Static fallback list - used until a dynamic fetch returns (OpenCode
  // shells out to `opencode models`; Claude asks the live SDK query).
  // Prevents the dropdown from being empty on first render.
  const staticModels = modelsForAgent(agentType)
  const [dynamicModels, setDynamicModels] = useState<typeof staticModels | null>(null)
  // Set once this chat's own session answered; the pre-session catalog never overwrites it.
  const liveListRef = useRef(false)

  // The machine the chat runs on owns its accounts and models: a remote chat
  // lists and probes that machine's, never this Mac's.
  // Unset stays unset: the router then routes by threadId, which knows a remote thread.
  const sessionMachineId = useAgentStore((s) => s.sessions.find((x) => x.id === sessionId)?.machineId)
  const machineId = sessionMachineId ?? 'local'

  // Claude model availability is per account, so the cache key includes the
  // instance - instance A's list must not hydrate instance B's picker. A remote
  // machine's ids can repeat this Mac's, so its key names the machine too.
  const modelsCacheKey = modelsCacheKeyFor(machineId, agentType, instanceId)

  const persistDynamicModels = useCallback(
    (models: ModelOption[]) => {
      setDynamicModels(models)
      void window.api.settings?.set?.(modelsCacheKey, JSON.stringify(models))
    },
    [modelsCacheKey],
  )

  // Stale-while-revalidate: hydrate the last-known dynamic list from the
  // settings cache instantly; live fetches overwrite it when they land.
  useEffect(() => {
    let cancelled = false
    setDynamicModels(null)
    window.api.settings
      ?.get?.(modelsCacheKey)
      .then((raw: string | null) => {
        if (cancelled || !raw) return
        try {
          const parsed = JSON.parse(raw) as ModelOption[]
          if (Array.isArray(parsed) && parsed.length > 0) {
            // prev ?? parsed: never clobber a live fetch that beat the cache read.
            setDynamicModels((prev) => prev ?? parsed)
          }
        } catch (err) {
          log.warn('corrupt dynamic-model cache, awaiting live fetch', { key: modelsCacheKey, err })
        }
      })
      .catch((err) => {
        log.debug('no model cache yet for settings key', { key: modelsCacheKey, err })
      })

    // Then the instance's live catalog without waiting for a session, so a
    // model launched after this release shows up in a new chat. A running
    // session's own list, once it lands, stays authoritative.
    liveListRef.current = false
    window.api.provider
      .listCatalog?.({ threadId: sessionId ?? undefined, machineId: sessionMachineId, agentType, instanceId })
      .then((catalog) => {
        if (cancelled || liveListRef.current || !catalog?.length) return
        persistDynamicModels(catalog)
      })
      .catch((err: unknown) => log.warn('catalog probe failed, keeping cached list', err))

    return () => {
      cancelled = true
    }
  }, [agentType, sessionId, machineId, sessionMachineId, instanceId, persistDynamicModels])

  // The picker's Refresh: ask the agent itself again, past the backend's
  // cached answer, for a model it started offering minutes ago. It also
  // overrides a running session's list, which is what the user just asked for.
  // The ask takes seconds and the picker can change agent or account while it
  // runs, so the answer is dropped unless it is still for the same account.
  const [refreshingModels, setRefreshingModels] = useState(false)
  // The chat as well as the account: the same account on another machine
  // answers with that machine's models, so a refresh for this chat must not
  // land in the next one.
  const refreshKey = `${modelsCacheKey}:${sessionId ?? ''}`
  const askedForRef = useRef(refreshKey)
  useEffect(() => {
    askedForRef.current = refreshKey
    // The spinner belongs to the chat that was asked, not to this one.
    setRefreshingModels(false)
  }, [refreshKey])
  const refreshModels = useCallback(() => {
    const askedFor = refreshKey
    setRefreshingModels(true)
    window.api.provider
      .listCatalog?.({
        threadId: sessionId ?? undefined,
        machineId: sessionMachineId,
        agentType,
        instanceId,
        force: true,
      })
      .then((catalog) => {
        if (askedFor !== askedForRef.current) return
        if (catalog?.length) persistDynamicModels(catalog)
      })
      .catch((err: unknown) => log.warn('model refresh failed, keeping the current list', err))
      .finally(() => {
        if (askedFor === askedForRef.current) setRefreshingModels(false)
      })
  }, [agentType, sessionId, machineId, sessionMachineId, instanceId, refreshKey, persistDynamicModels])

  // Provider catalogs only exist after startup, so fetch when the first turn
  // activates the session.
  const sessionIsActive = useAgentStore((s) => {
    const st = s.sessions.find((x) => x.id === sessionId)?.status
    return st === 'running' || st === 'thinking'
  })
  useEffect(() => {
    if (!sessionId || !shouldFetchLiveModels(agentType, sessionId, sessionIsActive)) return
    let cancelled = false
    let attempts = 0
    const tryFetch = () => {
      window.api.provider
        .listModels?.(sessionId)
        .then((models) => {
          if (cancelled) return
          if (models && models.length > 0) {
            liveListRef.current = true
            persistDynamicModels(models)
          } else if (attempts++ < 4) {
            setTimeout(tryFetch, 500 * (attempts + 1))
          }
        })
        .catch((err) => {
          log.debug(`listModels failed for ${sessionId} - keeping fallback list`, err)
        })
    }
    tryFetch()
    return () => {
      cancelled = true
    }
  }, [agentType, sessionId, sessionIsActive, persistDynamicModels])

  const models = dynamicModels && dynamicModels.length > 0 ? dynamicModels : staticModels

  const costLabel = sessionCostLabel(useAgentStore((s) => s.sessions.find((x) => x.id === sessionId)?.costUsd))
  const lastTurnTokens = useAgentStore((s) => s.sessions.find((x) => x.id === sessionId)?.lastTurnTokens)
  const tokensLabel = turnTokensLabel(lastTurnTokens?.inputTokens, lastTurnTokens?.outputTokens)
  const promptSuggestion = useAgentStore((s) => s.sessions.find((x) => x.id === sessionId)?.promptSuggestion ?? null)
  const availableVariants = useAgentStore(
    (s) => s.sessions.find((x) => x.id === sessionId)?.availableVariants ?? EMPTY_VARIANTS,
  )
  const currentVariant = useAgentStore((s) => s.sessions.find((x) => x.id === sessionId)?.currentVariant ?? '')
  const variantModelId = useAgentStore((s) => s.sessions.find((x) => x.id === sessionId)?.variantModelId ?? '')
  const effortControl = useMemo(
    () =>
      effortControlFor({
        agentType,
        model,
        resolvedModel,
        models,
        reasoningEffort,
        variants: { available: availableVariants, current: currentVariant, modelId: variantModelId },
      }),
    [agentType, model, resolvedModel, models, reasoningEffort, availableVariants, currentVariant, variantModelId],
  )
  const pickEffort = useCallback(
    (value: string) => {
      // With no pinned model, the variants' own model id is the one to rewrite.
      // The shown choices can come from the catalog, for a model the agent has not reported yet.
      const available = [...availableVariants, ...(effortControl?.choices.map((c) => c.value) ?? [])]
      const pick = effortPick(agentType, value, { model: model || variantModelId, available })
      if (pick?.kind === 'model') onModelChange?.(pick.model)
      else if (pick?.kind === 'effort') onReasoningEffortChange?.(pick.effort)
    },
    [agentType, model, variantModelId, availableVariants, effortControl, onModelChange, onReasoningEffortChange],
  )
  // Checked against the live (or last cached live) catalog only: the static
  // list is not evidence that a model was retired.
  const pickUnavailable =
    Boolean(model) &&
    Boolean(dynamicModels?.length) &&
    !reconcileSelectedModel(model, { models: dynamicModels ?? [] }, coversFor(agentType))

  // Per-session draft - reads from store, updates on every keystroke
  const draft = useDraftStore((s) => (sessionId ? (s.drafts[sessionId] ?? '') : ''))
  const setDraft = useDraftStore((s) => s.setDraft)
  const clearDraft = useDraftStore((s) => s.clearDraft)
  // CRITICAL: select the raw map and derive `pills` via useMemo with a
  // stable EMPTY_PILLS sentinel. The previous `?? []` selector returned a
  // brand-new array literal on every render whenever the session had no
  // pills, which cascaded into a new `pillsById` object → new RichChatTextarea
  // props → Lexical OnChangePlugin re-registering → infinite update loop.
  const pillsBySession = useDraftStore((s) => s.pillsBySession)
  const pills = useMemo(
    () => (sessionId ? (pillsBySession[sessionId] ?? EMPTY_PILLS) : EMPTY_PILLS),
    [pillsBySession, sessionId],
  )
  // Per session, exactly like drafts and pills - the previous component-local
  // useState survived a conversation switch (nothing remounts ChatInput), so a
  // pasted image followed the user into every chat they opened and was sent
  // from whichever one they hit Send in.
  const imagesBySession = useDraftStore((s) => s.imagesBySession)
  const images = useMemo(
    () => (sessionId ? (imagesBySession[sessionId] ?? EMPTY_IMAGES) : EMPTY_IMAGES),
    [imagesBySession, sessionId],
  )
  const addImagesToSession = useDraftStore((s) => s.addImages)
  const removeImageFromSession = useDraftStore((s) => s.removeImage)
  const clearImages = useDraftStore((s) => s.clearImages)
  const removePill = useDraftStore((s) => s.removePill)
  const clearPills = useDraftStore((s) => s.clearPills)

  // Local mirror of the body string. Lexical owns the editor state; this
  // is the plain-text-with-pill-tokens representation that flows through
  // draft persistence, slash detection, and Send.
  const [value, setValue] = useState(draft)
  const providerWait = useChatWaitStore((s) => (sessionId ? s.waits[sessionId] : undefined))
  const [sendError, setSendError] = useState<string | null>(null)
  const [recoveries, setRecoveries] = useState<Record<string, ComposerRecovery>>({})
  const recoveriesRef = useRef<Record<string, ComposerRecovery>>({})
  const updateRecoveries = useCallback(
    (updater: (current: Record<string, ComposerRecovery>) => Record<string, ComposerRecovery>) => {
      const next = updater(recoveriesRef.current)
      recoveriesRef.current = next
      setRecoveries(next)
    },
    [],
  )
  const recovery = sessionId ? (recoveries[sessionId] ?? null) : null
  const [isSubmitting, setIsSubmitting] = useState(false)
  const submittingRef = useRef(false)
  const submissionRef = useRef(0)
  const acceptedOriginsRef = useRef(new Set<string>())
  const pendingOriginsRef = useRef(new Set<string>())
  const sessionIdRef = useRef(sessionId)
  sessionIdRef.current = sessionId
  // Live caret offset into `value`. Updated on every editor change so we
  // can re-detect slash triggers without dipping into the editor.
  const [caret, setCaret] = useState<number | null>(null)
  const [refusals, setRefusals] = useState<RefusalTile[]>([])
  /** Attachments still being copied or converted (HEIC); Send waits for them so none is left behind. */
  const [savingCount, setSavingCount] = useState(0)
  /** The last large paste folded into a file, until it is sent, removed or kept inline. */
  const [pasteNotice, setPasteNotice] = useState<{ pillId: string; name: string; text: string; kb: number } | null>(
    null,
  )
  const [previewImageId, setPreviewImageId] = useState<string | null>(null)

  // Slash command popover state: `null` when closed; trigger info when open
  const [slashQuery, setSlashQuery] = useState<string | null>(null)
  const [slashActiveIdx, setSlashActiveIdx] = useState(0)
  const [agentSkills, setAgentSkills] = useState<ProviderSkill[]>([])
  const skillsScope = `${sessionId ?? ''}\u0000${agentType}\u0000${instanceId ?? ''}`
  const skillsScopeRef = useRef(skillsScope)
  skillsScopeRef.current = skillsScope
  const skillsRequestRef = useRef(0)
  // @-mention popover state. Parallel to the slash-popover; at most one
  // is open at a time (different trigger chars on the same token).
  const [atQuery, setAtQuery] = useState<string | null>(null)
  const [atActiveIdx, setAtActiveIdx] = useState(0)
  // `/send-to` and `/link` target picker: the commands need an exact chat
  // title, so offer the open ones rather than making the user recall one.
  const [sendToQuery, setSendToQuery] = useState<string | null>(null)
  const [sendToActiveIdx, setSendToActiveIdx] = useState(0)
  const sendToRangeRef = useRef<{ start: number; end: number } | null>(null)
  const sendToCommandRef = useRef<PeerPickCommand>('send-to')
  const sendToPickRef = useRef<{ sessionId: string; id: string; title: string; command: PeerPickCommand } | null>(null)
  const [atFiles, setAtFiles] = useState<string[]>([])
  const [atLoading, setAtLoading] = useState(false)
  // Read on demand, not subscribed: `sessions` changes identity on every
  // streamed token, so subscribing would re-render the composer per token.
  const sendToItems = useMemo(() => {
    if (sendToQuery === null || !sessionId) return []
    return sendToPickerItems(useAgentStore.getState().sessions, sessionId).filter(
      (i) => sendToQuery === '' || fuzzyScore(sendToQuery, i.label) !== null,
    )
  }, [sendToQuery, sessionId])
  const sendToMatches = useMemo(() => sendToItems.map((i) => i.label), [sendToItems])
  // `:` skill picker: expands a local skill's SKILL.md into the composer as text.
  const [skillQuery, setSkillQuery] = useState<string | null>(null)
  const [skillActiveIdx, setSkillActiveIdx] = useState(0)
  const skillRangeRef = useRef<{ start: number; end: number } | null>(null)
  const skillMatches = useMemo(
    () =>
      skillQuery === null
        ? []
        : filterAtMatches(
            skillQuery,
            // Codex lists a SKILL.md path for real skills; its other entries are not files.
            agentSkills.filter((s) => s.source !== 'codex' || s.path).map((s) => s.name),
          ),
    [skillQuery, agentSkills],
  )

  // Single fuzzy scan per keystroke, shared by the keyboard handler and the
  // menu. Previously the keydown handler re-ran filterAtMatches (a full-list
  // fuzzyScore pass, 10k+ files) unmemoized on every keydown, on top of the
  // menu's own memoized copy.
  const atMatches = useMemo(() => (atQuery !== null ? filterAtMatches(atQuery, atFiles) : []), [atQuery, atFiles])
  const atRangeRef = useRef<{ start: number; end: number } | null>(null)
  // Per-instance file-list cache, mirroring QuickOpenModal's per-mount ref.
  // Dies with ChatInput, so a closed-and-reopened chat picks up tree changes
  // - and we never accumulate entries across visited projects.
  const atFilesCacheRef = useRef<{ repoRoot: string; files: string[] } | null>(null)

  // Fetch the agent's slash commands/skills (Claude SDK init.commands,
  // Codex skills/list, OpenCode ACP available_commands_update) so the
  // slash menu can surface them alongside our Switchboard built-ins.
  // Re-run when sessionId or agentType changes so a session swap doesn't
  // show stale skills.
  // Stable fetcher - also called from the slash-trigger path below so the
  // menu refreshes the moment the user opens `/`, not just on session
  // mount. Without this, `system/init` (Claude SDK) hadn't fired yet at
  // mount time and skills would stay empty until the user reloaded.
  const fetchSkills = useCallback(() => {
    if (!sessionId) {
      setAgentSkills([])
      return
    }
    const request = ++skillsRequestRef.current
    const requestScope = skillsScope
    setAgentSkills([])
    window.api.provider
      .listSkills?.(sessionId)
      .then((skills: ProviderSkill[]) => {
        if (request !== skillsRequestRef.current || requestScope !== skillsScopeRef.current) return
        if (Array.isArray(skills) && skills.length > 0) {
          setAgentSkills(skills)
        }
      })
      .catch((err) => {
        log.debug(`listSkills failed for ${sessionId} - keeping current list, built-ins still work`, err)
      })
  }, [sessionId, agentType, instanceId, skillsScope])

  useEffect(() => {
    if (!sessionId) {
      setAgentSkills([])
      return
    }
    const request = ++skillsRequestRef.current
    const requestScope = skillsScope
    setAgentSkills([])
    let cancelled = false
    // The agent may not have initialized yet; retry a couple of times so
    // the menu populates as soon as `system/init` lands.
    let attempts = 0
    const tryFetch = () => {
      window.api.provider
        .listSkills?.(sessionId)
        .then((skills: ProviderSkill[]) => {
          if (cancelled || request !== skillsRequestRef.current || requestScope !== skillsScopeRef.current) return
          if (skills && skills.length > 0) {
            setAgentSkills(skills)
          } else if (attempts++ < 4) {
            setTimeout(tryFetch, 500 * (attempts + 1))
          }
        })
        .catch((err) => {
          log.debug(`listSkills retry failed for ${sessionId} - keeping [], built-ins still work`, err)
        })
    }
    tryFetch()
    return () => {
      cancelled = true
    }
  }, [sessionId, agentType, instanceId, skillsScope])

  const canCompact = !!onCompact && supportsCompact(agentType, agentSkills)
  const mergedCommands = useMemo(
    () =>
      mergeWithAgentSkills(
        canCompact ? SLASH_COMMANDS : SLASH_COMMANDS.filter((c) => c.name !== 'compact'),
        agentSkills,
      ),
    [agentSkills, canCompact],
  )

  // Publish the merged skill-name set so MessageBubble can validate
  // leading `/<cmd>` chips against a real registry instead of rendering
  // the chip for any slash-shaped token (which would let typos like
  // `/halp` masquerade as recognized skills in sent bubbles).
  const setSkillNames = useSkillStore((s) => s.setSkillNames)
  useEffect(() => {
    if (!sessionId) return
    setSkillNames(
      sessionId,
      mergedCommands.map((c) => c.name),
    )
  }, [sessionId, mergedCommands, setSkillNames])

  // Resolve the instance id the way the backend does: it records the RESOLVED
  // id, so looking up a bare `undefined` never matched. Not memoized because
  // `Date.now()` is not a reactive dep and a memo kept the banner up past expiry.
  const spendBlocks = useSpendBlockStore((s) => s.blocks)
  const spendBlock = findSpendBlock(
    spendBlocks,
    instanceId ?? defaultInstanceId(agentType),
    model || resolvedModel || null,
    Date.now(),
  )

  const slashRangeRef = useRef<{ start: number; end: number } | null>(null)
  const composerRef = useRef<HTMLDivElement>(null)
  const richRef = useRef<RichChatTextareaHandle>(null)
  const resendRef = useRef<() => boolean>(() => false)
  useEffect(() => {
    if (!sessionId) return
    return registerComposer(sessionId, {
      focus: (atEnd) => richRef.current?.focus(atEnd),
      resend: () => resendRef.current(),
    })
  }, [sessionId])
  const filePickerRef = useRef<HTMLInputElement>(null)
  // Track which pill ids we've already inserted into the editor so the
  // sync effect (below) doesn't double-insert when `pills` updates for
  // unrelated reasons (e.g. removePill firing).
  const insertedPillsRef = useRef<Set<string>>(new Set())

  // Sync local `value` whenever the store's draft changes (either because
  // the user switched sessions, OR because an external action - slash
  // command, "forward to" - wrote to the draft). Lexical's HydrationPlugin
  // watches `value` and reconciles the editor when it diverges from the
  // serialized editor state.
  useEffect(() => {
    if (draft !== value) setValue(draft)
    // `value` intentionally excluded - see textarea-era comment.
  }, [sessionId, draft])

  useEffect(() => {
    submissionRef.current += 1
    submittingRef.current = false
    setIsSubmitting(false)
    setSendError(null)
    setRefusals([])
    setPasteNotice(null)
  }, [sessionId])

  // Map of pill id → metadata, used by the editor to render chips and by
  // Send to expand `[[pill:id]]` tokens into wire content.
  const pillsById = useMemo(() => {
    const out: Record<string, (typeof pills)[number]> = {}
    for (const p of pills) out[p.id] = p
    return out
  }, [pills])

  const composerFingerprint = useMemo(
    () =>
      desktopComposerFingerprint({
        value,
        runtimeMode,
        pills: pills.map((pill) => ({
          id: pill.id,
          kind: pill.kind,
          label: pill.label,
          content: pill.content,
        })),
        images: images.map((image) => ({
          id: image.id,
          name: image.file.name,
          size: image.file.size,
          type: image.file.type,
          lastModified: image.file.lastModified,
        })),
      }),
    [value, runtimeMode, pills, images],
  )
  const recoveryAction = recovery
    ? desktopComposerRecoveryAction(recovery.fingerprint, composerFingerprint, recovery.ambiguous, recovery.restored)
    : 'send'
  const followUpDefault = useFollowUpDefault(sessionId)
  const sessionCanSteer = useAgentStore((st) =>
    sessionId ? st.sessions.find((s) => s.id === sessionId)?.canSteer : undefined,
  )
  const sendButton = isSubmitting
    ? { label: 'Sending', tooltip: 'Sending…' }
    : recoveryAction === 'retry-safe'
      ? { label: 'Retry safely', tooltip: 'Retry safely (Enter)' }
      : recoveryAction === 'retry'
        ? { label: 'Retry', tooltip: 'Retry (Enter)' }
        : sendAction(agentType, isRunning, followUpDefault, sessionCanSteer)
  const canRestore = Boolean(recovery && (!recovery.restored || recovery.collisionPayload))
  // `sendError` clears on the next edit. A recovery outlives edits, so its
  // error shows only while it still offers Restore: once the failed text is
  // back in the composer, editing it makes the error stale.
  const bannerError = sendError ?? (canRestore && !recovery?.dismissed ? (recovery?.error ?? null) : null)
  const dismissBanner = useCallback(() => {
    setSendError(null)
    if (sessionId && recoveriesRef.current[sessionId]) {
      updateRecoveries((current) => ({ ...current, [sessionId]: { ...current[sessionId], dismissed: true } }))
    }
  }, [sessionId, updateRecoveries])

  useEffect(
    () =>
      onUserTurnAccepted((acceptedSessionId, origin) => {
        if (pendingOriginsRef.current.has(origin)) acceptedOriginsRef.current.add(origin)
        const acceptedRecovery = recoveriesRef.current[acceptedSessionId]
        if (acceptedRecovery?.origin === origin) {
          desktopTurnAttempts.accept(acceptedSessionId, origin)
          desktopPreparedTurns.accept(acceptedSessionId, origin)
          const draftStore = useDraftStore.getState()
          const storedPills = draftStore.pillsBySession[acceptedSessionId] ?? EMPTY_PILLS
          const storedImages = draftStore.imagesBySession[acceptedSessionId] ?? EMPTY_IMAGES
          const storedPayload: DraftPayload = {
            text: draftStore.drafts[acceptedSessionId] ?? '',
            pills: storedPills,
            images: storedImages,
          }
          if (acceptedRecovery.collisionPayload) {
            discardDetachedDraftPayload(acceptedRecovery.payload, [acceptedRecovery.collisionPayload, storedPayload])
            const collisionPayload = acceptedRecovery.collisionPayload
            const restored = draftStore.restoreDraftPayloadIfEmpty(acceptedSessionId, collisionPayload)
            updateRecoveries((current) => ({
              ...current,
              [acceptedSessionId]: {
                sessionId: acceptedSessionId,
                origin: acceptedRecovery.collisionOrigin,
                fingerprint: acceptedRecovery.collisionFingerprint ?? desktopComposerFingerprint(collisionPayload),
                payload: collisionPayload,
                error: 'The earlier delivery was accepted. This newer message was not sent.',
                ambiguous: false,
                restored,
              },
            }))
            if (acceptedSessionId === sessionId) {
              if (restored) setValue(collisionPayload.text)
              setSendError('The earlier delivery was accepted. This newer message was not sent.')
            }
            return
          }
          const restoredPayloadIsUnchanged =
            acceptedRecovery.restored &&
            draftPayloadEquals(
              {
                text: storedPayload.text,
                pills: storedPayload.pills,
                images: storedPayload.images,
              },
              acceptedRecovery.payload,
            )
          if (restoredPayloadIsUnchanged) {
            const detached = draftStore.detachDraftPayload(acceptedSessionId)
            discardDetachedDraftPayload(detached ?? acceptedRecovery.payload)
            if (acceptedSessionId === sessionId) {
              setValue('')
              insertedPillsRef.current.clear()
            }
          } else if (!acceptedRecovery.restored) {
            discardDetachedDraftPayload(acceptedRecovery.payload)
          }
          updateRecoveries((current) => {
            const next = { ...current }
            delete next[acceptedSessionId]
            return next
          })
          if (acceptedSessionId === sessionId) setSendError(null)
          return
        }
        if (!sessionId || acceptedSessionId !== sessionId) return
        if (!desktopTurnAttempts.matches(sessionId, composerFingerprint, origin)) return
        desktopTurnAttempts.accept(sessionId, origin)
        desktopPreparedTurns.accept(sessionId, origin)
        clearDraft(sessionId)
        clearPills(sessionId)
        clearImages(sessionId)
        setValue('')
        setSendError(null)
        insertedPillsRef.current.clear()
      }),
    [sessionId, composerFingerprint, clearDraft, clearPills, clearImages, updateRecoveries],
  )

  useEffect(
    () => () => {
      for (const pendingRecovery of Object.values(recoveriesRef.current)) {
        if (!pendingRecovery.restored) {
          discardDetachedDraftPayload(
            pendingRecovery.payload,
            pendingRecovery.collisionPayload ? [pendingRecovery.collisionPayload] : [],
          )
        }
        if (pendingRecovery.collisionPayload) {
          discardDetachedDraftPayload(pendingRecovery.collisionPayload)
        }
      }
      recoveriesRef.current = {}
    },
    [],
  )

  // ⌘L pill insertion: contextBridge.captureSelection() calls
  // addPill(sessionId, pill) and dispatches `sb-pill-added`. We listen
  // and insert the pill at the current caret position via Lexical's
  // INSERT_PILL_COMMAND. Going through a window event keeps contextBridge
  // free of Lexical/React coupling.
  useEffect(() => {
    if (!sessionId) return
    const handler = (ev: Event): void => {
      const e = ev as CustomEvent<{ sessionId: string; pillId: string }>
      if (e.detail.sessionId !== sessionId) return
      if (insertedPillsRef.current.has(e.detail.pillId)) return
      const pill = useDraftStore.getState().pillsBySession[sessionId]?.find((p) => p.id === e.detail.pillId)
      if (!pill) return
      richRef.current?.insertPill(pill)
      insertedPillsRef.current.add(e.detail.pillId)
    }
    window.addEventListener('sb-pill-added', handler)
    return () => window.removeEventListener('sb-pill-added', handler)
  }, [sessionId])

  // Pill ×-button removal: PillNode dispatches `sb-pill-remove` after
  // detaching itself from the editor. We sync by removing the metadata
  // from the draft-store so the chip catalog doesn't accumulate stale
  // entries.
  useEffect(() => {
    if (!sessionId) return
    const handler = (ev: Event): void => {
      const e = ev as CustomEvent<{ id: string }>
      removePill(sessionId, e.detail.id)
      insertedPillsRef.current.delete(e.detail.id)
    }
    window.addEventListener('sb-pill-remove', handler)
    return () => window.removeEventListener('sb-pill-remove', handler)
  }, [sessionId, removePill])

  const attach = useCallback(
    (
      targetSessionId: string,
      kind: AttachmentKind,
      name: string,
      path: string,
      label: string,
      machineId = 'local',
    ): string => {
      const id = `att_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`
      useDraftStore.getState().addPill(targetSessionId, {
        id,
        kind: 'file',
        label,
        content: attachmentPromptLine(kind, name, path),
        attached: true,
        ...(machineId !== 'local' ? { machineId } : {}),
      })
      return id
    },
    [],
  )

  /** Copy one file into the active machine's attachments folder and attach it; false when the save failed. */
  const saveFile = useCallback(
    async (target: string, file: File): Promise<boolean> => {
      try {
        const machineId = machineIdOf(target)
        const sourcePath = machineId === 'local' ? window.api.app.pathForFile(file) : ''
        const saved = await saveAttachmentForMachine(
          machineId,
          {
            name: file.name,
            sourcePath: sourcePath || undefined,
            readBytes: async () => new Uint8Array(await file.arrayBuffer()),
          },
          {
            saveLocal: (input) => window.api.app.saveAttachment(input),
            uploadRemote: (m, input) => window.api.app.uploadAttachment(m, input),
          },
        )
        attach(
          target,
          'file',
          file.name,
          saved.path,
          attachmentLabel(file.name, { pages: saved.pages }),
          saved.machineId,
        )
        return true
      } catch (err) {
        log.warn('attachment not saved', err)
        return false
      }
    },
    [attach],
  )

  // Images go inline as before. Other files are copied locally or uploaded to
  // the remote machine's attachments folder; folders stay local-only.
  const addAttachments = useCallback(
    async (files: File[], isFolder?: (file: File) => boolean) => {
      if (!sessionId) return
      const target = sessionId
      const machineId = machineIdOf(target)
      const remote = machineId !== 'local'
      setSendError(null)
      const sorted = sortAttachments(files, isFolder, remote ? MAX_UPLOAD_ATTACHMENT_BYTES : MAX_ATTACHMENT_BYTES)
      const refused = [...sorted.refused]
      setSavingCount((n) => n + 1)
      try {
        const images = await Promise.all(sorted.images.map(toComposerImage))
        addImagesToSession(
          target,
          images
            .filter((f): f is File => f !== null)
            .map((file) => ({
              id: `img_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
              file,
              previewUrl: URL.createObjectURL(file),
            })),
        )
      } finally {
        setSavingCount((n) => n - 1)
      }
      const show = () => {
        if (sessionIdRef.current === target && refused.length > 0)
          setRefusals((current) => [...current, ...refusalTiles(refused)])
      }
      setSavingCount((n) => n + 1)
      try {
        for (const file of sorted.files) {
          if (!(await saveFile(target, file)))
            refused.push({ name: file.name, reason: UPLOAD_FAILED, file, retry: true })
        }
        if (remote) {
          for (const folder of sorted.folders)
            refused.push({ name: folder.name, reason: ONLY_ON_THIS_MAC, file: folder })
        } else {
          for (const folder of sorted.folders) {
            const path = window.api.app.pathForFile(folder)
            const entries = path ? await window.api.app.folderEntryCount(path) : null
            if (entries === null) refused.push({ name: folder.name, reason: 'Could not be read' })
            else attach(target, 'folder', folder.name, path, attachmentLabel(folder.name, { entries }))
          }
        }
      } finally {
        setSavingCount((n) => n - 1)
      }
      show()
    },
    [sessionId, addImagesToSession, attach, saveFile],
  )

  const removeRefusal = useCallback((id: string) => {
    setRefusals((current) => current.filter((r) => r.id !== id))
  }, [])

  // Retry re-runs the save of a tile whose save failed; the tile goes once it is attached.
  const retryRefusal = useCallback(
    async (id: string) => {
      const tile = refusals.find((r) => r.id === id)
      if (!sessionId || !tile?.file || tile.retrying) return
      const target = sessionId
      const patch = (retrying: boolean) =>
        setRefusals((current) => current.map((r) => (r.id === id ? { ...r, retrying } : r)))
      patch(true)
      setSavingCount((n) => n + 1)
      try {
        const saved = await saveFile(target, tile.file)
        if (sessionIdRef.current !== target) return
        if (saved) removeRefusal(id)
        else patch(false)
      } finally {
        setSavingCount((n) => n - 1)
      }
    },
    [sessionId, refusals, saveFile, removeRefusal],
  )

  // A paste over LARGE_PASTE_BYTES becomes `pasted-text-N.txt`, so a long log
  // does not slow the editor. Cmd+Shift+V or "Keep inline" pastes it as text.
  const foldLargePaste = useCallback(
    (text: string): boolean => {
      if (!sessionId) return false
      const bytes = new TextEncoder().encode(text)
      if (bytes.byteLength <= LARGE_PASTE_BYTES) return false
      const target = sessionId
      const machineId = machineIdOf(target)
      if (machineId !== 'local' && bytes.byteLength > MAX_UPLOAD_ATTACHMENT_BYTES) return false
      const name = nextPastedTextName(pills.map((p) => p.label))
      setSavingCount((n) => n + 1)
      saveAttachmentForMachine(
        machineId,
        { name, bytes },
        {
          saveLocal: (input) => window.api.app.saveAttachment(input),
          uploadRemote: (m, input) => window.api.app.uploadAttachment(m, input),
        },
      )
        .then((saved) => {
          const lines = text.split('\n').length
          const pillId = attach(target, 'file', name, saved.path, attachmentLabel(name, { lines }), saved.machineId)
          if (sessionIdRef.current === target)
            setPasteNotice({ pillId, name, text, kb: Math.round(bytes.byteLength / 1024) })
        })
        .catch((err) => {
          log.warn('large paste not saved, pasting inline', err)
          const caret = richRef.current?.getCaret() ?? 0
          richRef.current?.replaceRange(caret, caret, text)
        })
        .finally(() => setSavingCount((n) => n - 1))
      return true
    },
    [sessionId, pills, attach],
  )

  // A long paste that is not folded into a file (smaller, or a chat on a remote
  // machine) becomes an inline "Pasted text" chip that sends the text as is.
  // Undo right after expands it again; Cmd+Shift+V pastes it inline.
  const handlePasteText = useCallback(
    (text: string): boolean => {
      if (foldLargePaste(text)) return true
      if (!sessionId || !shouldCollapsePaste(text)) return false
      const pill = newPastePill(text)
      // No place for the chip: the default paste runs instead.
      if (!richRef.current?.insertCollapsedPaste(pill, text)) return false
      useDraftStore.getState().addPill(sessionId, pill)
      insertedPillsRef.current.add(pill.id)
      return true
    },
    [sessionId, foldLargePaste],
  )

  const handlePastePills = useCallback(
    (pasted: DraftPill[]) => {
      if (!sessionId) return
      for (const pill of pasted) {
        useDraftStore.getState().addPill(sessionId, pill)
        insertedPillsRef.current.add(pill.id)
      }
    },
    [sessionId],
  )

  // Long message with no inline chips: the whole typed text becomes one Pasted text chip.
  const longMessage = useMemo(() => longMessageState(value), [value])
  const makeLongMessageChip = useCallback(() => {
    if (!sessionId || !longMessageState(value)?.canChip) return
    const text = typedText(value).trim()
    if (!text) return
    const pill = newPastePill(text)
    // replaceRange leaves a caret, so the chip always has a place.
    richRef.current?.replaceRange(0, value.length, '')
    if (!richRef.current?.insertCollapsedPaste(pill, text)) return
    useDraftStore.getState().addPill(sessionId, pill)
    insertedPillsRef.current.add(pill.id)
    richRef.current?.focus(true)
  }, [sessionId, value])

  const keepPasteInline = useCallback(() => {
    if (!sessionId || !pasteNotice) return
    removePill(sessionId, pasteNotice.pillId)
    const caret = richRef.current?.getCaret() ?? value.length
    richRef.current?.replaceRange(caret, caret, pasteNotice.text)
    setPasteNotice(null)
    richRef.current?.focus()
  }, [sessionId, pasteNotice, removePill, value.length])

  const removeImage = useCallback(
    (id: string) => {
      setSendError(null)
      if (sessionId) removeImageFromSession(sessionId, id)
    },
    [sessionId, removeImageFromSession],
  )

  const handleSend = useCallback(
    async (delivery: TurnDelivery = 'steer') => {
      const trimmed = value.trim()
      const hasPills = pills.length > 0
      if ((!trimmed && images.length === 0 && !hasPills) || disabled || submittingRef.current || savingCount > 0) return
      // A copied prompt can carry attachments saved on another machine's disk.
      if (sessionId && hasMismatchedMachineAttachment(pills, machineIdOf(sessionId))) {
        setSendError('Some attached files belong to another machine. Remove them to send.')
        return
      }
      const submittedSessionId = sessionId
      const submission = ++submissionRef.current
      const priorRecovery = recovery?.sessionId === submittedSessionId ? recovery : null
      const action = priorRecovery
        ? desktopComposerRecoveryAction(
            priorRecovery.fingerprint,
            composerFingerprint,
            priorRecovery.ambiguous,
            priorRecovery.restored,
          )
        : 'send'
      if (
        action === 'send-with-warning' &&
        !(await confirm({
          title: 'The previous delivery could not be confirmed and may already have arrived.',
          body: 'Send this edited message as a new turn?',
          confirmLabel: 'Send',
        }))
      )
        return
      if (
        action === 'send-with-discard-warning' &&
        !(await confirm({
          title: 'A failed message is still available to restore.',
          body: 'Send this newer draft and discard the failed message?',
          confirmLabel: 'Send',
          destructive: true,
        }))
      )
        return
      // The dialog is modal, but a global shortcut can still switch chats under it.
      if (sessionIdRef.current !== submittedSessionId) return
      const origin =
        (action === 'retry' || action === 'retry-safe') && priorRecovery?.origin
          ? priorRecovery.origin
          : submittedSessionId
            ? desktopTurnAttempts.originFor(submittedSessionId, composerFingerprint)
            : undefined
      // Pills are inline `[[pill:id]]` tokens in `value`. Expand each into
      // its full content (path marker + fenced block, terminal block, or
      // chat-message quote) before handing off. Tokens whose pills were
      // already removed get dropped silently.
      const pick = sendToPickRef.current?.sessionId === submittedSessionId ? sendToPickRef.current : null
      // Attachments are not in the editor: their tokens follow the typed text.
      const attachedTokens = pills.filter((p) => p.attached).map((p) => `[[pill:${p.id}]]`)
      const composed = [trimmed, attachedTokens.join('\n')].filter(Boolean).join('\n\n')
      const serialized = serializeBodyWithPills(composed, pillsById)
      const body = pick?.command === 'link' ? pinLinkTarget(serialized, pick) : pinSendToTarget(serialized, pick)
      const pillsMeta: UserMessagePillsMeta = {}
      for (const p of pills) {
        if (composed.includes(`[[pill:${p.id}]]`)) {
          pillsMeta[p.id] = {
            label: p.label,
            kind: p.kind,
            ...(p.sourceConversationId && p.sourceMessageId
              ? { sourceConversationId: p.sourceConversationId, sourceMessageId: p.sourceMessageId }
              : {}),
          }
        }
      }
      const submittedPayload: DraftPayload = submittedSessionId
        ? (useDraftStore.getState().detachDraftPayload(submittedSessionId) ?? {
            text: value,
            pills: [...pills],
            images: [...images],
          })
        : { text: value, pills: [...pills], images: [...images] }
      setValue('')
      setPasteNotice(null)
      setRefusals([])
      insertedPillsRef.current.clear()
      submittingRef.current = true
      setIsSubmitting(true)
      setSendError(null)
      if (origin) pendingOriginsRef.current.add(origin)
      let result: ChatSendResult
      try {
        result = await onSend(
          body,
          // ChatPanel holds a queued message until the running turn ends.
          waitsForIdle(agentType, isRunning, delivery, sessionCanSteer) ? 'queue' : undefined,
          images.length > 0 ? images : undefined,
          {
            origin,
            ...(action === 'send-with-warning' && priorRecovery?.origin
              ? { confirmedRecoveryOrigin: priorRecovery.origin }
              : {}),
            ...(hasPills ? { displayBody: composed, pillsMeta } : {}),
            draft: submittedPayload,
          },
        )
      } catch (error) {
        result = { accepted: false, error: error instanceof Error ? error.message : String(error) }
      } finally {
        if (submission === submissionRef.current) {
          submittingRef.current = false
          setIsSubmitting(false)
        }
      }
      if (!result.accepted && origin && acceptedOriginsRef.current.delete(origin)) {
        result = { accepted: true }
      }
      sendToPickRef.current = sendToPickAfterSend(sendToPickRef.current, pick, result.accepted)
      if (origin) {
        pendingOriginsRef.current.delete(origin)
        acceptedOriginsRef.current.delete(origin)
      }
      if (!result.accepted) {
        const restored = submittedSessionId
          ? useDraftStore.getState().restoreDraftPayloadIfEmpty(submittedSessionId, submittedPayload)
          : false
        if (submittedSessionId) {
          const preservePriorRecovery = Boolean(
            priorRecovery?.origin &&
            result.recoveryOrigin === priorRecovery.origin &&
            recoveriesRef.current[submittedSessionId]?.origin === priorRecovery.origin,
          )
          if (preservePriorRecovery && priorRecovery) {
            if (!restored && priorRecovery.collisionPayload) {
              discardDetachedDraftPayload(priorRecovery.collisionPayload, [submittedPayload])
            }
            updateRecoveries((current) => ({
              ...current,
              [submittedSessionId]: {
                ...priorRecovery,
                error: result.error,
                dismissed: false,
                ...(!restored
                  ? {
                      collisionPayload: submittedPayload,
                      collisionFingerprint: composerFingerprint,
                      collisionOrigin: origin,
                    }
                  : {}),
              },
            }))
          } else {
            if (priorRecovery && !priorRecovery.restored && priorRecovery.fingerprint !== composerFingerprint) {
              discardDetachedDraftPayload(priorRecovery.payload, [submittedPayload])
            }
            if (priorRecovery?.collisionPayload) {
              discardDetachedDraftPayload(priorRecovery.collisionPayload, [submittedPayload])
            }
            updateRecoveries((current) => ({
              ...current,
              [submittedSessionId]: {
                sessionId: submittedSessionId,
                origin,
                fingerprint: composerFingerprint,
                payload: submittedPayload,
                error: result.error,
                ambiguous: result.delivery === 'ambiguous',
                restored,
              },
            }))
          }
        }
        if (sessionIdRef.current === submittedSessionId && submission === submissionRef.current) {
          if (restored) setValue(submittedPayload.text)
          setSendError(result.error)
        }
        return
      }
      if (submittedSessionId) {
        if (origin) desktopTurnAttempts.accept(submittedSessionId, origin)
        if (priorRecovery && !priorRecovery.restored && priorRecovery.fingerprint !== composerFingerprint) {
          discardDetachedDraftPayload(priorRecovery.payload, [submittedPayload])
        }
        if (priorRecovery?.collisionPayload) {
          discardDetachedDraftPayload(priorRecovery.collisionPayload, [submittedPayload])
        }
        discardDetachedDraftPayload(submittedPayload)
      }
      if (submittedSessionId) {
        updateRecoveries((current) => {
          if (!current[submittedSessionId]) return current
          const next = { ...current }
          delete next[submittedSessionId]
          return next
        })
      }
      if (sessionIdRef.current !== submittedSessionId || submission !== submissionRef.current) return
      insertedPillsRef.current.clear()
    },
    [
      value,
      pills,
      pillsById,
      images,
      disabled,
      savingCount,
      onSend,
      sessionId,
      composerFingerprint,
      recovery,
      updateRecoveries,
      agentType,
      isRunning,
    ],
  )
  resendRef.current = () => {
    if (!recovery?.restored || recovery.ambiguous || recovery.fingerprint !== composerFingerprint) return false
    void handleSend()
    return true
  }

  const restoreRecovery = useCallback(async () => {
    if (!sessionId || !recovery || (recovery.restored && !recovery.collisionPayload)) return
    const draftStore = useDraftStore.getState()
    const hasNewerDraft = Boolean(
      draftStore.drafts[sessionId] ||
      draftStore.pillsBySession[sessionId]?.length ||
      draftStore.imagesBySession[sessionId]?.length,
    )
    if (
      hasNewerDraft &&
      !(await confirm({
        title: 'Replace the current draft with the failed message?',
        confirmLabel: 'Replace',
        destructive: true,
      }))
    )
      return
    // A global shortcut can switch chats while the dialog is open.
    if (sessionIdRef.current !== sessionId) return
    const payload = recovery.collisionPayload ?? recovery.payload
    draftStore.replaceDraftPayload(sessionId, payload)
    setValue(payload.text)
    insertedPillsRef.current.clear()
    setSendError(recovery.error)
    updateRecoveries((current) => ({
      ...current,
      [sessionId]: recovery.collisionPayload
        ? {
            ...recovery,
            collisionPayload: undefined,
            collisionFingerprint: undefined,
            collisionOrigin: undefined,
          }
        : { ...recovery, restored: true },
    }))
    richRef.current?.focus()
  }, [recovery, sessionId, updateRecoveries])

  // ─── Slash command handling ─────────────────────────────────
  const dismissSlash = useCallback(() => {
    setSlashQuery(null)
    slashRangeRef.current = null
  }, [])

  // ─── @-mention handling ─────────────────────────────────────
  const dismissAt = useCallback(() => {
    setAtQuery(null)
    atRangeRef.current = null
  }, [])

  // Resolve the agent's real cwd (worktree over parent checkout) - scopes the
  // at-menu file listing AND the BranchPicker, so a worktree session's branch
  // switch can't flip HEAD in the shared parent repo.
  const repoFields = useAgentStore(
    useShallow((st) => {
      const s = st.sessions.find((sess) => sess.id === sessionId)
      return {
        worktreePath: s?.worktreePath,
        projectPath: s?.projectPath,
        worktreeBranch: s?.worktreeBranch,
        driftSuggestion: s?.driftSuggestion,
      }
    }),
  )
  // Held in a ref so the memoized orphan-heal callback can reach it without
  // depending on the whole relocation closure.
  const swapWorktreePointerRef = useRef<
    ((cwd: string, branch: string, reason?: RelocationReason, successNotice?: string, noticeId?: string) => void) | null
  >(null)

  /**
   * The ONE relocation entry point: the drift Follow button and the branch
   * picker both come through here.
   *
   * This used to write the pointer and the store directly, which is why
   * Follow moved the branch chip and left the agent running in the old
   * directory. It is now a request to the backend that OWNS the path, and the
   * store is updated only from what that backend actually committed.
   */
  const swapWorktreePointer = (
    newCwd: string,
    branch: string,
    reason: RelocationReason = 'branch-picker',
    successNotice?: string,
    noticeId?: string,
  ) => {
    if (!sessionId) return
    const session = useAgentStore.getState().sessions.find((x) => x.id === sessionId)
    const request = {
      threadId: session?.conversationId ?? sessionId,
      expectedRevision: session?.executionRootRevision ?? 0,
      targetPath: newCwd,
      targetBranch: branch,
      machineId: session?.machineId ?? 'local',
      reason,
    }
    void window.api.provider
      .relocateExecutionRoot(request)
      .then((result) => {
        const view = describeRelocationOutcome(result)
        if (view.applyRoot) useAgentStore.getState().applyExecutionRoot(sessionId, view.applyRoot)
        // Our revision was wrong and the refusal carried the right one.
        // Adopting it is what lets a retry succeed instead of failing
        // identically forever against the same stale number.
        if (view.syncRevision !== null) {
          useAgentStore.getState().syncExecutionRootRevision(sessionId, view.syncRevision)
        }
        if (view.clearSuggestion && !view.applyRoot) {
          useAgentStore.getState().setDriftSuggestion(sessionId, null)
        }
        const notice = view.applyRoot ? (successNotice ?? view.notice) : view.notice
        if (!notice) return
        useAgentStore.getState().appendMessage(sessionId, {
          // A caller-supplied id is deterministic, so `appendMessage`'s dedupe
          // absorbs a repeated heal instead of stacking identical notices.
          id: noticeId ?? `wt_relocate_${Date.now()}`,
          role: 'system',
          content: notice,
          timestamp: Date.now(),
        })
      })
      .catch((err: unknown) => log.warn('relocate execution root failed:', err))
  }

  swapWorktreePointerRef.current = swapWorktreePointer

  swapWorktreePointerRef.current = swapWorktreePointer

  const draftOptions = useAgentStore((st) => st.sessions.find((x) => x.id === sessionId)?.draft)
  const repoRoot = repoFields.worktreePath ?? repoFields.projectPath ?? null
  const driftSuggestion = repoFields.driftSuggestion ?? null
  // Only a WORKTREE pointer can be healed by falling back to the clone;
  // a missing projectPath has nowhere to fall back to. Strings, not an
  // object: this feeds `onCwdMissing`, and a fresh object per store commit
  // re-ran BranchPicker's effect - a git spawn per frame while streaming.
  const orphanedPath = repoFields.worktreePath ?? null
  const orphanedBranch = repoFields.worktreeBranch ?? null

  // The session's worktree was deleted out from under it (agents clean up
  // after merges): reset the pointer to the main clone so the chip, IDE
  // pane, terminals, and diff review all recover, and say so in the chat.
  /** Orphaned paths a heal has already been started for, so the repeat calls
   *  this gets (two panes on one session, two mount effects in dev) fire one
   *  relocation rather than one per call. */
  const healingRef = useRef<Set<string>>(new Set())

  /**
   * The recorded worktree is gone. Move back to the parent checkout.
   *
   * This used to write the store and the legacy DB setter directly, which
   * reintroduced the exact bug this feature exists to fix: a provider left
   * running inside the DELETED directory while the chip said otherwise. It
   * also skipped the revision bump, so a relocation already in flight could
   * commit over a pointer that had changed without the revision moving.
   */
  const healOrphanedWorktree = useCallback(() => {
    if (!sessionId || !orphanedPath) return
    if (healingRef.current.has(orphanedPath)) return
    healingRef.current.add(orphanedPath)
    const projectPath = useAgentStore.getState().sessions.find((x) => x.id === sessionId)?.projectPath
    if (!projectPath) {
      log.warn('cannot heal an orphaned worktree without a project path', orphanedPath)
      return
    }
    // The branch is advisory here; the backend resolves the real one from git.
    swapWorktreePointerRef.current?.(
      projectPath,
      '',
      'orphan-heal',
      `Worktree ${orphanedBranch ?? orphanedPath} no longer exists - switched back to the main checkout.`,
      `wt_orphan_${orphanedPath}`,
    )
    log.info('healing orphaned worktree pointer', orphanedPath)
  }, [sessionId, orphanedPath, orphanedBranch])

  const followDrift = () => {
    if (driftSuggestion) swapWorktreePointer(driftSuggestion.worktreePath, driftSuggestion.branch, 'drift-follow')
  }

  const driftView = driftSuggestion
    ? followSuggestionView(driftSuggestion.followSuggestions ?? 'auto', driftSuggestion.workedWorktrees ?? 0)
    : null

  /** "Not in this chat" / "Turn back on": saved with the conversation on its backend. */
  const setFollowSuggestions = (mode: FollowSuggestionMode) => {
    if (!sessionId) return
    useAgentStore.getState().setFollowNoticeDismissed(sessionId, false)
    if (driftSuggestion) {
      useAgentStore.getState().setDriftSuggestion(sessionId, { ...driftSuggestion, followSuggestions: mode })
    }
    window.api.app.setConversationFollowSuggestions(sessionId, mode).catch((err: unknown) => {
      log.warn('could not save the Follow suggestion setting', err)
    })
  }

  /**
   * The chip's x only closes this suggestion; the "off" notice's x is saved, so
   * it stays closed. A failed save still closes it here: an older backend has no
   * such channel, and a notice that cannot be closed is worse than one that
   * comes back.
   */
  const dismissDrift = () => {
    if (!sessionId) return
    useAgentStore.getState().setDriftSuggestion(sessionId, null)
    if (driftView?.kind !== 'off') return
    useAgentStore.getState().setFollowNoticeDismissed(sessionId, true)
    window.api.app.dismissConversationFollowNotice(sessionId).then(
      ({ ok }) => {
        if (!ok) log.warn('no conversation row to save the dismissed Follow notice on', sessionId)
      },
      (err: unknown) => log.warn('could not save the dismissed Follow notice', err),
    )
  }

  // Lazy-load the file list the first time the user opens `@`. Cached on
  // a per-mount ref so reopening this chat refreshes the listing.
  const ensureAtFiles = useCallback(async () => {
    if (!repoRoot) return
    const cached = atFilesCacheRef.current
    if (cached && cached.repoRoot === repoRoot) {
      setAtFiles(cached.files)
      return
    }
    setAtLoading(true)
    try {
      const res = await window.api?.files?.listAll?.(repoRoot)
      const list = res?.files ?? []
      atFilesCacheRef.current = { repoRoot, files: list }
      setAtFiles(list)
    } finally {
      setAtLoading(false)
    }
  }, [repoRoot])

  /** Commit a picked chat title as the `/send-to` (colon included) or `/link` target. */
  const runSendToPick = useCallback(
    (label: string) => {
      const range = sendToRangeRef.current
      const picked = sendToItems.find((i) => i.label === label)
      setSendToQuery(null)
      if (!range || !picked) return
      // Two chats can share a title, so a title that would not resolve back to
      // this exact chat goes in as `#<id>` instead.
      const target = sendToPickInsertion(picked.id, useAgentStore.getState().sessions, sessionId ?? '')
      const command = sendToCommandRef.current
      if (sessionId) sendToPickRef.current = { sessionId, id: picked.id, title: target, command }
      richRef.current?.replaceRange(range.start, range.end, peerPickReplacement(command, target))
      requestAnimationFrame(() => richRef.current?.focus())
    },
    [sendToItems, sessionId],
  )

  const valueRef = useRef(value)
  valueRef.current = value
  const runSkillPick = useCallback(
    (name: string) => {
      const range = skillRangeRef.current
      setSkillQuery(null)
      if (!range || !sessionId) return
      const typed = valueRef.current.slice(range.start, range.end)
      window.api.provider
        .readSkill(sessionId, name)
        .then((body) => {
          // Replace the `:query` only if it is still there; else append, never overwrite other text.
          const now = valueRef.current
          const at = now.slice(range.start, range.end) === typed ? range : { start: now.length, end: now.length }
          richRef.current?.replaceRange(at.start, at.end, body)
          requestAnimationFrame(() => richRef.current?.focus())
        })
        .catch((err: unknown) => {
          log.warn('read skill failed', { name, err })
          setSendError(ipcErrorMessage(err))
        })
    },
    [sessionId],
  )

  const runAtMention = useCallback(
    (path: string) => {
      const range = atRangeRef.current
      if (!range || !sessionId) {
        dismissAt()
        return
      }

      // Strip the `@query` text - the chip carries the path now, and the
      // serialized message body will expand `[[pill:id]]` into `@<path>` on
      // Send (see DraftPill.content below).
      richRef.current?.replaceRange(range.start, range.end, '')
      dismissAt()

      const fileName = path.split('/').pop() ?? path
      const pillId = `at_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`
      useDraftStore.getState().addPill(sessionId, {
        id: pillId,
        kind: 'file',
        label: fileName,
        // Send-time content is just the `@<path>` marker - Claude SDK
        // resolves it natively; Codex / OpenCode treat it as a relative
        // path they can Read on demand.
        content: `@${path}`,
      })
      window.dispatchEvent(new CustomEvent('sb-pill-added', { detail: { sessionId, pillId } }))
      requestAnimationFrame(() => richRef.current?.focus())
    },
    [sessionId, dismissAt],
  )

  // Editor → host change pipe. RichChatTextarea calls this with the
  // serialized plain-text-with-pill-tokens body whenever Lexical's editor
  // state mutates. We mirror it into local `value`, persist to the draft
  // store (per-session), and re-run slash trigger detection so the menu
  // tracks live typing.
  //
  // Stable identity matters: this callback is a prop on RichChatTextarea,
  // and unstable props would make the editor's plugins re-register every
  // render - that's exactly what caused the original infinite-update loop.
  // Tab on the ghost text: the suggestion becomes the draft, caret at its end, not sent.
  const acceptSuggestion = useCallback(() => {
    if (!sessionId || !promptSuggestion) return
    useAgentStore.getState().setPromptSuggestion(sessionId, null)
    setValue(promptSuggestion)
    setDraft(sessionId, promptSuggestion)
    requestAnimationFrame(() => richRef.current?.focus(true))
  }, [sessionId, promptSuggestion, setDraft])

  const handleEditorChange = useCallback(
    (next: string, caretNow: number | null = null) => {
      setSendError(null)
      setValue(next)
      if (sessionId) setDraft(sessionId, next)
      // Typing anything dismisses the suggested prompt for good.
      if (sessionId && next !== '') useAgentStore.getState().setPromptSuggestion(sessionId, null)
      // Prefer the caret reported WITH this change: the `caret` state is one
      // Lexical update behind here, so after a click into an empty composer it
      // still reads 0 and a lone `/` never opened the menu. Fall back to
      // end-of-string when the editor could not resolve a selection.
      const cur = caretNow ?? caret ?? next.length
      const trigger = detectSlashTrigger(next, cur)
      if (trigger) {
        setSlashQuery(trigger.query)
        setSlashActiveIdx(0)
        slashRangeRef.current = { start: trigger.rangeStart, end: trigger.rangeEnd }
        // Refresh agent skills the moment the user opens `/` - handles the
        // case where `system/init` arrives after mount.
        if (agentSkills.length === 0) fetchSkills()
      } else if (slashQuery !== null) {
        dismissSlash()
      }

      // @-mention detection - independent of slash; the two triggers can't
      // both fire on the same token.
      const atTrigger = detectAtTrigger(next, cur)
      if (atTrigger) {
        // Only reset when query text changes - arrow key caret moves leave
        // query identical and must not overwrite handleEditorKeyDown's bump.
        if (atTrigger.query !== atQuery) {
          setAtQuery(atTrigger.query)
          setAtActiveIdx(0)
        }
        atRangeRef.current = { start: atTrigger.rangeStart, end: atTrigger.rangeEnd }
        // Kick off file listing on first open. ensureAtFiles is a no-op if
        // the cache is already warm.
        void ensureAtFiles()
      } else if (atQuery !== null) {
        dismissAt()
      }

      const skillTrigger = detectSkillTrigger(next, cur)
      if (skillTrigger) {
        if (skillTrigger.query !== skillQuery) {
          setSkillQuery(skillTrigger.query)
          setSkillActiveIdx(0)
        }
        skillRangeRef.current = { start: skillTrigger.rangeStart, end: skillTrigger.rangeEnd }
        if (agentSkills.length === 0) fetchSkills()
      } else if (skillQuery !== null) {
        setSkillQuery(null)
      }

      const linkPick = sendToPickRef.current
      const committedLink = linkPick?.command === 'link' && linkPick.sessionId === sessionId ? linkPick.title : null
      const sendToTrigger = detectPeerPickTrigger(next, cur ?? next.length, committedLink)
      if (sendToTrigger) {
        sendToCommandRef.current = sendToTrigger.command
        if (sendToTrigger.query !== sendToQuery) {
          setSendToQuery(sendToTrigger.query)
          setSendToActiveIdx(0)
        }
        sendToRangeRef.current = { start: sendToTrigger.start, end: sendToTrigger.end }
      } else if (sendToQuery !== null) {
        setSendToQuery(null)
      }
    },
    [
      sessionId,
      setDraft,
      caret,
      slashQuery,
      dismissSlash,
      agentSkills.length,
      fetchSkills,
      atQuery,
      dismissAt,
      ensureAtFiles,
      sendToQuery,
      skillQuery,
    ],
  )

  const handleEditorCaret = useCallback((c: number | null) => {
    setCaret(c)
  }, [])

  const runSlashCommand = useCallback(
    (cmd: SlashCommand) => {
      const range = slashRangeRef.current
      if (!range) {
        dismissSlash()
        return
      }

      const source = cmd.source ?? 'switchboard'

      // Agent-source commands (Claude/Codex skills): don't fire a local
      // action - instead, replace the partial `/que` the user typed with
      // the canonical `/<name> ` and let them fill in any args before
      // hitting Enter. The agent SDK/CLI parses the leading slash from
      // the sent prompt and runs the corresponding handler.
      if (source !== 'switchboard' || cmd.takesArgs) {
        const inserted = commandInsertion(cmd)
        richRef.current?.replaceRange(range.start, range.end, inserted)
        // replaceRange writes through to onChange → setValue + setDraft.
        dismissSlash()
        requestAnimationFrame(() => richRef.current?.focus())
        return
      }

      // Switchboard built-in: strip the /command text and run its action.
      richRef.current?.replaceRange(range.start, range.end, '')
      dismissSlash()

      const ctx: SlashCommandContext = {
        sessionId: sessionId ?? null,
        setRuntimeMode: (m) => onRuntimeModeChange?.(m),
        clearMessages: () => onClearMessages?.(),
        archiveCurrent: () => onArchive?.(),
        showHelp: () => onShowSlashHelp?.(),
        pickImage: () => filePickerRef.current?.click(),
        interrupt: () => onInterrupt?.(),
        mergeBack: () => onMergeBack?.(),
        compact: () => onCompact?.(),
      }
      cmd.run?.(ctx)

      requestAnimationFrame(() => richRef.current?.focus())
    },
    [
      sessionId,
      dismissSlash,
      onRuntimeModeChange,
      onClearMessages,
      onArchive,
      onShowSlashHelp,
      onInterrupt,
      onMergeBack,
      onCompact,
    ],
  )

  // Slash menu navigation. Bound at the wrapper-div level so it fires
  // BEFORE Lexical's own Enter-handler (we preventDefault to swallow).
  // Send-on-Enter for the editor-without-slash-menu case is handled by
  // RichChatTextarea's `onEnter` prop instead.
  const handleEditorKeyDown = useCallback(
    (e: React.KeyboardEvent<HTMLDivElement>) => {
      // An open @-mention picker claims or passes every key before the slash menu is consulted.
      const slashMatches =
        slashQuery === null || atQuery !== null ? null : filterSlashCommands(slashQuery, mergedCommands)
      const action = resolvePickerKeydown(e, {
        sendToMatches: sendToQuery === null ? null : sendToMatches.length,
        skillMatches: skillQuery === null ? null : skillMatches.length,
        atMatches: atQuery === null ? null : atMatches.length,
        slashMatches: slashMatches?.length ?? null,
      })
      if (!action) return
      e.preventDefault()
      if ('stopPropagation' in action) e.stopPropagation()
      if (action.menu === 'send-to') {
        if (action.op === 'move') {
          const delta = action.delta
          setSendToActiveIdx((i) => (i + delta + sendToMatches.length) % sendToMatches.length)
        } else if (action.op === 'pick') {
          runSendToPick(sendToMatches[sendToActiveIdx] ?? sendToMatches[0])
        } else {
          setSendToQuery(null)
        }
      } else if (action.menu === 'skill') {
        if (action.op === 'move') {
          const delta = action.delta
          setSkillActiveIdx((i) => (i + delta + skillMatches.length) % skillMatches.length)
        } else if (action.op === 'pick') {
          runSkillPick(skillMatches[skillActiveIdx] ?? skillMatches[0])
        } else {
          setSkillQuery(null)
        }
      } else if (action.menu === 'at') {
        if (action.op === 'next') setAtActiveIdx((i) => i + 1)
        else if (action.op === 'prev') setAtActiveIdx((i) => Math.max(0, i - 1))
        else if (action.op === 'dismiss') dismissAt()
        else {
          const pick = atMatches[atActiveIdx] ?? atMatches[0]
          if (pick) runAtMention(pick)
        }
      } else {
        const matches = slashMatches ?? []
        const count = Math.max(matches.length, 1)
        if (action.op === 'next') setSlashActiveIdx((i) => (i + 1) % count)
        else if (action.op === 'prev') setSlashActiveIdx((i) => (i - 1 + count) % count)
        else if (action.op === 'dismiss') dismissSlash()
        else if (matches.length > 0) runSlashCommand(matches[slashActiveIdx] ?? matches[0])
      }
    },
    [
      slashQuery,
      slashActiveIdx,
      runSlashCommand,
      dismissSlash,
      mergedCommands,
      atQuery,
      atMatches,
      atActiveIdx,
      dismissAt,
      runAtMention,
      sendToQuery,
      sendToMatches,
      sendToActiveIdx,
      runSendToPick,
      skillQuery,
      skillMatches,
      skillActiveIdx,
      runSkillPick,
    ],
  )

  const dropZone = useChatDropZone(composerRef, (e) => {
    void addAttachments(Array.from(e.dataTransfer?.files ?? []), droppedFolders(e.dataTransfer))
    richRef.current?.focus()
  })
  const attachedPills = pills.filter((p) => p.attached)
  const previewIndex = images.findIndex((image) => image.id === previewImageId)
  const previewImage = previewIndex === -1 ? null : images[previewIndex]

  const focusDraft = () => richRef.current?.focus()
  const pickProvider = () =>
    composerRef.current?.querySelector<HTMLButtonElement>('[data-provider-picker] button')?.click()
  const composerNotices: ComposerNotice[] = [...notices]
  if (bannerError)
    composerNotices.push({
      id: 'send-error',
      alert: true,
      priority: 25,
      text: bannerError,
      actions: [
        {
          label: bannerError === SEND_TO_EMPTY_MESSAGE ? 'Write the message' : canRestore ? 'Restore' : 'Review draft',
          onClick:
            bannerError === SEND_TO_EMPTY_MESSAGE
              ? () => {
                  richRef.current?.replaceRange(value.length, value.length, '')
                  focusDraft()
                }
              : canRestore
                ? restoreRecovery
                : focusDraft,
        },
      ],
      onDismiss: dismissBanner,
    })
  if (pasteNotice && attachedPills.some((p) => p.id === pasteNotice.pillId))
    composerNotices.push({
      id: 'paste',
      priority: 80,
      text: `Pasted ${pasteNotice.kb} KB as ${pasteNotice.name}.`,
      actions: [{ label: 'Keep inline', onClick: keepPasteInline }],
      onDismiss: () => setPasteNotice(null),
    })
  if (longMessage?.canChip)
    composerNotices.push({
      id: 'long-message',
      priority: 90,
      text: `${longMessage.chars.toLocaleString('en-US')} characters. It takes more of the context.`,
      actions: [{ label: 'Make it a chip', onClick: makeLongMessageChip }],
    })
  if (pickUnavailable && onModelChange)
    composerNotices.push({
      id: 'model',
      priority: 35,
      text: `${model} is no longer available on this account.`,
      actions: [{ label: 'Use default', onClick: () => onModelChange('') }],
    })
  if (spendBlock && onInstanceChange)
    composerNotices.push({
      id: 'spend',
      priority: 15,
      text: describeSpendBlock(spendBlock),
      actions: [{ label: 'Choose account', onClick: pickProvider }],
    })
  if (driftSuggestion && driftView && driftView.kind !== 'hidden')
    composerNotices.push({
      id: 'drift',
      priority: 75,
      text: driftView.kind === 'chip' ? `Agent is working in ${driftSuggestion.branch}` : followOffNotice(driftView),
      available: !isRunning && !turnBlocked && !providerWait?.pending,
      actions:
        driftView.kind === 'chip'
          ? [
              { label: 'Follow', onClick: followDrift },
              { label: 'Not in this chat', onClick: () => setFollowSuggestions('muted') },
            ]
          : [{ label: 'Turn back on', onClick: () => setFollowSuggestions('on') }],
      onDismiss: dismissDrift,
    })

  return (
    <div ref={composerRef} className="shrink-0 px-[12px] pb-[12px]" data-runtime-mode={runtimeMode}>
      <ComposerNoticeLine key={sessionId} notices={composerNotices} />
      {sessionId && <QueuedFollowUps sessionId={sessionId} provider={agentType} />}
      <div className="chat-composer rounded-[12px] border border-[var(--border-strong)] bg-[var(--bg-secondary)] px-[12px] pt-[8px] pb-[10px] focus-within:border-[var(--border-focus)]">
        {activity && (
          <span role="status" className="sr-only">
            {activity === 'creating' ? 'Creating the chat' : activity === 'sending' ? 'Sending' : 'Working'}
          </span>
        )}
        {actionTray}
        {/* Attachments: image tiles, file and folder chips, then the files that were not attached */}
        {(images.length > 0 || attachedPills.length > 0 || refusals.length > 0) && (
          <div data-composer-attachments className="mb-[6px] flex flex-wrap items-center gap-[6px]">
            {images.map((img) => (
              <div
                key={img.id}
                className="relative h-[56px] w-[56px] overflow-hidden rounded-[6px] border border-[var(--border)]"
              >
                <img
                  src={img.previewUrl}
                  alt={img.file.name}
                  onClick={() => setPreviewImageId(img.id)}
                  className="h-full w-full cursor-pointer object-cover"
                />
                <button
                  type="button"
                  aria-label={`Remove image ${img.file.name}`}
                  onClick={() => removeImage(img.id)}
                  className="absolute top-[2px] right-[2px] flex h-[16px] w-[16px] cursor-pointer items-center justify-center rounded-[50%] border-0 bg-[rgba(0,0,0,0.6)] text-[10px] leading-none text-[#fff]"
                >
                  x
                </button>
              </div>
            ))}
            {attachedPills.map((pill) => (
              <PillChipVisual
                key={pill.id}
                label={pill.label}
                kind={pill.kind}
                content={pill.content}
                selectable={false}
                onRemove={() => sessionId && removePill(sessionId, pill.id)}
              />
            ))}
            {refusals.map((refusal) => (
              <AttachmentRefusalTile
                key={refusal.id}
                name={refusal.name}
                reason={refusal.reason}
                file={refusal.file}
                retrying={refusal.retrying}
                onRetry={refusal.retry ? () => void retryRefusal(refusal.id) : undefined}
                onRemove={() => removeRefusal(refusal.id)}
              />
            ))}
          </div>
        )}

        {dropZone.dragging &&
          dropZone.panel &&
          createPortal(
            <div
              role="status"
              data-chat-drop-overlay
              className="pointer-events-none absolute inset-[6px] z-10 grid place-items-center rounded-[8px] border-[1.5px] border-dashed border-[color-mix(in_srgb,var(--accent)_60%,transparent)] bg-[color-mix(in_srgb,var(--bg-primary)_72%,transparent)] text-center text-[13px] font-[500] text-[var(--text-primary)]"
            >
              <div>
                Drop files to attach
                <small className="mt-[3px] block text-[11.5px] font-[400] text-[var(--text-secondary)]">
                  Images, PDFs, logs or a folder
                </small>
              </div>
            </div>,
            dropZone.panel,
          )}

        {/* Hidden file picker: the Attach button and the /image slash command */}
        <input
          ref={filePickerRef}
          type="file"
          multiple
          onChange={(e) => {
            const files = Array.from(e.target.files ?? [])
            if (files.length > 0) void addAttachments(files)
            if (filePickerRef.current) filePickerRef.current.value = ''
            richRef.current?.focus()
          }}
          className="hidden"
        />

        {/* Rich text input - Lexical-backed contenteditable that renders
          pill chips inline at the caret position. The host
          sees a plain string body with `[[pill:id]]` tokens; pillsById
          maps tokens to chip metadata + serialized content. */}
        <div className="relative flex" onKeyDownCapture={handleEditorKeyDown}>
          {/* Slash command popover - positioned above the editor */}
          {slashQuery !== null && (
            <SlashCommandMenu
              query={slashQuery}
              onSelect={runSlashCommand}
              onDismiss={dismissSlash}
              activeIndex={slashActiveIdx}
              onActiveIndexChange={(i) => setSlashActiveIdx(i)}
              commands={mergedCommands}
            />
          )}
          {/* `/send-to` target picker - reuses the at-mention menu below. */}
          {sendToQuery !== null && sendToMatches.length > 0 && (
            <AtMentionMenu
              query={sendToQuery}
              heading="Chats"
              matches={sendToMatches}
              onSelect={runSendToPick}
              onDismiss={() => setSendToQuery(null)}
              activeIndex={sendToActiveIdx}
              onActiveIndexChange={setSendToActiveIdx}
            />
          )}
          {skillQuery !== null && skillMatches.length > 0 && (
            <AtMentionMenu
              query={skillQuery}
              heading="Skills"
              matches={skillMatches}
              onSelect={runSkillPick}
              onDismiss={() => setSkillQuery(null)}
              activeIndex={skillActiveIdx}
              onActiveIndexChange={setSkillActiveIdx}
            />
          )}
          {/* @-mention popover - same anchor; never simultaneously open. */}
          {atQuery !== null && (
            <AtMentionMenu
              query={atQuery}
              matches={atMatches}
              loading={atLoading}
              onSelect={runAtMention}
              onDismiss={dismissAt}
              activeIndex={atActiveIdx}
              onActiveIndexChange={(i) => setAtActiveIdx(i)}
            />
          )}
          {/* IMPORTANT: this wrapper must NOT use display:flex - Lexical's
            ContentEditable warns that flex parents cause Chrome focusing
            bugs (caret hiding, click-outside selection drift). Use block
            layout and let the inner ContentEditable size itself. */}
          <div
            data-chat-input-textarea
            className="relative block min-w-0 flex-1"
            onBlur={() => {
              setTimeout(() => {
                dismissSlash()
                dismissAt()
              }, 120)
            }}
          >
            <RichChatTextarea
              ref={richRef}
              value={value}
              onChange={handleEditorChange}
              onCaretChange={handleEditorCaret}
              onEnter={({ altKey }) => {
                void handleSend(followUpDelivery(followUpDefault, altKey))
              }}
              onPasteFiles={addAttachments}
              onPasteText={handlePasteText}
              onPastePills={sessionId ? handlePastePills : undefined}
              pillsById={pillsById}
              placeholder={placeholder}
              disabled={disabled}
              trailingInset={longMessage ? COMPOSER_ACTIONS_COUNTER_INSET : COMPOSER_ACTIONS_INSET}
              suggestion={value === '' ? promptSuggestion : null}
              onAcceptSuggestion={acceptSuggestion}
            />
            <div
              data-composer-actions
              className="absolute flex"
              style={{ right: COMPOSER_ACTION_INSET, bottom: COMPOSER_ACTION_INSET, gap: COMPOSER_ACTION_GAP }}
            >
              {longMessage && (
                <span
                  data-composer-char-count
                  title={`${longMessage.chars.toLocaleString('en-US')} characters`}
                  className="mr-[4px] self-center text-[11px] text-[var(--text-muted)] [font-variant-numeric:tabular-nums]"
                >
                  {longMessage.label}
                </span>
              )}
              <Button
                variant="outline"
                size="icon-round"
                className="text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                // Keep focus and the caret in the editor.
                onPointerDown={(e) => e.preventDefault()}
                onClick={() => filePickerRef.current?.click()}
                disabled={disabled}
                aria-label="Attach files"
                title="Attach files"
              >
                <PaperclipIcon />
              </Button>
              <ComposerSendButton
                running={isRunning}
                empty={!value.trim() && images.length === 0 && pills.length === 0}
                disabled={disabled}
                submitting={isSubmitting}
                canSend={savingCount === 0 && (!!value.trim() || images.length > 0 || pills.length > 0)}
                label={sendButton.label}
                tooltip={sendButton.tooltip}
                onSend={() => {
                  void handleSend(followUpDefault)
                }}
                onStop={onInterrupt}
              />
            </div>
          </div>
        </div>

        {/* Footer: one row of chips that never wraps; lower priorities shorten,
          then move into "..." as the pane narrows (ui/toolbar-steps.ts). */}
        <ComposerFooter
          lead={leadingControl}
          // Unified provider/instance/model picker - single drop-up popover
          // consolidating what used to be three separate footer controls.
          provider={
            onModelChange &&
            onInstanceChange && (
              <span data-provider-picker className="contents">
                <UnifiedProviderPicker
                  openOnRequest
                  wait={providerWait}
                  agentType={agentType}
                  onAgentTypeChange={onAgentTypeChange}
                  canChangeAgent={canChangeAgent && !providerWait?.pending}
                  machineId={machineId}
                  instanceId={instanceId}
                  onInstanceChange={onInstanceChange}
                  model={model ?? ''}
                  onModelChange={onModelChange}
                  dynamicModels={dynamicModels}
                  onRefreshModels={refreshModels}
                  refreshingModels={refreshingModels}
                  resolvedModel={resolvedModel}
                />
              </span>
            )
          }
          effort={effortControl ? { control: effortControl, onPick: pickEffort } : null}
          sessionId={sessionId ?? null}
          cwd={repoRoot}
          draft={draftOptions}
          // Per-thread branch picker. On `swap-cwd` (picked branch already has
          // a worktree elsewhere) we update the store + persist to the
          // conversations row; the running adapter keeps its old cwd until
          // session restart, then picks up the new pointer.
          branch={{
            followSessionId: sessionId ?? undefined,
            onTurnFollowBackOn: () => setFollowSuggestions('on'),
            onSwapWorktree: swapWorktreePointer,
            onCwdMissing: healOrphanedWorktree,
          }}
          mode={runtimeMode && onRuntimeModeChange ? { value: runtimeMode, onChange: onRuntimeModeChange } : null}
          // Context meter (24px), last so it sits centred under the Send
          // button. shrink-0: it must never be squeezed under the pane edge.
          meter={
            (contextUsage || costLabel || tokensLabel) && (
              <span
                className="inline-flex h-[24px] shrink-0 items-center gap-[8px]"
                style={{ marginRight: `calc(${COMPOSER_ACTION_INSET} + (${COMPOSER_ACTION_SIZE} - 24px) / 2)` }}
              >
                {tokensLabel && lastTurnTokens && (
                  <span
                    title={`Last turn: ${lastTurnTokens.inputTokens.toLocaleString()} input tokens (cached included), ${lastTurnTokens.outputTokens.toLocaleString()} output tokens`}
                    className="text-[11px] tabular-nums text-[var(--text-muted)] whitespace-nowrap"
                  >
                    {tokensLabel}
                  </span>
                )}
                {/* What the agent reported this session has cost. */}
                {costLabel && (
                  <span
                    title="Session cost reported by the agent"
                    className="text-[11px] tabular-nums text-[var(--text-muted)]"
                  >
                    {costLabel}
                  </span>
                )}
                {contextUsage && <ContextWindowMeter usage={contextUsage} />}
                {contextUsage && canCompact && (
                  <Button
                    variant="ghost"
                    onClick={onCompact}
                    title="Summarize the conversation to free context (/compact). Runs after the current turn."
                    className="h-auto p-0 text-[11px] font-[500] leading-none text-[var(--text-muted)] hover:bg-transparent hover:text-[var(--text-primary)] hover:underline"
                  >
                    Compact
                  </Button>
                )}
              </span>
            )
          }
        />
      </div>
      <Dialog open={!!previewImage} onOpenChange={(open) => !open && setPreviewImageId(null)}>
        {previewImage && (
          <DialogContent
            aria-describedby={undefined}
            overlayClassName="z-[1100] bg-[rgba(0,0,0,0.72)]"
            className="inset-0 z-[1100] grid place-items-center"
            onClick={() => setPreviewImageId(null)}
            onCloseAutoFocus={(e) => {
              e.preventDefault()
              richRef.current?.focus()
            }}
            onKeyDown={(e) => {
              if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return
              e.preventDefault()
              const step = e.key === 'ArrowLeft' ? -1 : 1
              setPreviewImageId(images[(previewIndex + step + images.length) % images.length].id)
            }}
            onContextMenu={(e) => {
              e.preventDefault()
              copyImageToClipboard(previewImage.previewUrl)
              setPreviewImageId(null)
            }}
          >
            <DialogTitle className="sr-only">Preview {previewImage.file.name}</DialogTitle>
            <img
              src={previewImage.previewUrl}
              alt={previewImage.file.name}
              className="max-h-[80vh] max-w-[90vw] rounded-[8px] object-contain shadow-[0_16px_48px_rgba(0,0,0,0.5)]"
              onClick={(e) => e.stopPropagation()}
            />
            <button
              type="button"
              aria-label="Close preview"
              className="absolute top-[12px] right-[12px] grid h-[28px] w-[28px] cursor-pointer place-items-center rounded-full border border-[rgba(255,255,255,0.25)] bg-[rgba(0,0,0,0.4)] p-0 text-[#fff]"
              onClick={() => setPreviewImageId(null)}
            >
              <CloseIcon size={14} />
            </button>
            <div className="absolute bottom-[16px] left-0 right-0 text-center text-[11px] text-[rgba(255,255,255,0.75)]">
              <kbd className={LIGHTBOX_KBD}>Esc</kbd> close
              {images.length > 1 && (
                <>
                  {' '}
                  <kbd className={LIGHTBOX_KBD}>{'←'}</kbd> <kbd className={LIGHTBOX_KBD}>{'→'}</kbd> next image
                </>
              )}{' '}
              Right-click to copy
            </div>
          </DialogContent>
        )}
      </Dialog>
    </div>
  )
}
