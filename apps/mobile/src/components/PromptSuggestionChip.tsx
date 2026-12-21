/**
 * The agent's suggested next prompt, one line above the composer. A tap puts
 * the text in the draft; it never sends.
 */
import { Pressable, StyleSheet, Text } from 'react-native'
import { Ionicons } from '@expo/vector-icons'
import { colors, radius, space, type } from '../theme'

export function PromptSuggestionChip({ text, onTake }: { text: string; onTake: () => void }) {
  return (
    <Pressable
      onPress={onTake}
      accessibilityRole="button"
      accessibilityLabel={`Suggested prompt: ${text}`}
      accessibilityHint="Puts it in the message box"
      style={({ pressed }) => [styles.chip, pressed && styles.pressed]}
      testID="prompt-suggestion-chip"
    >
      <Ionicons name="return-down-forward-outline" size={14} color={colors.textDim} />
      <Text style={styles.label} numberOfLines={1} ellipsizeMode="tail">
        {text}
      </Text>
    </Pressable>
  )
}

const styles = StyleSheet.create({
  chip: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: space.xs,
    alignSelf: 'flex-start',
    maxWidth: '100%',
    borderRadius: radius.sm,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: colors.borderStrong,
    backgroundColor: colors.wash,
    paddingHorizontal: space.sm,
    paddingVertical: 4,
    marginBottom: space.sm,
  },
  pressed: { opacity: 0.6 },
  label: { ...type.bodySm, color: colors.textDim, flexShrink: 1 },
})
