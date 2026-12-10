import { useChatWaitStore } from '../../stores/chat-wait-store'
import { useLayoutStore } from '../../stores/layout-store'
import { ChatPanel } from './ChatPanel'
import { ChatLanding } from './ChatLanding'
import { primaryShowsLanding, type RecentChat } from '../../services/chat-landing'

/** The workspace's one chat, or the landing screen while no chat is open. */
export function ChatWorkspace({
  ensureDraftSession,
  onOpenChat,
}: {
  ensureDraftSession: (projectPath: string, machineId: string) => Promise<string>
  onOpenChat: (chat: RecentChat) => void
}) {
  const opening = useChatWaitStore((s) => s.opening)
  const primarySessionId = useLayoutStore((s) => s.primarySessionId)

  return (
    <div data-chat-workspace style={{ width: '100%', height: '100%', display: 'flex', minWidth: 0 }}>
      {primaryShowsLanding(primarySessionId) && !opening ? (
        <ChatLanding ensureDraftSession={ensureDraftSession} onOpenChat={onOpenChat} />
      ) : (
        <ChatPanel workspace />
      )}
    </div>
  )
}
