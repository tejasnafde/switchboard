/**
 * Text of a message, with words a hold selects where they are. Nested text must
 * be a MessageText too: the native text view does not draw React Native's.
 */
import React, { createContext, isValidElement, useContext } from 'react'
import { Text, type TextProps } from 'react-native'
import { UITextView } from '@bsky.app/react-native-uitextview'
import { canSelectWords, ownTextMenu, type TextMenuHandler } from '../lib/text-menu'
import { colors } from '../theme'

/** Takes Quote and Whole message; absent where a hold does nothing (a plan card, a review). */
export const TextMenuContext = createContext<TextMenuHandler | undefined>(undefined)
const Selectable = createContext(false)

/** The touch belongs to the words, so the message around them does not also open its sheet. */
const claimTouch = (): boolean => true

/** The words themselves. The native view has no label, so VoiceOver would read its scroll bars instead. */
function plainText(node: React.ReactNode): string {
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (Array.isArray(node)) return node.map(plainText).join('')
  return isValidElement<{ children?: React.ReactNode }>(node) ? plainText(node.props.children) : ''
}

export function MessageText({ children, ...props }: TextProps): React.ReactElement {
  const onAction = useContext(TextMenuContext)
  const nested = useContext(Selectable)
  if (nested) return <UITextView {...props}>{children}</UITextView>
  if (!onAction || !canSelectWords) return <Text {...props}>{children}</Text>
  const native = {
    onStartShouldSetResponder: claimTouch,
    selectionColor: colors.accent,
  }
  return (
    <Selectable.Provider value>
      <UITextView
        {...props}
        {...native}
        accessibilityLabel={props.accessibilityLabel ?? plainText(children)}
        selectable
        uiTextView
        onSelectionChange={({ nativeEvent: { start, end } }) => {
          if (end > start) ownTextMenu(onAction)
        }}
      >
        {children}
      </UITextView>
    </Selectable.Provider>
  )
}
