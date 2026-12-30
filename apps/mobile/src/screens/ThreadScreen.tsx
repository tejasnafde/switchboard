import { ThreadWaitStatus } from '../components/ThreadWaitStatus'
/**
 * One chat thread: inverted feed over the chat store's FeedItems, a header
 * whose title shows usage on a tap and whose chip opens the linked pull
 * requests, and a pinned composer with one "model · mode" chip. History
 * seeds from LOAD_SESSION_BY_ID; live events arrive via the connection's
 * onEvent -> useChatStore.ingest wiring.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  ActivityIndicator,
  Alert,
  Animated,
  Image,
  FlatList,
  Keyboard,
  KeyboardAvoidingView,
  Modal,
  Platform,
  Pressable,
  ScrollView,
  Text,
  TextInput,
  View,
} from 'react-native'
import { useFocusEffect } from '@react-navigation/native'
import { useHeaderHeight } from '@react-navigation/elements'
import type { NativeStackScreenProps } from '@react-navigation/native-stack'
import type { ProviderKind, RuntimeMode } from '@shared/provider-events'
import { shouldLoadPhoneHistory } from '@shared/phone-history-window'
import { compactionOfferKey, shouldOfferCompaction, type CompactionPolicy } from '@shared/compaction-offer'
import { canSteer, type QueuedTurnSummary } from '@shared/turn-delivery'
import { shortModelLabel } from '@shared/models'
import {
  agentLabel,
  defaultInstanceId,
  providerKindFor,
  toAgentProvider,
  type ProviderInstance,
  type ProviderSkill,
} from '@shared/types'
import { agentShortLabel, type ChatMessage } from '@shared/types'
import { pillBodyText } from '@shared/pill-body-text'
import { type BranchReadAnswer, BRANCH_READ_WAIT_MS, offerForkIntoWorktree } from '@shared/conversation-fork'
import type { ForkConversationRequest, ForkLineageMetadata } from '@shared/conversation-fork'
import type { ModelOption } from '@shared/models'
import { contextPercent, formatTokens } from '@shared/format'
import { echoMessageId, interruptFoundNoTurn, isRuntimeMode } from '@shared/provider-events'
import { VIEWING_RENEW_MS } from '@shared/push-policy'
import { generateTitle } from '@shared/auto-title'
import { createLogger } from '@shared/logger'
import type { RootStackParamList } from '../../App'
import { colors } from '../theme'
import { getClient, onAppBackground, onAppForeground, useConnectionsStore } from '../stores/connections'
import { noteLivePageScroll, setLivePagesActive } from '../lib/live-pages'
import { useChatStore, threadKey, emptyThread, type FeedItem } from '../stores/chat'
import {
  expiredOpenRequests,
  isExpiredAnswer,
  missingPendingFeedItems,
  NO_LONGER_WAITING,
  openRequestIds,
} from '../lib/pending-request-recovery'
import {
  completeRejectedEdit,
  drain,
  enqueue,
  holdThread,
  openRejectedForEdit,
  releaseThread,
  withdrawQueued,
  queuedFor,
  useOutboxStore,
  abandonAmbiguous,
} from '../stores/outbox'
import { usePrefsStore } from '../stores/prefs'
import { usePushStore } from '../stores/push'
import { HistoryPageStatus } from '../components/HistoryPageStatus'
import { ProfilePicker } from '../components/ProfilePicker'
import { SlashMenu } from '../components/SlashMenu'
import { allCommands, compacts, detectSlash, filterCommands, type SlashCommand } from '../lib/slash'
import { canSwitchFrom, profilesFor } from '../lib/profiles'
import { rotateWithinAgent } from '../lib/profile-rotation'
import { buildTurn, enqueueTurn, modeToRestore } from '../lib/turn-submit'
import { resolvedAmbiguousBubbleAction } from '../lib/outbox-model'
import { keyboardAvoidance } from '../lib/keyboard-avoidance'
import { foldSwitchItems, mergeHistoryItems, historyToItems, pendingSwitch } from '../lib/thread-history'
import { agentChanged, switchHintText } from '@shared/switch-rows'
import { useSafeAreaInsets } from 'react-native-safe-area-context'
import { ThreadHeaderTitle } from '../components/ThreadHeaderTitle'
import { PrLinksChip, PrLinksSheet } from '../components/PrLinks'
import { ChatDetailsButton, ChatDetailsSheet } from '../components/ChatDetailsSheet'
import { QueueSegment } from '../components/QueueSegment'
import { AgentSettingsSheet } from '../components/AgentSettingsSheet'
import { settingsChipLabel, usageAccessibilityLabel, usageLine } from '../lib/thread-chrome'
import { LimitResumeRow } from '../components/LimitResumeRow'
import { LimitOutlookLine } from '../components/LimitOutlookLine'
import { HubChildrenRow } from '../components/HubChildrenRow'
import { SubagentTreeRow } from '../components/SubagentTreeRow'
import { SUBAGENT_TREE_CAPABILITY } from '@shared/subagent-tree'
import { hubChatRoute } from '../lib/hub-children'
import { SnoozeLine } from '../components/SnoozeLine'
import { markWokeSeen, useRecentsStore, wakeChat } from '../stores/recents'
import {
  handOffMovedSend,
  isMoveReadOnly,
  moveBanner,
  phoneSendRoute,
  takeMovedSend,
  type MovedSend,
} from '../lib/chat-move'
import { ReviewPillChip } from '../components/ReviewPillChip'
import { PromptSuggestionChip } from '../components/PromptSuggestionChip'
import { shownPromptSuggestion } from '../lib/prompt-suggestion'
import { PROMPT_SUGGESTION_CAPABILITY } from '@shared/prompt-suggestion'
import { unlinkPrLink } from '../lib/pr-link-unlink'
import type { PrLink } from '@shared/pull-request-links'
import { VoiceNoteBar } from '../components/MicButton'
import { SendMicButton } from '../components/SendMicButton'
import { SyntheticRow } from '../components/SyntheticRow'
import { useDictation, type VoiceNote } from '../hooks/useDictation'
import { useEdgeSwipeBack } from '../hooks/useEdgeSwipeBack'
import { AttachButton, AttachmentStrip, attachSentImage, type Attachment } from '../components/ImageAttachments'
import { AttachRefusals, FileChips } from '../components/FileAttachments'
import { MessageSheet, type MessageSheetTarget } from '../components/MessageSheet'
import { TextMenuContext } from '../components/MessageText'
import type { HeldPart } from '../lib/held-part'
import { useComposerFiles } from '../hooks/useComposerFiles'
import { quoteChip, reinsertPaste, sentAttachments, uploadsRunning } from '../lib/file-attachments'
import { DEMO_STRIP_HEIGHT } from '../components/DemoStrip'
import { DEMO_LABEL, NOT_IN_DEMO, isDemoConnection } from '@shared/phone-demo/phone-demo'
import { outboxPresentation, queuedTurnBody, recoverRejectedDraft, returnedDraft } from '../lib/outbox-model'
import { forgetMobileForkRequest, mobileForkRequest } from '../lib/conversation-fork'
import type { HostWriteResponse } from '@shared/agent-host-writes'
import { HOST_WRITE_PHONE_APPROVAL_CAPABILITY } from '@shared/host-write-phone'
import { AGENT_ASYNC_APPROVAL_CAPABILITY } from '@shared/agent-approval-cards'
import {
  ApprovalItem,
  HeldTurnBar,
  MergeBackItem,
  PeerUndeliveredItem,
  PlanItem,
  QuestionItem,
  SecretLine,
  SecretRequestItem,
  TextItem,
  ToolItem,
  UsageLimitItem,
  UserMessageText,
  type LoadToolOutput,
} from './ThreadFeedItems'
import { MergeBackSheet, type MergeBackSheetApi, type MergeBackSheetMode } from '../components/MergeBackSheet'
import { FORK_MERGE_BACK_CAPABILITY } from '@shared/merge-back'
import { DETAILS_SHEET_CAPABILITY } from '@shared/chat-details'
import { LIMIT_AUTO_RESUME_CAPABILITY, LIMIT_OUTLOOK_CAPABILITY } from '@shared/limit-resume'
import { HUB_CHILDREN_CAPABILITY, HUB_REMOTE_CHILDREN_CAPABILITY, type HubChatRef } from '@shared/hub'
import type { ResultLink } from '@shared/result-copy'
import { CHAT_SNOOZE_CAPABILITY, isWoke } from '@shared/chat-snooze'
import { styles } from './thread-screen.styles'
import { blockedSendReason } from '../lib/composer'
import { heldTurnActions, heldTurnFor, queueToggle } from '../lib/held-turns'
import { collapseFileEdits } from '../lib/file-groups'
import { FileEditItem, FileGroupItem } from './FileEditItem'
import { collapseSubagents, feedToolId, feedToolMessageId, type ThreadRow } from '../lib/subagent-rows'
import { draftWithFollowUp, followUpMessageId } from '../lib/follow-ups'
import { EventRowItem } from './EventRowItem'
import { SubagentItem } from './SubagentItem'

const log = createLogger('screen:thread')

type Props = NativeStackScreenProps<RootStackParamList, 'Thread'>

const IMPLEMENT_MESSAGE = 'Implement the plan you proposed.'

/** KeyboardAvoidingView cannot take an Animated.Value in its style unwrapped. */
const AnimatedKeyboardAvoidingView = Animated.createAnimatedComponent(KeyboardAvoidingView)

export default function ThreadScreen({ route, navigation }: Props) {
  const { connectionId, threadId, projectPath, worktreePath, isNew } = route.params
  const key = threadKey(connectionId, threadId)
  const reviewPill = usePrefsStore((s) => s.threads[key]?.reviewPill)
  const thread = useChatStore((s) => s.threads[key]) ?? emptyThread()
  // The agent's folder: the loaded history's worktree, as the session reattaches, else the route's.
  const chatCwd =
    thread.historyMeta?.worktreePath ?? worktreePath ?? thread.historyMeta?.projectPath ?? projectPath ?? null
  const demo = isDemoConnection(connectionId)
  const backendLabel =
    useConnectionsStore((s) => s.configs.find((c) => c.id === connectionId)?.label) ?? (demo ? DEMO_LABEL : 'backend')

  // Real header height: the keyboard offset must clear it, and hardcoding 96
  // was wrong on Android where it was 0.
  // The demo strip sits between the header and this screen.
  const headerHeight = useHeaderHeight() + (demo ? DEMO_STRIP_HEIGHT : 0)
  const insets = useSafeAreaInsets()
  const [draft, setDraft] = useState('')
  // True when the next send should do the opposite of the device's follow-up
  // default (steer instead of queue, or queue instead of steer).
  const [flipNext, setFlipNext] = useState(false)
  const followUpDefault = usePrefsStore((s) => s.followUpDefault)
  const toggle = queueToggle(followUpDefault, flipNext)
  // The focus-effect cleanup closes over its first render, so it reads the
  // latest text from a ref rather than a stale `draft`.
  const draftRef = useRef('')
  draftRef.current = draft
  const [voiceNote, setVoiceNote] = useState<VoiceNote | null>(null)
  const [attachments, setAttachments] = useState<Attachment[]>([])
  // A large paste that failed to upload goes back into the text.
  const pasteFailed = useCallback((at: number, inserted: string) => {
    setDraft((current) => reinsertPaste(current, at, inserted))
  }, [])
  const composerFiles = useComposerFiles(connectionId, pasteFailed)
  const composerRef = useRef<TextInput>(null)
  const [models, setModels] = useState<ModelOption[]>([])
  const [model, setModel] = useState('')
  const [modelPickerOpen, setModelPickerOpen] = useState(false)
  const [usageOpen, setUsageOpen] = useState(false)
  const toggleUsage = useCallback(() => setUsageOpen((v) => !v), [])
  const [settingsOpen, setSettingsOpen] = useState(false)
  // iOS presents one modal at a time, so a picker chosen in the settings sheet
  // opens once the sheet has gone.
  const pickerAfterSettingsRef = useRef<'model' | 'profile' | null>(null)
  const [composerFocused, setComposerFocused] = useState(false)
  /** Full-screen preview of a sent image, since a 180pt thumbnail hides detail. */
  const [lightbox, setLightbox] = useState<string | null>(null)
  /** The message whose actions (quote, select, copy, fork) are open. */
  const [messageTarget, setMessageTarget] = useState<(MessageSheetTarget & { id: string; own: boolean }) | null>(null)
  const [skills, setSkills] = useState<ProviderSkill[]>([])
  const swipeBack = useEdgeSwipeBack(useCallback(() => navigation.goBack(), [navigation]))
  // Which provider drives this thread. Only OpenCode needs the client-side
  // queue below; Claude queues in its adapter and Codex steers into the turn.
  const [provider, setProvider] = useState<ProviderKind>(
    providerKindFor(thread.provider ?? thread.historyMeta?.agentType),
  )
  const [instances, setInstances] = useState<ProviderInstance[]>([])
  const [instanceId, setInstanceId] = useState<string | undefined>(undefined)
  const [profilePickerOpen, setProfilePickerOpen] = useState(false)
  const [rotating, setRotating] = useState(false)
  const [switchLabel, setSwitchLabel] = useState<string | null>(null)
  const [loadLabel, setLoadLabel] = useState<string | null>(isNew ? null : 'Loading conversation...')
  const [waitError, setWaitError] = useState<string | null>(null)
  const rotatingRef = useRef(false)
  /** Messages sent while the chat opens or switches provider; the outbox holds them until it ends. */
  const heldIdsRef = useRef<string[]>([])
  const [forkMetadata, setForkMetadata] = useState<ForkLineageMetadata | null>(thread.historyMeta?.forkMetadata ?? null)
  const olderLoadingRef = useRef(false)
  const [olderLoading, setOlderLoading] = useState(false)
  const forkMessagesRef = useRef(new Map<string, ChatMessage>())
  forkMessagesRef.current = useMemo(
    () =>
      new Map(
        (thread.historyMessages ?? []).flatMap((message) =>
          message.role === 'user' || (message.role === 'assistant' && message.content.trim())
            ? [[`h-${message.id}`, message] as const]
            : [],
        ),
      ),
    [thread.historyMessages],
  )

  const recentSession = useRecentsStore((s) => s.sessions[connectionId]?.find((x) => x.id === threadId))
  // A chat that is moving to another machine is read-only here: a banner, no
  // composer. Once it has moved, a send goes to the machine that holds it now.
  const moveReadOnly = isMoveReadOnly(recentSession?.move)
  const installIds = useConnectionsStore((s) => s.installIds)
  const connectionStatuses = useConnectionsStore((s) => s.status)
  const sendRoute = useMemo(
    () =>
      phoneSendRoute(
        recentSession?.move,
        Object.entries(installIds).map(([id, installId]) => ({
          connectionId: id,
          installId,
          connected: connectionStatuses[id] === 'connected',
        })),
      ),
    [recentSession?.move, installIds, connectionStatuses],
  )
  const sendTarget = useRecentsStore((s) =>
    sendRoute.kind === 'holder'
      ? s.sessions[sendRoute.connectionId]?.find((x) => x.id === sendRoute.conversationId)
      : undefined,
  )
  const [moveNotice, setMoveNotice] = useState<string | null>(null)
  useEffect(() => {
    if (sendRoute.kind !== 'unreachable') setMoveNotice(null)
  }, [sendRoute.kind])
  const moved = useMemo(
    () =>
      moveBanner(
        recentSession?.move,
        Object.entries(installIds).map(([id, installId]) => ({ connectionId: id, installId })),
      ),
    [recentSession?.move, installIds],
  )
  const movedTarget = useRecentsStore((s) =>
    moved?.open ? s.sessions[moved.open.connectionId]?.find((x) => x.id === moved.open?.conversationId) : undefined,
  )
  const woke =
    recentSession !== undefined &&
    isWoke({ snoozedAt: recentSession.snoozedAt ?? null, wokeAt: recentSession.wokeAt ?? null })
  // Opening a woken chat, or a chat waking while it is open, clears its Woke mark.
  // A new copy of the chat (the list read after the `ready` frame) retries a
  // clear that ran before Snooze was readable or that failed.
  useFocusEffect(
    useCallback(() => {
      if (woke) markWokeSeen(connectionId, threadId)
    }, [woke, recentSession, connectionId, threadId]),
  )

  // useFocusEffect (not useEffect) so activeKey tracks push/pop: pushing
  // another screen on top blurs this one and re-focusing restores it.
  useFocusEffect(
    useCallback(() => {
      useChatStore.getState().setActive(key)
      usePushStore.getState().reportViewing(connectionId, threadId)
      // The claim is a lease on the backend, so it has to be renewed while the
      // screen stays open. Without this a thread left open for a few minutes
      // starts pushing notifications about itself.
      const report = (): void => usePushStore.getState().reportViewing(connectionId, threadId)
      const renew = setInterval(report, VIEWING_RENEW_MS)
      // The interval does not run while the app is suspended, so a long
      // background leaves the lease expired and the user gets notified about
      // the thread already on their screen.
      const unsubForeground = onAppForeground(report)
      // Release the lease on the way out: once JS is suspended the app cannot post
      // its own notice, so the backend must be free to push this chat's events.
      const unsubBackground = onAppBackground(() => usePushStore.getState().reportViewing(connectionId, null))
      // Read state is the backend's, so the Mac's badge clears from here too.
      getClient(connectionId)
        ?.markRead(threadId)
        .catch((err) => log.warn('markRead failed', err))
      return () => {
        clearInterval(renew)
        unsubForeground()
        unsubBackground()
        useChatStore.getState().setActive(null)
        usePushStore.getState().reportViewing(connectionId, null)
        // On the way out, not per keystroke - persist writes to AsyncStorage.
        usePrefsStore.getState().rememberDraft(key, draftRef.current)
      }
    }, [key, connectionId, threadId]),
  )

  // A live page runs only while this screen is focused and the app is in the foreground.
  useFocusEffect(
    useCallback(() => {
      setLivePagesActive(true)
      const unsubForeground = onAppForeground(() => setLivePagesActive(true))
      const unsubBackground = onAppBackground(() => setLivePagesActive(false))
      return () => {
        unsubForeground()
        unsubBackground()
        setLivePagesActive(false)
      }
    }, []),
  )

  // Linked pull requests, re-read whenever any chat's links change; the
  // sequence drops a read that a newer one overtook.
  const [prLinks, setPrLinks] = useState<PrLink[]>([])
  const prLinksSeqRef = useRef(0)
  const prLinksConnection = useConnectionsStore((s) => s.status[connectionId])
  useEffect(() => {
    const client = getClient(connectionId)
    if (!client) return
    const load = (): void => {
      const seq = ++prLinksSeqRef.current
      client
        .pullRequestLinks(threadId)
        .then((links) => {
          if (seq === prLinksSeqRef.current) setPrLinks(links)
        })
        .catch((err) => log.warn('reading linked pull requests failed', err))
    }
    load()
    const stop = client.onPullRequestLinksChanged(load)
    return () => {
      prLinksSeqRef.current++
      stop()
    }
  }, [connectionId, threadId, prLinksConnection])

  const [prSheetOpen, setPrSheetOpen] = useState(false)
  const openPrSheet = useCallback(() => {
    // The keyboard would cover the Unlink buttons at the bottom of the sheet.
    Keyboard.dismiss()
    setPrSheetOpen(true)
  }, [])
  // The Details sheet (`details_sheet_v1`): an older backend cannot read the diff stat, so it shows no button.
  const canShowDetails = getClient(connectionId)?.supportsCapability(DETAILS_SHEET_CAPABILITY) === true
  const [detailsOpen, setDetailsOpen] = useState(false)
  const openDetails = useCallback(() => {
    Keyboard.dismiss()
    setDetailsOpen(true)
  }, [])

  // The screen opens on the title its list read; an older report is dropped.
  useEffect(() => {
    useChatStore.getState().forgetTitle(key)
  }, [key])

  // Unlinking the last link closes the sheet, so a later link does not reopen it.
  useEffect(() => {
    if (prLinks.length === 0) setPrSheetOpen(false)
  }, [prLinks.length])

  // The title subscribes to the store itself, so this runs only when its inputs change.
  useEffect(() => {
    navigation.setOptions({
      headerTitle: ({ children }) => (
        <ThreadHeaderTitle
          threadKey={key}
          title={children}
          provider={provider}
          usageOpen={usageOpen}
          onPress={toggleUsage}
        />
      ),
      headerRight: () => (
        <View style={styles.headerActions}>
          {canShowDetails && <ChatDetailsButton onPress={openDetails} />}
          <PrLinksChip links={prLinks} onPress={openPrSheet} />
        </View>
      ),
    })
  }, [navigation, key, provider, usageOpen, toggleUsage, prLinks, openPrSheet, canShowDetails, openDetails])

  const unlinkPr = useCallback(
    (link: PrLink) => {
      Alert.alert(`Unlink #${link.ref.number}?`, 'It will not be linked to this chat again automatically.', [
        { text: 'Cancel', style: 'cancel' },
        {
          text: 'Unlink',
          style: 'destructive',
          onPress: () => {
            void unlinkPrLink(getClient(connectionId), threadId, link.ref).then((problem) => {
              if (problem) Alert.alert('Could not unlink', problem)
            })
          },
        },
      ])
    },
    [connectionId, threadId],
  )

  const reportError = useCallback(
    (err: unknown) => {
      useChatStore.getState().ingest(connectionId, {
        type: 'error',
        threadId,
        message: err instanceof Error ? err.message : String(err),
      })
    },
    [connectionId, threadId],
  )

  // Seed history + attach a live provider session for existing threads. New
  // threads were already started by NewSessionScreen (startSession is
  // idempotent server-side, this just avoids a redundant round-trip). The ref
  // guards double-run within one mount; a fresh mount re-attaches harmlessly.
  const startedKeyRef = useRef<string | null>(null)
  // Each load gets an id, so a load superseded by a re-seed cannot clear the
  // newer load's state or apply its late history.
  const loadSeqRef = useRef(0)
  // A thread opened while its backend has no client loads once one appears.
  const connectionStatus = useConnectionsStore((s) => s.status[connectionId])
  // A re-seed request has to defeat the once-per-mount guard, or a feed that
  // lost events while the phone was away stays holed until the app restarts.
  const staleGeneration = thread.reseedRevision ?? 0
  // True once this backend has reported that it could not replay what we
  // missed, so the displayed feed needs a refresh.
  const invalidated = thread.cached === true
  useEffect(() => {
    startedKeyRef.current = null
  }, [staleGeneration])
  useEffect(() => {
    // `isNew` skips the seed because NewSessionScreen already started the
    // session, but it is a route param that never changes. Honouring it after
    // an invalidation left a phone-started thread wiped and never refilled,
    // for the life of the process, including across navigating away and back.
    // A cached feed counts as unseeded: it is a snapshot from a previous run
    // and everything the backend did since is missing from it.
    const stale = invalidated || thread.cached === true
    if ((isNew && !stale) || startedKeyRef.current === key) return
    startedKeyRef.current = key
    const client = getClient(connectionId)
    if (!client) {
      // Supersede a load still running on the client that just went away.
      loadSeqRef.current++
      startedKeyRef.current = null
      setLoadLabel(null)
      return
    }
    const seq = ++loadSeqRef.current
    const isCurrent = () => loadSeqRef.current === seq
    setLoadLabel('Loading conversation...')
    setWaitError(null)
    void (async () => {
      let provider: ProviderKind = providerKindFor(thread.provider ?? thread.historyMeta?.agentType)
      let loadedMeta: Awaited<ReturnType<typeof client.loadSessionById>>['meta'] = thread.historyMeta ?? null
      const beforeItems = useChatStore.getState().threads[key]?.items ?? []
      try {
        if (shouldLoadPhoneHistory(thread.historyLoaded === true && thread.cached !== true, invalidated)) {
          const loaded = await client.loadPhoneHistory(threadId)
          if (!isCurrent() || (useChatStore.getState().threads[key]?.reseedRevision ?? 0) !== staleGeneration) return
          loadedMeta = loaded.meta
          setForkMetadata(loaded.meta?.forkMetadata ?? null)
          provider = providerKindFor(loaded.meta?.agentType)
          setProvider(provider)
          const store = useChatStore.getState()
          // The chat's real mode, not the store's default: the picker shows it.
          if (isRuntimeMode(loaded.meta?.runtimeMode)) store.setRuntimeMode(key, loaded.meta.runtimeMode)
          const current = store.threads[key]
          const seeded = historyToItems(loaded.messages)
          // A thread silently starting mid-conversation reads as lost history.
          if (loaded.truncated && loaded.total && loaded.nextBeforeId === undefined) {
            seeded.unshift({
              kind: 'notice',
              id: 'history-window',
              text: `Showing the last ${loaded.messages.length} of ${loaded.total} messages`,
            })
          }
          // Anything still queued is newer than this history and invisible to
          // it, so it has to survive the replace.
          const pending = queuedFor(connectionId, threadId).map((m) => echoMessageId(m.messageId))
          const live = (current?.items ?? []).filter((item) => !beforeItems.includes(item))
          store.seedItems(key, mergeHistoryItems(seeded, live), pending)
          useChatStore.setState((state) => ({
            threads: {
              ...state.threads,
              [key]: {
                ...state.threads[key],
                nextBeforeId: loaded.nextBeforeId,
                historyMeta: loaded.meta,
                historyMessages: loaded.messages,
              },
            },
          }))
        }
      } catch (err) {
        log.warn('conversation load failed', err)
        if (!isCurrent()) return
        setWaitError('Could not load conversation. Reopen this chat to retry.')
        setLoadLabel(null)
        startedKeyRef.current = null
        reportError(err)
        return
      }
      setLoadLabel(`Starting ${provider === 'claude' ? 'Claude' : provider === 'codex' ? 'Codex' : 'OpenCode'}...`)
      try {
        // Mirrors the desktop resume path: the conversation id doubles as the
        // resumeSessionId so the Claude adapter can --resume the JSONL chain.
        // Failure rejects (no { ok } envelope) and routes to the error feed.
        const started = await client.startSession({
          threadId,
          provider,
          // `worktreePath ?? projectPath`, same as the desktop. Without it the
          // phone started worktree-backed chats in the parent repo, and
          // whichever client started first fixed the cwd for both - so the
          // agent edited the wrong tree.
          cwd: loadedMeta?.worktreePath ?? worktreePath ?? loadedMeta?.projectPath ?? projectPath,
          ...(loadedMeta?.forkMetadata?.resumeMode === 'transcript-handoff' ? {} : { resumeSessionId: threadId }),
          runtimeMode: loadedMeta?.runtimeMode ?? undefined,
          model: loadedMeta?.model ?? undefined,
          instanceId: loadedMeta?.providerInstanceId ?? undefined,
        })
        // A reattach to a live session answers with its status and emits
        // none, so a cached chat kept 'connecting' until its next turn.
        if (!isCurrent()) return
        useChatStore.getState().ingest(connectionId, { type: 'status', threadId, status: started.status })
      } catch (err) {
        log.warn('session start failed', err)
        if (!isCurrent()) return
        startedKeyRef.current = null
        setWaitError(err instanceof Error ? err.message : String(err))
        reportError(err)
        return
      } finally {
        if (isCurrent()) setLoadLabel(null)
      }
      if (!isCurrent()) return
      // Recover any approval/question/plan card a resume gap or a reload
      // dropped - this effect re-runs on both (staleGeneration), so it also
      // covers an ordinary reconnect. Older backends have no handler for the
      // channel, hence the capability gate.
      if (client.supportsCapability('pending_requests_v1') === true) {
        try {
          const openBefore = openRequestIds(useChatStore.getState().threads[key]?.items ?? [])
          const pending = await client.getPendingRequests(threadId)
          if (!isCurrent()) return
          for (const requestId of expiredOpenRequests(openBefore, pending)) {
            useChatStore
              .getState()
              .ingestNow(connectionId, { type: 'request.expired', threadId, requestId, reason: NO_LONGER_WAITING })
          }
          if (pending.length) {
            const items = useChatStore.getState().threads[key]?.items ?? []
            for (const event of missingPendingFeedItems(pending, items)) {
              useChatStore.getState().ingestNow(connectionId, event)
            }
          }
        } catch (err) {
          reportError(err)
        }
      }
      // Same for messages the backend still holds: re-list them, so the
      // Queued rows survive a reload or a resume gap.
      if (client.supportsCapability('turn_queue_controls_v1') === true) {
        try {
          // A live event that lands while the backend answers makes the answer
          // stale; ask again rather than undo it.
          const revisionOf = () => useChatStore.getState().threads[key]?.heldRevision ?? 0
          for (let attempt = 0; attempt < 3; attempt++) {
            const revision = revisionOf()
            const held = await client.listQueuedTurns(threadId)
            if (revisionOf() !== revision) continue
            useChatStore.getState().setHeldTurns(key, held)
            break
          }
        } catch (err) {
          reportError(err)
        }
      }
    })()
  }, [
    connectionId,
    threadId,
    projectPath,
    key,
    isNew,
    reportError,
    staleGeneration,
    invalidated,
    thread.cached,
    connectionStatus,
  ])

  const loadOlder = useCallback(() => {
    const client = getClient(connectionId)
    const before = useChatStore.getState().threads[key]?.nextBeforeId
    if (useChatStore.getState().threads[key]?.cached) return
    if (!client || client.supportsCapability('history_window_v1') !== true || !before || olderLoadingRef.current) return
    olderLoadingRef.current = true
    setOlderLoading(true)
    const generation = useChatStore.getState().threads[key]?.reseedRevision ?? 0
    void client
      .loadSessionWindow(threadId, before)
      .then((loaded) => {
        if ((useChatStore.getState().threads[key]?.reseedRevision ?? 0) !== generation) return
        if (loaded.cursorReset) {
          useChatStore.getState().invalidateConnection(connectionId)
          return
        }
        const store = useChatStore.getState()
        const current = store.threads[key]?.items ?? []
        store.seedItems(key, mergeHistoryItems(historyToItems(loaded.messages), current))
        useChatStore.setState((state) => ({
          threads: {
            ...state.threads,
            [key]: {
              ...state.threads[key],
              nextBeforeId: loaded.nextBeforeId,
              historyMessages: [...loaded.messages, ...(state.threads[key].historyMessages ?? [])],
            },
          },
        }))
      })
      .catch(reportError)
      .finally(() => {
        olderLoadingRef.current = false
        setOlderLoading(false)
      })
  }, [connectionId, threadId, key, reportError])

  // Restore the user's last choices. A new chat's mode is pushed to the backend
  // too, so the adapter and the chip agree.
  const restoredKeyRef = useRef<string | null>(null)
  useEffect(() => {
    if (restoredKeyRef.current === key) return
    const saved = usePrefsStore.getState().threads[key]
    const mode = modeToRestore(isNew, saved?.mode, usePrefsStore.getState().defaultMode)
    if (mode === undefined && saved?.model === undefined && !saved?.draft) {
      restoredKeyRef.current = key
      return
    }
    const client = getClient(connectionId)
    if (!client) return // Retry on a later render, once the client exists.
    restoredKeyRef.current = key
    if (mode !== undefined) {
      useChatStore.getState().setRuntimeMode(key, mode)
      client.setRuntimeMode(threadId, mode).catch((err) => log.warn('restore mode failed', err))
    }
    if (saved?.model !== undefined) {
      // Local only. Pushing a remembered model on OPEN would retarget a session
      // the desktop is driving - harmless while the Claude adapter ignored
      // setModel, a silent mid-conversation model change now that it does not.
      // The backend reports the live model on `context_window`.
      setModel(saved.model)
    }
    if (saved?.draft) setDraft(saved.draft)
  }, [connectionId, threadId, key, isNew])

  useEffect(() => {
    const client = getClient(connectionId)
    if (!client) return
    let cancelled = false
    client
      .listInstances()
      .then((rows) => {
        if (!cancelled) setInstances(rows)
      })
      .catch((err) => log.warn('listInstances failed - hiding the profile chip', err))
    return () => {
      cancelled = true
    }
  }, [connectionId])

  /** The open or switch failed or was declined: the messages it held go back to the composer. */
  const returnHeld = useCallback(async () => {
    const ids = heldIdsRef.current
    heldIdsRef.current = []
    const back = await withdrawQueued(ids)
    if (back.length === 0) return
    for (const message of back) useChatStore.getState().removeUserMessage(key, echoMessageId(message.messageId))
    const restored = returnedDraft(draftRef.current, back)
    setDraft(restored.text)
    setAttachments((prev) => [...prev, ...restored.images])
    composerFiles.restore(restored.files)
    usePrefsStore.getState().rememberDraft(key, restored.text)
    const pill = back.find((message) => message.reviewPill)?.reviewPill
    if (pill) usePrefsStore.getState().setReviewPill(key, pill)
  }, [key, composerFiles.restore])

  const waiting = Boolean(loadLabel) || rotating
  useEffect(() => {
    if (waiting) {
      holdThread(connectionId, threadId)
      return
    }
    if (waitError && heldIdsRef.current.length > 0) {
      void returnHeld().finally(() => releaseThread(connectionId, threadId))
      return
    }
    heldIdsRef.current = []
    releaseThread(connectionId, threadId)
  }, [waiting, waitError, connectionId, threadId, returnHeld])
  // Leaving the chat mid-wait must not strand its messages.
  useEffect(() => () => releaseThread(connectionId, threadId), [connectionId, threadId])

  // The backend's own view, from session.provider, so a rotation performed on
  // the desktop relabels the chip live instead of going stale until reopen.
  // Then this screen's pick, then the profile the loaded history names.
  const effectiveProvider = thread.provider ?? provider
  // A live null (no profile) is an answer, so neither fallback replaces it.
  const effectiveInstanceId =
    thread.instanceId === null
      ? undefined
      : (thread.instanceId ?? instanceId ?? thread.historyMeta?.providerInstanceId ?? undefined)

  /** Rotate providers, or transactionally rotate credentials within one provider. */
  const rotateProfile = useCallback(
    (nextProvider: ProviderKind, nextInstanceId?: string) => {
      const client = getClient(connectionId)
      if (!client) {
        reportError(new Error('Backend not connected.'))
        return
      }
      if (rotatingRef.current || loadLabel) return
      rotatingRef.current = true
      setWaitError(null)
      setSwitchLabel(`Switching to ${instances.find((i) => i.id === nextInstanceId)?.displayName ?? nextProvider}...`)
      setRotating(true)
      void (async () => {
        try {
          if (nextProvider === provider && nextInstanceId) {
            const rotation = await rotateWithinAgent(threadId, effectiveInstanceId, nextInstanceId, {
              switchInstance: (id, input) => client.switchInstance(id, input),
              setConversationProviderInstanceId: (id, inst) => client.setConversationProviderInstanceId(id, inst),
              confirmStartFresh: (message) =>
                new Promise<boolean>((resolve) => {
                  Alert.alert(
                    'Profile histories differ',
                    `${message}\n\nThe current profile is still active. You can stay there or start the selected profile fresh with the visible conversation carried into your next turn.`,
                    [
                      { text: 'Stay here', style: 'cancel', onPress: () => resolve(false) },
                      { text: 'Start fresh', onPress: () => resolve(true) },
                    ],
                    { cancelable: false },
                  )
                }),
            })
            if (!rotation.applied) {
              void returnHeld()
              return
            }
          } else {
            await client.stopSession(threadId)
            await client.startSession({
              threadId,
              provider: nextProvider,
              cwd: chatCwd ?? undefined,
              resumeSessionId: threadId,
              instanceId: nextInstanceId,
            })
          }
          setProvider(nextProvider)
          setInstanceId(nextInstanceId)
          setProfilePickerOpen(false)
        } catch (err) {
          log.warn('profile switch failed', err)
          setWaitError(err instanceof Error ? err.message : String(err))
          reportError(err)
        } finally {
          rotatingRef.current = false
          setSwitchLabel(null)
          setRotating(false)
        }
      })()
    },
    [connectionId, threadId, chatCwd, provider, effectiveInstanceId, reportError, instances, loadLabel, returnHeld],
  )

  useEffect(() => {
    if (skills.length > 0) return
    const client = getClient(connectionId)
    if (!client) return
    let cancelled = false
    client
      .listSkills(threadId)
      .then((rows) => {
        if (!cancelled && rows && rows.length > 0) setSkills(rows)
      })
      .catch((err) => log.warn('listSkills failed - built-ins only', err))
    return () => {
      cancelled = true
    }
  }, [connectionId, threadId, thread.status, skills.length])

  // Live model list for this thread. It stays empty until the adapter can
  // answer (Claude's SDK query only exists once a turn has begun, so the fetch
  // is re-run on every status change until a list lands) and an empty list
  // means "this provider has no model picker" - the chip stays hidden.
  useEffect(() => {
    if (models.length > 0) return
    const client = getClient(connectionId)
    if (!client) return
    let cancelled = false
    client
      .listModels(threadId)
      .then((rows) => {
        if (cancelled || !rows || rows.length === 0) return
        setModels(rows)
      })
      .catch((err) => log.warn('listModels failed - hiding the model chip', err))
    return () => {
      cancelled = true
    }
  }, [connectionId, threadId, thread.status, models.length])

  // FlatList passes its own getItem/getItemCount after {...restProps}, so a
  // zero-copy accessor would be ignored and the feed would render oldest-first.
  // Reversing a copy is cheap; the memoized rows are what actually mattered.
  // Which turns' "Changed N files" rows and which file diffs are open, on this
  // screen only. Group ids start "files:", so they never meet a file row's id.
  const [openFileGroups, setOpenFileGroups] = useState<ReadonlySet<string>>(() => new Set())
  const toggleFileGroup = useCallback((id: string) => {
    setOpenFileGroups((open) => {
      const next = new Set(open)
      if (!next.delete(id)) next.add(id)
      return next
    })
  }, [])
  const switchNames = useMemo(
    () => ({
      currentAgent: agentLabel(toAgentProvider(effectiveProvider)),
      resolveAccount: (id: string) => instances.find((i) => i.id === id)?.displayName,
    }),
    [effectiveProvider, instances],
  )
  const reversedItems = useMemo(
    () => collapseSubagents(collapseFileEdits(foldSwitchItems(thread.items, switchNames), openFileGroups)).reverse(),
    [thread.items, openFileGroups, switchNames],
  )
  // Only the chat's last limit row says whether it resumes by itself: the scheduler keeps one state per chat.
  const lastUsageLimitId = useMemo(() => thread.items.findLast((i) => i.kind === 'usageLimit')?.id, [thread.items])
  const pendingSwitchFold = useMemo(() => pendingSwitch(thread.items, switchNames), [thread.items, switchNames])
  const itemCount = reversedItems.length

  const settlePick = useCallback(
    (mode: string) => {
      if (isRuntimeMode(mode)) useChatStore.getState().settlePickedMode(key, mode)
    },
    [key],
  )

  const setMode = (mode: RuntimeMode) => {
    useChatStore.getState().pickRuntimeMode(key, mode)
    usePrefsStore.getState().rememberMode(key, mode)
    // Offline, the pick waits for the next turn to carry it.
    getClient(connectionId)
      ?.setRuntimeMode(threadId, mode)
      .then(() => useChatStore.getState().settlePickedMode(key, mode))
      .catch(reportError)
  }

  // Optimistic like setMode: the chip updates now, a rejection lands in the feed.
  const chooseModel = (id: string) => {
    setModelPickerOpen(false)
    setModel(id)
    usePrefsStore.getState().rememberModel(key, id)
    getClient(connectionId)?.setModel(threadId, id).catch(reportError)
  }

  const modelLabel = models.find((m) => m.id === model)?.label ?? 'Default'
  // The chip has little room: the short name ("Opus 5"); the sheet keeps the full label.
  const chipModel = model ? shortModelLabel(model, models) : 'Default'
  const settingsChip = settingsChipLabel(models.length > 0 ? chipModel : null, thread.runtimeMode)

  /**
   * Messages still waiting to reach the backend, for this thread.
   *
   * Includes both the offline case and follow-ups typed during an OpenCode
   * turn: its adapter is one-prompt-per-turn and drops a mid-turn send
   * silently, while Claude queues in its SDK and Codex steers into the live
   * turn. That distinction now lives in the outbox rather than in a second
   * queue here.
   */
  const allQueuedMessages = useOutboxStore((outbox) => outbox.messages)
  const queuedMessages = useMemo(
    () => allQueuedMessages.filter((message) => message.connectionId === connectionId && message.threadId === threadId),
    [allQueuedMessages, connectionId, threadId],
  )
  const queuedByBubbleId = useMemo(
    () => new Map(queuedMessages.map((message) => [echoMessageId(message.messageId), message])),
    [queuedMessages],
  )
  const waitingCount = queuedMessages.filter((message) => !message.blockedReason).length

  // A turn ending is the most likely moment a waiting message becomes
  // deliverable, so nudge the queue rather than waiting out its backoff.
  useEffect(() => {
    if (thread.status === 'idle') void drain()
  }, [thread.status])

  // A departed chat's send goes to its copy on the machine that holds it now:
  // the text and images are handed to that chat's screen, which sends them.
  // With no connected route there, the draft stays and a notice says why.
  const forwardSend = (oneTapText?: string) => {
    if (sendRoute.kind === 'unreachable') {
      setMoveNotice(sendRoute.notice)
      return
    }
    if (sendRoute.kind !== 'holder') return
    const text = (oneTapText ?? draft).trim()
    const images = oneTapText !== undefined ? [] : attachments.map((a) => ({ url: a.url, mimeType: a.mimeType }))
    if (!text && images.length === 0) return
    handOffMovedSend(threadKey(sendRoute.connectionId, sendRoute.conversationId), { text, images })
    if (oneTapText === undefined) {
      setDraft('')
      setAttachments([])
      usePrefsStore.getState().rememberDraft(key, '')
    }
    navigation.push('Thread', {
      connectionId: sendRoute.connectionId,
      threadId: sendRoute.conversationId,
      title: sendTarget?.title ?? route.params.title,
      projectPath: sendTarget?.projectPath ?? projectPath,
      worktreePath: sendTarget?.worktreePath ?? null,
    })
  }

  // `override` sends its text alone and leaves the user's draft and attachments
  // untouched: a string for one-tap actions like the Compact banner, a
  // `MovedSend` for a message typed in the chat this one moved from.
  const send = (override?: string | MovedSend) => {
    if (typeof override !== 'object' && sendRoute.kind !== 'here') return forwardSend(override)
    const handed = typeof override === 'object' ? override : undefined
    const oneTapText = typeof override === 'string' ? override : undefined
    const own = override === undefined
    // Still opening or switching: queue it now, the outbox sends it when that ends.
    const held = Boolean(blockedSendReason(loadLabel, rotatingRef.current))
    const text = (handed?.text ?? oneTapText ?? draft).trim()
    // Only the user's own send carries the review pill, never an override.
    const pill = own ? reviewPill : undefined
    // Send waits for every upload: a chip without a path has nothing to send yet.
    if (own && uploadsRunning(composerFiles.files) > 0) return
    const files = own ? sentAttachments(composerFiles.files) : []
    const images = handed ? handed.images : own ? attachments.map((a) => ({ url: a.url, mimeType: a.mimeType })) : []
    // An image with no caption is a legitimate turn, and so is a pill or a file alone.
    if (!text && images.length === 0 && !pill && files.length === 0) return
    // An override is its own turn; it must not complete a pending edit.
    const editingId = own ? useOutboxStore.getState().editingId : undefined
    const editingMessage = editingId ? queuedMessages.find((message) => message.messageId === editingId) : undefined
    if (own) {
      setDraft('')
      setVoiceNote(null)
      setAttachments([])
      composerFiles.clear()
      usePrefsStore.getState().rememberDraft(key, '')
      if (pill) usePrefsStore.getState().setReviewPill(key, undefined)
    }

    // Every send goes through the outbox, including one made while connected.
    // A backend check here would only cover the cases we can SEE are broken,
    // and the expensive ones are the ambiguous ones: a socket that still reads
    // as open, a reconnect in flight, a turn already running.
    const titleCandidate =
      editingMessage?.titleCandidate ??
      (isNew && thread.items.filter((item) => item.kind === 'user').length === 0 && text
        ? generateTitle(text)
        : undefined)
    const turn = buildTurn({
      connectionId,
      threadId,
      text,
      images,
      runtimeMode: thread.pickedMode,
      titleCandidate,
      // A one-tap action runs now; a typed message, here or handed over, follows the queue default.
      whenIdle: toggle.queues && oneTapText === undefined,
      ...(pill ? { reviewPill: pill } : {}),
      attachments: files,
    })
    setFlipNext(false)
    if (held) {
      holdThread(connectionId, threadId)
      heldIdsRef.current.push(turn.queued.messageId)
    }
    // Title from the first message, as the desktop does. `isNew` matters: an
    // existing chat whose items were emptied by /clear, or one whose history
    // has not loaded yet, also has no user items - titling those would
    // overwrite a title the user already has.
    const shown = queuedTurnBody(turn.queued)
    useChatStore.getState().addUserMessage(
      key,
      shown.displayBody,
      images.map((i) => i.url),
      turn.bubbleId,
      shown.pillsMeta,
    )
    enqueueTurn(turn.queued, enqueue, settlePick)
      .then(async () => {
        if (!editingId) return
        await completeRejectedEdit(editingId)
        useChatStore.getState().removeUserMessage(key, echoMessageId(editingId))
      })
      .catch((err: unknown) => {
        // The durable write failed, so the message is out of the queue again.
        // Take the optimistic bubble back down and give the user what they typed,
        // rather than leaving a bubble that reads as sent and never will be.
        useChatStore.getState().removeUserMessage(key, turn.bubbleId)
        setDraft((current) => (current ? current : text))
        setAttachments(attachments)
        composerFiles.restore(files)
        if (pill) usePrefsStore.getState().setReviewPill(key, pill)
        reportError(err)
      })
  }

  // A message typed in the chat this one moved from: send it here once, on open.
  useEffect(() => {
    const handed = takeMovedSend(key)
    if (handed) send(handed)
  }, [key])

  const addAttachments = useCallback((added: Attachment[]) => {
    setAttachments((prev) => [...prev, ...added])
  }, [])

  const removeAttachment = useCallback((id: string) => {
    setAttachments((prev) => prev.filter((a) => a.id !== id))
  }, [])

  const stop = () => {
    getClient(connectionId)
      ?.interrupt(threadId)
      .then((result) => {
        // The backend has no turn (its end fell into a resume gap): no
        // closing event will come, so clear the status here.
        if (interruptFoundNoTurn(result))
          useChatStore.getState().ingest(connectionId, { type: 'status', threadId, status: 'idle' })
      })
      .catch(reportError)
  }

  const implementPlan = useCallback(() => {
    const blocked = blockedSendReason(loadLabel, rotatingRef.current)
    if (blocked) {
      log.info('plan implementation blocked by conversation wait', { threadId, reason: blocked })
      reportError(new Error(blocked))
      return
    }
    const client = getClient(connectionId)
    if (!client) {
      reportError(new Error('Backend not connected.'))
      return
    }
    // Same flow as the desktop PlanCard: drop to sandbox, then send the
    // implement follow-up.
    useChatStore.getState().pickRuntimeMode(key, 'sandbox')
    client.setRuntimeMode(threadId, 'sandbox').catch(reportError)
    // Through the outbox like every other send, or it is lost off-socket.
    const turn = buildTurn({
      connectionId,
      threadId,
      text: IMPLEMENT_MESSAGE,
      runtimeMode: 'sandbox',
    })
    useChatStore.getState().addUserMessage(key, IMPLEMENT_MESSAGE, undefined, turn.bubbleId)
    enqueueTurn(turn.queued, enqueue, settlePick).catch((err: unknown) => {
      useChatStore.getState().removeUserMessage(key, turn.bubbleId)
      reportError(err)
    })
  }, [connectionId, threadId, key, reportError, settlePick, loadLabel])

  const decideApproval = useCallback(
    (requestId: string, decision: 'approve' | 'deny', response?: HostWriteResponse) => {
      const client = getClient(connectionId)
      client?.respondToRequest(threadId, requestId, decision, response).catch(async (err: unknown) => {
        // A notice, not an error event: that would mark the thread errored and
        // take Stop away while the agent is still waiting on this card.
        useChatStore
          .getState()
          .addNotice(key, `Could not answer the approval: ${err instanceof Error ? err.message : String(err)}`)
        if (isExpiredAnswer(err)) {
          useChatStore
            .getState()
            .ingestNow(connectionId, { type: 'request.expired', threadId, requestId, reason: NO_LONGER_WAITING })
          return
        }
        // A refused answer can leave the card open on the backend (an older
        // backend refuses a phone's approval of a pull request write). Reopen
        // it only if it still is, and not if its close arrived meanwhile.
        if (client.supportsCapability('pending_requests_v1') !== true) return
        try {
          const pending = await client.getPendingRequests(threadId)
          if (pending.some((e) => e.type === 'request.opened' && e.requestId === requestId)) {
            useChatStore.getState().reopenApproval(key, requestId)
          }
        } catch (recheckErr) {
          useChatStore
            .getState()
            .addNotice(
              key,
              `Could not re-check the approval: ${recheckErr instanceof Error ? recheckErr.message : String(recheckErr)}`,
            )
        }
      })
      useChatStore.getState().markApprovalResolved(key, requestId, decision)
    },
    [connectionId, threadId, key, reportError],
  )

  const submitAnswers = useCallback(
    (requestId: string, answers: string[][]) => {
      getClient(connectionId)
        ?.answerQuestion(threadId, requestId, answers)
        .catch((err) => {
          reportError(err)
          // The card would otherwise stay Answered with no way to send it again.
          useChatStore.getState().reopenQuestion(key, requestId)
          if (isExpiredAnswer(err))
            useChatStore
              .getState()
              .ingestNow(connectionId, { type: 'request.expired', threadId, requestId, reason: NO_LONGER_WAITING })
        })
      useChatStore.getState().markQuestionAnswered(key, requestId, answers)
    },
    [connectionId, threadId, key, reportError],
  )

  const focusComposer = useCallback(() => composerRef.current?.focus(), [])

  const followUpId = useMemo(() => followUpMessageId(thread.items), [thread.items])
  const takeFollowUp = useCallback((prompt: string) => {
    setDraft((current) => draftWithFollowUp(current, prompt))
    composerRef.current?.focus()
  }, [])

  const editRejected = useCallback(
    (messageId: string) => {
      const rejected = openRejectedForEdit(messageId)
      if (!rejected) return
      const recovered = recoverRejectedDraft(rejected)
      if (!recovered) return
      setDraft(recovered.text)
      setAttachments(recovered.images)
      composerFiles.clear()
      composerFiles.restore(recovered.files)
      usePrefsStore.getState().rememberDraft(key, recovered.text)
      composerRef.current?.focus()
    },
    [key, composerFiles.clear, composerFiles.restore],
  )

  const resolveAmbiguous = useCallback(
    (messageId: string) => {
      Alert.alert(
        'Delivery unconfirmed',
        'The agent may already have received this message. Continue without resending it to unblock later messages?',
        [
          { text: 'Keep retrying', style: 'cancel' },
          {
            text: 'Continue without resending',
            style: 'destructive',
            onPress: () =>
              void abandonAmbiguous(messageId)
                .then(({ message, status }) => {
                  if (resolvedAmbiguousBubbleAction(status) === 'remove') {
                    useChatStore.getState().removeUserMessage(key, echoMessageId(message.messageId))
                  }
                  useChatStore.getState().ingest(connectionId, {
                    type: 'error',
                    threadId,
                    message:
                      status === 'completed'
                        ? 'Message delivery was confirmed; it was not sent again.'
                        : 'Unconfirmed message was not resent. Delivery may already have occurred.',
                  })
                })
                .catch(reportError),
          },
        ],
      )
    },
    [connectionId, key, reportError, threadId],
  )

  const forkFromMessage = useCallback(
    (message: ChatMessage) => {
      const client = getClient(connectionId)
      if (!client) return
      const execute = async (withWorktree: boolean): Promise<void> => {
        let request = await mobileForkRequest({
          connectionId,
          sourceConversationId: threadId,
          message,
          withWorktree,
        })
        let outcome = await client.getConversationFork({
          requestId: request.requestId,
          sourceConversationId: threadId,
        })
        if (outcome?.kind !== 'completed') outcome = await client.forkConversation(request)
        if (outcome.kind === 'confirmation-required') {
          const dirtySource = outcome.dirtySource
          const accepted = await new Promise<boolean>((resolve) =>
            Alert.alert(
              'Uncommitted changes will not be copied',
              `The new worktree starts from ${dirtySource.headSha.slice(0, 8)}. ${dirtySource.omittedChangeSummary}`,
              [
                { text: 'Cancel', style: 'cancel', onPress: () => resolve(false) },
                { text: 'Continue from HEAD', onPress: () => resolve(true) },
              ],
              { cancelable: false },
            ),
          )
          if (!accepted) return
          request = {
            ...request,
            checkout: {
              kind: 'new-worktree',
              basePolicy: 'source-head',
              dirtySourceConfirmed: {
                headSha: dirtySource.headSha,
                statusDigest: dirtySource.statusDigest,
              },
            },
          }
          outcome = await client.forkConversation(request)
        }
        if (outcome.kind === 'confirmation-required') {
          throw new Error('The source changed after confirmation. Review the changes and try again.')
        }
        if (outcome.kind === 'failed') throw new Error(outcome.error.message)
        const fork = outcome.result.conversation
        await forgetMobileForkRequest({
          connectionId,
          sourceConversationId: threadId,
          messageId: message.id,
          withWorktree,
        }).catch((error) => log.warn('could not clear completed fork retry intent', error))
        navigation.push('Thread', {
          connectionId,
          threadId: fork.id,
          title: fork.title,
          projectPath: fork.projectPath,
          worktreePath: fork.worktreePath,
          worktreeBranch: fork.worktreeBranch ?? undefined,
          worktreeId: fork.worktreeId ?? undefined,
        })
      }
      // A folder that is not a git work tree has no HEAD to branch from, so
      // that choice is left out. The sheet waits for `git:current-branch`,
      // but never longer than BRANCH_READ_WAIT_MS: a stalled machine must
      // not hold the sheet back, and the backend refuses what it cannot serve.
      const readBranch = async (): Promise<BranchReadAnswer | null> => {
        if (!chatCwd) return null
        try {
          return await Promise.race([
            client.currentBranch(chatCwd),
            new Promise<null>((resolve) => setTimeout(resolve, BRANCH_READ_WAIT_MS, null)),
          ])
        } catch (err) {
          log.warn('reading the branch before a fork failed', err)
          return null
        }
      }
      void readBranch().then((read) =>
        Alert.alert('Fork conversation', 'Choose how to branch from this message.', [
          { text: 'Cancel', style: 'cancel' },
          { text: 'Fork conversation here', onPress: () => void execute(false).catch(reportError) },
          ...(offerForkIntoWorktree(read)
            ? [
                {
                  text: 'Fork into a new worktree from current HEAD',
                  onPress: () => void execute(true).catch(reportError),
                },
              ]
            : []),
        ]),
      )
    },
    [chatCwd, connectionId, navigation, reportError, threadId],
  )

  const openMessageSheet = useCallback(
    (id: string, own: boolean, text: string, part?: HeldPart, onClosed?: () => void) => {
      const stored = forkMessagesRef.current.get(id)
      if (!text.trim() && !stored && !part) return
      setMessageTarget({
        id,
        own,
        text,
        part,
        onClosed,
        ...(stored ? { onFork: () => forkFromMessage(stored) } : {}),
      })
    },
    [forkFromMessage],
  )
  // The sheet calls this once it is gone, so the message is read from the last one opened.
  const quotedRef = useRef(messageTarget)
  if (messageTarget) quotedRef.current = messageTarget
  const attachHeld = (url: string) => {
    void attachSentImage(attachments, url).then(({ added, rejected }) => {
      addAttachments(added)
      if (rejected.length > 0) Alert.alert('Image not attached', rejected.join('\n'))
      composerRef.current?.focus()
    })
  }
  const quoteFrom = (target: { id: string; own: boolean }, text: string) => {
    const sourceMessageId = forkMessagesRef.current.get(target.id)?.id
    composerFiles.addQuote(
      quoteChip(
        target.own ? 'you' : agentShortLabel(toAgentProvider(effectiveProvider)),
        text,
        sourceMessageId ? { sourceConversationId: threadId, sourceMessageId } : {},
      ),
    )
    composerRef.current?.focus()
  }
  // Read through a ref, so the rows are not drawn again on every keystroke.
  const quoteFromRef = useRef(quoteFrom)
  quoteFromRef.current = quoteFrom

  // Held messages only come from a backend that can act on them, but the
  // controls check too, rather than offer buttons whose channel is missing.
  const canControlQueue = getClient(connectionId)?.supportsCapability('turn_queue_controls_v1') === true
  const phoneApprovesHostWrites =
    getClient(connectionId)?.supportsCapability(HOST_WRITE_PHONE_APPROVAL_CAPABILITY) === true
  const asyncApprovals = getClient(connectionId)?.supportsCapability(AGENT_ASYNC_APPROVAL_CAPABILITY) === true

  // A refused Send now / Cancel belongs on its row: reporting it as a thread
  // error would mark a still-running thread as failed and hide Stop.
  const [heldErrors, setHeldErrors] = useState<Record<string, string>>({})
  const actOnHeld = useCallback(
    async (held: QueuedTurnSummary, action: 'promote' | 'cancel' | 'resume') => {
      const client = getClient(connectionId)
      if (!client) return
      const showOnRow = (message: string | undefined) =>
        setHeldErrors((current) => {
          const next = { ...current }
          if (message) next[held.messageId] = message
          else delete next[held.messageId]
          return next
        })
      showOnRow(undefined)
      try {
        if (action === 'resume') {
          const resumed = await client.resumeQueuedTurns(threadId)
          if (!resumed.ok) showOnRow(resumed.message ?? 'Nothing is held for this chat.')
          return
        }
        const result =
          action === 'promote'
            ? await client.promoteQueuedTurn(threadId, held.messageId)
            : await client.cancelQueuedTurn(threadId, held.messageId)
        if (!result.ok) {
          log.warn(`${action} of held message ${held.messageId} refused: ${result.message}`)
          showOnRow(result.message)
          return
        }
        // The bubble goes on the backend's turn.dequeued; the text comes back here.
        if (action === 'cancel')
          setDraft((current) => (current ? `${current}\n\n${result.turn.text}` : result.turn.text))
      } catch (err) {
        log.warn(`${action} of held message ${held.messageId} failed`, err)
        showOnRow(err instanceof Error ? err.message : String(err))
      }
    },
    [connectionId, threadId],
  )

  // Same for a kept Not delivered row: a refusal shows on the row.
  const [undeliveredSending, setUndeliveredSending] = useState<ReadonlySet<string>>(new Set())
  const [undeliveredErrors, setUndeliveredErrors] = useState<Record<string, string | undefined>>({})
  const sendUndelivered = useCallback(
    async (item: Extract<FeedItem, { kind: 'undelivered' }>) => {
      const client = getClient(connectionId)
      if (!client) return
      const id = item.messageId
      setUndeliveredErrors((current) => ({ ...current, [id]: undefined }))
      setUndeliveredSending((current) => new Set(current).add(id))
      try {
        // The row turns sent on the backend's peer.undelivered event.
        await client.deliverPeerMessage({
          fromThreadId: threadId,
          targetThreadId: item.row.to,
          text: item.row.text,
          undeliveredId: id,
        })
      } catch (err) {
        log.warn(`sending undelivered peer message ${id} failed`, err)
        setUndeliveredErrors((current) => ({ ...current, [id]: err instanceof Error ? err.message : String(err) }))
      } finally {
        setUndeliveredSending((current) => {
          const next = new Set(current)
          next.delete(id)
          return next
        })
      }
    },
    [connectionId, threadId],
  )

  // Merge-back (`fork_merge_back_v1`): Send back from a fork, Edit and Discard
  // on the parent's card. An older backend has no handler, so no action shows.
  const canMergeBack = getClient(connectionId)?.supportsCapability(FORK_MERGE_BACK_CAPABILITY) === true
  // An older backend has no Limited row channels; it keeps the held message's Resume only.
  const currentClient = getClient(connectionId)
  const limitRowClient = currentClient?.supportsCapability(LIMIT_AUTO_RESUME_CAPABILITY) === true ? currentClient : null
  const outlookClient = currentClient?.supportsCapability(LIMIT_OUTLOOK_CAPABILITY) === true ? currentClient : null
  // Child chats (`hub_children_v1`, advertised only while the flag is on).
  const hubClient = currentClient?.supportsCapability(HUB_CHILDREN_CAPABILITY) === true ? currentClient : null
  const hubRemoteOn = currentClient?.supportsCapability(HUB_REMOTE_CHILDREN_CAPABILITY) === true
  const subagentClient = currentClient?.supportsCapability(SUBAGENT_TREE_CAPABILITY) === true ? currentClient : null
  const openHubChat = useCallback(
    (chat: HubChatRef) => navigation.push('Thread', hubChatRoute(connectionId, chat)),
    [connectionId, navigation],
  )
  // A tool row's chat link (a child start_children started) lives in this chat's project; its history says where it runs.
  const openResultChat = useCallback(
    (link: ResultLink) =>
      navigation.push('Thread', {
        connectionId,
        threadId: link.targetId,
        title: link.label,
        projectPath,
        worktreePath: null,
      }),
    [connectionId, navigation, projectPath],
  )
  const loadToolOutput = useCallback<LoadToolOutput>(
    async (item) => {
      const client = getClient(connectionId)
      if (!client) return null
      const call = await client.loadToolCall(threadId, feedToolMessageId(item), feedToolId(item))
      return call?.output ?? null
    },
    [connectionId, threadId],
  )
  const snoozeCapable = currentClient?.supportsCapability(CHAT_SNOOZE_CAPABILITY) === true
  const [mergeBackSheet, setMergeBackSheet] = useState<MergeBackSheetMode | null>(null)
  // The client is looked up per call: a reconnect replaces it while the sheet is open.
  const mergeBackApi = useMemo<MergeBackSheetApi>(() => {
    const client = () => {
      const found = getClient(connectionId)
      if (!found) throw new Error('Not connected to this backend.')
      return found
    }
    return {
      preview: async (fork) => client().mergeBackPreview(fork),
      send: async (fork, text, token) => client().mergeBackSend(fork, text, token),
      edit: async (parent, id, text) => client().mergeBackEdit(parent, id, text),
    }
  }, [connectionId])
  const [mergeBackDiscarding, setMergeBackDiscarding] = useState<ReadonlySet<string>>(new Set())
  const [mergeBackErrors, setMergeBackErrors] = useState<Record<string, string | undefined>>({})
  const discardMergeBack = useCallback(
    async (id: string) => {
      const client = getClient(connectionId)
      if (!client) return
      setMergeBackErrors((current) => ({ ...current, [id]: undefined }))
      setMergeBackDiscarding((current) => new Set(current).add(id))
      try {
        // The card goes on the backend's merge-back.row event.
        const result = await client.mergeBackDiscard(threadId, id)
        if (!result.ok) setMergeBackErrors((current) => ({ ...current, [id]: result.message }))
      } catch (err) {
        log.warn(`discarding merge-back ${id} failed`, err)
        setMergeBackErrors((current) => ({ ...current, [id]: err instanceof Error ? err.message : String(err) }))
      } finally {
        setMergeBackDiscarding((current) => {
          const next = new Set(current)
          next.delete(id)
          return next
        })
      }
    },
    [connectionId, threadId],
  )

  const markdownThread = useMemo(() => ({ connectionId, threadId }), [connectionId, threadId])
  const canSwitchAway = canSwitchFrom(instances, effectiveProvider, effectiveInstanceId)

  const renderItem = useCallback(
    ({ item }: { item: ThreadRow }) => {
      switch (item.kind) {
        case 'user':
          const queued = queuedByBubbleId.get(item.id)
          const delivery = queued ? outboxPresentation(queued) : null
          const held = canControlQueue ? heldTurnFor(thread.heldTurns, item.id) : undefined
          return (
            <View style={styles.userRow}>
              <Pressable
                onPress={() => {
                  if (!queued || !delivery) return
                  if (delivery.state === 'failed') editRejected(queued.messageId)
                  if (delivery.state === 'ambiguous') resolveAmbiguous(queued.messageId)
                }}
                onLongPress={() => openMessageSheet(item.id, true, pillBodyText(item.text, item.pillsMeta))}
                style={[styles.userBubble, held && styles.heldBubble]}
              >
                {item.images?.map((url, i) => (
                  <Pressable
                    key={`${item.id}-img-${i}`}
                    onPress={() => setLightbox(url)}
                    onLongPress={() =>
                      openMessageSheet(item.id, true, pillBodyText(item.text, item.pillsMeta), {
                        name: 'Image',
                        imageUrl: url,
                      })
                    }
                    accessibilityRole="imagebutton"
                    accessibilityLabel="Sent image"
                  >
                    <Image source={{ uri: url }} style={styles.sentImage} resizeMode="contain" />
                  </Pressable>
                ))}
                {/* An image with no caption is a valid message, so the label is
                    conditional rather than a placeholder like "[1 image]". */}
                {item.text.length > 0 && (
                  <TextMenuContext.Provider
                    // A message that is still queued keeps its tap to edit.
                    value={
                      queued
                        ? undefined
                        : (action, words) =>
                            action === 'quote'
                              ? quoteFromRef.current({ id: item.id, own: true }, words)
                              : openMessageSheet(item.id, true, item.text)
                    }
                  >
                    <UserMessageText text={item.text} pillsMeta={item.pillsMeta} />
                  </TextMenuContext.Provider>
                )}
                {delivery && (
                  <Text style={[styles.deliveryText, delivery.state === 'failed' && styles.deliveryFailed]}>
                    {delivery.label}
                    {delivery.state === 'failed'
                      ? ' - tap to edit'
                      : delivery.state === 'ambiguous'
                        ? ' - tap to resolve'
                        : ''}
                  </Text>
                )}
                {held && (
                  <HeldTurnBar
                    actions={heldTurnActions(thread.provider ?? provider, held, thread.canSteer)}
                    error={heldErrors[held.messageId]}
                    onPromote={() => void actOnHeld(held, 'promote')}
                    onResume={() => void actOnHeld(held, 'resume')}
                    onCancel={() => void actOnHeld(held, 'cancel')}
                  />
                )}
              </Pressable>
            </View>
          )
        case 'text':
          return (
            <TextItem
              item={item}
              thread={markdownThread}
              onFollowUp={item.id === followUpId ? takeFollowUp : undefined}
              onLongPress={(text, part, onClosed) => openMessageSheet(item.id, false, text, part, onClosed)}
              onQuoteWords={(words) => quoteFromRef.current({ id: item.id, own: false }, words)}
            />
          )
        case 'tool':
          return <ToolItem item={item} onOpenChat={openResultChat} loadOutput={loadToolOutput} />
        case 'subagent':
          return <SubagentItem row={item} loadOutput={loadToolOutput} />
        case 'denial':
          return (
            <View style={styles.denialPill}>
              <Text style={styles.denialText}>
                Blocked: {item.toolName} - {item.reason}
              </Text>
            </View>
          )
        case 'approval':
          // Only a backend with agent_secret_request_v1 sends the card; an older backend's card stays the plain approval.
          if (item.secretRequest)
            return <SecretRequestItem item={item} machineLabel={backendLabel} onDecide={decideApproval} />
          return (
            <ApprovalItem
              item={item}
              backendTakesPhoneApproval={phoneApprovesHostWrites}
              backendAsyncApproval={asyncApprovals}
              machineLabel={backendLabel}
              onDecide={decideApproval}
            />
          )
        case 'question':
          return <QuestionItem item={item} onSubmit={submitAnswers} />
        case 'plan':
          return <PlanItem item={item} onImplement={implementPlan} onIterate={focusComposer} />
        case 'fileEdit':
          return (
            <FileEditItem
              item={item}
              backendLabel={backendLabel}
              expanded={openFileGroups.has(item.id)}
              onToggle={toggleFileGroup}
            />
          )
        case 'fileGroup':
          return <FileGroupItem row={item} onToggle={toggleFileGroup} />
        case 'secretLine':
          return <SecretLine name={item.name} state={item.state} />
        case 'notice':
          return (
            <View style={styles.noticeRow}>
              <Text style={styles.noticeText}>{item.text}</Text>
            </View>
          )
        case 'synthetic':
          return <SyntheticRow part={item.part} />
        case 'undelivered':
          return (
            <PeerUndeliveredItem
              item={item}
              sending={undeliveredSending.has(item.messageId)}
              error={undeliveredErrors[item.messageId]}
              onSend={() => void sendUndelivered(item)}
            />
          )
        case 'mergeBack':
          return (
            <MergeBackItem
              item={item}
              canAct={canMergeBack}
              busy={mergeBackDiscarding.has(item.row.id)}
              error={mergeBackErrors[item.row.id]}
              onEdit={() =>
                setMergeBackSheet({
                  kind: 'edit',
                  parentThreadId: threadId,
                  mergeBackId: item.row.id,
                  forkTitle: item.row.forkTitle,
                  text: item.row.text,
                })
              }
              onDiscard={() => void discardMergeBack(item.row.id)}
            />
          )
        case 'error':
          return <Text style={styles.errorText}>{item.message}</Text>
        case 'usageLimit':
          return (
            <UsageLimitItem
              row={item.row}
              onSwitchAgent={canSwitchAway ? () => setProfilePickerOpen(true) : undefined}
              outlook={
                outlookClient && item.id === lastUsageLimitId ? (
                  <LimitOutlookLine client={outlookClient} threadId={threadId} />
                ) : undefined
              }
            />
          )
        case 'retry':
        case 'drift':
        case 'spendBlocked':
        case 'peer':
        case 'todo':
          return <EventRowItem item={item} />
      }
    },
    [
      markdownThread,
      followUpId,
      takeFollowUp,
      openResultChat,
      loadToolOutput,
      decideApproval,
      phoneApprovesHostWrites,
      asyncApprovals,
      submitAnswers,
      implementPlan,
      focusComposer,
      backendLabel,
      setLightbox,
      queuedByBubbleId,
      editRejected,
      resolveAmbiguous,
      openMessageSheet,
      canControlQueue,
      thread.heldTurns,
      thread.provider,
      provider,
      actOnHeld,
      heldErrors,
      toggleFileGroup,
      openFileGroups,
      undeliveredSending,
      undeliveredErrors,
      sendUndelivered,
      canMergeBack,
      mergeBackDiscarding,
      mergeBackErrors,
      discardMergeBack,
      threadId,
      canSwitchAway,
      outlookClient,
      lastUsageLimitId,
    ],
  )

  // Null hides the chip: a backend with no configured profiles has nothing to
  // switch between, and an empty chip would just be a dead control.
  const currentProfiles = profilesFor(instances, effectiveProvider)
  const profileLabel =
    currentProfiles.length === 0
      ? null
      : (thread.instanceName ??
        (currentProfiles.find((i) => i.id === effectiveInstanceId) ?? currentProfiles[0]).displayName)

  // After a switch nothing was sent after: where the next message goes. The
  // profile picker switches back; there is no Undo on a phone.
  const switchHint = pendingSwitchFold
    ? switchHintText(switchNames.currentAgent, profileLabel, agentChanged(pendingSwitchFold))
    : null

  const slashQuery = detectSlash(draft)
  const slashMatches = useMemo(
    () => (slashQuery === null ? [] : filterCommands(allCommands(skills, compacts(provider, skills)), slashQuery)),
    [slashQuery, skills, provider],
  )

  const runSlash = useCallback(
    (cmd: SlashCommand) => {
      const action = cmd.action
      // Built-ins consume the typed slash; a skill replaces it with the invocation
      // so the user can add arguments before sending.
      setDraft(action.kind === 'insert' ? action.text : '')
      switch (action.kind) {
        case 'mode':
          setMode(action.mode)
          break
        case 'clear':
          // Local only: the backend transcript is the record of truth, so this
          // clears what this phone shows, not the conversation.
          useChatStore.getState().seedItems(key, [])
          break
        case 'stop':
          stop()
          break
        case 'compact':
          send('/compact')
          break
        case 'attach':
        case 'insert':
          composerRef.current?.focus()
          break
      }
    },
    [key, setMode, stop, send],
  )

  const isRunning = thread.status === 'running'
  const uploading = uploadsRunning(composerFiles.files)
  const canSend =
    uploading === 0 &&
    (draft.trim().length > 0 || attachments.length > 0 || reviewPill !== undefined || composerFiles.files.length > 0)
  // Vocabulary bias comes from the tree the agent works in, so a worktree
  // session biases on the worktree's files.
  const dictation = useDictation({
    draft,
    onDraft: setDraft,
    onNote: setVoiceNote,
    refine: { connectionId, projectPath: worktreePath ?? projectPath },
    unavailableNote: demo ? NOT_IN_DEMO : undefined,
  })

  const usage = usageLine(thread)
  const suggestion = shownPromptSuggestion({
    suggestion: thread.promptSuggestion,
    draft,
    supported: currentClient?.supportsCapability(PROMPT_SUGGESTION_CAPABILITY) === true,
  })
  // Typing anything (or taking the suggestion) answers it, so it does not come back.
  useEffect(() => {
    if (draft.trim()) useChatStore.getState().dismissPromptSuggestion(key)
  }, [draft, key])
  const takeSuggestion = useCallback((text: string) => {
    setDraft(text)
    composerRef.current?.focus()
  }, [])
  const footerShown = composerFocused || isRunning
  const showsQueueSegment = isRunning && canSteer(thread.provider ?? provider, thread.canSteer)
  const openPicker = (which: 'model' | 'profile') =>
    which === 'model' ? setModelPickerOpen(true) : setProfilePickerOpen(true)
  const openFromSettings = (which: 'model' | 'profile') => {
    setSettingsOpen(false)
    if (Platform.OS === 'ios') pickerAfterSettingsRef.current = which
    else openPicker(which)
  }
  const settingsDismissed = () => {
    const next = pickerAfterSettingsRef.current
    pickerAfterSettingsRef.current = null
    if (next) openPicker(next)
  }
  // Keep holds for this idle period: a new message brings the banner back later.
  const [compactionKept, setCompactionKept] = useState<string | null>(null)
  // The chat's account decides the mode and how long its prompt cache lasts. Undefined until read.
  const [compactionPolicy, setCompactionPolicy] = useState<{ policy?: CompactionPolicy } | undefined>(undefined)
  useEffect(() => {
    let live = true
    getClient(connectionId)
      ?.compactionPolicy(threadId)
      .then((policy) => {
        if (live) setCompactionPolicy({ policy: policy ?? undefined })
      })
      // An older backend has no such channel: the banner keeps its old rule.
      .catch((err: unknown) => {
        log.warn('reading the compaction policy failed', err)
        if (live) setCompactionPolicy({})
      })
    return () => {
      live = false
    }
  }, [connectionId, threadId])
  // Same 60s tick as the desktop pane: nothing else re-renders an idle thread.
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    const id = setInterval(() => setNow(Date.now()), 60_000)
    return () => clearInterval(id)
  }, [])
  // Seeded history has no lastTurnAt yet, so the last user bubble's time stands in.
  const lastUserAt = useMemo(() => {
    for (let i = thread.items.length - 1; i >= 0; i--) {
      const item = thread.items[i]
      if (item.kind === 'user') return item.at
    }
    return undefined
  }, [thread.items])
  const compactionKey = compactionOfferKey(threadId, thread.lastTurnAt ?? lastUserAt)
  const offerCompaction =
    compactionKey !== compactionKept &&
    compactionPolicy !== undefined &&
    shouldOfferCompaction({
      provider: effectiveProvider,
      usedTokens: thread.usedTokens,
      lastMessageAt: thread.lastTurnAt ?? lastUserAt,
      busy: isRunning,
      now,
      policy: compactionPolicy.policy,
    })

  return (
    <AnimatedKeyboardAvoidingView
      {...swipeBack.panHandlers}
      style={[styles.screen, { transform: [{ translateX: swipeBack.translateX }] }]}
      {...keyboardAvoidance(Platform.OS, headerHeight)}
    >
      {usageOpen && (
        <Text
          style={styles.usageLine}
          accessibilityLabel={usageAccessibilityLabel(thread) ?? undefined}
          testID="usage-line"
        >
          {usage ?? 'No usage reported yet'}
        </Text>
      )}

      {moved && (
        <View style={[styles.forkBanner, styles.compactBanner]} accessibilityRole="summary" testID="moved-banner">
          <Text style={[styles.forkBannerText, styles.compactBannerText]} numberOfLines={1}>
            {moved.text}
          </Text>
          {moved.open && (
            <Pressable
              onPress={() =>
                moved.open &&
                navigation.push('Thread', {
                  connectionId: moved.open.connectionId,
                  threadId: moved.open.conversationId,
                  title: movedTarget?.title ?? route.params.title,
                  projectPath: movedTarget?.projectPath ?? projectPath,
                  worktreePath: movedTarget?.worktreePath ?? null,
                })
              }
              accessibilityRole="button"
              hitSlop={8}
              testID="moved-open"
            >
              <Text style={styles.compactAction}>Open chat</Text>
            </Pressable>
          )}
        </View>
      )}

      {offerCompaction && !moveReadOnly && thread.usedTokens != null && (
        <View
          style={[styles.forkBanner, styles.compactBanner]}
          accessibilityRole="summary"
          testID="compaction-offer-banner"
        >
          <Text style={[styles.forkBannerText, styles.compactBannerText]} numberOfLines={1}>
            Resume with less context · {formatTokens(thread.usedTokens)} tokens from earlier
          </Text>
          <Pressable onPress={() => send('/compact')} accessibilityRole="button" hitSlop={8}>
            <Text style={styles.compactAction}>Compact</Text>
          </Pressable>
          <Pressable
            onPress={() => setCompactionKept(compactionKey)}
            accessibilityRole="button"
            accessibilityLabel="Keep full history"
            hitSlop={8}
            testID="compaction-offer-keep"
          >
            <Text style={styles.compactAction}>Keep</Text>
          </Pressable>
        </View>
      )}

      {snoozeCapable && <SnoozeLine session={recentSession} onWake={() => wakeChat(connectionId, threadId)} />}

      {/* Keyed by the re-seed revision: after a resume gap the row reads its state again. */}
      {limitRowClient && (
        <LimitResumeRow key={`${threadId}:${staleGeneration}`} client={limitRowClient} threadId={threadId} />
      )}
      {hubClient && (
        <HubChildrenRow
          key={`hub:${threadId}:${staleGeneration}`}
          client={hubClient}
          threadId={threadId}
          remoteOn={hubRemoteOn}
          onOpenChat={openHubChat}
        />
      )}
      {subagentClient && (
        <SubagentTreeRow
          key={`subagents:${threadId}:${staleGeneration}`}
          client={subagentClient}
          threadId={threadId}
          onOpenChat={openHubChat}
        />
      )}

      {forkMetadata && (
        <View style={styles.forkBanner} accessibilityRole="summary">
          <Text style={styles.forkBannerText} numberOfLines={2}>
            Forked from {forkMetadata.parentTitle} · {forkMetadata.anchor.preview} ·{' '}
            {forkMetadata.resumeMode === 'native' ? 'native resume' : 'transcript handoff'}
            {forkMetadata.git ? ` · ${forkMetadata.git.branch} from ${forkMetadata.git.baseSha.slice(0, 8)}` : ''}
          </Text>
          {canMergeBack && (
            <Pressable
              onPress={() =>
                setMergeBackSheet({ kind: 'send', forkThreadId: threadId, parentTitle: forkMetadata.parentTitle })
              }
              accessibilityRole="button"
              hitSlop={8}
              testID="fork-send-back"
            >
              <Text style={styles.compactAction} numberOfLines={1}>
                Send back to "{forkMetadata.parentTitle}"
              </Text>
            </Pressable>
          )}
        </View>
      )}

      {(switchLabel || loadLabel) && (
        <ThreadWaitStatus label={`${switchLabel ?? loadLabel} Messages you send now go out when it is ready.`} />
      )}
      {waitError && <ThreadWaitStatus label={waitError} error />}

      {/* Outside the list: ListEmptyComponent gets no counter-transform from an
          inverted FlatList, so anything placed there renders mirrored. */}
      {itemCount === 0 ? (
        <View style={styles.emptyWrap}>
          <Text style={styles.emptyText}>{loadLabel ? '' : 'Say something below.'}</Text>
        </View>
      ) : (
        <FlatList
          inverted
          onEndReached={loadOlder}
          onEndReachedThreshold={0.3}
          ListFooterComponent={<HistoryPageStatus loading={olderLoading} />}
          data={reversedItems}
          keyExtractor={(i) => i.id}
          renderItem={renderItem}
          contentContainerStyle={styles.feedContent}
          // Long threads: keep far fewer rows realised and recycle aggressively.
          windowSize={9}
          maxToRenderPerBatch={8}
          initialNumToRender={12}
          removeClippedSubviews
          onScroll={noteLivePageScroll}
          scrollEventThrottle={100}
        />
      )}

      {/* Model picker. Hidden entirely when the provider reports no models, so
          Claude-only setups do not get a chip that cannot do anything. */}
      <Modal
        visible={modelPickerOpen}
        transparent
        animationType="fade"
        onRequestClose={() => setModelPickerOpen(false)}
      >
        <Pressable style={styles.modalBackdrop} onPress={() => setModelPickerOpen(false)}>
          <Pressable style={styles.modalCard} onPress={() => {}}>
            <Text style={styles.modalTitle}>Model</Text>
            <ScrollView>
              {models.map((m) => {
                const active = m.id === model
                return (
                  <Pressable
                    key={m.id}
                    onPress={() => chooseModel(m.id)}
                    style={({ pressed }) => [styles.modelRow, pressed && styles.pressed]}
                  >
                    <Text style={[styles.modelRowText, active && styles.modelRowTextActive]}>{m.label}</Text>
                    {active && <Text style={styles.modelRowMark}>current</Text>}
                  </Pressable>
                )
              })}
            </ScrollView>
          </Pressable>
        </Pressable>
      </Modal>

      <ProfilePicker
        visible={profilePickerOpen}
        instances={instances}
        provider={effectiveProvider}
        instanceId={effectiveInstanceId ?? undefined}
        busy={rotating}
        waitLabel={switchLabel}
        error={waitError}
        onPick={rotateProfile}
        onClose={() => setProfilePickerOpen(false)}
      />

      <PrLinksSheet visible={prSheetOpen} links={prLinks} onUnlink={unlinkPr} onClose={() => setPrSheetOpen(false)} />

      <ChatDetailsSheet
        visible={detailsOpen}
        onClose={() => setDetailsOpen(false)}
        connectionId={connectionId}
        machine={backendLabel}
        cwd={chatCwd}
        instanceId={effectiveInstanceId ?? defaultInstanceId(toAgentProvider(effectiveProvider))}
        agentType={toAgentProvider(effectiveProvider)}
        links={prLinks}
        contextUsed={thread.usedTokens != null ? contextPercent(thread.usedTokens, thread.maxTokens) : null}
      />

      <AgentSettingsSheet
        visible={settingsOpen}
        modelLabel={models.length > 0 ? modelLabel : null}
        profileLabel={rotating ? switchLabel : profileLabel}
        profileBusy={rotating}
        mode={thread.runtimeMode}
        usage={usage}
        onMode={setMode}
        onOpenModel={() => openFromSettings('model')}
        onOpenProfile={() => openFromSettings('profile')}
        onClose={() => setSettingsOpen(false)}
        onDismiss={settingsDismissed}
      />

      {mergeBackSheet && (
        <MergeBackSheet mode={mergeBackSheet} api={mergeBackApi} onClose={() => setMergeBackSheet(null)} />
      )}

      <MessageSheet
        target={messageTarget}
        onQuote={(text) => quotedRef.current && quoteFrom(quotedRef.current, text)}
        onAttach={attachHeld}
        onClose={() => setMessageTarget(null)}
      />
      <Modal visible={lightbox !== null} transparent animationType="fade" onRequestClose={() => setLightbox(null)}>
        <Pressable style={styles.lightbox} onPress={() => setLightbox(null)}>
          {lightbox !== null && <Image source={{ uri: lightbox }} style={styles.lightboxImage} resizeMode="contain" />}
        </Pressable>
      </Modal>

      {/* Composer */}
      {/* The inset, not a constant: under edge-to-edge the gesture bar overlays
          the app, and it is a different height on every device. Floored so the
          composer keeps its breathing room on a phone that reports none. */}
      {!moveReadOnly && (
        <View style={[styles.composer, { paddingBottom: Math.max(insets.bottom, 8) }]}>
          {voiceNote && <VoiceNoteBar note={voiceNote} />}
          {dictation.refining && <Text style={styles.queuedNote}>Refining transcript…</Text>}
          {moveNotice && (
            <Text style={styles.queuedNote} testID="move-unreachable">
              {moveNotice}
            </Text>
          )}
          {switchHint && (
            <Text style={styles.queuedNote} testID="switch-hint">
              {switchHint}
            </Text>
          )}
          {waitingCount > 0 && (
            <Text style={styles.queuedNote}>
              {waitingCount} {waitingCount === 1 ? 'message' : 'messages'} awaiting confirmation
            </Text>
          )}
          {slashQuery !== null && <SlashMenu commands={slashMatches} onPick={runSlash} />}
          <AttachRefusals lines={composerFiles.refusals} onDismiss={() => composerFiles.setRefusals([])} />
          {uploading > 0 && (
            <Text style={styles.queuedNote}>
              Uploading {uploading} {uploading === 1 ? 'file' : 'files'}. Send waits until it is done.
            </Text>
          )}
          <AttachmentStrip attachments={attachments} onRemove={removeAttachment} />
          {reviewPill && (
            <ReviewPillChip
              label={reviewPill.label}
              onRemove={() => usePrefsStore.getState().setReviewPill(key, undefined)}
            />
          )}
          <FileChips files={composerFiles.files} onRemove={composerFiles.remove} />
          {suggestion && <PromptSuggestionChip text={suggestion} onTake={() => takeSuggestion(suggestion)} />}
          <View style={styles.inputCard}>
            <View style={styles.inputRow}>
              {/* Attach sits left of the input, the primary button right of it. */}
              <AttachButton
                existing={attachments}
                onAdd={addAttachments}
                onFiles={composerFiles.addPicked}
                onRefused={composerFiles.setRefusals}
                canUploadFiles={composerFiles.canUpload}
              />
              <TextInput
                ref={composerRef}
                style={styles.input}
                value={draft}
                onChangeText={(next) => setDraft(composerFiles.foldPaste(draftRef.current, next))}
                onFocus={() => setComposerFocused(true)}
                onBlur={() => setComposerFocused(false)}
                placeholder={
                  isRunning
                    ? canSteer(thread.provider ?? provider, thread.canSteer) && !toggle.queues
                      ? 'Steer the agent…'
                      : 'Queue a follow-up…'
                    : 'Message the agent…'
                }
                placeholderTextColor={colors.textFaint}
                multiline
              />
              <SendMicButton
                canSend={canSend}
                isRunning={isRunning}
                dictation={dictation}
                onSend={() => send()}
                onStopTurn={stop}
              />
            </View>
            {/* Hidden at rest; shown while typing or while a turn runs. */}
            {footerShown && (
              <View style={styles.composerFooter}>
                {showsQueueSegment && (
                  <QueueSegment toggle={toggle} flipped={flipNext} onFlip={() => setFlipNext((v) => !v)} />
                )}
                <Pressable
                  onPress={() => {
                    // The keyboard would cover the bottom of the sheet.
                    Keyboard.dismiss()
                    setSettingsOpen(true)
                  }}
                  accessibilityRole="button"
                  accessibilityLabel={`Agent settings: ${settingsChip}`}
                  testID="agent-settings-action"
                  style={styles.settingsChipTarget}
                >
                  {({ pressed }) => (
                    <View style={[styles.settingsChip, pressed && styles.pressed]}>
                      <Text style={styles.settingsChipText} numberOfLines={1}>
                        {settingsChip}
                      </Text>
                    </View>
                  )}
                </Pressable>
              </View>
            )}
          </View>
        </View>
      )}
    </AnimatedKeyboardAvoidingView>
  )
}
