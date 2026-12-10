/** The one chat the workspace shows. */
export interface ChatWorkspaceState {
  primarySessionId: string | null
}

export type ChatWorkspaceEvent =
  | { type: 'select'; sessionId: string }
  | { type: 'remove'; sessionId: string }
  | { type: 'rotate'; fromSessionId: string; toSessionId: string }
  | { type: 'restore'; availableSessionIds: readonly string[] }
  | { type: 'show-landing'; sessionId: string }

export type CanonicalSessionId = (sessionId: string) => string

const identity: CanonicalSessionId = (sessionId) => sessionId

export function displayedChatSessionIds(state: ChatWorkspaceState): string[] {
  return state.primarySessionId ? [state.primarySessionId] : []
}

/**
 * The chat the shortcuts, terminals and IDE act on. With no chat shown the
 * landing screen's draft stands in, so cmd+T, cmd+J, cmd+L and the rest
 * reach the project the landing chip shows.
 */
export function companionWithLanding(state: ChatWorkspaceState, landingDraftId: string | null): string | null {
  return state.primarySessionId ?? landingDraftId
}

export function shouldEvictReplacedSession(sessionId: string, displayedAfterSelection: readonly string[]): boolean {
  return !displayedAfterSelection.includes(sessionId)
}

export function reconcileChatWorkspace(
  state: ChatWorkspaceState,
  event: ChatWorkspaceEvent,
  canonicalId: CanonicalSessionId = identity,
): ChatWorkspaceState {
  const shown = state.primarySessionId
  switch (event.type) {
    case 'select':
    case 'show-landing':
      return { primarySessionId: event.sessionId }
    case 'remove':
      return shown && canonicalId(shown) === canonicalId(event.sessionId) ? { primarySessionId: null } : state
    case 'rotate':
      return shown === event.fromSessionId ? { primarySessionId: event.toSessionId } : state
    case 'restore':
      return shown && !event.availableSessionIds.includes(shown) ? { primarySessionId: null } : state
  }
}
