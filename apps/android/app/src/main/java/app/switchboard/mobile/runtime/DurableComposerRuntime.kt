package app.switchboard.mobile.runtime

import app.switchboard.mobile.data.composer.ComposerAttachmentStageResult
import app.switchboard.mobile.data.composer.ComposerDraftCoordinator
import app.switchboard.mobile.data.composer.ComposerDraftMutation
import app.switchboard.mobile.data.composer.ComposerFileUploader
import app.switchboard.mobile.data.composer.ComposerUploadResult
import app.switchboard.mobile.data.outbox.OutboxRuntime
import app.switchboard.mobile.domain.composer.ComposerAttachment
import app.switchboard.mobile.domain.composer.ComposerDraft
import app.switchboard.mobile.domain.composer.ComposerDraftKey
import app.switchboard.mobile.domain.composer.ComposerFiles
import app.switchboard.mobile.domain.composer.ComposerImageSource
import app.switchboard.mobile.domain.outbox.AttachmentDraft
import app.switchboard.mobile.domain.outbox.EnqueueResult
import app.switchboard.mobile.domain.outbox.OutgoingTurnDraft
import app.switchboard.mobile.domain.outbox.QueuedTurn
import app.switchboard.mobile.domain.outbox.StagedAttachment
import app.switchboard.mobile.ui.thread.ThreadPresenter
import java.io.Closeable
import java.util.UUID
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.ExecutorService
import java.util.concurrent.Executors
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.update

class DurableComposerRuntime(
    private val coordinator: ComposerDraftCoordinator,
    private val outbox: OutboxRuntime,
    private val worker: ExecutorService = Executors.newSingleThreadExecutor { task ->
        Thread(task, "switchboard-composer").apply { isDaemon = true }
    },
) : Closeable {
    val drafts = coordinator.drafts
    val queuedTurns: StateFlow<List<QueuedTurn>> = outbox.state
    private val mutableErrors = MutableStateFlow<Map<ComposerDraftKey, String>>(emptyMap())
    val errors = mutableErrors.asStateFlow()
    private val mutableUploads = MutableStateFlow<Map<ComposerDraftKey, List<String>>>(emptyMap())

    /** Names of the files each draft is still uploading; its send waits until they land. */
    val uploads = mutableUploads.asStateFlow()
    private val pending = MutableStateFlow<Map<ComposerDraftKey, Int>>(emptyMap())

    /** Drafts whose error says what was not attached: it stays while the user types. */
    private val refusals = ConcurrentHashMap.newKeySet<ComposerDraftKey>()

    // Worker only.
    private val waitingUploads = ArrayDeque<() -> Unit>()
    private var uploadRunning = false

    fun hydrate() {
        worker.execute { coordinator.hydrate() }
    }

    fun save(draft: ComposerDraft) = edit(draft.key) { coordinator.save(draft) }

    fun saveText(draft: ComposerDraft, added: List<ComposerAttachment> = emptyList()) =
        edit(draft.key) { coordinator.saveText(draft, added) }

    /**
     * Attaches picked files: images are shrunk into draft storage one at a
     * time, other files are uploaded when [uploader] is set (the backend has
     * `attachment_upload_v1`) and refused otherwise. An image that cannot go
     * inside the message is uploaded as a file too. Every picked name is in
     * [uploads] from the tap on. Each refusal is one line in the composer's
     * error area.
     */
    fun addAttachments(key: ComposerDraftKey, sources: List<ComposerImageSource>, uploader: ComposerFileUploader?) {
        holdSend(key)
        val intake = ComposerFiles.sort(sources, uploads = uploader != null)
        intake.images.forEach { listUpload(key, it.displayName) }
        worker.execute {
            clearError(key)
            intake.refused.forEach { refuse(key, it) }
            if (uploader != null) intake.files.forEach { uploadFile(key, it, uploader) }
        }
        addNextImage(key, intake.images, 0, uploader)
    }

    /** One image per worker task, so typing and removing are saved between two images. */
    private fun addNextImage(
        key: ComposerDraftKey,
        images: List<ComposerImageSource>,
        index: Int,
        uploader: ComposerFileUploader?,
    ): Unit = worker.execute {
        val source = images.getOrNull(index) ?: return@execute releaseSend(key)
        try {
            when (val added = coordinator.addImages(key, listOf(source), imagesLeft = images.size - index)) {
                ComposerDraftMutation.Success -> Unit
                is ComposerDraftMutation.Failure -> refuse(key, added.reason)
                is ComposerDraftMutation.PartlyAdded ->
                    if (uploader != null && added.tooBig.isNotEmpty()) uploadFile(key, source, uploader) else refuse(key, added.reason)
            }
        } finally {
            unlistUpload(key, source.displayName)
            addNextImage(key, images, index + 1, uploader)
        }
    }

    /** Worker only. */
    private fun uploadFile(key: ComposerDraftKey, source: ComposerImageSource, uploader: ComposerFileUploader) {
        val size = source.sizeBytes
        if (size != null && size > ComposerFiles.MAX_UPLOAD_BYTES) {
            return refuse(key, ComposerFiles.tooLarge(source.displayName, size))
        }
        trackUpload(key, source.displayName, { done -> uploader.upload(source, done) }) { result ->
            when (result) {
                is ComposerUploadResult.Refused -> refuse(key, result.line)
                is ComposerUploadResult.Uploaded -> saveUploaded(key, result)?.let { refuse(key, it) }
            }
        }
    }

    /**
     * Attaches a large paste as `pasted-text-N.txt`. [onFailed] gets the
     * reason when it is not saved and returns true when its screen put the
     * text back; when the screen is gone, the stored draft gets it instead.
     */
    fun attachPastedText(
        key: ComposerDraftKey,
        paste: ComposerFiles.LargePaste,
        uploader: ComposerFileUploader,
        onFailed: (String) -> Boolean,
    ) {
        holdSend(key)
        worker.execute {
            try {
                val labels = drafts.value[key]?.attachments.orEmpty().map(ComposerAttachment::displayName)
                val name = ComposerFiles.nextPastedTextName(labels + uploads.value[key].orEmpty())
                trackUpload(key, name, { done -> uploader.uploadText(name, paste.inserted, done) }) { result ->
                    val reason = when (result) {
                        is ComposerUploadResult.Refused -> result.line
                        is ComposerUploadResult.Uploaded -> saveUploaded(key, result)
                    }
                    if (reason != null && !onFailed(reason)) restorePaste(key, paste, reason)
                }
            } finally {
                releaseSend(key)
            }
        }
    }

    /**
     * True while a pick or a paste for [key] is not yet in its draft. It is
     * set before the worker runs, so a send tapped right after a pick waits.
     */
    fun uploading(key: ComposerDraftKey): Boolean =
        (pending.value[key] ?: 0) > 0 || !uploads.value[key].isNullOrEmpty()

    private fun holdSend(key: ComposerDraftKey) = pending.update { it + (key to (it[key] ?: 0) + 1) }

    private fun releaseSend(key: ComposerDraftKey) = pending.update {
        val left = (it[key] ?: 1) - 1
        if (left <= 0) it - key else it + (key to left)
    }

    /** Puts a refused paste back into the newest stored draft, at its place. */
    private fun restorePaste(key: ComposerDraftKey, paste: ComposerFiles.LargePaste, reason: String) {
        val stored = drafts.value[key] ?: ComposerDraft(key)
        val saved = coordinator.saveText(stored.copy(text = paste.restore(stored.text)))
        recordError(key, (saved as? ComposerDraftMutation.Failure)?.reason ?: reason)
    }

    /** Saves an uploaded file into the draft; the reason when it could not be saved. */
    private fun saveUploaded(key: ComposerDraftKey, result: ComposerUploadResult.Uploaded): String? {
        val attachment = ComposerFiles.attachment(UUID.randomUUID().toString(), result.file)
        return (coordinator.addUploaded(key, listOf(attachment)) as? ComposerDraftMutation.Failure)?.reason
    }

    /** Keeps the refusals of the same pick: each file is one line. */
    private fun refuse(key: ComposerDraftKey, line: String) {
        recordError(key, listOfNotNull(errors.value[key], line).joinToString("\n"))
        refusals += key
    }

    private fun listUpload(key: ComposerDraftKey, name: String) =
        mutableUploads.update { it + (key to it[key].orEmpty() + name) }

    private fun unlistUpload(key: ComposerDraftKey, name: String) = mutableUploads.update {
        val left = it[key].orEmpty() - name
        if (left.isEmpty()) it - key else it + (key to left)
    }

    /**
     * Lists [name] in [uploads] until [handle] has run on the worker, so a send
     * never sees the upload done without its file. A throwing uploader is a refusal.
     * Uploads run one at a time: each carries up to 10 MiB as base64, and two
     * queued together can overflow the socket's 16 MiB send buffer.
     */
    private fun trackUpload(
        key: ComposerDraftKey,
        name: String,
        upload: ((ComposerUploadResult) -> Unit) -> Unit,
        handle: (ComposerUploadResult) -> Unit,
    ) {
        listUpload(key, name)
        val done = { result: ComposerUploadResult ->
            worker.execute {
                try {
                    handle(result)
                } finally {
                    unlistUpload(key, name)
                    uploadRunning = false
                    startNextUpload()
                }
            }
        }
        waitingUploads.addLast {
            try {
                upload(done)
            } catch (_: RuntimeException) {
                done(ComposerUploadResult.Refused(ComposerFiles.refusal(name, "It could not be saved.")))
            }
        }
        startNextUpload()
    }

    /** Worker only. */
    private fun startNextUpload() {
        if (uploadRunning) return
        val next = waitingUploads.removeFirstOrNull() ?: return
        uploadRunning = true
        next()
    }

    fun removeImage(key: ComposerDraftKey, attachmentId: String) =
        mutate(key) { coordinator.removeImage(key, attachmentId) }

    fun beginEdit(key: ComposerDraftKey, origin: String) {
        worker.execute {
            // A file still uploading would land in the edited message.
            if (uploading(key)) {
                recordError(key, "Wait for the attachments to finish uploading, then edit the queued message")
                return@execute
            }
            val turn = outbox.beginEdit(origin)
            if (turn == null || turn.connectionId != key.connectionId || turn.threadId != key.threadId) {
                if (turn != null) outbox.setEditing(origin, false)
                recordError(key, "Queued message is no longer available")
                return@execute
            }
            val result = coordinator.replaceWithImages(
                draft = ComposerDraft(
                    key = key,
                    text = turn.text,
                    runtimeMode = turn.runtimeMode,
                    editingOrigin = turn.origin,
                ),
                sources = turn.attachments.mapIndexed { index, attachment ->
                    ComposerImageSource(
                        contentUri = "",
                        mimeType = attachment.mimeType,
                        displayName = "Image ${index + 1}",
                        privateSourcePath = attachment.privateUri,
                    )
                },
            )
            if (result is ComposerDraftMutation.Failure) outbox.setEditing(origin, false)
            recordResult(key, result)
        }
    }

    /** Copies a withdrawn turn's images back into draft storage, on the caller's thread. */
    fun restageImages(
        attachments: List<StagedAttachment>,
        existing: List<ComposerAttachment>,
    ): ComposerAttachmentStageResult = coordinator.stageImages(
        sources = attachments.mapIndexed { index, attachment ->
            ComposerImageSource(
                contentUri = "",
                mimeType = attachment.mimeType,
                displayName = "Image ${existing.size + index + 1}",
                privateSourcePath = attachment.privateUri,
            )
        },
        existing = existing,
    )

    fun retry(origin: String) {
        worker.execute { outbox.retry(origin) }
    }

    fun dismiss(origin: String) {
        worker.execute { outbox.dismiss(origin) }
    }

    /**
     * A one-tap action's own turn (the compaction-offer banner's "Compact"),
     * sent through the same durable outbox as an ordinary send. Mirrors
     * `send(textOverride)` in ThreadScreen.tsx: it does not touch the saved
     * draft or its attachments, so the text the user was composing survives.
     */
    fun submitText(key: ComposerDraftKey, text: String, runtimeMode: String?) {
        worker.execute {
            val outgoing = OutgoingTurnDraft(
                connectionId = key.connectionId,
                threadId = key.threadId,
                text = text.trim(),
                attachments = emptyList(),
                runtimeMode = runtimeMode,
                createdAtMs = System.currentTimeMillis(),
            )
            when (val result = outbox.enqueue(outgoing)) {
                is EnqueueResult.AttachmentFailure -> recordError(key, result.reason)
                is EnqueueResult.StorageFailure -> recordError(key, result.reason)
                is EnqueueResult.Durable -> clearError(key)
            }
        }
    }

    fun submitSavedDraft(key: ComposerDraftKey) {
        worker.execute {
            val draft = drafts.value[key] ?: return@execute
            if (!uploads.value[key].isNullOrEmpty()) return@execute
            val result = enqueue(draft)
            if (result is EnqueueResult.Durable) recordResult(key, coordinator.clear(key))
            if (result is EnqueueResult.AttachmentFailure) recordError(key, result.reason)
            if (result is EnqueueResult.StorageFailure) recordError(key, result.reason)
        }
    }

    /**
     * Sends the saved draft of [from] as a turn in [to] (a moved chat's copy on
     * the machine that holds it now), then clears [from]. Runs on the worker
     * after every queued edit of [from], so the last keystroke goes too.
     */
    fun submitSavedDraftTo(from: ComposerDraftKey, to: ComposerDraftKey) {
        worker.execute {
            val draft = drafts.value[from] ?: return@execute
            if (!uploads.value[from].isNullOrEmpty()) return@execute
            if (draft.text.isBlank() && draft.attachments.isEmpty()) return@execute
            val result = enqueue(draft.copy(key = to, editingOrigin = null))
            if (result is EnqueueResult.Durable) recordResult(from, coordinator.clear(from))
            if (result is EnqueueResult.AttachmentFailure) recordError(from, result.reason)
            if (result is EnqueueResult.StorageFailure) recordError(from, result.reason)
        }
    }

    fun clearBlocking(key: ComposerDraftKey): Boolean = try {
        val result = worker.submit<ComposerDraftMutation> { coordinator.clear(key) }.get()
        recordResult(key, result)
        result is ComposerDraftMutation.Success
    } catch (exception: Exception) {
        recordError(key, exception.message ?: "Saved draft could not be cleared")
        false
    }

    /** Adds [text] below what the draft holds. It is saved on return, so a chat opened next shows it. */
    fun appendTextBlocking(key: ComposerDraftKey, text: String): Boolean = try {
        val result = worker.submit<ComposerDraftMutation> {
            val stored = drafts.value[key] ?: ComposerDraft(key)
            coordinator.saveText(stored.copy(text = ThreadPresenter.draftWithFollowUp(stored.text, text)))
        }.get()
        recordResult(key, result)
        result is ComposerDraftMutation.Success
    } catch (exception: Exception) {
        recordError(key, "The shared text could not be added")
        false
    }

    override fun close() {
        worker.shutdownNow()
    }

    private fun mutate(key: ComposerDraftKey, operation: () -> ComposerDraftMutation) {
        worker.execute { recordResult(key, operation()) }
    }

    /** A text or mode edit: it leaves a refusal the user has not read yet. */
    private fun edit(key: ComposerDraftKey, operation: () -> ComposerDraftMutation) {
        worker.execute {
            val result = operation()
            if (result != ComposerDraftMutation.Success || key !in refusals) recordResult(key, result)
        }
    }

    private fun enqueue(draft: ComposerDraft): EnqueueResult {
        val outgoing = OutgoingTurnDraft(
            connectionId = draft.key.connectionId,
            threadId = draft.key.threadId,
            text = draft.text.trim(),
            attachments = draft.attachments.map { attachment ->
                AttachmentDraft(
                    sourceUri = "",
                    mimeType = attachment.mimeType,
                    privateSourcePath = attachment.privateUri,
                )
            },
            runtimeMode = draft.runtimeMode,
            createdAtMs = System.currentTimeMillis(),
        )
        return draft.editingOrigin?.let { outbox.replace(it, outgoing) } ?: outbox.enqueue(outgoing)
    }

    private fun recordResult(key: ComposerDraftKey, result: ComposerDraftMutation) {
        when (result) {
            ComposerDraftMutation.Success -> clearError(key)
            is ComposerDraftMutation.Failure -> recordError(key, result.reason)
            is ComposerDraftMutation.PartlyAdded -> recordError(key, result.reason)
        }
    }

    private fun clearError(key: ComposerDraftKey) {
        refusals -= key
        mutableErrors.value = mutableErrors.value - key
    }

    private fun recordError(key: ComposerDraftKey, message: String) {
        refusals -= key
        mutableErrors.value = mutableErrors.value + (key to message)
    }
}
