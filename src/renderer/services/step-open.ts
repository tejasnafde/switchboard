/**
 * Which work-log rows the user opened or closed, by message id, or `stepKey` for a tool call.
 * Kept outside the rows: a row unmounts when it folds into "N earlier steps",
 * when its group folds, and when the list scrolls it away.
 * ponytail: kept for the window's life, one boolean per row ever clicked.
 */
import { create } from 'zustand'
import type { ChatMessage } from '@shared/types'

type Toggled = Record<string, boolean>

const useToggled = create<Toggled>(() => ({}))

export const isStepOpen = (key: string): boolean => useToggled.getState()[key] === true

/** Undefined until the user toggles the row. */
export function useStepOpen(key: string): [boolean | undefined, (open: boolean) => void] {
  return [useToggled((s) => s[key]), (open) => useToggled.setState({ [key]: open })]
}

/** An agent's tool call ids can repeat between chats; the message's do not. */
export const stepKey = (messageId: string, callId: string): string => `${messageId}\0${callId}`

const keysOf = (message: ChatMessage): string[] => [
  message.id,
  ...(message.toolCalls ?? []).map((call) => stepKey(message.id, call.id)),
]

/** The first message with a row the user toggled (it must not move away under them), and whether any is open. */
export function toggledSteps(messages: ChatMessage[], toggled: Toggled): { first: number; anyOpen: boolean } {
  return {
    first: messages.findIndex((message) => keysOf(message).some((key) => toggled[key] !== undefined)),
    anyOpen: messages.some((message) => keysOf(message).some((key) => toggled[key])),
  }
}

export function useToggledSteps(messages: ChatMessage[]): { first: number; anyOpen: boolean } {
  return toggledSteps(messages, useToggled())
}
