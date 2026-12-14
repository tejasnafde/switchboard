package app.switchboard.mobile.platform.analytics

import android.content.Context
import android.content.SharedPreferences
import app.switchboard.mobile.BuildConfig
import app.switchboard.mobile.platform.log.SbLog
import java.net.HttpURLConnection
import java.net.URL
import java.util.UUID
import java.util.concurrent.ExecutorService
import java.util.concurrent.Executors

/** Settings > Share anonymous usage counts, and the random install id. Read on every send. */
interface AnalyticsPreferences {
    var enabled: Boolean
    fun installId(): String
}

class SharedAnalyticsPreferences(private val prefs: SharedPreferences) : AnalyticsPreferences {
    override var enabled: Boolean
        get() = prefs.getBoolean(KEY_ENABLED, true)
        set(value) {
            prefs.edit().putBoolean(KEY_ENABLED, value).apply()
        }

    /** Minted on the first send, never before. */
    @Synchronized
    override fun installId(): String =
        prefs.getString(KEY_INSTALL_ID, null) ?: UUID.randomUUID().toString().lowercase().also {
            prefs.edit().putString(KEY_INSTALL_ID, it).apply()
        }

    companion object {
        const val FILE = "sb_analytics"
        const val KEY_ENABLED = "enabled"
        const val KEY_INSTALL_ID = "install_id"
    }
}

/**
 * Anonymous usage counts from this phone: `app_launched` and `pairing` only.
 * [AnalyticsEnvelope] decides what may leave the phone; this adds the
 * preference, the install id and a fire-and-forget POST off the main thread.
 * It never throws; a failure is a debug line at most.
 */
class AnalyticsReporter(
    private val preferences: AnalyticsPreferences,
    private val environment: String,
    private val post: (String) -> Unit,
) {
    fun track(event: String, properties: Map<String, Any?> = emptyMap()) {
        try {
            if (!preferences.enabled || environment != AnalyticsEnvelope.PRODUCTION) return
            val envelope = AnalyticsEnvelope.build(
                AnalyticsContext(
                    enabled = true,
                    environment = environment,
                    surface = AnalyticsEnvelope.SURFACE,
                    platform = AnalyticsEnvelope.PLATFORM_NATIVE,
                    installId = preferences.installId(),
                ),
                event,
                properties,
            ) ?: return
            post(AnalyticsEnvelope.encode(envelope))
        } catch (exception: Exception) {
            SbLog.d(LOG_SCOPE, "usage count $event not sent: ${SbLog.describe(exception)}")
        }
    }

    fun trackAppLaunched(appVersion: String?) = track(AnalyticsEnvelope.APP_LAUNCHED, mapOf("app_version" to appVersion))

    fun trackPairing(outcome: PairingOutcome) =
        track(AnalyticsEnvelope.PAIRING, mapOf("kind" to "phone", "outcome" to outcome.wire))

    companion object {
        const val LOG_SCOPE = "analytics"
    }
}

/** The process-wide reporter, installed by the application at start. */
object AndroidAnalytics {
    private const val TIMEOUT_MS = 3_000
    private val executor: ExecutorService by lazy { Executors.newSingleThreadExecutor() }

    @Volatile
    private var reporter: AnalyticsReporter? = null

    @Volatile
    var preferences: AnalyticsPreferences? = null
        private set

    fun install(context: Context) {
        val prefs = SharedAnalyticsPreferences(
            context.applicationContext.getSharedPreferences(SharedAnalyticsPreferences.FILE, Context.MODE_PRIVATE),
        )
        preferences = prefs
        reporter = AnalyticsReporter(
            preferences = prefs,
            environment = if (BuildConfig.DEBUG) AnalyticsEnvelope.DEVELOPMENT else AnalyticsEnvelope.PRODUCTION,
            post = { body -> executor.execute { postNow(body) } },
        )
    }

    fun trackAppLaunched() = reporter?.trackAppLaunched(BuildConfig.VERSION_NAME)

    fun trackPairing(outcome: PairingOutcome) = reporter?.trackPairing(outcome)

    private fun postNow(body: String) {
        var connection: HttpURLConnection? = null
        try {
            connection = (URL(AnalyticsEnvelope.ENDPOINT).openConnection() as HttpURLConnection).apply {
                requestMethod = "POST"
                connectTimeout = TIMEOUT_MS
                readTimeout = TIMEOUT_MS
                doOutput = true
                setRequestProperty("Content-Type", "application/json")
            }
            connection.outputStream.use { it.write(body.toByteArray(Charsets.UTF_8)) }
            val status = connection.responseCode
            if (status !in 200..299) SbLog.d(AnalyticsReporter.LOG_SCOPE, "collector answered $status")
        } catch (exception: Exception) {
            SbLog.d(AnalyticsReporter.LOG_SCOPE, "post failed: ${SbLog.describe(exception)}")
        } finally {
            connection?.disconnect()
        }
    }
}
