/**
 * Quote and Whole message in the phone's own text menu (`modules/text-menu`).
 * The menu knows the selected words but not their message, so the message whose
 * words were selected last takes the action.
 */
import { requireOptionalNativeModule } from 'expo'
import { Platform } from 'react-native'

export type TextMenuAction = 'quote' | 'whole'
export type TextMenuHandler = (action: TextMenuAction, selected: string) => void

interface NativeTextMenu {
  installed: boolean
  addListener(name: 'action', listener: (event: { action: TextMenuAction; text: string }) => void): { remove(): void }
}

const native = Platform.OS === 'ios' ? requireOptionalNativeModule<NativeTextMenu>('SwitchboardTextMenu') : null
let owner: TextMenuHandler | undefined
native?.addListener('action', ({ action, text }) => owner?.(action, text))

/** Without the menu a hold keeps opening the message's sheet, or words could be selected but not quoted. */
export const canSelectWords = native?.installed === true

export function ownTextMenu(handler: TextMenuHandler): void {
  owner = handler
}
