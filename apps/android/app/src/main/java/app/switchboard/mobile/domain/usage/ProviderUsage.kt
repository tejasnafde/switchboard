package app.switchboard.mobile.domain.usage

/**
 * `provider-instances:usage`, as `src/shared/provider-usage.ts` sends it.
 * `usedPercent` is 0..100 and times are epoch ms. Fields an older backend
 * leaves out read as null, empty or false.
 */
enum class UsageStatus(val wire: String) {
    Ok("ok"),
    NotApplicable("not-applicable"),
    Unauthenticated("unauthenticated"),
    RefreshPending("refresh-pending"),
    Unsupported("unsupported"),
    Error("error"),
    ;

    companion object {
        /** An unknown status reads as an error. */
        fun fromWire(value: String?): UsageStatus = entries.firstOrNull { it.wire == value } ?: Error
    }
}

data class UsageWindow(
    val id: String,
    /** As rendered: `5-hour session`, `Weekly`, `Weekly (Opus)`, `Gemini models · 5-hour`. */
    val label: String,
    /** `session`, `weekly`, `monthly`, `model` or `other`. */
    val kind: String,
    val usedPercent: Double?,
    val resetsAtMs: Long?,
    val windowMinutes: Long?,
    /** `ok`, `warn` or `critical`. */
    val severity: String = "ok",
    val detail: String? = null,
    val reached: Boolean = false,
)

/** Paid overage or credits; `usedPercent` is not clamped. */
data class UsageOverage(
    val id: String,
    val label: String,
    val enabled: Boolean,
    val usedPercent: Double?,
    val detail: String? = null,
)

data class ProviderUsage(
    val instanceId: String,
    val agentType: String,
    val status: UsageStatus,
    val plan: String? = null,
    val account: String? = null,
    val windows: List<UsageWindow> = emptyList(),
    val overage: List<UsageOverage> = emptyList(),
    /** Banked Codex resets; 0 when none are reported. */
    val resetCreditsAvailable: Int = 0,
    val message: String? = null,
    val fetchedAtMs: Long? = null,
)
