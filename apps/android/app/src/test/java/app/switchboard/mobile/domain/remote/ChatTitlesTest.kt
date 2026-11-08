package app.switchboard.mobile.domain.remote

import app.switchboard.mobile.data.remote.ChatTitleStore
import app.switchboard.mobile.protocol.JsonArray
import app.switchboard.mobile.protocol.JsonBoolean
import app.switchboard.mobile.protocol.JsonObject
import app.switchboard.mobile.protocol.JsonString
import app.switchboard.mobile.protocol.JsonValue
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

class ChatTitlesTest {
    @Test
    fun `a broadcast names the chat, its title, where it came from and whether one is being written`() {
        val event = ChatTitles.eventOf(
            args(
                "conversationId" to JsonString("agent_1"),
                "title" to JsonString("Fix the sync jitter"),
                "source" to JsonString("auto"),
                "pending" to JsonBoolean(true),
            ),
        )

        assertEquals(ChatTitles.Event("agent_1", "Fix the sync jitter", ChatTitles.Source.Auto, true), event)
    }

    @Test
    fun `a source this build does not know reads as a seed, and pending only when it says so`() {
        val event = ChatTitles.eventOf(
            args("conversationId" to JsonString("agent_1"), "title" to JsonString("x"), "source" to JsonString("model")),
        )

        assertEquals(ChatTitles.Source.Seed, event?.source)
        assertEquals(false, event?.pending)
    }

    @Test
    fun `a broadcast that names no chat or no title is dropped`() {
        assertNull(ChatTitles.eventOf(JsonArray(emptyList())))
        assertNull(ChatTitles.eventOf(args("title" to JsonString("x"))))
        assertNull(ChatTitles.eventOf(args("conversationId" to JsonString("  "), "title" to JsonString("x"))))
        assertNull(ChatTitles.eventOf(args("conversationId" to JsonString("agent_1"))))
    }

    @Test
    fun `the last broadcast is what the chat is called, and an unpaired machine is forgotten`() {
        val store = ChatTitleStore()
        store.applyEvent("mac", ChatTitles.Event("agent_1", "Fix the sync jitter", ChatTitles.Source.Auto, false))
        store.applyEvent("mac", ChatTitles.Event("agent_1", "Sync work", ChatTitles.Source.User, false))
        assertEquals(ChatTitleStore.Title("Sync work", false), store.titleOf("mac", "agent_1"))

        // Another machine's chat of the same id is its own.
        store.applyEvent("vm", ChatTitles.Event("agent_1", "Other", ChatTitles.Source.Seed, true))
        assertEquals(ChatTitleStore.Title("Other", true), store.titleOf("vm", "agent_1"))

        store.forget("mac")
        assertNull(store.titleOf("mac", "agent_1"))
        assertEquals(ChatTitleStore.Title("Other", true), store.titleOf("vm", "agent_1"))
    }

    @Test
    fun `opening a chat drops the report it heard while that chat was closed`() {
        val store = ChatTitleStore()
        store.applyEvent("mac", ChatTitles.Event("agent_1", "Fix the sync jitter", ChatTitles.Source.Auto, false))
        store.applyEvent("mac", ChatTitles.Event("agent_2", "Other chat", ChatTitles.Source.Auto, false))

        store.forgetChat("mac", "agent_1")

        assertNull(store.titleOf("mac", "agent_1"))
        // Only that chat: the rest of the machine's reports stand.
        assertEquals(ChatTitleStore.Title("Other chat", false), store.titleOf("mac", "agent_2"))
    }

    private fun args(vararg fields: Pair<String, JsonValue>) = JsonArray(listOf(JsonObject(linkedMapOf(*fields))))
}
