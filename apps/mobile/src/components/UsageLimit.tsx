/**
 * One usage limit as drawn on Settings > Usage and in the chat Details sheet:
 * the window, its `% left`, a bar filled to % left with the pace tick, and
 * when it resets. Tones and wording come from `@shared/usage-left`.
 */
import { StyleSheet, Text, View } from 'react-native'
import type { LeftTone } from '@shared/usage-left'
import type { UsageCell } from '@shared/usage-view'
import { cellAccessibilityLabel, cellFigure } from '../lib/usage-screen'
import { colors, radius, space, type } from '../theme'

export const TONE_TEXT: Record<LeftTone, string> = {
  neutral: colors.text,
  warning: colors.textWarning,
  error: colors.textError,
}

const TONE_FILL: Record<LeftTone, string> = {
  neutral: colors.barFill,
  warning: colors.warning,
  error: colors.error,
}

export function LimitBar({ left, tone, paceLeft }: { left: number; tone: LeftTone; paceLeft: number | null }) {
  return (
    <View style={styles.track}>
      <View style={[styles.fill, { width: `${left}%`, backgroundColor: TONE_FILL[tone] }]} testID="usage-bar-fill" />
      {paceLeft !== null && <View style={[styles.tick, { left: `${paceLeft}%` }]} testID="usage-bar-tick" />}
    </View>
  )
}

export function UsageLimitRow({ cell, label }: { cell: UsageCell; label?: string }) {
  const limit = cell.kind === 'limit' ? cell : null
  const tone = limit?.tone ?? 'neutral'
  return (
    <View style={styles.cell} accessible accessibilityLabel={cellAccessibilityLabel(cell)}>
      <View style={styles.head}>
        <Text style={styles.label} numberOfLines={1}>
          {label ?? cell.column}
        </Text>
        <Text style={[styles.figure, { color: TONE_TEXT[tone] }]}>{cellFigure(cell)}</Text>
      </View>
      {limit && limit.left !== null && <LimitBar left={limit.left} tone={tone} paceLeft={limit.paceLeft} />}
      {limit?.reset && <Text style={styles.reset}>{limit.reset}</Text>}
    </View>
  )
}

const styles = StyleSheet.create({
  cell: { paddingTop: space.sm },
  head: { flexDirection: 'row', justifyContent: 'space-between', gap: space.md },
  label: { flex: 1, ...type.bodySm, color: colors.text },
  figure: { ...type.bodySm, fontVariant: ['tabular-nums'] },
  reset: { ...type.meta, color: colors.textDim },
  track: {
    marginTop: 6,
    marginBottom: 4,
    height: 6,
    borderRadius: radius.sm,
    backgroundColor: colors.barTrack,
    overflow: 'hidden',
  },
  fill: { height: '100%', borderRadius: radius.sm },
  tick: { position: 'absolute', top: 0, bottom: 0, width: 2, marginLeft: -1, backgroundColor: colors.tick },
})
