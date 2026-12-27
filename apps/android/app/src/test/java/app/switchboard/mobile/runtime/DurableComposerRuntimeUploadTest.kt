package app.switchboard.mobile.runtime

import app.switchboard.mobile.data.composer.ComposerAttachmentStageResult
import app.switchboard.mobile.data.composer.ComposerAttachmentStager
import app.switchboard.mobile.data.composer.ComposerDraftCoordinator
import app.switchboard.mobile.data.composer.ComposerDraftLoadResult
import app.switchboard.mobile.data.composer.ComposerDraftStorageResult
import app.switchboard.mobile.data.composer.ComposerDraftStore
import app.switchboard.mobile.data.composer.ComposerFileUploader
import app.switchboard.mobile.data.composer.ComposerUploadResult
import app.switchboard.mobile.data.outbox.AttachmentStageResult
import app.switchboard.mobile.data.outbox.AttachmentStager
import app.switchboard.mobile.data.outbox.OutboxImageMaterialization
import app.switchboard.mobile.data.outbox.OutboxLoadResult
import app.switchboard.mobile.data.outbox.OutboxObserver
import app.switchboard.mobile.data.outbox.OutboxRetryScheduler
import app.switchboard.mobile.data.outbox.OutboxRuntime
import app.switchboard.mobile.data.outbox.OutboxStorageResult
import app.switchboard.mobile.data.outbox.OutboxStore
import app.switchboard.mobile.domain.composer.ComposerAttachment
import app.switchboard.mobile.domain.composer.ComposerDraft
import app.switchboard.mobile.domain.composer.ComposerDraftKey
import app.switchboard.mobile.domain.composer.ComposerFiles
import app.switchboard.mobile.domain.composer.ComposerImageSource
import app.switchboard.mobile.domain.composer.UploadedFile
import app.switchboard.mobile.domain.outbox.AttachmentDraft
import app.switchboard.mobile.domain.outbox.QueuedTurn
import app.switchboard.mobile.domain.outbox.StagedAttachment
import java.util.concurrent.CountDownLatch
import java.util.concurrent.Executors
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class DurableComposerRuntimeUploadTest {
    private val key = ComposerDraftKey("mac-a", "thread-a")
    private val worker = Executors.newSingleThreadExecutor()
    private val outboxStore = FakeOutboxStore()
    private val uploader = DeferredUploader()
    private val draftStore = MemoryDraftStore()
    private val images = FakeImages()
    private val runtime = DurableComposerRuntime(
        coordinator = ComposerDraftCoordinator(draftStore, images),
        outbox = OutboxRuntime(
            store = outboxStore,
            attachmentStager = PassThroughStager,
            imageMaterializer = { OutboxImageMaterialization.Success(emptyList()) },
            clients = { null },
            capabilities = { null },
            clock = { 1L },
            scheduler = NoScheduler,
            ids = { "origin-${outboxStore.inserted.size + 1}" },
            observer = SilentObserver,
        ).also { it.onStartupReady() },
        worker = worker,
    )

    @After
    fun tearDown() = runtime.close()

    @Test
    fun `send waits while a file uploads and then carries it`() {
        runtime.save(ComposerDraft(key, text = "read this"))
        runtime.addAttachments(key, listOf(ComposerImageSource("content://spec", "application/pdf", "spec.pdf")), uploader)
        drain()
        assertEquals(listOf("spec.pdf"), runtime.uploads.value[key])

        runtime.submitSavedDraft(key)
        drain()
        assertTrue(outboxStore.inserted.isEmpty())

        uploader.finish(0, "/saved/spec.pdf")
        drain()
        assertNull(runtime.uploads.value[key])
        runtime.submitSavedDraft(key)
        drain()
        val sent = outboxStore.inserted.single()
        assertEquals("read this", sent.text)
        assertEquals("/saved/spec.pdf", ComposerFiles.uploaded(sent.attachments.single().privateUri, sent.attachments.single().mimeType)?.path)
    }

    @Test
    fun `two pastes in flight get different names and upload one at a time`() {
        runtime.attachPastedText(key, paste("first"), uploader) { true }
        runtime.attachPastedText(key, paste("second"), uploader) { true }
        drain()

        assertEquals(listOf("pasted-text-1.txt"), uploader.names)
        assertEquals(listOf("pasted-text-1.txt", "pasted-text-2.txt"), runtime.uploads.value[key])

        uploader.finish(0, "/saved/pasted-text-1.txt")
        drain()
        assertEquals(listOf("pasted-text-1.txt", "pasted-text-2.txt"), uploader.names)
        assertEquals(listOf("pasted-text-2.txt"), runtime.uploads.value[key])
    }

    @Test
    fun `send is held from the pick, before the worker reads it`() {
        val gate = CountDownLatch(1)
        worker.execute { gate.await() }
        runtime.addAttachments(key, listOf(ComposerImageSource("content://spec", "application/pdf", "spec.pdf")), uploader)

        assertTrue(runtime.uploading(key))
        gate.countDown()
        drain()
        assertTrue(runtime.uploading(key))
        uploader.finish(0, "/saved/spec.pdf")
        drain()
        assertFalse(runtime.uploading(key))
    }

    @Test
    fun `a paste that uploads but cannot be saved returns the reason`() {
        val reasons = mutableListOf<String>()
        runtime.attachPastedText(key, paste("text"), uploader) { reasons += it; true }
        drain()

        draftStore.failSave = true
        uploader.finish(0, "/saved/pasted-text-1.txt")
        drain()

        assertEquals(listOf("disk full"), reasons)
        assertFalse(runtime.uploading(key))
    }

    @Test
    fun `a refused paste ends its upload and returns the reason`() {
        val reasons = mutableListOf<String>()
        runtime.attachPastedText(key, paste("text"), uploader) { reasons += it; true }
        drain()

        uploader.refuse(0, "pasted-text-1.txt was not attached: It could not be saved.")
        drain()

        assertEquals(listOf("pasted-text-1.txt was not attached: It could not be saved."), reasons)
        assertNull(runtime.uploads.value[key])
    }

    @Test
    fun `a paste refused after its screen closed goes back into the newest stored draft`() {
        runtime.save(ComposerDraft(key, text = "ab"))
        runtime.attachPastedText(key, ComposerFiles.LargePaste(inserted = "PASTE", kept = "ab", offset = 1), uploader) { false }
        drain()
        runtime.save(ComposerDraft(key, text = "ab newer"))
        drain()

        uploader.refuse(0, "pasted-text-1.txt was not attached: It could not be saved.")
        drain()

        assertEquals("aPASTEb newer", runtime.drafts.value[key]?.text)
        assertEquals("pasted-text-1.txt was not attached: It could not be saved.", runtime.errors.value[key])
    }

    private fun photo(name: String, size: Long? = null) = ComposerImageSource("content://$name", "image/jpeg", name, sizeBytes = size)

    @Test
    fun `picked photos are listed at once and attach one by one with a fair share`() {
        val waiting = mutableListOf<Int>()
        images.onStage = { waiting += runtime.uploads.value[key].orEmpty().size }
        val gate = CountDownLatch(1)
        worker.execute { gate.await() }
        runtime.addAttachments(key, listOf(photo("a"), photo("b"), photo("c")), uploader)
        assertEquals(listOf("a", "b", "c"), runtime.uploads.value[key])
        gate.countDown()
        drain()

        assertEquals(listOf(3, 2, 1), waiting)
        assertEquals(listOf("a" to 3, "b" to 2, "c" to 1), images.calls)
        assertEquals(listOf("a", "b", "c"), runtime.drafts.value[key]?.attachments?.map { it.displayName })
        assertFalse(runtime.uploading(key))
    }

    @Test
    fun `a photo that does not fit in the message goes as a file`() {
        runtime.addAttachments(key, listOf(photo("big.jpg"), photo("b")), uploader)
        drain()
        assertTrue(runtime.uploading(key))
        uploader.finish(0, "/saved/big.jpg")
        drain()

        assertEquals(listOf("b", "big.jpg"), runtime.drafts.value[key]?.attachments?.map { it.displayName })
        assertNull(runtime.errors.value[key])
        assertFalse(runtime.uploading(key))
    }

    @Test
    fun `a refusal stays while the user types and goes with the next pick`() {
        runtime.addAttachments(key, listOf(photo("big.jpg")), uploader = null)
        drain()
        runtime.saveText(ComposerDraft(key, text = "typing"))
        drain()
        assertEquals("big.jpg did not fit", runtime.errors.value[key])

        runtime.addAttachments(key, listOf(photo("small.jpg")), uploader = null)
        drain()
        assertNull(runtime.errors.value[key])

        runtime.addAttachments(key, listOf(photo("big.jpg", size = 11L * 1024 * 1024)), uploader)
        drain()
        assertEquals("big.jpg was not attached: 11 MB is over the 10 MB file limit.", runtime.errors.value[key])
    }

    @Test
    fun `a queued edit waits while a file uploads`() {
        runtime.addAttachments(key, listOf(ComposerImageSource("content://spec", "application/pdf", "spec.pdf")), uploader)
        runtime.beginEdit(key, "origin-1")
        drain()

        assertEquals("Wait for the attachments to finish uploading, then edit the queued message", runtime.errors.value[key])
    }

    @Test
    fun `shared text goes below the draft and keeps its attachments`() {
        val image = ComposerAttachment("a", "/draft/a", "image/jpeg", "a.jpg")
        runtime.save(ComposerDraft(key, text = "look at this", attachments = listOf(image)))

        assertTrue(runtime.appendTextBlocking(key, "https://example.com"))
        assertEquals("look at this\n\nhttps://example.com", runtime.drafts.value[key]?.text)
        assertEquals(listOf(image), runtime.drafts.value[key]?.attachments)

        val empty = ComposerDraftKey(key.connectionId, "empty")
        assertTrue(runtime.appendTextBlocking(empty, "https://example.com"))
        assertEquals("https://example.com", runtime.drafts.value[empty]?.text)
        assertTrue(outboxStore.inserted.isEmpty())
    }

    private fun paste(text: String) = ComposerFiles.LargePaste(inserted = text, kept = "", offset = 0)

    /** Runs every task queued so far, including the ones those tasks queue. */
    private fun drain() {
        repeat(8) { worker.submit {}.get() }
    }

    private class DeferredUploader : ComposerFileUploader {
        val names = mutableListOf<String>()
        private val callbacks = mutableListOf<(ComposerUploadResult) -> Unit>()

        override fun upload(source: ComposerImageSource, callback: (ComposerUploadResult) -> Unit) {
            names += source.displayName
            callbacks += callback
        }

        override fun uploadText(name: String, text: String, callback: (ComposerUploadResult) -> Unit) {
            names += name
            callbacks += callback
        }

        fun finish(index: Int, path: String) =
            callbacks[index](ComposerUploadResult.Uploaded(UploadedFile(names[index], path, names[index])))

        fun refuse(index: Int, line: String) = callbacks[index](ComposerUploadResult.Refused(line))
    }

    internal class MemoryDraftStore : ComposerDraftStore {
        var failSave = false
        override fun load() = ComposerDraftLoadResult.Success(emptyList())
        override fun save(draft: ComposerDraft) =
            if (failSave) ComposerDraftStorageResult.Failure("disk full") else ComposerDraftStorageResult.Success
        override fun delete(key: ComposerDraftKey) = ComposerDraftStorageResult.Success
    }

    /** Attaches every image but one named `big`, which only fits as a file. */
    private class FakeImages : ComposerAttachmentStager {
        val calls = mutableListOf<Pair<String, Int>>()
        var onStage: () -> Unit = {}

        override fun stage(
            sources: List<ComposerImageSource>,
            existing: List<ComposerAttachment>,
            imagesLeft: Int,
        ): ComposerAttachmentStageResult {
            onStage()
            val name = sources.single().displayName
            calls += name to imagesLeft
            return if (name.startsWith("big")) {
                ComposerAttachmentStageResult.Success(emptyList(), listOf("$name did not fit"), sources)
            } else {
                ComposerAttachmentStageResult.Success(listOf(ComposerAttachment(name, "/draft/$name", "image/jpeg", name)))
            }
        }

        override fun discard(attachments: List<ComposerAttachment>) = Unit
    }

    internal class FakeOutboxStore : OutboxStore {
        val inserted = mutableListOf<QueuedTurn>()
        override fun insert(turn: QueuedTurn): OutboxStorageResult {
            inserted += turn
            return OutboxStorageResult.Success
        }
        override fun update(turn: QueuedTurn) = OutboxStorageResult.Success
        override fun replace(turn: QueuedTurn) = OutboxStorageResult.Success
        override fun delete(origin: String) = OutboxStorageResult.Success
        override fun load() = OutboxLoadResult.Success(emptyList())
    }

    internal object PassThroughStager : AttachmentStager {
        override fun stage(attachments: List<AttachmentDraft>) = AttachmentStageResult.Success(
            attachments.map { StagedAttachment(requireNotNull(it.privateSourcePath), it.mimeType) },
        )

        override fun discard(attachments: List<StagedAttachment>) = Unit
    }

    internal object NoScheduler : OutboxRetryScheduler {
        override fun schedule(origin: String, delayMs: Long, callback: () -> Unit) = Unit
        override fun cancel(origin: String) = Unit
    }

    internal object SilentObserver : OutboxObserver {
        override fun onDurablyEnqueued(turn: QueuedTurn) = Unit
        override fun onAcknowledged(turn: QueuedTurn) = Unit
        override fun onTerminal(turn: QueuedTurn, reason: String) = Unit
        override fun onAmbiguous(turn: QueuedTurn, reason: String) = Unit
        override fun onStorageBlocked(turn: QueuedTurn, reason: String) = Unit
        override fun onHydrationFailure(reason: String) = Unit
    }
}
