/** A picture file on the computer an agent put in its reply. A tap opens it, a hold quotes it. */
import React, { useEffect, useState } from 'react'
import { Alert, Image, Modal, Pressable, StyleSheet, Text } from 'react-native'
import { createLogger } from '@shared/logger'
import { REPLY_IMAGES_CAPABILITY, ReplyImageCache, replyImageProblemText, type ReplyImage } from '@shared/reply-images'
import { getClient } from '../stores/connections'
import { HoldBlock } from './HoldBlock'
import type { MarkdownThread } from './HtmlLiveCard'
import { colors, radius, space, type } from '../theme'

const log = createLogger('reply-picture')
const cache = new ReplyImageCache()
const MAX_HEIGHT = 420

/** As wide as the reply, but never larger than the picture itself or taller than MAX_HEIGHT. */
function fitted({ width, height }: { width: number; height: number }): { aspectRatio: number; maxWidth: number } {
  const aspectRatio = width / height
  return { aspectRatio, maxWidth: Math.min(width, MAX_HEIGHT * aspectRatio) }
}

export function ReplyPicture({
  name,
  path,
  thread,
}: {
  name: string
  path: string
  thread?: MarkdownThread
}): React.ReactElement {
  const client = thread ? getClient(thread.connectionId) : undefined
  const capable = client?.supportsCapability(REPLY_IMAGES_CAPABILITY) === true
  const threadId = thread?.threadId ?? ''
  const scope = `${thread?.connectionId}\n${threadId}`
  const [image, setImage] = useState<ReplyImage | null>(() => {
    const url = cache.peek(scope, path)
    return url ? { url } : null
  })
  const [size, setSize] = useState<{ width: number; height: number } | null>(null)
  const [open, setOpen] = useState(false)
  const [attempt, setAttempt] = useState(0)

  useEffect(() => {
    if (!client || !capable) return
    let current = true
    cache
      .load(scope, path, (held) => client.loadReplyImage(threadId, path, held))
      .catch((error: unknown): ReplyImage => {
        log.warn('picture did not load', error)
        return { problem: 'failed' }
      })
      .then((loaded) => {
        if (current) setImage(loaded)
      })
    return () => {
      current = false
    }
  }, [client, capable, scope, threadId, path, attempt])

  if (!capable) {
    return (
      <Text style={styles.link} onPress={() => Alert.alert('This file is on the computer', path)}>
        {name}
      </Text>
    )
  }
  if (!image) return <Text style={styles.note}>Loading {name}...</Text>
  // A lost connection is the usual reason, and nothing asks again by itself.
  if ('problem' in image && image.problem === 'failed') {
    const retry = (): void => {
      setImage(null)
      setAttempt((n) => n + 1)
    }
    return (
      <Text style={styles.note} onPress={retry} accessibilityRole="button">
        {`${replyImageProblemText(name, 'failed')}. Tap to try again.`}
      </Text>
    )
  }
  if ('problem' in image) return <Text style={styles.note}>{replyImageProblemText(name, image.problem)}</Text>
  return (
    <>
      <HoldBlock
        part={{ name, imageUrl: image.url }}
        onPress={() => setOpen(true)}
        style={[styles.box, size ? fitted(size) : styles.unsized]}
      >
        <Image
          source={{ uri: image.url }}
          accessible
          accessibilityRole="image"
          accessibilityLabel={name}
          resizeMode="contain"
          onLoad={(event) => {
            const { width, height } = event.nativeEvent.source
            if (width > 0 && height > 0) setSize({ width, height })
          }}
          onError={() => setImage({ problem: 'not-image' })}
          style={styles.picture}
        />
      </HoldBlock>
      <Modal visible={open} transparent animationType="fade" onRequestClose={() => setOpen(false)}>
        <Pressable style={styles.full} onPress={() => setOpen(false)} accessibilityLabel="Close picture">
          <Image source={{ uri: image.url }} style={styles.fullPicture} resizeMode="contain" />
        </Pressable>
      </Modal>
    </>
  )
}

const styles = StyleSheet.create({
  link: { ...type.chatBody, color: colors.accent, textDecorationLine: 'underline' },
  note: { ...type.bodySm, color: colors.textDim, paddingVertical: space.sm },
  box: { width: '100%', marginVertical: space.xs },
  picture: { width: '100%', height: '100%', borderRadius: radius.sm },
  unsized: { height: 200 },
  full: { flex: 1, backgroundColor: 'rgba(0,0,0,0.92)', alignItems: 'center', justifyContent: 'center' },
  fullPicture: { width: '100%', height: '80%' },
})
