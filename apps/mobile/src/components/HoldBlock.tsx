/** A block of a message a hold picks as one, outlined while its sheet is open. */
import React, { createContext, useContext, useState } from 'react'
import { Pressable, StyleSheet, View, type StyleProp, type ViewStyle } from 'react-native'
import type { HeldPart } from '../lib/held-part'
import { colors, radius } from '../theme'

/** Opens the sheet for a held part; absent where a hold does nothing (a plan card, a review). */
export const HoldPartContext = createContext<((part: HeldPart, onClosed: () => void) => void) | undefined>(undefined)

export function HoldBlock({
  part,
  onPress,
  style,
  children,
}: {
  part: HeldPart
  onPress?: () => void
  style?: StyleProp<ViewStyle>
  children: React.ReactNode
}): React.ReactElement {
  const hold = useContext(HoldPartContext)
  const [held, setHeld] = useState(false)
  if (!hold)
    return onPress ? (
      <Pressable onPress={onPress} style={style}>
        {children}
      </Pressable>
    ) : (
      <>{children}</>
    )
  return (
    <Pressable
      // Not one element for VoiceOver: the buttons and cells inside stay reachable.
      accessible={false}
      testID="hold-block"
      style={style}
      onPress={onPress}
      onLongPress={() => {
        setHeld(true)
        hold(part, () => setHeld(false))
      }}
    >
      {children}
      {held && <View pointerEvents="none" style={styles.outline} />}
    </Pressable>
  )
}

const styles = StyleSheet.create({
  outline: { ...StyleSheet.absoluteFill, borderWidth: 2, borderColor: colors.accent, borderRadius: radius.sm },
})
