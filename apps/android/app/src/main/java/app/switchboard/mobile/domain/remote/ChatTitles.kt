package app.switchboard.mobile.domain.remote

import app.switchboard.mobile.protocol.JsonArray
import app.switchboard.mobile.protocol.JsonBoolean
import app.switchboard.mobile.protocol.JsonObject
import app.switchboard.mobile.protocol.JsonString

/**
 * What a chat is called now, as the backend broadcasts it
 * (`app:conversation-titled`, src/shared/chat-titles.ts).
 *
 * The title an accepted turn reports is the title as of that turn, and the
 * event stream is replayed after a reconnect, so a replayed turn can carry a
 * title a rename has since replaced. This broadcast is sent at the moment of
 * the change and says what the chat is called now, so the last one wins and a
 * replay of the older ones ends on the current title.
 */
object ChatTitles {
    /** `source`: where the title came from. A value this build does not know reads as `seed`. */
    enum class Source { Seed, Auto, User }

    data class Event(
        val conversationId: String,
        val title: String,
        val source: Source,
        /** A model is writing this chat's title; its row shows what it has, dimmed. */
        val pending: Boolean,
    )

    /** A broadcast's arguments: the event object first. Null when it names no chat. */
    fun eventOf(args: JsonArray): Event? {
        val raw = args.values.firstOrNull() as? JsonObject ?: return null
        val id = (raw.values["conversationId"] as? JsonString)?.value?.takeIf(String::isNotBlank) ?: return null
        val title = (raw.values["title"] as? JsonString)?.value ?: return null
        return Event(id, title, sourceOf(raw.values["source"]), (raw.values["pending"] as? JsonBoolean)?.value == true)
    }

    private fun sourceOf(value: Any?): Source = when ((value as? JsonString)?.value) {
        "auto" -> Source.Auto
        "user" -> Source.User
        else -> Source.Seed
    }
}
