/** Chats whose last turn found its account signed out. Cleared when a turn starts. In memory only. */
import { create } from 'zustand'

export const useSignedOutStore = create<{ chats: Record<string, true> }>(() => ({ chats: {} }))

export function setSignedOut(threadId: string, signedOut: boolean): void {
  const { chats } = useSignedOutStore.getState()
  if (Boolean(chats[threadId]) === signedOut) return
  const { [threadId]: _gone, ...rest } = chats
  useSignedOutStore.setState({ chats: signedOut ? { ...rest, [threadId]: true } : rest })
}
