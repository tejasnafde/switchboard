package app.switchboard.mobile.domain.thread

/**
 * Kotlin port of src/shared/compaction-offer.ts `shouldOfferCompaction`; both
 * run tests/fixtures/compaction-offer-cases.json. A token-heavy chat whose
 * prompt cache has expired is cheaper to continue after `/compact`.
 */
object CompactionOfferPolicy {
    const val MIN_TOKENS = 100_000L
    const val SUBSCRIPTION_CACHE_TTL_MS = 60 * 60_000L

    /** `provider:compaction-policy`: the chat account's idle mode and prompt cache lifetime. */
    data class Policy(val mode: String, val cacheTtlMs: Long)

    data class Input(
        /** Android's ProviderKind wire value is "claude"; the desktop/backend
         *  spelling "claude-code" is accepted too, mirroring the TS union. */
        val provider: String?,
        val usedTokens: Long?,
        val lastMessageAtMs: Long?,
        val busy: Boolean,
        val nowMs: Long,
        /** Null (an older backend): when you return, on a subscription cache. */
        val policy: Policy? = null,
    )

    /** The banner shows a little after the cache expired (70 minutes on a subscription). */
    fun offerIdleMs(cacheTtlMs: Long): Long = cacheTtlMs + 10 * 60_000L

    fun shouldOffer(input: Input): Boolean {
        // Agents whose adapter reports compaction, so the meter moves after a Compact.
        if (input.provider !in setOf("claude-code", "claude", "codex")) return false
        if (input.busy) return false
        val policy = input.policy ?: Policy("on-return", SUBSCRIPTION_CACHE_TTL_MS)
        // 'before-expiry' shows the banner too, once it missed its moment.
        if (policy.mode == "never") return false
        val usedTokens = input.usedTokens ?: return false
        if (usedTokens < MIN_TOKENS) return false
        val lastMessageAt = input.lastMessageAtMs ?: return false
        return input.nowMs - lastMessageAt >= offerIdleMs(policy.cacheTtlMs)
    }
}
