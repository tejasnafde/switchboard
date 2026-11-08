package app.switchboard.mobile.data.remote

import app.switchboard.mobile.domain.remote.ChatTitles
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.update

/**
 * What each chat is called now, per machine, from `app:conversation-titled`.
 *
 * A screen is opened with the title its list read and cannot read it again, so
 * a chat named by its first turn, renamed on another client, or named by a
 * model would keep the old name on screen. The broadcast says what the chat is
 * called at the moment it is sent, so the last one wins; nothing here compares
 * times, and a replay of older broadcasts ends on the current title.
 *
 * Runtime only: a list read is the source on a cold start.
 */
class ChatTitleStore {
    data class Title(val text: String, val pending: Boolean)

    private val titles = MutableStateFlow<Map<String, Map<String, Title>>>(emptyMap())
    val state: StateFlow<Map<String, Map<String, Title>>> = titles

    fun applyEvent(connectionId: String, event: ChatTitles.Event) {
        val entry = Title(event.title, event.pending)
        titles.update { all -> all + (connectionId to (all[connectionId].orEmpty() + (event.conversationId to entry))) }
    }

    /** The machine was unpaired, or its chats are no longer this app's concern. */
    fun forget(connectionId: String) {
        titles.update { all -> if (connectionId in all) all - connectionId else all }
    }

    fun titleOf(connectionId: String, conversationId: String): Title? = titles.value[connectionId]?.get(conversationId)
}
