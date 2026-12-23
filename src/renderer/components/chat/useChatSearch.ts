import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { ChatMessage } from '@shared/types'
import { useAgentStore } from '../../stores/agent-store'
import { ensureFullHistory, holdFullHistory } from '../../services/history-loader'
import { focusComposer } from '../../services/composer-registry'
import { startMatch, stepMatch, type ChatFind } from '../../services/chat-find'
import { matchesShortcut } from '@shared/shortcuts'
import { textMatchesSearch } from '@shared/message-search'
import { stripDigest } from '@shared/agent-digest'

const EMPTY_MESSAGES: readonly ChatMessage[] = []

/** False in Reviews, under a maximized panel, and behind a modal dialog such as Settings, which takes pointer events from the page. */
function isOnScreen(panel: HTMLElement): boolean {
  return panel.checkVisibility() && getComputedStyle(panel).pointerEvents !== 'none'
}

/** The messages in view, top first. */
function messageIdsOnScreen(panel: HTMLElement | null): string[] {
  const list = panel?.querySelector('[data-message-list-scroll]')
  if (!list) return []
  const view = list.getBoundingClientRect()
  return [...list.querySelectorAll<HTMLElement>('[data-message-id]')]
    .filter((row) => {
      const box = row.getBoundingClientRect()
      return box.bottom > view.top && box.top < view.bottom
    })
    .map((row) => row.dataset.messageId ?? '')
}

interface ChatSearchOptions {
  sessionId: string | null | undefined
  opening?: boolean
  sessionIdOverride: string | null | undefined
  workspace: boolean
}

export function useChatSearch({ sessionId, opening = false, sessionIdOverride, workspace }: ChatSearchOptions) {
  // ── In-pane ⌘F search ────────────────────────────────────────────
  // Steps through the messages that match. `requestScrollToMessage` (the
  // plumbing ⌘⇧F uses) brings the current one into view, and MessageList
  // paints the hits from `chatFind`.
  const panelRef = useRef<HTMLDivElement>(null)
  const [searchOpen, setSearchOpen] = useState(false)
  const [searchQuery, setSearchQuery] = useState('')
  // The match the cursor is on, by message id: older history and new replies
  // change every index but not this.
  const [cursorId, setCursorId] = useState<string | null>(null)
  // Where a changed query looks from: the match it had before.
  const originRef = useRef<string | null>(null)
  // Bumped by each ⌘F, so the bar takes focus again, and by each step.
  const [focusStamp, setFocusStamp] = useState(0)
  const [stepStamp, setStepStamp] = useState(0)
  // Subscribe to the session's messages only while search is open so streaming
  // tokens never trigger ChatPanel re-renders when in-pane find is closed.
  const messages = useAgentStore((s) =>
    !searchOpen || opening || !sessionId
      ? EMPTY_MESSAGES
      : (s.sessions.find((sess) => sess.id === sessionId)?.messages ?? EMPTY_MESSAGES),
  )
  const requestScrollToMessage = useAgentStore((s) => s.requestScrollToMessage)
  const pendingChatFind = useAgentStore((s) => s.pendingChatFind)
  const clearChatFind = useAgentStore((s) => s.clearChatFind)
  // A find opened by message search: the text it starts with (the bar is
  // keyed by `stamp`, so a second prefill replaces the first) and the message
  // the cursor starts on once that message is among the matches.
  const [findPrefill, setFindPrefill] = useState<{ query: string; stamp: number } | null>(null)
  const anchorRef = useRef<{ sessionId: string; messageId: string; scrolled: boolean } | null>(null)

  useEffect(() => {
    if (!pendingChatFind || !sessionId || pendingChatFind.sessionId !== sessionId) return
    clearChatFind()
    anchorRef.current = { sessionId, messageId: pendingChatFind.messageId, scrolled: false }
    setFindPrefill({ query: pendingChatFind.query, stamp: pendingChatFind.stamp })
    setSearchOpen(true)
    setSearchQuery(pendingChatFind.query)
    setCursorId(null)
  }, [pendingChatFind, sessionId, clearChatFind])

  // Bumped when the full history fails to load, so the cursor stops waiting
  // for an anchor that cannot arrive.
  const [anchorLost, setAnchorLost] = useState(0)

  // A long chat opens with its newest window; search covers all of it, and
  // the memory trim keeps every row while the search is open.
  useEffect(() => {
    if (!searchOpen || !sessionId) return
    const release = holdFullHistory(sessionId)
    void ensureFullHistory(sessionId).then((complete) => {
      const anchor = anchorRef.current
      if (complete || anchor?.sessionId !== sessionId) return
      anchorRef.current = null
      const pending = useAgentStore.getState().pendingScrollToMessage
      if (pending?.sessionId === sessionId && pending.messageId === anchor.messageId) {
        useAgentStore.getState().clearScrollToMessage()
      }
      setAnchorLost((n) => n + 1)
    })
    return release
  }, [searchOpen, sessionId])

  // ── In-pane search: matching message ids (the text, or every word of it) ──
  // A streamed token makes a new message list: messages it did not touch keep
  // their verdict, and the same matches keep the same array.
  const verdicts = useMemo(() => new WeakMap<ChatMessage, boolean>(), [searchQuery])
  const lastMatchesRef = useRef<string[]>([])
  const searchMatches = useMemo(() => {
    const next: string[] = []
    if (searchQuery.trim()) {
      // Search the user-visible text content. Tool calls / images aren't
      // included; the global ⌘⇧F covers FTS over the full DB.
      for (const m of messages) {
        let matches = verdicts.get(m)
        if (matches === undefined) {
          matches =
            typeof m.content === 'string' &&
            textMatchesSearch(stripDigest(m.content, { streaming: false }), searchQuery)
          verdicts.set(m, matches)
        }
        if (matches) next.push(m.id)
      }
    }
    const last = lastMatchesRef.current
    if (next.length !== last.length || next.some((id, i) => id !== last[i])) lastMatchesRef.current = next
    return lastMatchesRef.current
  }, [searchQuery, messages, verdicts])
  const matchIndex = cursorId === null ? -1 : searchMatches.indexOf(cursorId)
  const currentId = matchIndex < 0 ? null : cursorId

  /** The match a browser would start on: at or after the last one, else at or after what is on screen. */
  const startFrom = useCallback(
    (origin: string | null) => {
      const session = useAgentStore.getState().sessions.find((s) => s.id === sessionId)
      const order = (session?.messages ?? EMPTY_MESSAGES).map((m) => m.id)
      const known = new Set(order)
      const from =
        origin !== null && known.has(origin)
          ? origin
          : (messageIdsOnScreen(panelRef.current).find((id) => known.has(id)) ?? null)
      return startMatch(order, searchMatches, from)
    },
    [sessionId, searchMatches],
  )

  // Puts the cursor on a match when it is on none: a new query, or a match
  // that is gone. New messages leave a cursor that still matches alone.
  useEffect(() => {
    if (!searchOpen) return
    // The panel moved to another chat: that anchor names a message it lacks.
    if (anchorRef.current && anchorRef.current.sessionId !== sessionId) anchorRef.current = null
    const anchor = anchorRef.current
    if (anchor && sessionId) {
      if (!searchMatches.includes(anchor.messageId)) {
        // Not loaded yet (the full history is still coming) or not a match
        // here: show the message itself, once, and wait for the list.
        if (!anchor.scrolled) {
          anchor.scrolled = true
          requestScrollToMessage(sessionId, anchor.messageId, searchQuery)
        }
        return
      }
      anchorRef.current = null
      setCursorId(anchor.messageId)
      return
    }
    if (currentId === null && searchMatches.length > 0) setCursorId(startFrom(originRef.current))
  }, [searchOpen, searchMatches, currentId, sessionId, searchQuery, requestScrollToMessage, startFrom, anchorLost])

  // The view moves for a new query, a new current match or a step, never for a new token.
  useEffect(() => {
    if (searchOpen && sessionId && currentId) requestScrollToMessage(sessionId, currentId, searchQuery)
  }, [searchOpen, sessionId, currentId, searchQuery, stepStamp, requestScrollToMessage])

  const handleChatSearchQuery = useCallback(
    (q: string) => {
      anchorRef.current = null
      if (currentId) originRef.current = currentId
      setSearchQuery(q)
    },
    [currentId],
  )
  const step = useCallback(
    (direction: 1 | -1) => {
      // On no match yet (a search hit that is not one here): step from that message.
      const anchorId = anchorRef.current?.messageId ?? null
      anchorRef.current = null
      const start = currentId ?? startFrom(anchorId)
      if (!start) return
      setCursorId(currentId || direction < 0 ? stepMatch(searchMatches, start, direction) : start)
      setStepStamp((n) => n + 1)
    },
    [currentId, searchMatches, startFrom],
  )
  const handleChatSearchNext = useCallback(() => step(1), [step])
  const handleChatSearchPrev = useCallback(() => step(-1), [step])
  const handleChatSearchClose = useCallback(() => {
    anchorRef.current = null
    originRef.current = null
    setFindPrefill(null)
    setSearchOpen(false)
    setSearchQuery('')
    setCursorId(null)
    if (sessionId) focusComposer(sessionId)
  }, [sessionId])

  const chatFind = useMemo<ChatFind | null>(
    () =>
      searchOpen && searchMatches.length > 0
        ? { query: searchQuery, matches: new Set(searchMatches), current: currentId }
        : null,
    [searchOpen, searchQuery, searchMatches, currentId],
  )

  // ⌘F intercept - uses a document-level capture listener instead of an
  // onKeyDownCapture on the wrapper, because the wrapper is only on the
  // capture path when document.activeElement is INSIDE this panel. After
  // the user clicks the chat title, sidebar, or anywhere ambiguous the
  // active element falls back to <body> and a wrapper-attached handler
  // never fires. Document-level lets us scope via a ref check + a
  // "default panel" fallback (matches activeSessionId).
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      // ⌘F on macOS, Ctrl+F on Windows/Linux.
      if (!matchesShortcut(e, 'pane.find')) return
      const el = panelRef.current
      if (!el || !isOnScreen(el)) return
      const active = document.activeElement as Element | null
      const inThisPanel = !!active && el.contains(active)
      // If focus is inside ANOTHER chat panel, don't steal - that
      // panel's listener will handle it.
      const inAnyChatPanel = !!active && !!active.closest('[data-chat-panel="true"]')
      // If focus is inside a terminal (xterm), the terminal pane will
      // claim ⌘F via its own listener - bail so we don't double-trigger.
      const inTerminal =
        !!active &&
        (active.classList.contains('xterm-helper-textarea') ||
          !!active.closest('.xterm') ||
          !!active.closest('[data-terminal-pane="true"]'))
      // If focus is inside the CM6 file editor, let it handle ⌘F natively
      // via its own searchKeymap binding - bail so we don't steal it.
      const inFileViewer = !!active && !!active.closest('[data-context-source="file-viewer"]')
      if (inTerminal || inFileViewer) return
      if (!inThisPanel) {
        if (inAnyChatPanel) return
        // Focus is somewhere neutral (body, sidebar, etc). Only the
        // "default" (active-session) panel should claim ⌘F so two
        // mounted panels don't double-trigger.
        const isDefault = workspace || sessionIdOverride == null
        if (!isDefault) return
      }
      e.preventDefault()
      e.stopPropagation()
      setSearchOpen(true)
      setFocusStamp((n) => n + 1)
    }
    document.addEventListener('keydown', onKey, true)
    return () => document.removeEventListener('keydown', onKey, true)
  }, [sessionIdOverride, workspace])

  const chatSearchMatchInfo = searchOpen ? { current: matchIndex + 1, total: searchMatches.length } : null

  return {
    panelRef,
    searchOpen,
    findPrefill,
    focusStamp,
    chatFind,
    chatSearchMatchInfo,
    handleChatSearchQuery,
    handleChatSearchNext,
    handleChatSearchPrev,
    handleChatSearchClose,
  }
}
