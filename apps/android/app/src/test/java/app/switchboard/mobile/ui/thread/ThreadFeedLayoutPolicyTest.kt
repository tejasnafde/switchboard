package app.switchboard.mobile.ui.thread

import org.junit.Assert.assertEquals
import org.junit.Test

class ThreadFeedLayoutPolicyTest {
    @Test
    fun `reverse layout declares newest row first`() {
        val chronological = listOf("oldest", "middle", "newest")

        assertEquals(
            listOf("newest", "middle", "oldest"),
            ThreadFeedLayoutPolicy.declarationOrder(chronological),
        )
    }

    @Test
    fun `reverse layout preserves an empty feed`() {
        assertEquals(
            emptyList<String>(),
            ThreadFeedLayoutPolicy.declarationOrder(emptyList<String>()),
        )
    }

    @Test
    fun `a repeated row key still gives every row its own list key`() {
        val keys = ThreadFeedLayoutPolicy.listKeys(listOf("remote_a", "h-1", "remote_a", "remote_a#2"))

        assertEquals(listOf("feed:remote_a", "feed:h-1", "feed:remote_a#2", "feed:remote_a#2#2"), keys)
        assertEquals(keys.size, keys.toSet().size)
    }
}
