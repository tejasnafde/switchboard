/**
 * A chat's subagent tree on the phone, read-only: a line with the count and
 * how many run, which opens the tree of hub children, chats started with
 * start_chat, and Claude subagents and background tasks, each with its status,
 * running time and Open. Read from `provider:subagent-tree` (backend
 * capability `subagent_tree_v1`) on mount and after the events that can move
 * it, so it shows what the desktop's Agents tab shows. No stop controls.
 */
import React, { useEffect, useState } from 'react'
import { Pressable, ScrollView, StyleSheet, Text, View } from 'react-native'
import {
  flattenSubagentTree,
  formatSubagentRunningTime,
  runningSubagentCount,
  subagentKindWord,
  subagentRunningMs,
  subagentStatusWord,
  type SubagentChatRef,
  type SubagentTree,
  type SubagentTreeNode,
} from '@shared/subagent-tree'
import { createLogger } from '@shared/logger'
import type { SwitchboardClient } from '../lib/api'
import { colors } from '../theme'
import { styles as threadStyles } from '../screens/thread-screen.styles'

const log = createLogger('thread:subagents')

const RELOAD_EVENTS: ReadonlySet<string> = new Set([
  'subagent.tasks',
  'hub.children-changed',
  'status',
  'turn.completed',
])
const RELOAD_DEBOUNCE_MS = 400

/** "3 subagents · 1 running". */
export function subagentTreeChipText(tree: SubagentTree): string {
  const total = flattenSubagentTree(tree.nodes).length
  const running = runningSubagentCount(tree.nodes)
  return `${total} ${total === 1 ? 'subagent' : 'subagents'} · ${running} running`
}

function useNow(live: boolean): number {
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    if (!live) return
    const timer = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(timer)
  }, [live])
  return now
}

function NodeRows({
  node,
  depth,
  now,
  threadId,
  onOpenChat,
}: {
  node: SubagentTreeNode
  depth: number
  now: number
  threadId: string
  onOpenChat: (chat: SubagentChatRef) => void
}) {
  const ms = subagentRunningMs(node, now)
  const chat = node.chat
  const canOpen = chat !== null && !(node.kind === 'claude_task' && chat.familyIds.concat(chat.id).includes(threadId))
  return (
    <>
      <View style={[treeStyles.node, { paddingLeft: depth * 14 }]} testID="subagent-node">
        <View style={treeStyles.titleLine}>
          <Text style={treeStyles.title} numberOfLines={1}>
            {node.title}
          </Text>
          {ms !== null && <Text style={treeStyles.time}>{formatSubagentRunningTime(ms)}</Text>}
        </View>
        <Text style={threadStyles.forkBannerText} numberOfLines={1}>
          {`${subagentStatusWord(node.status)} · ${subagentKindWord(node.kind)} · ${node.label}`}
        </Text>
        {canOpen && (
          <Pressable
            onPress={() => onOpenChat(chat)}
            accessibilityRole="button"
            accessibilityLabel={`Open ${node.title}`}
            hitSlop={8}
          >
            <Text style={threadStyles.compactAction}>Open</Text>
          </Pressable>
        )}
      </View>
      {node.children.map((c) => (
        <NodeRows key={c.id} node={c} depth={depth + 1} now={now} threadId={threadId} onOpenChat={onOpenChat} />
      ))}
    </>
  )
}

export function SubagentTreeRow({
  client,
  threadId,
  onOpenChat,
}: {
  client: SwitchboardClient
  threadId: string
  onOpenChat: (chat: SubagentChatRef) => void
}) {
  const [tree, setTree] = useState<SubagentTree | null>(null)
  const [open, setOpen] = useState(false)

  useEffect(() => {
    let live = true
    let timer: ReturnType<typeof setTimeout> | null = null
    const read = () =>
      client
        .subagentTree(threadId)
        .then((next) => {
          if (live) setTree(next)
        })
        .catch((err: unknown) => log.warn('reading the subagent tree failed', err))
    void read()
    const off = client.onEvent((event) => {
      if (!RELOAD_EVENTS.has(event.type)) return
      timer ??= setTimeout(() => {
        timer = null
        void read()
      }, RELOAD_DEBOUNCE_MS)
    })
    return () => {
      live = false
      if (timer) clearTimeout(timer)
      off()
    }
  }, [client, threadId])

  const running = tree ? runningSubagentCount(tree.nodes) : 0
  const now = useNow(open && running > 0)
  if (!tree || tree.nodes.length === 0) return null
  const chip = subagentTreeChipText(tree)
  return (
    <View style={threadStyles.forkBanner} testID="subagent-tree-row">
      <Pressable
        onPress={() => setOpen((v) => !v)}
        accessibilityRole="button"
        accessibilityState={{ expanded: open }}
        accessibilityLabel={chip}
      >
        <Text style={threadStyles.limitResumeTitle} numberOfLines={1}>
          {chip}
        </Text>
      </Pressable>
      {open && (
        <ScrollView style={treeStyles.list} nestedScrollEnabled testID="subagent-tree-list">
          {tree.nodes.map((n) => (
            <NodeRows key={n.id} node={n} depth={0} now={now} threadId={threadId} onOpenChat={onOpenChat} />
          ))}
        </ScrollView>
      )}
    </View>
  )
}

const treeStyles = StyleSheet.create({
  list: { maxHeight: 240 },
  node: {
    paddingTop: 6,
    marginTop: 6,
    borderTopWidth: StyleSheet.hairlineWidth,
    borderTopColor: colors.border,
  },
  titleLine: { flexDirection: 'row', alignItems: 'center', gap: 6 },
  title: { flexShrink: 1, flexGrow: 1, color: colors.text, fontSize: 13, lineHeight: 18 },
  time: { color: colors.textDim, fontSize: 11, lineHeight: 15, fontVariant: ['tabular-nums'] },
})
