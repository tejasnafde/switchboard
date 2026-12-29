package app.switchboard.mobile.data.remote

import app.switchboard.mobile.domain.remote.RemoteOutcome
import app.switchboard.mobile.domain.remote.RemoteResponse
import app.switchboard.mobile.platform.protocol.RequestSubmission
import app.switchboard.mobile.protocol.JsonObject
import app.switchboard.mobile.protocol.JsonString
import app.switchboard.mobile.protocol.JsonValue
import java.util.concurrent.atomic.AtomicBoolean
import kotlin.coroutines.resume
import kotlinx.coroutines.suspendCancellableCoroutine

/** `ReplyImageAnswer` in shared/reply-images.ts: a [url] is left out when the file still has the version asked with. */
data class ReplyImageAnswer(val version: String?, val url: String?, val problem: String?) {
    companion object {
        fun decode(value: JsonValue?): ReplyImageAnswer {
            fun text(name: String) = ((value as? JsonObject)?.values?.get(name) as? JsonString)?.value
            return ReplyImageAnswer(text("version"), text("url"), text("problem"))
        }
    }
}

interface ReplyImageRemote {
    fun loadReplyImage(
        threadId: String,
        path: String,
        version: String?,
        callback: (RemoteResponse<ReplyImageAnswer>) -> Unit,
    ): RequestSubmission
}

/** A picture's data URL, or the line that says why there is none. */
data class ReplyImage(val url: String?, val problem: String? = null, val canRetry: Boolean = false)

/** The picture files a chat's replies point at. Keeps the last few, and shows a kept one only while it is current. */
class ReplyImages(private val threadId: String, private val remote: ReplyImageRemote) {
    private val kept = object : LinkedHashMap<String, Pair<String, String>>(8, 0.75f, true) {
        override fun removeEldestEntry(eldest: MutableMap.MutableEntry<String, Pair<String, String>>?) = size > 8
    }

    /** The picture as last loaded, to draw at once while [load] checks it. */
    fun peek(path: String): String? = synchronized(kept) { kept[path]?.second }

    suspend fun load(name: String, path: String): ReplyImage {
        val held = synchronized(kept) { kept[path] }
        val answer = ask(path, held?.first)
        val version = answer?.version
        val url = answer?.url ?: held?.second?.takeIf { version != null && version == held.first }
        if (version == null || url == null) {
            synchronized(kept) { kept.remove(path) }
            return ReplyImage(null, problemText(name, answer?.problem), canRetry = answer?.problem == null)
        }
        synchronized(kept) { kept[path] = version to url }
        return ReplyImage(url)
    }

    private suspend fun ask(path: String, version: String?): ReplyImageAnswer? = suspendCancellableCoroutine { continuation ->
        // A rejected submission may never call back, so whichever answers first counts.
        val answered = AtomicBoolean(false)
        val done = { value: ReplyImageAnswer? -> if (answered.compareAndSet(false, true)) continuation.resume(value) }
        val submission = remote.loadReplyImage(threadId, path, version) {
            done((it.outcome as? RemoteOutcome.Success)?.value)
        }
        if (submission is RequestSubmission.Rejected) done(null)
    }

    companion object {
        const val CAPABILITY = "reply_images_v1"

        /** Same lines as `replyImageProblemText` in shared/reply-images.ts. */
        fun problemText(name: String, problem: String?): String = when (problem) {
            "missing" -> "$name is not on the computer any more"
            "too-large" -> "$name is too large to show here"
            "not-image" -> "$name is not a picture this app can show"
            else -> "$name did not load"
        }
    }
}
