/**
 * Conversation list for one project on a paired backend. Fetches on focus and after a resume gap,
 * newest first, with live status dots and unread badges from the chat store. Grouped into Needs
 * you, Working and Done recently while any chat needs you or works (`lib/chat-activity.ts`).
 */
import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import {
  ActivityIndicator,
  Alert,
  KeyboardAvoidingView,
  Modal,
  Platform,
  Pressable,
  RefreshControl,
  SectionList,
  StyleSheet,
  Text,
  TextInput,
  View,
} from 'react-native'
import { useFocusEffect } from '@react-navigation/native'
import { useShallow } from 'zustand/react/shallow'
import type { NativeStackScreenProps } from '@react-navigation/native-stack'
import { isAgentType, type ConversationRow } from '@shared/types'
import { formatRelativeTime } from '@shared/format'
import { rankChats } from '@shared/chat-search'
import type { RootStackParamList } from '../../App'
import { colors, fonts, radius, space, statusColor, type, HIT } from '../theme'
import { keyboardAvoidance } from '../lib/keyboard-avoidance'
import { getClient, useConnectionsStore } from '../stores/connections'
import { useRecentsStore } from '../stores/recents'
import { phoneMoveKey, projectPageRows } from '../lib/chat-move'
import { useChatStore, threadKey, threadActivity } from '../stores/chat'
import { UnreadPill } from '../components/UnreadPill'
import { MessageSearchButton } from '../components/MessageSearchButton'
import { conversationSourceLabel } from '../lib/conversation-source'
import { agentMark } from '@shared/agent-marks'
import { AgentMark } from '../components/AgentMark'
import { threadPreviewLine } from '../lib/thread-preview'
import { chatGroupKey, groupChats, type ChatActivity } from '../lib/chat-activity'
import { limitWaitingHint } from '@shared/limit-resume'

const clock = (ms: number) => new Date(ms).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })
import { seedListPendingRequests } from '../stores/list-pending'
import { HUB_CHILDREN_CAPABILITY } from '@shared/hub'
import { topLevelChatRows } from '../lib/hub-children'

type Props = NativeStackScreenProps<RootStackParamList, 'Conversations'>

/**
 * Title line with live status dot + unread pill. Primitive selectors keyed to
 * one thread, so chat-store churn re-renders only the affected row - the list
 * itself never subscribes to the whole threads map.
 */
export const RowMeta = memo(function RowMeta({
  threadKeyStr,
  title,
  statusLine,
}: {
  threadKeyStr: string
  title: string
  /** The backend's stored line: shown until the thread's feed is fetched this run. */
  statusLine?: string | null
}) {
  const unread = useChatStore((s) => s.threads[threadKeyStr]?.unread ?? 0)
  const status = useChatStore((s) => s.threads[threadKeyStr]?.status)
  const activity = useChatStore((s) => threadActivity(s, threadKeyStr))
  const waitingHint = useChatStore((s) => limitWaitingHint(s.limits[threadKeyStr], clock))
  // A feed restored from disk may predate the backend's line, so it only fills in.
  const preview = useChatStore((s) => {
    const thread = s.threads[threadKeyStr]
    const feedPreview = threadPreviewLine(thread?.items ?? [])
    return thread?.cached ? (statusLine ?? feedPreview) : (feedPreview ?? statusLine)
  })
  return (
    <>
      <View style={styles.titleLine}>
        {(status != null || activity !== null) && (
          <View style={[styles.statusDot, { backgroundColor: dotColor(status, activity) }]} />
        )}
        <Text style={styles.title} numberOfLines={1}>
          {title}
        </Text>
        <UnreadPill count={unread} />
      </View>
      {(waitingHint ?? preview) != null && (
        <Text style={styles.preview} numberOfLines={1}>
          {waitingHint ? `Usage limit, ${waitingHint}` : preview}
        </Text>
      )}
    </>
  )
})

/** The dot carries the colour; an error outranks an open card, a card the status. */
function dotColor(status: string | undefined, activity: ChatActivity): string {
  if (activity === 'failed') return colors.error
  if (activity === 'waiting') return colors.textDim
  if (activity !== null && activity !== 'working') return colors.warning
  return (status && statusColor[status]) ?? colors.textFaint
}

export default function ConversationsScreen({ route, navigation }: Props) {
  const { connectionId, projectPath, projectName } = route.params
  const [rows, setRows] = useState<ConversationRow[] | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [refreshing, setRefreshing] = useState(false)
  const [query, setQuery] = useState('')

  const load = useCallback(
    async (asRefresh = false) => {
      if (asRefresh) setRefreshing(true)
      const client = getClient(connectionId)
      if (!client) {
        setError('Backend not connected yet.')
        setRefreshing(false)
        return
      }
      try {
        const result = [...(await client.getConversations(projectPath))].sort((a, b) => b.updated_at - a.updated_at)
        setRows(result)
        setError(null)
        void seedListPendingRequests(
          connectionId,
          client,
          result.map((row) => row.id),
          () => getClient(connectionId) === client,
        )
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err))
      } finally {
        setRefreshing(false)
      }
    },
    [connectionId, projectPath],
  )

  // Modal, not Alert.prompt - that is iOS-only and a no-op on Android.
  const [renaming, setRenaming] = useState<ConversationRow | null>(null)
  const [renameText, setRenameText] = useState('')

  const commitRename = useCallback(() => {
    const target = renaming
    const title = renameText.trim()
    setRenaming(null)
    if (!target || !title || title === target.title) return
    const client = getClient(connectionId)
    if (!client) return
    // Ensure the row first, as the desktop sidebar does. The list is built from
    // the scanned session list, and a scanned transcript need not have a
    // conversations row yet (6 of 28 in this project) - renaming one of those
    // updated zero rows and reported success.
    client
      .createConversation({
        id: target.id,
        projectPath,
        agentType: isAgentType(target.agent_type) ? target.agent_type : 'claude-code',
        title: target.title,
        worktreePath: target.worktree_path ?? null,
        worktreeBranch: target.worktree_branch ?? null,
      })
      .then(() => client.renameConversation(target.id, title))
      .then(() => void load())
      .catch(() => Alert.alert('Could not rename', 'The backend refused the new title.'))
  }, [connectionId, load, renaming, renameText])

  /** Ask a model for this chat's title again; the title lands as a broadcast. */
  const regenerateTitle = useCallback(
    (row: ConversationRow) => {
      const client = getClient(connectionId)
      if (!client) return
      client
        .regenerateConversationTitle(row.id)
        .then((result) => {
          if (!result.ok) Alert.alert('Could not write a title', result.reason ?? 'The backend refused.')
        })
        .catch(() => Alert.alert('Could not write a title', 'The backend did not answer.'))
    },
    [connectionId],
  )

  /** A long press on a row: rename it by hand, or ask a model for a title. */
  const openRowActions = useCallback(
    (row: ConversationRow) => {
      Alert.alert(row.title, undefined, [
        {
          text: 'Rename',
          onPress: () => {
            setRenameText(row.title)
            setRenaming(row)
          },
        },
        { text: 'Regenerate title', onPress: () => regenerateTitle(row) },
        { text: 'Cancel', style: 'cancel' },
      ])
    },
    [regenerateTitle],
  )

  useFocusEffect(
    useCallback(() => {
      void load()
    }, [load]),
  )

  // A move changes a row's `move` field; Home's lists refresh on the same event.
  useEffect(() => getClient(connectionId)?.onChatMoveChanged(() => void load()), [connectionId, load])

  // A resume gap means the rows' status lines may have missed events too.
  const staleGeneration = useChatStore((s) => s.staleGeneration)
  const seenGeneration = useRef(staleGeneration)
  useEffect(() => {
    if (staleGeneration === seenGeneration.current) return
    seenGeneration.current = staleGeneration
    void load()
  }, [staleGeneration, load])

  useLayoutEffect(() => {
    navigation.setOptions({
      headerRight: () => (
        <View style={styles.headerActions}>
          <MessageSearchButton onPress={() => navigation.navigate('MessageSearch', { connectionId })} />
          <Pressable
            hitSlop={12}
            onPress={() => navigation.navigate('NewSession', { connectionId, projectPath, projectName })}
            style={({ pressed }) => [styles.headerAction, pressed && styles.pressed]}
          >
            <Text style={styles.headerPlus}>+</Text>
          </Pressable>
        </View>
      ),
    })
  }, [navigation, connectionId, projectPath, projectName])

  // The desktop's Go to chat rules: title tiers, then the project name, newest first.
  // An open child shows under its parent's Hub row, so the list leaves it out; a search still finds it.
  const hubOn = getClient(connectionId)?.supportsCapability(HUB_CHILDREN_CAPABILITY) === true
  // A chat that moved shows once, by Home's verdict over every machine's cached chats.
  const configs = useConnectionsStore((s) => s.configs)
  const connStatus = useConnectionsStore((s) => s.status)
  const installIds = useConnectionsStore((s) => s.installIds)
  const cachedSessions = useRecentsStore((s) => s.sessions)
  const moved = useMemo(
    () =>
      rows === null
        ? null
        : projectPageRows(
            connectionId,
            rows,
            configs.map((c) => ({
              connectionId: c.id,
              installId: installIds[c.id],
              connected: connStatus[c.id] === 'connected',
              rows: (cachedSessions[c.id] ?? []).map((x) => ({ id: x.id, updatedAt: x.startedAt, move: x.move })),
            })),
          ),
    [configs, connStatus, installIds, cachedSessions, rows, connectionId],
  )
  const listedRows = moved?.rows ?? null
  const topLevelRows = useMemo(
    () => (listedRows === null ? [] : hubOn ? topLevelChatRows(listedRows) : listedRows),
    [listedRows, hubOn],
  )
  const visibleRows = useMemo(() => {
    if (listedRows === null) return []
    if (query.trim() === '') return topLevelRows
    return rankChats(
      listedRows.map((row) => ({ row, title: row.title, projectName, lastActivity: row.updated_at })),
      query,
    ).map((match) => match.row)
  }, [listedRows, topLevelRows, query, projectName])

  // One group key per row, compared shallowly: a status change re-renders the
  // list only when it moves a chat between groups.
  const groupKeys = useChatStore(
    useShallow((s) => visibleRows.map((row) => chatGroupKey(threadActivity(s, threadKey(connectionId, row.id))))),
  )
  // A query shows one ranked list; grouping by state would undo the ranking.
  const sections = useMemo(() => {
    const groups = query.trim() === '' ? groupChats(visibleRows, (_, i) => groupKeys[i]) : []
    if (groups.length === 0) return visibleRows.length > 0 ? [{ key: 'all', label: '', data: visibleRows }] : []
    return groups.map((group) => ({ key: group.key, label: group.label, data: group.items }))
  }, [visibleRows, groupKeys, query])

  if (rows === null && error !== null) {
    return (
      <View style={styles.center}>
        <Text style={styles.stateTitle}>Connecting to backend...</Text>
        <Text style={styles.stateDetail} numberOfLines={2}>
          {error}
        </Text>
        <Pressable style={styles.retryButton} onPress={() => void load()}>
          <Text style={styles.retryLabel}>Retry</Text>
        </Pressable>
      </View>
    )
  }

  if (rows === null) {
    return (
      <View style={styles.center}>
        <ActivityIndicator size="large" color={colors.accent} />
      </View>
    )
  }

  return (
    <>
      <RenameModal
        row={renaming}
        value={renameText}
        onChange={setRenameText}
        onCancel={() => setRenaming(null)}
        onSubmit={commitRename}
      />
      <SectionList
        sections={sections}
        keyExtractor={(r) => r.id}
        stickySectionHeadersEnabled={false}
        renderSectionHeader={({ section }) =>
          section.label === '' ? null : (
            <View style={styles.sectionHeader} accessible accessibilityRole="header">
              <Text style={styles.sectionTitle}>{section.label}</Text>
              <Text style={styles.sectionCount}>{section.data.length}</Text>
            </View>
          )
        }
        contentContainerStyle={visibleRows.length === 0 ? styles.emptyContainer : styles.listContent}
        keyboardShouldPersistTaps="handled"
        ListHeaderComponent={
          // Long-lived projects accumulate hundreds of threads; short ones do not
          // need a search field taking up the first row, unless it is the way to a hidden child.
          rows.length > 8 || query !== '' || topLevelRows.length < (listedRows?.length ?? 0) ? (
            <View style={styles.searchWrap}>
              <TextInput
                style={styles.searchInput}
                value={query}
                onChangeText={setQuery}
                placeholder="Search conversations"
                placeholderTextColor={colors.textFaint}
                autoCorrect={false}
                autoCapitalize="none"
                returnKeyType="search"
                clearButtonMode="while-editing"
              />
            </View>
          ) : null
        }
        refreshControl={
          <RefreshControl refreshing={refreshing} onRefresh={() => void load(true)} tintColor={colors.textDim} />
        }
        ListEmptyComponent={
          <View style={styles.center}>
            <Text style={styles.stateTitle}>{query === '' ? 'No conversations' : 'No matches'}</Text>
            <Text style={styles.stateDetail}>
              {query === ''
                ? `Tap + to start a new session in ${projectName}.`
                : `No conversation title or project matches "${query.trim()}".`}
            </Text>
          </View>
        }
        renderItem={({ item }) => {
          return (
            <Pressable
              style={({ pressed }) => [styles.row, pressed && styles.rowPressed]}
              onLongPress={() => openRowActions(item)}
              onPress={() =>
                navigation.navigate('Thread', {
                  connectionId,
                  threadId: item.id,
                  title: item.title,
                  projectPath,
                  worktreePath: item.worktree_path ?? null,
                })
              }
            >
              <View style={styles.rowBody}>
                <RowMeta
                  threadKeyStr={threadKey(connectionId, item.id)}
                  title={item.title}
                  statusLine={item.status_line}
                />
                <View style={styles.metaLine}>
                  <AgentChip row={item} />
                  <Text style={styles.time}>{formatRelativeTime(item.updated_at)}</Text>
                  {moved?.diverged.has(phoneMoveKey(connectionId, item.id)) && (
                    <Text style={styles.time} numberOfLines={1}>
                      Diverged from moved chat
                    </Text>
                  )}
                </View>
              </View>
            </Pressable>
          )
        }}
      />
    </>
  )
}

/**
 * The agent a chat runs on: its own mark where there is one, and the short
 * name otherwise, so a Cursor chat or an agent this build does not know still
 * says what it is.
 */
export function AgentChip({ row }: { row: ConversationRow }) {
  const agent = row.origin_source === 'cursor' ? row.origin_source : row.agent_type
  if (agentMark(agent)) return <AgentMark agent={agent} />
  return (
    <View style={styles.agentChip}>
      <Text style={styles.agentChipText}>{conversationSourceLabel(row)}</Text>
    </View>
  )
}

/** Rename prompt. Its own component so the list is not re-rendered per keystroke. */
function RenameModal({
  row,
  value,
  onChange,
  onCancel,
  onSubmit,
}: {
  row: ConversationRow | null
  value: string
  onChange: (v: string) => void
  onCancel: () => void
  onSubmit: () => void
}) {
  return (
    <Modal visible={row !== null} transparent animationType="fade" onRequestClose={onCancel}>
      <KeyboardAvoidingView
        // A transparent modal has no header to offset against.
        {...keyboardAvoidance(Platform.OS, 0)}
        style={styles.modalBackdrop}
      >
        <Pressable style={StyleSheet.absoluteFill} onPress={onCancel} />
        <View style={styles.modalCard}>
          <Text style={styles.modalTitle}>Rename chat</Text>
          <TextInput
            value={value}
            onChangeText={onChange}
            autoFocus
            selectTextOnFocus
            returnKeyType="done"
            onSubmitEditing={onSubmit}
            style={styles.modalInput}
            placeholderTextColor={colors.textFaint}
          />
          <View style={styles.modalActions}>
            <Pressable onPress={onCancel} style={styles.modalButton}>
              <Text style={styles.modalButtonText}>Cancel</Text>
            </Pressable>
            <Pressable onPress={onSubmit} style={styles.modalButton}>
              <Text style={[styles.modalButtonText, styles.modalPrimary]}>Save</Text>
            </Pressable>
          </View>
        </View>
      </KeyboardAvoidingView>
    </Modal>
  )
}

const styles = StyleSheet.create({
  modalBackdrop: { flex: 1, backgroundColor: '#000000aa', justifyContent: 'center', padding: space.lg },
  modalCard: { backgroundColor: colors.surface, borderRadius: radius.md, padding: space.lg, gap: space.md },
  modalTitle: { ...type.body, color: colors.text, fontWeight: '600' },
  modalInput: {
    ...type.body,
    color: colors.text,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: colors.border,
    borderRadius: radius.sm,
    paddingHorizontal: space.md,
    paddingVertical: space.sm,
  },
  modalActions: { flexDirection: 'row', justifyContent: 'flex-end', gap: space.lg },
  modalButton: { paddingVertical: space.xs, paddingHorizontal: space.sm },
  modalButtonText: { ...type.body, color: colors.textDim },
  modalPrimary: { color: colors.accent, fontWeight: '600' },
  searchWrap: { paddingBottom: space.sm },
  sectionHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: space.sm,
    paddingHorizontal: space.lg,
    paddingTop: space.lg,
    paddingBottom: space.xs,
  },
  sectionTitle: { ...type.label, color: colors.textDim, textTransform: 'uppercase' },
  sectionCount: { ...type.monoSm, color: colors.textFaint },
  searchInput: {
    backgroundColor: colors.surfaceRaised,
    borderColor: colors.border,
    borderWidth: StyleSheet.hairlineWidth,
    borderRadius: radius.sm,
    color: colors.text,
    paddingHorizontal: space.md,
    minHeight: HIT,
    ...type.body,
  },
  center: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
    padding: space.xl,
    gap: space.sm,
  },
  emptyContainer: {
    flexGrow: 1,
  },
  listContent: {
    paddingVertical: space.xs,
  },
  stateTitle: {
    ...type.heading,
    color: colors.text,
  },
  stateDetail: {
    ...type.bodySm,
    color: colors.textDim,
    textAlign: 'center',
  },
  retryButton: {
    marginTop: space.md,
    minHeight: HIT,
    paddingHorizontal: space.lg,
    alignItems: 'center',
    justifyContent: 'center',
    borderRadius: radius.md,
    backgroundColor: colors.surfaceRaised,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: colors.border,
  },
  retryLabel: {
    fontFamily: fonts.display,
    fontSize: 15,
    color: colors.accent,
  },
  headerActions: { flexDirection: 'row', alignItems: 'center', gap: space.md },
  headerAction: {
    minHeight: HIT,
    justifyContent: 'center',
    paddingHorizontal: space.xs,
  },
  headerPlus: {
    color: colors.accent,
    fontSize: 27,
    lineHeight: 31,
    fontWeight: '300',
  },
  pressed: {
    opacity: 0.55,
  },
  row: {
    minHeight: HIT,
    paddingHorizontal: space.lg,
    paddingVertical: space.md,
    borderBottomWidth: StyleSheet.hairlineWidth,
    borderBottomColor: colors.border,
  },
  rowPressed: {
    backgroundColor: colors.surface,
  },
  rowBody: {
    gap: space.xs,
  },
  titleLine: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: space.sm,
  },
  statusDot: {
    width: 8,
    height: 8,
    borderRadius: radius.pill,
  },
  title: {
    flex: 1,
    ...type.heading,
    color: colors.text,
  },
  metaLine: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: space.sm,
  },
  agentChip: {
    paddingHorizontal: space.sm,
    paddingVertical: 2,
    borderRadius: radius.sm,
    backgroundColor: colors.surfaceRaised,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: colors.border,
  },
  agentChipText: {
    ...type.monoSm,
    color: colors.textDim,
  },
  time: {
    ...type.monoSm,
    color: colors.textFaint,
  },
  preview: {
    ...type.monoSm,
    color: colors.textDim,
  },
})
