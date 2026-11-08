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

    /**
     * The chat screen opened with a title its list had just read. A report
     * this phone heard while the chat was closed may be older than that, and
     * nothing here can order the two, so it is dropped: a report that arrives
     * after the screen opened is newer by arrival.
     */
    fun forgetChat(connectionId: String, conversationId: String) {
        titles.update { all ->
            val machine = all[connectionId] ?: return@update all
            if (conversationId !in machine) all else all + (connectionId to (machine - conversationId))
        }
    }

    fun titleOf(connectionId: String, conversationId: String): Title? = titles.value[connectionId]?.get(conversationId)
}
