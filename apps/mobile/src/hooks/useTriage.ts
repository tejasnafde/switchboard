/**
 * "Triage an issue": asks the desktop to prepare a triage session, starts the
 * chat it describes and opens it. A failure shows the backend's message.
 */
import { useCallback, useRef, useState } from 'react'
import { Alert } from 'react-native'
import type { NativeStackNavigationProp } from '@react-navigation/native-stack'
import { createLogger } from '@shared/logger'
import type { RootStackParamList } from '../../App'
import { startProjectChat } from '../lib/project-chat'
import { parseTriagePrepared, triageChatRequest } from '../lib/triage'
import { getClient } from '../stores/connections'

const log = createLogger('hook:triage')

function newId(prefix: string): string {
  return `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`
}

export function useTriage(navigation: Pick<NativeStackNavigationProp<RootStackParamList>, 'navigate'>) {
  const [busyId, setBusyId] = useState<string | null>(null)
  const running = useRef(false)

  const start = useCallback(
    async (connectionId: string) => {
      if (running.current) return
      running.current = true
      setBusyId(connectionId)
      try {
        const client = getClient(connectionId)
        if (!client) throw new Error('Backend not connected yet.')
        const prepared = parseTriagePrepared(await client.prepareTriage())
        const request = triageChatRequest(prepared, {
          connectionId,
          threadId: newId('mob'),
          creationId: newId('triage'),
        })
        const chat = await startProjectChat(client, connectionId, request)
        navigation.navigate('Thread', {
          connectionId,
          threadId: chat.threadId,
          title: chat.title,
          projectPath: chat.projectPath,
          isNew: true,
        })
      } catch (err) {
        log.warn('starting a triage chat failed', err)
        Alert.alert('Could not start triage', err instanceof Error ? err.message : String(err))
      } finally {
        running.current = false
        setBusyId(null)
      }
    },
    [navigation],
  )

  return { busyId, start }
}
