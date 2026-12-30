/**
 * Long press on a chat message: quote it (or part of it) into the composer,
 * copy it, or fork from it. A held block or picture (`part`) is quoted alone,
 * and Whole message goes on to the message around it. Words are selected in the
 * message itself, one paragraph at a time (`MessageText`); Select text shows the
 * whole plain text in one field, for a selection across paragraphs.
 */
import React, { useRef, useState } from 'react'
import { Modal, Pressable, StyleSheet, Text, TextInput, View } from 'react-native'
import * as Clipboard from 'expo-clipboard'
import { Ionicons } from '@expo/vector-icons'
import { createLogger } from '@shared/logger'
import { heldText, type HeldPart } from '../lib/held-part'
import { chat, colors, radius, space, type } from '../theme'

const log = createLogger('message-sheet')

export interface MessageSheetTarget {
  text: string
  /** The block or picture that was held, instead of the whole message. */
  part?: HeldPart
  /** Runs once the sheet is gone. */
  onClosed?: () => void
  /** Absent while the message has no stored id to fork from. */
  onFork?: () => void
}

function ActionRow({
  icon,
  label,
  onPress,
}: {
  icon: React.ComponentProps<typeof Ionicons>['name']
  label: string
  onPress: () => void
}) {
  return (
    <Pressable
      onPress={onPress}
      accessibilityRole="button"
      accessibilityLabel={label}
      style={({ pressed }) => [styles.row, pressed && styles.pressed]}
    >
      <Ionicons name={icon} size={20} color={colors.textDim} />
      <Text style={styles.rowLabel}>{label}</Text>
    </Pressable>
  )
}

export function MessageSheet({
  target,
  onQuote,
  onAttach,
  onClose,
}: {
  target: MessageSheetTarget | null
  onQuote: (text: string) => void
  /** Attaches a held picture again. */
  onAttach: (imageUrl: string) => void
  onClose: () => void
}) {
  const [selecting, setSelecting] = useState(false)
  const [whole, setWhole] = useState(false)
  const [selection, setSelection] = useState({ start: 0, end: 0 })
  // iOS shows no alert and no keyboard over a modal that is still closing.
  const afterClose = useRef<(() => void) | undefined>(undefined)
  const close = (then?: () => void) => {
    afterClose.current = then
    onClose()
  }
  // Kept while the sheet slides away.
  const shown = useRef(target)
  if (target) shown.current = target
  const text = shown.current?.text ?? ''
  const part = whole ? undefined : shown.current?.part
  const selected = text.slice(selection.start, selection.end)
  const copy = (value: string) => {
    void Clipboard.setStringAsync(value).catch((err: unknown) => log.warn('copy failed', err))
    close()
  }
  return (
    <Modal
      visible={target !== null}
      transparent
      animationType="slide"
      onRequestClose={() => close()}
      onDismiss={() => {
        shown.current?.onClosed?.()
        setSelecting(false)
        setWhole(false)
        setSelection({ start: 0, end: 0 })
        const then = afterClose.current
        afterClose.current = undefined
        then?.()
      }}
    >
      <Pressable style={styles.backdrop} onPress={() => close()} accessibilityLabel="Close message actions">
        <Pressable style={styles.sheet} onPress={(e) => e.stopPropagation()} testID="message-sheet">
          <View style={styles.handle} />
          {selecting ? (
            <>
              <View style={styles.selectHeader}>
                <Text style={styles.heading} accessibilityRole="header">
                  Select text
                </Text>
                <Pressable
                  onPress={() => close(() => onQuote(selected))}
                  disabled={!selected.trim()}
                  accessibilityRole="button"
                  accessibilityLabel="Quote selection"
                  accessibilityState={{ disabled: !selected.trim() }}
                  style={({ pressed }) => [styles.quote, (pressed || !selected.trim()) && styles.pressed]}
                >
                  <Text style={styles.quoteLabel}>Quote</Text>
                </Pressable>
              </View>
              {/* A fixed `value` undoes any edit; `editable` stays on because a
                  read-only field does not report its selection on every iOS. */}
              <TextInput
                style={styles.text}
                value={text}
                multiline
                showSoftInputOnFocus={false}
                onSelectionChange={(e) => setSelection(e.nativeEvent.selection)}
                accessibilityLabel="Message text"
                testID="message-text"
              />
            </>
          ) : (
            <>
              <Text style={styles.preview} numberOfLines={2}>
                {part ? part.name : text}
              </Text>
              {(part || text.trim() !== '') && (
                <ActionRow
                  icon="chatbubble-outline"
                  label="Quote in message"
                  onPress={() =>
                    close(() => {
                      if (part?.imageUrl) onAttach(part.imageUrl)
                      else onQuote(part ? heldText(part) : text)
                    })
                  }
                />
              )}
              {!part && text.trim() !== '' && (
                <ActionRow icon="text-outline" label="Select text" onPress={() => setSelecting(true)} />
              )}
              {(part ? part.source : text.trim()) && (
                <ActionRow icon="copy-outline" label="Copy" onPress={() => copy(part?.source ?? text)} />
              )}
              {part && text.trim() !== '' && (
                <ActionRow icon="document-text-outline" label="Whole message" onPress={() => setWhole(true)} />
              )}
              {shown.current?.onFork && (
                <ActionRow
                  icon="git-branch-outline"
                  label="Fork from here"
                  onPress={() => close(shown.current?.onFork)}
                />
              )}
            </>
          )}
        </Pressable>
      </Pressable>
    </Modal>
  )
}

const styles = StyleSheet.create({
  backdrop: { flex: 1, backgroundColor: 'rgba(0,0,0,0.55)', justifyContent: 'flex-end' },
  sheet: {
    backgroundColor: colors.surfaceRaised,
    borderTopLeftRadius: 28,
    borderTopRightRadius: 28,
    paddingTop: space.sm,
    paddingBottom: space.xl,
    maxHeight: '80%',
  },
  handle: {
    alignSelf: 'center',
    width: 32,
    height: 4,
    borderRadius: 2,
    backgroundColor: colors.textFaint,
    marginTop: space.sm,
    marginBottom: 18,
  },
  preview: { ...type.bodySm, color: colors.textDim, paddingHorizontal: space.xl, paddingBottom: space.sm },
  selectHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: space.xl,
    paddingBottom: space.md,
  },
  heading: { color: colors.text, ...type.heading },
  quote: { backgroundColor: colors.accent, borderRadius: radius.sm, paddingHorizontal: space.md, paddingVertical: 8 },
  quoteLabel: { color: colors.bg, fontSize: 15, lineHeight: 20, fontWeight: '600' },
  text: { color: colors.text, fontSize: 15, lineHeight: 22, paddingHorizontal: space.xl, flexShrink: 1 },
  row: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: space.md,
    minHeight: chat.sheetRow,
    paddingHorizontal: space.xl,
  },
  rowLabel: { color: colors.text, fontSize: 15, lineHeight: 20 },
  pressed: { opacity: 0.6 },
})
