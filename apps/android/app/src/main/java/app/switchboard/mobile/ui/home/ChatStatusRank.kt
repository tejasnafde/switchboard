package app.switchboard.mobile.ui.home

import app.switchboard.mobile.ui.browse.BrowseThreadAttention

/**
 * One status vocabulary and one order for every chat list: Home Recents, the
 * project chat list and a search in it. An open card comes first, then a
 * failure (it needs the user and running work does not), then a running turn.
 * An idle chat ranks last whatever its unread count, so an unread chat never
 * reads as a finished one.
 */
object ChatStatusRank {
    fun of(status: HomeRecentStatus?): Int = when (status) {
        HomeRecentStatus.Approval -> 4
        HomeRecentStatus.Input, HomeRecentStatus.Plan -> 3
        HomeRecentStatus.Failed -> 2
        HomeRecentStatus.Working -> 1
        null -> 0
    }

    /** A list row's live status string and its open cards, read as one status. */
    fun from(status: String?, attention: BrowseThreadAttention): HomeRecentStatus? = when (attention) {
        BrowseThreadAttention.Approval -> HomeRecentStatus.Approval
        BrowseThreadAttention.Input -> HomeRecentStatus.Input
        BrowseThreadAttention.Plan -> HomeRecentStatus.Plan
        BrowseThreadAttention.None, BrowseThreadAttention.Unknown -> fromStatus(status)
    }

    fun fromStatus(status: String?): HomeRecentStatus? = when (status?.lowercase()) {
        "error", "failed" -> HomeRecentStatus.Failed
        "running", "thinking", "streaming", "working", "connecting", "retrying" -> HomeRecentStatus.Working
        else -> null
    }
}
