import { create } from 'zustand'

interface OpeningChat {
  id: string
  title: string
  projectPath: string
  ticket: number
}
export interface ChatWait {
  label: string
  pending: boolean
  error?: boolean
}
interface ChatWaitStore {
  /** The chat the workspace is opening, shown before its history loads. */
  opening?: OpeningChat
  waits: Record<string, ChatWait | undefined>
  open: (chat: Omit<OpeningChat, 'ticket'>) => number
  settleLoad: (ticket: number, id: string, error?: string) => void
  finishOpen: (ticket: number) => void
  begin: (id: string, label: string) => void
  fail: (id: string, label: string) => void
  finish: (id: string) => void
}
let ticket = 0
/** The newest ticket `open` handed out; a change means another chat open started. */
export function latestOpenTicket(): number {
  return ticket
}
export const useChatWaitStore = create<ChatWaitStore>((set) => ({
  opening: undefined,
  waits: {},
  open: (chat) => {
    const next = ++ticket
    set((state) => {
      const waits = { ...state.waits }
      if (!waits[chat.id]?.pending) delete waits[chat.id]
      return { opening: { ...chat, ticket: next }, waits }
    })
    return next
  },
  settleLoad: (completed, id, error) =>
    set((state) => {
      if (state.opening?.ticket !== completed) return state
      if (error) return { waits: { ...state.waits, [id]: { label: error, pending: false, error: true } } }
      if (!state.waits[id]?.error) return state
      const waits = { ...state.waits }
      delete waits[id]
      return { waits }
    }),
  finishOpen: (completed) => set((state) => (state.opening?.ticket === completed ? { opening: undefined } : state)),
  begin: (id, label) => set((state) => ({ waits: { ...state.waits, [id]: { label, pending: true } } })),
  fail: (id, label) => set((state) => ({ waits: { ...state.waits, [id]: { label, pending: false, error: true } } })),
  finish: (id) =>
    set((state) => {
      if (!state.waits[id]?.pending) return state
      const waits = { ...state.waits }
      delete waits[id]
      return { waits }
    }),
}))
