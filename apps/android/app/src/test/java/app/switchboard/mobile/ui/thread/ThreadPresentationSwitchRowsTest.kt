package app.switchboard.mobile.ui.thread

import app.switchboard.mobile.data.thread.ThreadState
import app.switchboard.mobile.domain.thread.FeedItem
import app.switchboard.mobile.domain.thread.SystemMarkers
import app.switchboard.mobile.protocol.JsonObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

/** The thread timeline folds switch markers the way tests/fixtures/switch-row-cases.json says. */
class ThreadPresentationSwitchRowsTest {
    private fun marker(id: String, text: String) =
        FeedItem.RawNotice(id, SystemMarkers.ROW_EVENT_TYPE, text, JsonObject(linkedMapOf()))

    private fun notices(feed: List<FeedItem>, provider: String? = null): List<ThreadRowPresentation.Notice> {
        val thread = ThreadState(feed = feed, provider = provider)
        val content = ThreadPresenter.present(ThreadLoadState.Ready(thread)) as ThreadPresentation.Content
        return content.rows.filterIsInstance<ThreadRowPresentation.Notice>()
    }

    @Test
    fun `three markers before a user message show as one row`() {
        val rows = notices(
            listOf(
                FeedItem.User("u1", "hi", 1),
                marker("m1", "[[sb:agent-switched]] Codex → Claude Code"),
                marker("m2", "[[sb:instance-rotated]] previous instance → Tejas"),
                marker("m3", "[[sb:context-handoff]] Codex → Claude Code"),
                FeedItem.User("u2", "next", 2),
            ),
        )
        assertEquals(1, rows.size)
        assertEquals("m3", rows[0].key)
        assertEquals(
            "⇄ Switched to Claude Code · Tejas (from Codex) · earlier chat sent as context",
            rows[0].title,
        )
        assertEquals("", rows[0].body)
    }

    @Test
    fun `markers after the last user message show nothing`() {
        val rows = notices(
            listOf(
                FeedItem.User("u1", "hi", 1),
                marker("m1", "[[sb:agent-switched]] Codex → Claude Code"),
                marker("m2", "[[sb:instance-rotated]] claude-work → claude-tejas"),
            ),
            provider = "claude",
        )
        assertTrue(rows.isEmpty())
    }

    private fun hint(feed: List<FeedItem>, provider: String?, instanceId: String?, instanceName: String?): String? {
        val thread = ThreadState(feed = feed, provider = provider, instanceId = instanceId, instanceName = instanceName)
        return (ThreadPresenter.present(ThreadLoadState.Ready(thread)) as ThreadPresentation.Content).switchHint
    }

    @Test
    fun `a pending agent switch names the agent, the account and the replay`() {
        val feed = listOf(FeedItem.User("u1", "hi", 1), marker("m1", "[[sb:agent-switched]] Codex → Claude Code"))
        assertEquals(
            "⇄ Next message goes to Claude Code · Tejas, with this chat as context",
            hint(feed, "claude", "claude-tejas", "Tejas"),
        )
    }

    @Test
    fun `a pending account switch has no replay text, and a sent one no hint`() {
        val pending = listOf(FeedItem.User("u1", "hi", 1), marker("m1", "[[sb:instance-rotated]] Work → claude-tejas"))
        assertEquals("⇄ Next message goes to Claude Code · Tejas", hint(pending, "claude", "claude-tejas", "Tejas"))
        assertEquals(null, hint(pending + FeedItem.User("u2", "next", 2), "claude", "claude-tejas", "Tejas"))
    }
}
