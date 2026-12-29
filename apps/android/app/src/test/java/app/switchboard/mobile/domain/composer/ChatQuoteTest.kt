package app.switchboard.mobile.domain.composer

import app.switchboard.mobile.domain.thread.MessagePill
import app.switchboard.mobile.protocol.JsonArray
import app.switchboard.mobile.protocol.JsonCodec
import app.switchboard.mobile.protocol.JsonObject
import app.switchboard.mobile.protocol.JsonString
import java.nio.file.Files
import java.nio.file.Path
import org.junit.Assert.assertEquals
import org.junit.Test

class ChatQuoteTest {
    @Test
    fun `matches the desktop's quote format`() {
        val cases = fixture().values.map { it as JsonObject }
        cases.forEach { case ->
            fun field(key: String) = (case.values[key] as JsonString).value
            assertEquals(field("name"), field("content"), ChatQuote.content(field("agent"), field("selection")))
            assertEquals(field("name"), field("label"), ChatQuote.label(field("agent"), field("selection")))
        }
    }

    @Test
    fun `a quote goes before the text, files after it, and survives the draft`() {
        val quote = ComposerFiles.quote("1", "Claude", "Build both?", "chat-1", "m-1")
        val file = UploadedFile("a.txt", "/att/a.txt", "a.txt")
        assertEquals(quote, ComposerFiles.uploaded(ComposerFiles.encode(quote), ComposerFiles.UPLOADED_FILE_MIME))

        val turn = ComposerFiles.turn("yes", listOf(file, quote))
        assertEquals("> from Claude: \"Build both?\"\n\nyes\n\n[Attached file \"a.txt\" is saved at: \"/att/a.txt\"]", turn.providerText)
        assertEquals("[[pill:${quote.pillId}]] yes\n\n[[pill:${file.pillId}]]", turn.displayBody)
        assertEquals(MessagePill("Claude: \"Build both?\"", "chat-message", "chat-1", "m-1"), turn.pillsMeta[quote.pillId])
        assertEquals("[[pill:${quote.pillId}]]", ComposerFiles.turn("", listOf(quote)).displayBody)
    }

    private fun fixture(): JsonArray {
        val path = generateSequence(Path.of("").toAbsolutePath()) { it.parent }
            .map { it.resolve("tests/fixtures/chat-quote-cases.json") }
            .firstOrNull(Files::exists)
            ?: error("Missing tests/fixtures/chat-quote-cases.json")
        return JsonCodec.parse(String(Files.readAllBytes(path), Charsets.UTF_8)) as JsonArray
    }
}
