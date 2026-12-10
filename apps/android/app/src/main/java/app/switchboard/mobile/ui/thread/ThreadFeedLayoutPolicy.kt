package app.switchboard.mobile.ui.thread

object ThreadFeedLayoutPolicy {
    fun <T> declarationOrder(chronological: List<T>): List<T> = chronological.asReversed()

    /**
     * One LazyColumn key per row. A repeated key throws and kills the app, so a
     * repeat, which the store should never hold, gets `#n` instead.
     */
    fun listKeys(keys: List<String>): List<String> {
        val used = HashSet<String>()
        return keys.map { key ->
            var candidate = "feed:$key"
            var n = 1
            while (!used.add(candidate)) candidate = "feed:$key#${++n}"
            candidate
        }
    }
}
