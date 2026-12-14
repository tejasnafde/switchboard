package app.switchboard.mobile.platform.analytics

import app.switchboard.mobile.protocol.JsonCodec
import app.switchboard.mobile.protocol.JsonNumber
import app.switchboard.mobile.protocol.JsonObject
import app.switchboard.mobile.protocol.JsonString
import app.switchboard.mobile.protocol.JsonValue

data class AnalyticsContext(
    val enabled: Boolean,
    /** `production` or `development`. */
    val environment: String,
    val surface: String,
    val platform: String?,
    val installId: String,
)

/** How a pairing attempt this phone joined ended, as the Worker names it. */
enum class PairingOutcome(val wire: String) {
    Paired("paired"),
    Rejected("rejected"),
    Unreachable("unreachable"),
    Failed("failed"),
}

/**
 * The Android port of `src/shared/analytics-envelope.ts` for the `android`
 * surface, checked against `tests/fixtures/analytics-cases.json` and
 * `analytics-schema.json`. Anything not listed is dropped before it leaves the
 * phone; the install id is the only identifier sent.
 */
object AnalyticsEnvelope {
    const val ENDPOINT = "https://analytics.tn07.dev/v1/events"
    const val PRODUCT = "switchboard"
    const val SURFACE = "android"
    const val PLATFORM_NATIVE = "android_native"
    const val PRODUCTION = "production"
    const val DEVELOPMENT = "development"
    const val APP_LAUNCHED = "app_launched"
    const val PAIRING = "pairing"

    val PLATFORMS: List<String> = listOf("android_expo", PLATFORM_NATIVE)
    val EVENTS: List<String> = listOf(APP_LAUNCHED, PAIRING)

    sealed interface PropertyRule {
        data class OneOf(val values: List<String>) : PropertyRule

        /** Free text with a shape check, mirroring the Worker's `app_version` rule. */
        data object AppVersion : PropertyRule
    }

    val PROPERTIES: Map<String, Map<String, PropertyRule>> = linkedMapOf(
        APP_LAUNCHED to linkedMapOf<String, PropertyRule>(
            "arch" to PropertyRule.OneOf(listOf("arm64", "x64")),
            "translated" to PropertyRule.OneOf(listOf("true", "false")),
            "app_version" to PropertyRule.AppVersion,
        ),
        PAIRING to linkedMapOf<String, PropertyRule>(
            "kind" to PropertyRule.OneOf(listOf("laptop", "phone", "web")),
            "outcome" to PropertyRule.OneOf(PairingOutcome.entries.map { it.wire }),
        ),
    )

    private val APP_VERSION_PATTERN = Regex("^\\d+\\.\\d+\\.\\d+")
    private const val APP_VERSION_MAX_LENGTH = 32
    private val INSTALL_ID_PATTERN =
        Regex("^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$")

    /** Keeps only the properties the event declares, with string values the Worker accepts. */
    fun whitelist(event: String, properties: Map<String, Any?>): LinkedHashMap<String, String> {
        val out = linkedMapOf<String, String>()
        PROPERTIES[event].orEmpty().forEach { (key, rule) ->
            val value = properties[key] as? String ?: return@forEach
            val accepted = when (rule) {
                is PropertyRule.OneOf -> value in rule.values
                PropertyRule.AppVersion ->
                    value.length <= APP_VERSION_MAX_LENGTH && APP_VERSION_PATTERN.containsMatchIn(value)
            }
            if (accepted) out[key] = value
        }
        return out
    }

    /**
     * Null when nothing must be sent: analytics off, not a production build,
     * another surface, a platform this surface may not claim, an event it does
     * not send, or an install id the Worker would refuse.
     */
    fun build(context: AnalyticsContext, event: String, properties: Map<String, Any?> = emptyMap()): JsonObject? {
        if (!context.enabled) return null
        if (context.environment != PRODUCTION) return null
        if (context.surface != SURFACE) return null
        val platform = context.platform?.takeIf { it in PLATFORMS } ?: return null
        if (event !in EVENTS) return null
        if (!INSTALL_ID_PATTERN.matches(context.installId)) return null
        val props = linkedMapOf<String, JsonValue>()
        whitelist(event, properties).forEach { (key, value) -> props[key] = JsonString(value) }
        return JsonObject(
            linkedMapOf<String, JsonValue>(
                "event" to JsonString(event),
                "event_version" to JsonNumber("1"),
                "product" to JsonString(PRODUCT),
                "surface" to JsonString(SURFACE),
                "environment" to JsonString(PRODUCTION),
                "authority" to JsonString("client"),
                "platform" to JsonString(platform),
                "install_id" to JsonString(context.installId),
                "properties" to JsonObject(props),
            ),
        )
    }

    fun encode(envelope: JsonObject): String = JsonCodec.encode(envelope)
}
