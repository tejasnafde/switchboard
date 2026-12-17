/**
 * App settings, also reached by the switchboard://settings link. The same six
 * sections, labels and help as Android's Settings screen: Account,
 * Connections, Usage, Chat, Labs and App. Machines are the home screen under
 * this one.
 */
import { useCallback, useEffect, useState } from 'react'
import { ActivityIndicator, Linking, Pressable, ScrollView, Share, StyleSheet, Switch, Text, View } from 'react-native'
import { useFocusEffect, useNavigation } from '@react-navigation/native'
import type { NativeStackNavigationProp } from '@react-navigation/native-stack'
import type { TurnDelivery } from '@shared/turn-delivery'
import { PHONE_HTML_LIVE_FLAG } from '@shared/html-live-phone'
import { createLogger } from '@shared/logger'
import { PRIVACY_POLICY_URL } from '@shared/privacy-policy'
import type { RootStackParamList } from '../../App'
import { colors, fonts, radius, space, type, HIT } from '../theme'
import { getSignedInEmail } from '../lib/google-auth'
import { BuildStamp } from '../components/BuildStamp'
import { confirmLeaveDemo } from '../components/DemoStrip'
import { usePrefsStore } from '../stores/prefs'
import { getClient, useConnectionsStore } from '../stores/connections'
import { useTriage } from '../hooks/useTriage'
import { triageMachines } from '../lib/triage'
import { appLogText } from '../lib/app-log'
import { readShareUsageCounts, writeShareUsageCounts } from '../lib/analytics'

type Nav = NativeStackNavigationProp<RootStackParamList, 'Settings'>

/** One sentence of help per row; Android's Settings uses the same words. */
export const SETTINGS_COPY = {
  usage: "How much of each agent's limits is left.",
  followUp: 'Enter steers the running turn or queues the message.',
  livePages: 'Run supported live pages on this phone, one at a time.',
  triage: 'A chat that reads your logs and database, read-only, to find what went wrong.',
  appLog: 'Connection events from this phone for a bug report, with no keys or messages.',
  leaveDemo: 'Sample data on this phone. Leaving keeps nothing.',
  shareUsage:
    'Counts of app launches and pairings, with the app version and a random install ID. Never chats, names or addresses.',
} as const

const log = createLogger('screen:settings')

export default function SettingsScreen() {
  const navigation = useNavigation<Nav>()
  const demoActive = useConnectionsStore((s) => s.demoActive)
  const paired = useConnectionsStore((s) => s.configs.length)
  const live = useConnectionsStore((s) => s.configs.filter((c) => s.status[c.id] === 'connected').length)
  const [email, setEmail] = useState<string | null>(null)

  // Re-read on focus: signing in or out happens on another screen.
  useFocusEffect(
    useCallback(() => {
      let cancelled = false
      void getSignedInEmail().then((value) => {
        if (!cancelled) setEmail(value)
      })
      return () => {
        cancelled = true
      }
    }, []),
  )

  return (
    <ScrollView contentContainerStyle={styles.list}>
      <Text style={styles.overline}>Account</Text>
      <Pressable
        onPress={() => navigation.navigate('SignIn')}
        testID="settings-google-account"
        accessibilityRole="button"
        style={({ pressed }) => [styles.row, pressed && styles.pressed]}
      >
        <View style={styles.rowBody}>
          <Text style={styles.rowTitle}>Google account</Text>
          <Text style={styles.rowDetail}>{email ?? 'Not connected'}</Text>
        </View>
        <Text style={styles.rowAction}>Open</Text>
      </Pressable>

      <Text style={styles.overline}>Connections</Text>
      <Pressable
        onPress={() => navigation.popToTop()}
        testID="settings-machines"
        accessibilityRole="button"
        style={({ pressed }) => [styles.row, pressed && styles.pressed]}
      >
        <View style={styles.rowBody}>
          <Text style={styles.rowTitle}>Machines</Text>
          <Text style={styles.rowDetail}>{paired === 0 ? 'No machines paired' : `${live} of ${paired} live`}</Text>
        </View>
        <Text style={styles.rowAction}>Open</Text>
      </Pressable>

      <Text style={styles.overline}>Usage</Text>
      <Pressable
        onPress={() => navigation.navigate('Usage')}
        testID="settings-usage"
        accessibilityRole="button"
        style={({ pressed }) => [styles.row, pressed && styles.pressed]}
      >
        <View style={styles.rowBody}>
          <Text style={styles.rowTitle}>Usage limits</Text>
          <Text style={styles.rowDetail}>{SETTINGS_COPY.usage}</Text>
        </View>
        <Text style={styles.rowAction}>Open</Text>
      </Pressable>

      <Text style={styles.overline}>Chat</Text>
      <FollowUpDefaultSetting />

      <Text style={styles.overline}>Labs</Text>
      <LiveHtmlPagesSetting />
      <TriageRows navigation={navigation} />

      <Text style={styles.overline}>App</Text>
      <BuildStamp />
      <Pressable
        onPress={() => void shareAppLog()}
        testID="settings-share-log"
        accessibilityRole="button"
        style={({ pressed }) => [styles.row, pressed && styles.pressed]}
      >
        <View style={styles.rowBody}>
          <Text style={styles.rowTitle}>App log</Text>
          <Text style={styles.rowDetail}>{SETTINGS_COPY.appLog}</Text>
        </View>
        <Text style={styles.rowAction}>Share</Text>
      </Pressable>
      <ShareUsageCountsSetting />
      <Pressable
        onPress={() => Linking.openURL(PRIVACY_POLICY_URL).catch((err) => log.warn('privacy policy open failed', err))}
        testID="settings-privacy-policy"
        accessibilityRole="link"
        style={({ pressed }) => [styles.row, pressed && styles.pressed]}
      >
        <View style={styles.rowBody}>
          <Text style={styles.rowTitle}>Privacy policy</Text>
          <Text style={styles.rowDetail}>tn07.dev/privacy</Text>
        </View>
        <Text style={styles.rowAction}>Open</Text>
      </Pressable>
      {demoActive && (
        <Pressable
          onPress={() => confirmLeaveDemo(() => navigation.popToTop())}
          testID="settings-leave-demo"
          accessibilityRole="button"
          style={({ pressed }) => [styles.row, pressed && styles.pressed]}
        >
          <View style={styles.rowBody}>
            <Text style={styles.rowTitle}>Leave demo</Text>
            <Text style={styles.rowDetail}>{SETTINGS_COPY.leaveDemo}</Text>
          </View>
        </Pressable>
      )}
    </ScrollView>
  )
}

async function shareAppLog(): Promise<void> {
  try {
    await Share.share({ title: 'Switchboard app log', message: appLogText() })
  } catch (err) {
    log.warn('sharing the app log failed', err)
  }
}

/**
 * "Triage an issue", one row per connected desktop that advertises
 * `triage_issue_v1` (its Labs flag is on). Hidden when none does.
 */
function TriageRows({ navigation }: { navigation: Nav }) {
  const configs = useConnectionsStore((s) => s.configs)
  const status = useConnectionsStore((s) => s.status)
  const machines = triageMachines(configs, status, (id, capability) => getClient(id)?.supportsCapability(capability))
  const { busyId, start } = useTriage(navigation)
  return (
    <>
      {machines.map((machine) => (
        <Pressable
          key={machine.id}
          onPress={() => void start(machine.id)}
          disabled={busyId !== null}
          testID={`settings-triage-${machine.id}`}
          accessibilityRole="button"
          accessibilityState={{ busy: busyId === machine.id, disabled: busyId !== null }}
          style={({ pressed }) => [styles.row, pressed && styles.pressed]}
        >
          <View style={styles.rowBody}>
            <Text style={styles.rowTitle}>
              {machines.length > 1 ? `Triage an issue on ${machine.label}` : 'Triage an issue'}
            </Text>
            <Text style={styles.rowDetail}>{SETTINGS_COPY.triage}</Text>
          </View>
          {busyId === machine.id ? (
            <ActivityIndicator color={colors.accent} />
          ) : (
            <Text style={styles.rowAction}>Start</Text>
          )}
        </Pressable>
      ))}
    </>
  )
}

/**
 * This device's "Follow-up while working": what a send does while a turn
 * runs. The composer's chip flips it for one send.
 */
function FollowUpDefaultSetting() {
  const value = usePrefsStore((s) => s.followUpDefault)
  const setValue = usePrefsStore((s) => s.setFollowUpDefault)
  const options: Array<{ value: TurnDelivery; label: string }> = [
    { value: 'steer', label: 'Steer' },
    { value: 'queue', label: 'Queue' },
  ]
  return (
    <View style={styles.followUp}>
      <View style={styles.rowBody}>
        <Text style={styles.rowTitle}>Follow-up while working</Text>
        <Text style={styles.rowDetail}>{SETTINGS_COPY.followUp}</Text>
      </View>
      <View style={styles.followUpOptions} accessibilityRole="radiogroup">
        {options.map((option) => {
          const on = option.value === value
          return (
            <Pressable
              key={option.value}
              onPress={() => setValue(option.value)}
              accessibilityRole="radio"
              accessibilityState={{ checked: on }}
              testID={`follow-up-${option.value}`}
              style={[styles.followUpOption, on && styles.followUpOptionOn]}
            >
              <Text style={[styles.followUpOptionText, on && styles.followUpOptionTextOn]}>{option.label}</Text>
            </Pressable>
          )
        })}
      </View>
    </View>
  )
}

/** The `phone_html_live_run` flag: off by default, and only this switch turns it on. */
function LiveHtmlPagesSetting() {
  const value = usePrefsStore((s) => s.liveHtmlPages)
  const setValue = usePrefsStore((s) => s.setLiveHtmlPages)
  return (
    <View style={styles.row}>
      <View style={styles.rowBody}>
        <Text style={styles.rowTitle}>Run live pages</Text>
        <Text style={styles.rowDetail}>{SETTINGS_COPY.livePages}</Text>
      </View>
      <Switch
        value={value}
        onValueChange={setValue}
        testID={`settings-${PHONE_HTML_LIVE_FLAG}`}
        accessibilityLabel="Run live pages"
        trackColor={{ true: colors.accent }}
      />
    </View>
  )
}

/** Anonymous launch and pairing counts: on by default, read from storage on every send. */
function ShareUsageCountsSetting() {
  const [value, setValue] = useState(true)
  useEffect(() => {
    let cancelled = false
    void readShareUsageCounts().then((on) => {
      if (!cancelled) setValue(on)
    })
    return () => {
      cancelled = true
    }
  }, [])
  const onChange = (on: boolean) => {
    setValue(on)
    void writeShareUsageCounts(on)
  }
  return (
    <View style={styles.row}>
      <View style={styles.rowBody}>
        <Text style={styles.rowTitle}>Share anonymous usage counts</Text>
        <Text style={styles.rowDetail}>{SETTINGS_COPY.shareUsage}</Text>
      </View>
      <Switch
        value={value}
        onValueChange={onChange}
        testID="settings-share-usage"
        accessibilityLabel="Share anonymous usage counts"
        trackColor={{ true: colors.accent }}
      />
    </View>
  )
}

const styles = StyleSheet.create({
  list: { paddingHorizontal: space.lg, paddingBottom: space.xxl },
  overline: {
    ...type.label,
    color: colors.textDim,
    textTransform: 'uppercase',
    paddingTop: space.lg,
    paddingBottom: 6,
    paddingHorizontal: 2,
  },
  row: {
    minHeight: HIT,
    flexDirection: 'row',
    alignItems: 'center',
    gap: space.md,
    paddingVertical: space.sm,
  },
  rowBody: { flex: 1, gap: 2 },
  rowTitle: { ...type.body, color: colors.text },
  rowDetail: { ...type.bodySm, color: colors.textDim },
  rowAction: { fontFamily: fonts.display, fontSize: 14, color: colors.accent },
  pressed: { opacity: 0.55 },
  followUp: { paddingVertical: space.sm, gap: space.sm },
  followUpOptions: { flexDirection: 'row', gap: space.sm },
  followUpOption: {
    paddingHorizontal: space.md,
    paddingVertical: space.xs,
    borderRadius: radius.sm,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: colors.border,
  },
  followUpOptionOn: { borderColor: colors.accent, backgroundColor: colors.accentWash },
  followUpOptionText: { color: colors.textDim, ...type.bodySm },
  followUpOptionTextOn: { color: colors.accent },
})
