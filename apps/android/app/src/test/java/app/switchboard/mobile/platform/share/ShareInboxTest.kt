package app.switchboard.mobile.platform.share

import android.content.ContentProvider
import android.content.ContentValues
import android.content.Context
import android.content.Intent
import android.database.Cursor
import android.database.MatrixCursor
import android.net.Uri
import android.os.Bundle
import android.os.Parcelable
import android.provider.OpenableColumns
import androidx.test.core.app.ApplicationProvider
import app.switchboard.mobile.domain.composer.ComposerFiles
import java.io.ByteArrayInputStream
import java.io.File
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.Robolectric
import org.robolectric.RobolectricTestRunner
import org.robolectric.Shadows.shadowOf
import org.robolectric.annotation.Config

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34], application = android.app.Application::class)
class ShareInboxTest {
    private val context: Context = ApplicationProvider.getApplicationContext()
    private val root = File(context.filesDir, ShareInbox.DIR)
    private val copies = ArrayDeque<() -> Unit>()
    private val inbox = ShareInbox(context, copyOn = { it() })

    @Before
    fun setUp() {
        clearFileProviderCache()
        Robolectric.buildContentProvider(OtherAppProvider::class.java).create(AUTHORITY)
    }

    private fun shared(name: String, bytes: ByteArray = name.toByteArray()): Uri =
        Uri.parse("content://$AUTHORITY/").buildUpon().appendPath(name).build().also { uri ->
            shadowOf(context.contentResolver).registerInputStreamSupplier(uri) { ByteArrayInputStream(bytes) }
        }

    private fun send(type: String, text: String? = null, uri: Uri? = null) = Intent(Intent.ACTION_SEND).apply {
        this.type = type
        text?.let { putExtra(Intent.EXTRA_TEXT, it) }
        uri?.let { putExtra(Intent.EXTRA_STREAM, it) }
    }

    private fun sendMultiple(vararg uris: Uri) = Intent(Intent.ACTION_SEND_MULTIPLE).apply {
        type = "*/*"
        putParcelableArrayListExtra(Intent.EXTRA_STREAM, arrayListOf(*uris))
    }

    private fun receive(intent: Intent): SharedContent? {
        assertTrue(inbox.onIntent(intent, restored = false))
        return inbox.pending.value
    }

    private fun read(shared: SharedContent, index: Int): ByteArray =
        context.contentResolver.openInputStream(Uri.parse(inbox.sources(shared)[index].contentUri))!!.use { it.readBytes() }

    @Test
    fun `text and a link are kept as text`() {
        val shared = receive(send("text/plain", text = "https://example.com"))!!
        assertEquals("https://example.com", shared.text)
        assertTrue(shared.items.isEmpty())
        assertFalse(shared.loading)
    }

    @Test
    fun `an image with a caption gives both, read back through the composer's path`() {
        val shared = receive(send("image/png", text = "caption", uri = shared("cat.png")))!!
        assertEquals("caption", shared.text)
        val source = inbox.sources(shared).single()
        assertEquals("image/png", source.mimeType)
        assertEquals("cat.png", source.displayName)
        assertTrue(source.contentUri.startsWith("content://${context.packageName}.fileprovider/"))
        assertEquals("cat.png", read(shared, 0).decodeToString())
    }

    @Test
    fun `several files arrive in order`() {
        val shared = receive(sendMultiple(shared("a.png"), shared("b.pdf"), shared("c.txt")))!!
        assertEquals(listOf("a.png", "b.pdf", "c.txt"), shared.items.map { it.name })
        assertEquals("c.txt", read(shared, 2).decodeToString())
    }

    @Test
    fun `file uris and this app's own files are refused, the rest go through`() {
        val own = "content://${context.packageName}.fileprovider/camera/photo.jpg"
        val shared = receive(
            sendMultiple(
                Uri.fromFile(File(context.filesDir, "secret")),
                Uri.parse(own),
                Uri.parse(own.replace("//", "//0@")),
                shared("ok.txt"),
            ),
        )!!
        assertEquals(listOf("ok.txt"), shared.items.map { it.name })
        assertEquals(listOf("A shared item was not attached: It could not be read."), shared.refused)
    }

    @Test
    fun `a share with no content says so`() {
        val empty = listOf(
            send("text/plain"),
            send("text/plain", text = "  "),
            Intent(Intent.ACTION_SEND_MULTIPLE).setType("image/*"),
        )
        empty.forEach { intent ->
            val shared = receive(intent)!!
            assertTrue(shared.isEmpty)
            assertEquals(listOf(ShareInbox.NOTHING_SHARED), shared.refused)
        }
    }

    @Test
    fun `several texts are kept in order, and one plain text still works`() {
        val list = Intent(Intent.ACTION_SEND_MULTIPLE).setType("text/plain")
            .putCharSequenceArrayListExtra(Intent.EXTRA_TEXT, arrayListOf<CharSequence>("first", " ", "second"))
        assertEquals("first\n\nsecond", receive(list)!!.text)

        val single = sendMultiple(shared("a.txt")).putExtra(Intent.EXTRA_TEXT, "caption")
        val shared = receive(single)!!
        assertEquals("caption", shared.text)
        assertEquals(listOf("a.txt"), shared.items.map { it.name })
    }

    @Test
    @Config(sdk = [30])
    fun `a stream entry that is not a uri says so and the rest go through`() {
        val intent = Intent(Intent.ACTION_SEND_MULTIPLE).setType("*/*")
            .putParcelableArrayListExtra(Intent.EXTRA_STREAM, arrayListOf<Parcelable>(Bundle(), shared("ok.txt")))
        val shared = receive(intent)!!
        assertEquals(listOf("ok.txt"), shared.items.map { it.name })
        assertEquals(listOf("A shared item was not attached: It could not be read."), shared.refused)
    }

    @Test
    fun `startup deletes left over copies but never those of a share that still waits`() {
        val shared = receive(send("image/png", uri = shared("cat.png")))!!
        val waiting = File(root, shared.id)
        waiting.setLastModified(0)
        val left = File(root, "taken-earlier").apply { mkdirs() }

        val next = ShareInbox(context)
        assertEquals(shared, next.pending.value)
        assertEquals(listOf("0"), waiting.list()!!.toList())
        assertEquals("cat.png", read(shared, 0).decodeToString())
        assertFalse(left.exists())
    }

    @Test
    fun `other intents are not a share`() {
        assertFalse(inbox.onIntent(Intent(Intent.ACTION_MAIN), restored = false))
        assertFalse(inbox.onIntent(Intent(Intent.ACTION_VIEW, Uri.parse("switchboard://settings")), restored = false))
    }

    @Test
    fun `too large, unreadable and unsupported items say so and the rest go through`() {
        val big = ByteArray(ComposerFiles.MAX_UPLOAD_BYTES.toInt() + 1)
        val shared = receive(
            sendMultiple(shared("big.pdf", big), Uri.parse("content://$AUTHORITY/gone.pdf"), shared("scan.bmp"), shared("ok.txt")),
        )!!
        assertEquals(listOf("ok.txt"), shared.items.map { it.name })
        assertEquals(3, shared.refused.size)
        assertEquals("big.pdf was not attached: 11 MB is over the 10 MB file limit.", shared.refused[0])
        assertEquals("gone.pdf was not attached: It could not be read.", shared.refused[1])
        assertTrue(shared.refused[2].startsWith("scan.bmp was not attached: BMP images are not supported."))
        assertEquals(1, File(root, shared.id).list()!!.size)
    }

    @Test
    fun `the sender's file name never becomes a path`() {
        val shared = receive(send("text/plain", uri = shared("../../databases/x.txt")))!!
        assertEquals("x.txt", shared.items.single().name)
        assertEquals("0", shared.items.single().file)
        assertEquals(listOf("0"), File(root, shared.id).list()!!.toList())
    }

    @Test
    fun `long text goes as a file, as a long paste does`() {
        val text = "a".repeat(ComposerFiles.LARGE_PASTE_BYTES + 1)
        val shared = receive(send("text/plain", text = text))!!
        assertNull(shared.text)
        assertEquals(ShareInbox.LONG_TEXT_NAME, shared.items.single().name)
        assertEquals(text, read(shared, 0).decodeToString())
    }

    @Test
    fun `a waiting share survives the process and is handed out once`() {
        val shared = receive(send("image/png", text = "caption", uri = shared("cat.png")))!!

        val next = ShareInbox(context, copyOn = { it() })
        assertEquals(shared, next.pending.value)
        assertEquals("cat.png", read(shared, 0).decodeToString())
        assertEquals(shared, next.take())
        assertNull(next.take())
        assertNull(ShareInbox(context).pending.value)
    }

    @Test
    fun `the same intent on a recreated activity or from the recent apps list is not taken again`() {
        val intent = send("text/plain", text = "once")
        receive(intent)
        assertNotNull(inbox.take())

        assertTrue(inbox.onIntent(intent, restored = true))
        assertNull(inbox.pending.value)
        assertTrue(inbox.onIntent(Intent(intent).addFlags(Intent.FLAG_ACTIVITY_LAUNCHED_FROM_HISTORY), restored = false))
        assertNull(inbox.pending.value)
    }

    @Test
    fun `cancel deletes the copies, also while they are still being made`() {
        val shared = receive(send("text/plain", uri = shared("a.txt")))!!
        inbox.discard()
        assertNull(inbox.pending.value)
        assertFalse(File(root, shared.id).exists())

        val slow = ShareInbox(context, copyOn = { copies += it })
        slow.onIntent(send("text/plain", uri = shared("b.txt")), restored = false)
        assertTrue(slow.pending.value!!.loading)
        assertNull(slow.take())
        slow.discard()
        copies.removeFirst()()
        assertNull(slow.pending.value)
        assertTrue(root.listFiles { file -> file.isDirectory }.orEmpty().isEmpty())
    }

    /** Names and types as another app's provider reports them; the bytes are registered per uri. */
    class OtherAppProvider : ContentProvider() {
        override fun onCreate() = true

        override fun query(uri: Uri, columns: Array<String>?, where: String?, args: Array<String>?, order: String?): Cursor =
            MatrixCursor(arrayOf(OpenableColumns.DISPLAY_NAME)).apply { addRow(arrayOf(uri.lastPathSegment)) }

        override fun getType(uri: Uri): String = when (uri.lastPathSegment!!.substringAfterLast('.')) {
            "png" -> "image/png"
            "bmp" -> "image/bmp"
            "pdf" -> "application/pdf"
            else -> "text/plain"
        }

        override fun insert(uri: Uri, values: ContentValues?): Uri? = null
        override fun delete(uri: Uri, where: String?, args: Array<String>?) = 0
        override fun update(uri: Uri, values: ContentValues?, where: String?, args: Array<String>?) = 0
    }

    private companion object {
        const val AUTHORITY = "com.example.files"
    }
}
