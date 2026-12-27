package app.switchboard.mobile.platform.share

import android.content.ContentResolver
import android.content.Context
import android.content.Intent
import android.net.Uri
import androidx.core.content.FileProvider
import androidx.core.content.IntentCompat
import app.switchboard.mobile.domain.composer.ComposerFiles
import app.switchboard.mobile.domain.composer.ComposerImageSource
import app.switchboard.mobile.platform.log.SbLog
import app.switchboard.mobile.platform.outbox.composerSource
import java.io.File
import java.io.InputStream
import java.io.ObjectInputStream
import java.io.ObjectOutputStream
import java.io.Serializable
import java.util.UUID
import kotlin.concurrent.thread
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow

/** One shared file, copied into this app's storage as [file]. [name] is the sender's: shown, never a path. */
data class SharedItem(val file: String, val name: String, val mimeType: String?, val sizeBytes: Long) : Serializable {
    private companion object {
        const val serialVersionUID = 1L
    }
}

/** What another app shared, waiting for the user to pick a chat. */
data class SharedContent(
    val id: String,
    val text: String? = null,
    val items: List<SharedItem> = emptyList(),
    /** One line per item that was not taken. */
    val refused: List<String> = emptyList(),
    /** The items are still being copied. */
    val loading: Boolean = false,
) : Serializable {
    val isEmpty: Boolean get() = text == null && items.isEmpty()

    private companion object {
        const val serialVersionUID = 1L
    }
}

/**
 * Holds what another app sent through the share sheet until a chat takes it.
 * Any app can send these intents, so only `content:` streams of other apps are
 * read, each up to a size limit, and copied while the sender's grant is valid.
 * The copies and [MANIFEST] are on disk, so a waiting share survives the
 * process. [take] hands it out once.
 */
class ShareInbox(
    private val context: Context,
    private val copyOn: (() -> Unit) -> Unit = { thread(isDaemon = true, name = "switchboard-share", block = it) },
) {
    private val root = File(context.filesDir, DIR)
    private val manifest = File(root, MANIFEST)
    private val mutablePending = MutableStateFlow(load())
    val pending: StateFlow<SharedContent?> = mutablePending.asStateFlow()

    init {
        deleteCopies { it.name != pending.value?.id }
    }

    /**
     * True for a share intent, which nothing else may then read. Its content is
     * taken only on first delivery, not when Android hands the same intent to a
     * [restored] activity or to one reopened from the recent apps list.
     */
    fun onIntent(intent: Intent, restored: Boolean): Boolean {
        if (intent.action != Intent.ACTION_SEND && intent.action != Intent.ACTION_SEND_MULTIPLE) return false
        if (!restored && intent.flags and Intent.FLAG_ACTIVITY_LAUNCHED_FROM_HISTORY == 0) receive(intent)
        return true
    }

    /**
     * Hands the waiting share out and forgets it, so call it once its text is
     * in a draft. Its copies stay for the composer to read.
     */
    @Synchronized
    fun take(): SharedContent? = pending.value?.takeUnless { it.loading }?.also {
        manifest.delete()
        // KEEP_TAKEN_MS counts from here, not from the share.
        File(root, it.id).setLastModified(System.currentTimeMillis())
        mutablePending.value = null
    }

    @Synchronized
    fun discard() {
        val dropped = pending.value ?: return
        manifest.delete()
        mutablePending.value = null
        deleteCopies { it.name == dropped.id }
    }

    /** The copies as the composer's attach path takes them. */
    fun sources(shared: SharedContent): List<ComposerImageSource> = shared.items.map { item ->
        ComposerImageSource(
            contentUri = FileProvider.getUriForFile(
                context,
                ShareImage.authority(context),
                File(File(root, shared.id), item.file),
            ).toString(),
            mimeType = item.mimeType,
            displayName = item.name,
            sizeBytes = item.sizeBytes,
        )
    }

    private fun receive(intent: Intent) {
        val (text, uris) = try {
            textOf(intent) to urisOf(intent)
        } catch (error: RuntimeException) {
            SbLog.w(SCOPE, "a share could not be read: ${error.javaClass.simpleName}")
            null to emptyList()
        }
        val id = UUID.randomUUID().toString()
        synchronized(this) {
            discard()
            // An earlier share's files may still be uploading.
            deleteCopies { it.lastModified() < System.currentTimeMillis() - KEEP_TAKEN_MS }
            mutablePending.value = SharedContent(id, loading = true)
        }
        copyOn {
            val copied = copy(id, text, uris)
            synchronized(this) {
                if (pending.value?.id == id) {
                    save(copied)
                    mutablePending.value = copied
                } else {
                    deleteCopies { it.name == id }
                }
            }
        }
    }

    private fun copy(id: String, text: String?, uris: List<Uri?>): SharedContent {
        val directory = File(root, id).apply { mkdirs() }
        val items = mutableListOf<SharedItem>()
        val refused = mutableListOf<String>()
        var left = MAX_TOTAL_BYTES
        fun add(source: ComposerImageSource, open: () -> InputStream?) {
            val intake = ComposerFiles.sort(listOf(source), uploads = true)
            refused += intake.refused
            if (intake.refused.isNotEmpty()) return
            val limit = minOf(left, if (intake.images.isEmpty()) ComposerFiles.MAX_UPLOAD_BYTES else MAX_IMAGE_BYTES)
            val file = File(directory, items.size.toString())
            val size = try {
                (open() ?: error("no stream")).use { it.copyAtMost(limit, file) }
            } catch (error: Exception) {
                SbLog.w(SCOPE, "a shared item could not be read: ${error.javaClass.simpleName}")
                file.delete()
                refused += ComposerFiles.refusal(source.displayName, "It could not be read.")
                return
            }
            if (size > limit) {
                file.delete()
                refused += if (limit == ComposerFiles.MAX_UPLOAD_BYTES) {
                    ComposerFiles.tooLarge(source.displayName, size)
                } else {
                    ComposerFiles.refusal(source.displayName, "It is too large.")
                }
                return
            }
            left -= size
            items += SharedItem(file.name, source.displayName, source.mimeType, size)
        }
        // Long text goes as a file, as a long paste does.
        val bytes = text?.toByteArray(Charsets.UTF_8)?.takeIf { it.size > ComposerFiles.LARGE_PASTE_BYTES }
        if (bytes != null) {
            add(ComposerImageSource("", "text/plain", LONG_TEXT_NAME, sizeBytes = bytes.size.toLong())) { bytes.inputStream() }
        }
        uris.take(MAX_ITEMS).forEach { uri ->
            if (uri != null && isForeignContent(uri)) {
                val source = try {
                    context.contentResolver.composerSource(uri)
                } catch (error: RuntimeException) {
                    SbLog.w(SCOPE, "a shared item could not be described: ${error.javaClass.simpleName}")
                    ComposerImageSource(uri.toString(), null, UNNAMED)
                }
                add(source.copy(displayName = shownName(source.displayName))) { context.contentResolver.openInputStream(uri) }
            } else {
                refused += ComposerFiles.refusal(UNNAMED, "It could not be read.")
            }
        }
        if (uris.size > MAX_ITEMS) refused += "Only the first $MAX_ITEMS items were taken."
        if (text == null && uris.isEmpty()) refused += NOTHING_SHARED
        return SharedContent(id, text.takeIf { bytes == null }, items, refused.distinct())
    }

    /** This app's own provider is refused: a sender could name this app's private files with it. */
    private fun isForeignContent(uri: Uri): Boolean =
        uri.scheme == ContentResolver.SCHEME_CONTENT &&
            // A user id can stand before the authority: `content://0@authority/...`.
            uri.authority?.substringAfterLast('@')?.startsWith("${context.packageName}.") == false

    private fun save(shared: SharedContent) {
        try {
            root.mkdirs()
            ObjectOutputStream(manifest.outputStream()).use { it.writeObject(shared) }
        } catch (error: Exception) {
            SbLog.w(SCOPE, "a share could not be saved: ${error.javaClass.simpleName}")
        }
    }

    private fun load(): SharedContent? {
        if (!manifest.exists()) return null
        return try {
            ObjectInputStream(manifest.inputStream()).use { it.readObject() as SharedContent }
        } catch (error: Exception) {
            SbLog.w(SCOPE, "a saved share could not be read: ${error.javaClass.simpleName}")
            manifest.delete()
            null
        }
    }

    private fun deleteCopies(which: (File) -> Boolean) {
        root.listFiles { file -> file.isDirectory && which(file) }?.forEach { it.deleteRecursively() }
    }

    companion object {
        /** Under filesDir, and a path of the FileProvider (`res/xml/file_paths.xml`). */
        const val DIR = "incoming-share"
        const val NOTHING_SHARED = "The other app sent nothing that can be added to a chat."
        const val LONG_TEXT_NAME = "shared-text.txt"
        const val MAX_ITEMS = 100

        /** An image is shrunk before it is sent, so it may be larger than an uploaded file. */
        const val MAX_IMAGE_BYTES = 50L * 1024 * 1024
        const val MAX_TOTAL_BYTES = 200L * 1024 * 1024
        private const val MANIFEST = "pending"
        private const val KEEP_TAKEN_MS = 60L * 60 * 1000
        private const val UNNAMED = "A shared item"
        private const val SCOPE = "share:inbox"

        /** Several items can carry their texts as a list; the sender's element types are not checked by Android. */
        private fun textOf(intent: Intent): String? {
            val texts: List<*>? = if (intent.action == Intent.ACTION_SEND_MULTIPLE) {
                intent.getCharSequenceArrayListExtra(Intent.EXTRA_TEXT)
            } else {
                null
            }
            return (texts?.filterIsInstance<CharSequence>() ?: listOfNotNull(intent.getCharSequenceExtra(Intent.EXTRA_TEXT)))
                .map(CharSequence::toString)
                .filter(String::isNotBlank)
                .joinToString("\n\n")
                .ifEmpty { null }
        }

        /** Null for an entry that is not a uri: older Android versions do not check the list's types. */
        private fun urisOf(intent: Intent): List<Uri?> {
            val streams: List<*> = if (intent.action == Intent.ACTION_SEND_MULTIPLE) {
                IntentCompat.getParcelableArrayListExtra(intent, Intent.EXTRA_STREAM, Uri::class.java).orEmpty()
            } else {
                listOfNotNull(IntentCompat.getParcelableExtra(intent, Intent.EXTRA_STREAM, Uri::class.java))
            }
            return streams.map { it as? Uri }.distinct()
        }

        private fun shownName(name: String): String =
            name.substringAfterLast('/').filterNot(Char::isISOControl).take(120).ifBlank { UNNAMED }

        /** Copies up to [limit] bytes; a result over [limit] means there were more. */
        private fun InputStream.copyAtMost(limit: Long, file: File): Long {
            var total = 0L
            file.outputStream().use { output ->
                val buffer = ByteArray(DEFAULT_BUFFER_SIZE)
                while (total <= limit) {
                    val read = read(buffer)
                    if (read < 0) break
                    output.write(buffer, 0, read)
                    total += read
                }
            }
            return total
        }
    }
}
