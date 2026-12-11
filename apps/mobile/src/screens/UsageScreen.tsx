/**
 * Settings > Usage: how much of each agent's limits is left, per account, on
 * one connected machine. Reads `provider-instances:list`, then
 * `provider-instances:usage` for each enabled account; Refresh reads again
 * past the backend's cache. The rows are built in lib/usage-screen.ts.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { ActivityIndicator, Pressable, ScrollView, StyleSheet, Text, View } from 'react-native'
import { useFocusEffect } from '@react-navigation/native'
import { createLogger } from '@shared/logger'
import { DEMO_CONNECTION_ID, DEMO_LABEL } from '@shared/phone-demo/phone-demo'
import type { ProviderInstance } from '@shared/types'
import type { UsageAccountRow } from '@shared/usage-view'
import { accountDetail, accountNote, buildUsageScreen, rowCells, USAGE_COPY, type UsageRead } from '../lib/usage-screen'
import { TONE_TEXT, UsageLimitRow } from '../components/UsageLimit'
import { getClient, useConnectionsStore } from '../stores/connections'
import { colors, fonts, radius, space, type, HIT } from '../theme'

const log = createLogger('screen:usage')

/** How often `Updated N min ago` is redrawn. */
const CLOCK_MS = 30_000

interface Machine {
  id: string
  label: string
}

function useConnectedMachines(): Machine[] {
  const configs = useConnectionsStore((s) => s.configs)
  const status = useConnectionsStore((s) => s.status)
  const demoActive = useConnectionsStore((s) => s.demoActive)
  return useMemo(() => {
    const live = configs.filter((c) => status[c.id] === 'connected').map((c) => ({ id: c.id, label: c.label }))
    return demoActive ? [...live, { id: DEMO_CONNECTION_ID, label: DEMO_LABEL }] : live
  }, [configs, status, demoActive])
}

function useNow(): number {
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), CLOCK_MS)
    return () => clearInterval(timer)
  }, [])
  return now
}

function useUsageReads(connectionId: string | null) {
  const [instances, setInstances] = useState<ProviderInstance[] | null>(null)
  const [reads, setReads] = useState<Record<string, UsageRead>>({})
  const [busy, setBusy] = useState(false)
  // Only the newest load may write: a machine switch or a second Refresh wins.
  const generation = useRef(0)

  const load = useCallback(
    async (force: boolean) => {
      const mine = ++generation.current
      const client = connectionId ? getClient(connectionId) : undefined
      if (!client) {
        setInstances(null)
        setReads({})
        return
      }
      setBusy(true)
      if (!force) {
        setInstances(null)
        setReads({})
      }
      try {
        const list = await client.listInstances()
        if (mine !== generation.current) return
        setInstances(list)
        await Promise.all(
          list
            .filter((i) => i.enabled)
            .map((i) =>
              client
                .instanceUsage(i.id, force ? { force: true } : undefined)
                .then((read): UsageRead => read)
                .catch((err): UsageRead => {
                  log.warn('reading usage limits failed', { instanceId: i.id, err })
                  return 'failed'
                })
                .then((read) => {
                  if (mine === generation.current) setReads((prev) => ({ ...prev, [i.id]: read }))
                }),
            ),
        )
      } catch (err) {
        log.warn('listing accounts failed', err)
        if (mine === generation.current) setInstances([])
      } finally {
        if (mine === generation.current) setBusy(false)
      }
    },
    [connectionId],
  )

  // Read again each time the screen comes back into view.
  useFocusEffect(
    useCallback(() => {
      void load(false)
      return () => {
        generation.current++
      }
    }, [load]),
  )

  return { instances, reads, busy, refresh: () => void load(true) }
}

export default function UsageScreen() {
  const machines = useConnectedMachines()
  const [picked, setPicked] = useState<string | null>(null)
  const machineId = machines.find((m) => m.id === picked)?.id ?? machines[0]?.id ?? null
  const { instances, reads, busy, refresh } = useUsageReads(machineId)
  const now = useNow()
  const model = buildUsageScreen(instances, reads, now)

  if (machineId === null) {
    return (
      <View style={styles.emptyWrap}>
        <Text style={styles.emptyText}>{USAGE_COPY.noMachine}</Text>
      </View>
    )
  }

  return (
    <ScrollView contentContainerStyle={styles.list} testID="usage-screen">
      {machines.length > 1 && (
        <View style={styles.chips} accessibilityRole="radiogroup">
          {machines.map((m) => {
            const on = m.id === machineId
            return (
              <Pressable
                key={m.id}
                onPress={() => setPicked(m.id)}
                accessibilityRole="radio"
                accessibilityState={{ checked: on }}
                testID={`usage-machine-${m.id}`}
                style={[styles.chip, on && styles.chipOn]}
              >
                <Text style={[styles.chipText, on && styles.chipTextOn]} numberOfLines={1}>
                  {m.label}
                </Text>
              </Pressable>
            )
          })}
        </View>
      )}

      <View style={styles.toolbar}>
        <Text style={styles.updated} accessibilityLiveRegion="polite">
          {model.updated ?? (busy ? USAGE_COPY.loading : '')}
        </Text>
        {busy ? (
          <ActivityIndicator color={colors.accent} />
        ) : (
          <Pressable
            onPress={refresh}
            accessibilityRole="button"
            testID="usage-refresh"
            hitSlop={8}
            style={({ pressed }) => [styles.refresh, pressed && styles.pressed]}
          >
            <Text style={styles.refreshText}>Refresh</Text>
          </Pressable>
        )}
      </View>

      {model.low.length > 0 && (
        <View style={styles.low} testID="usage-running-low">
          <Text style={styles.lowTitle}>{`${model.low.length} running low`}</Text>
          {model.low.map((item, i) => (
            <View key={`${item.instanceId}-${i}`} style={styles.lowRow}>
              <Text style={[styles.figure, { color: TONE_TEXT[item.tone] }]}>{`${item.left}% left`}</Text>
              <View style={styles.lowBody}>
                <Text style={styles.lowText}>{item.text}</Text>
                {item.reset && <Text style={styles.meta}>{item.reset}</Text>}
              </View>
            </View>
          ))}
        </View>
      )}

      {model.empty && <Text style={styles.emptyText}>{model.empty}</Text>}

      {model.groups.map((group) => (
        <View key={group.agentType}>
          <Text style={styles.overline} accessibilityRole="header">
            {group.name}
          </Text>
          {group.accounts.map((row) => (
            <Account key={row.instanceId} row={row} />
          ))}
        </View>
      ))}
    </ScrollView>
  )
}

function Account({ row }: { row: UsageAccountRow }) {
  const detail = accountDetail(row)
  const note = accountNote(row)
  return (
    <View style={styles.account} testID={`usage-account-${row.instanceId}`}>
      <Text style={styles.accountName}>{row.name}</Text>
      {detail && <Text style={styles.meta}>{detail}</Text>}
      {note ? (
        <Text style={[styles.meta, styles.note]}>{note}</Text>
      ) : (
        rowCells(row).map(({ key, bucket, cell }) => (
          <UsageLimitRow key={key} cell={cell} label={bucket ? `${bucket} · ${cell.column}` : undefined} />
        ))
      )}
    </View>
  )
}

const styles = StyleSheet.create({
  list: { paddingHorizontal: space.lg, paddingBottom: space.xxl },
  emptyWrap: { flex: 1, padding: space.xl, justifyContent: 'center' },
  emptyText: { ...type.body, color: colors.textDim, paddingVertical: space.lg },
  chips: { flexDirection: 'row', flexWrap: 'wrap', gap: space.sm, paddingTop: space.lg },
  chip: {
    paddingHorizontal: space.md,
    paddingVertical: space.xs,
    borderRadius: radius.sm,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: colors.border,
    maxWidth: '100%',
  },
  chipOn: { borderColor: colors.accent, backgroundColor: colors.accentWash },
  chipText: { ...type.bodySm, color: colors.textDim },
  chipTextOn: { color: colors.accent },
  toolbar: { minHeight: HIT, flexDirection: 'row', alignItems: 'center', gap: space.md, paddingTop: space.sm },
  updated: { flex: 1, ...type.meta, color: colors.textDim },
  refresh: { minHeight: HIT, justifyContent: 'center' },
  refreshText: { fontFamily: fonts.display, fontSize: 14, color: colors.accent },
  pressed: { opacity: 0.55 },
  low: {
    marginTop: space.sm,
    padding: space.md,
    gap: space.sm,
    borderRadius: radius.md,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: colors.border,
    backgroundColor: colors.surface,
  },
  lowTitle: { ...type.heading, color: colors.text },
  lowRow: { flexDirection: 'row', gap: space.md },
  lowBody: { flex: 1 },
  lowText: { ...type.bodySm, color: colors.text },
  overline: {
    ...type.label,
    color: colors.textDim,
    textTransform: 'uppercase',
    paddingTop: space.lg,
    paddingBottom: 6,
    paddingHorizontal: 2,
  },
  account: { paddingVertical: space.sm, gap: 2 },
  accountName: { ...type.heading, color: colors.text },
  meta: { ...type.meta, color: colors.textDim },
  note: { paddingTop: space.xs },
  figure: { ...type.bodySm, fontVariant: ['tabular-nums'] },
})
