/**
 * The line under a chat's last usage limit row: will the chat resume by
 * itself at the reset, why not, or when it did. Read from the backend
 * (`provider:limit-resume-outlook`, needs `limit_outlook_v1`) on mount and on
 * every `limit-resume.changed`, like the desktop line.
 */
import React, { useEffect, useState } from 'react'
import { Pressable, Text, View } from 'react-native'
import { limitOutlookText, type LimitOutlook } from '@shared/limit-resume'
import type { SwitchboardClient } from '../lib/api'
import { createLogger } from '@shared/logger'
import { styles } from '../screens/thread-screen.styles'

const log = createLogger('thread:limit-outlook')

const clock = (ms: number) => new Date(ms).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })

export function LimitOutlookLine({ client, threadId }: { client: SwitchboardClient; threadId: string }) {
  const [outlook, setOutlook] = useState<LimitOutlook | null>(null)

  useEffect(() => {
    let live = true
    const read = () =>
      client
        .limitResumeOutlook(threadId)
        .then((next) => {
          if (live) setOutlook(next)
        })
        .catch((err: unknown) => log.warn('reading the limit outlook failed', err))
    void read()
    // The event names the live id, which can differ from this chat's: re-read on any.
    const off = client.onEvent((event) => {
      if (event.type === 'limit-resume.changed') void read()
    })
    return () => {
      live = false
      off()
    }
  }, [client, threadId])

  if (!outlook) return null
  return (
    <View testID="limit-outlook" accessibilityLiveRegion="polite">
      <Text style={styles.usageLimitDetailsToggle}>{limitOutlookText(outlook, clock)}</Text>
      {outlook.kind === 'resumes' && (
        <Pressable
          onPress={() =>
            void client
              .limitResumeCancel(threadId)
              .catch((err: unknown) => log.warn('cancelling the auto-resume failed', err))
          }
          accessibilityRole="button"
          accessibilityLabel="Cancel auto-resume"
          hitSlop={8}
        >
          <Text style={styles.usageLimitHint}>Cancel</Text>
        </Pressable>
      )}
    </View>
  )
}
