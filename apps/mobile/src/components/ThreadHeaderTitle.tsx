/**
 * The chat header's title block: the chat title over "Work · Working". A tap
 * shows or hides the usage line under the header. Reads the chat store
 * directly so a streamed token re-renders this alone, not the header.
 */
import React, { memo } from 'react'
import { Pressable, StyleSheet, Text } from 'react-native'
import { chat, colors, fonts, type } from '../theme'
import { emptyThread, useChatStore } from '../stores/chat'
import { threadSubtitle } from '../lib/thread-chrome'

export const ThreadHeaderTitle = memo(function ThreadHeaderTitle({
  threadKey: key,
  title,
  provider,
  usageOpen,
  onPress,
}: {
  threadKey: string
  title: string
  /** The screen's provider, for a thread whose session has not reported one yet. */
  provider?: string
  usageOpen: boolean
  onPress: () => void
}) {
  const thread = useChatStore((s) => s.threads[key]) ?? emptyThread()
  // The route's title is the one the list read; the broadcast is what the chat
  // is called now, so it wins while this screen is up.
  const shown = thread.title ?? title
  const subtitle = threadSubtitle({
    status: thread.status,
    cached: thread.cached,
    instanceName: thread.instanceName,
    provider: thread.provider ?? provider,
  })
  return (
    <Pressable
      onPress={onPress}
      accessibilityRole="button"
      accessibilityLabel={`${shown}, ${subtitle}`}
      accessibilityHint={usageOpen ? 'Hides usage' : 'Shows usage'}
      testID="thread-title"
      style={styles.wrap}
    >
      <Text style={[styles.title, thread.titlePending && styles.titlePending]} numberOfLines={1}>
        {shown}
      </Text>
      <Text style={styles.subtitle} numberOfLines={1}>
        {subtitle}
      </Text>
    </Pressable>
  )
})

const styles = StyleSheet.create({
  wrap: { minHeight: chat.target, justifyContent: 'center', maxWidth: 220 },
  title: { color: colors.text, fontFamily: fonts.display, fontSize: 18, lineHeight: 23 },
  /** A model is writing this chat's title: what it has now is about to change. */
  titlePending: { opacity: 0.55 },
  subtitle: { color: colors.textDim, ...type.meta },
})
