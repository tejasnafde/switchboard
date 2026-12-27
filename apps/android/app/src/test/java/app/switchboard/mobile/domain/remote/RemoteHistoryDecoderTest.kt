package app.switchboard.mobile.domain.remote

import app.switchboard.mobile.domain.thread.FileDiffOmission
import app.switchboard.mobile.protocol.JsonArray
import app.switchboard.mobile.protocol.JsonBoolean
import app.switchboard.mobile.protocol.JsonNull
import app.switchboard.mobile.protocol.JsonNumber
import app.switchboard.mobile.protocol.JsonObject
import app.switchboard.mobile.protocol.JsonString
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

class RemoteHistoryDecoderTest {
    @Test
    fun `loaded session decodes the existing image and tool call wire contract exactly`() {
        val loaded = RemoteDecoders.loadedSession(
            obj(
                "messages" to JsonArray(
                    listOf(
                        obj(
                            "id" to JsonString("m-1"),
                            "role" to JsonString("user"),
                            "content" to JsonString(""),
                            "timestamp" to JsonNumber("42"),
                            "images" to JsonArray(
                                listOf(
                                    obj(
                                        "url" to JsonString("data:image/jpeg;base64,/9j/"),
                                        "mimeType" to JsonString("image/jpeg"),
                                        "name" to JsonString("photo.jpg"),
                                    ),
                                ),
                            ),
                            "toolCalls" to JsonArray(
                                listOf(
                                    obj(
                                        "id" to JsonString("t-1"),
                                        "name" to JsonString("Bash"),
                                        "input" to JsonString("pwd"),
                                        "output" to JsonString("/repo"),
                                    ),
                                    obj(
                                        "id" to JsonString("t-2"),
                                        "name" to JsonString("Bash"),
                                        "input" to JsonString("false"),
                                        "output" to JsonString("Exit code 1"),
                                        "parentToolCallId" to JsonString("A"),
                                        "isError" to JsonBoolean(true),
                                        "preview" to JsonBoolean(true),
                                    ),
                                ),
                            ),
                        ),
                    ),
                ),
                "meta" to JsonNull,
                "total" to JsonNumber("1"),
                "truncated" to JsonBoolean(false),
            ),
        )

        assertEquals(
            listOf(MessageImage("data:image/jpeg;base64,/9j/", "image/jpeg", "photo.jpg")),
            loaded.messages.single().images,
        )
        assertEquals(
            listOf(
                MessageToolCall("t-1", "Bash", "pwd", "/repo"),
                MessageToolCall("t-2", "Bash", "false", "Exit code 1", parentToolCallId = "A", isError = true, preview = true),
            ),
            loaded.messages.single().toolCalls,
        )
    }

    @Test
    fun `loaded session decodes a mirrored changed-file card`() {
        val loaded = RemoteDecoders.loadedSession(
            obj(
                "messages" to JsonArray(
                    listOf(
                        obj(
                            "id" to JsonString("filediff_ab-1:src/a.ts"),
                            "role" to JsonString("assistant"),
                            "content" to JsonString(""),
                            "timestamp" to JsonNumber("42"),
                            "fileDiff" to obj(
                                "fileEditId" to JsonString("ab-1:src/a.ts"),
                                "repoRoot" to JsonString("/repo"),
                                "relPath" to JsonString("src/a.ts"),
                                "changeKind" to JsonString("add"),
                                "oldContent" to JsonString(""),
                                "newContent" to JsonString("b"),
                                "status" to JsonString("accepted"),
                            ),
                        ),
                    ),
                ),
                "meta" to JsonNull,
                "total" to JsonNumber("1"),
                "truncated" to JsonBoolean(false),
            ),
        )

        assertEquals(
            MessageFileDiff("ab-1:src/a.ts", "/repo", "src/a.ts", "add", "", "b"),
            loaded.messages.single().fileDiff,
        )
        // A backend that keeps diffs sends no `diffOmitted`, and the card is unchanged.
        assertNull(loaded.messages.single().fileDiff?.diffOmitted)
    }

    @Test
    fun `a counted changed-file card keeps the counts measured before the contents were dropped`() {
        val loaded = RemoteDecoders.loadedSession(
            obj(
                "messages" to JsonArray(
                    listOf(
                        obj(
                            "id" to JsonString("filediff_ab-1:src/a.ts"),
                            "role" to JsonString("assistant"),
                            "content" to JsonString(""),
                            "timestamp" to JsonNumber("42"),
                            "fileDiff" to obj(
                                "fileEditId" to JsonString("ab-1:src/a.ts"),
                                "repoRoot" to JsonString("/repo"),
                                "relPath" to JsonString("src/a.ts"),
                                "changeKind" to JsonString("modify"),
                                "oldContent" to JsonString(""),
                                "newContent" to JsonString(""),
                                "noRevert" to JsonString("unknown"),
                                "diffOmitted" to obj(
                                    "reason" to JsonString("setting"),
                                    "addedLines" to JsonNumber("12"),
                                    "removedLines" to JsonNumber("3"),
                                    "countsExact" to JsonBoolean(false),
                                ),
                            ),
                        ),
                    ),
                ),
                "meta" to JsonNull,
                "total" to JsonNumber("1"),
                "truncated" to JsonBoolean(false),
            ),
        )

        assertEquals(
            MessageFileDiff(
                "ab-1:src/a.ts", "/repo", "src/a.ts", "modify", "", "",
                FileDiffOmission(addedLines = 12, removedLines = 3, countsExact = false),
            ),
            loaded.messages.single().fileDiff,
        )
    }

    @Test
    fun `a counted card for a change made outside the chat builds no file row`() {
        fun card(noRevert: String) = obj(
            "id" to JsonString("filediff_ab-1:$noRevert"),
            "role" to JsonString("assistant"),
            "content" to JsonString(""),
            "timestamp" to JsonNumber("42"),
            "fileDiff" to obj(
                "fileEditId" to JsonString("ab-1:$noRevert"),
                "repoRoot" to JsonString("/repo"),
                "relPath" to JsonString(".switchboard/worktrees/x"),
                "changeKind" to JsonString("add"),
                "oldContent" to JsonString(""),
                "newContent" to JsonString(""),
                "noRevert" to JsonString(noRevert),
                "diffOmitted" to obj(
                    "reason" to JsonString("setting"),
                    "addedLines" to JsonNumber("517"),
                    "removedLines" to JsonNumber("0"),
                    "countsExact" to JsonBoolean(true),
                ),
            ),
        )
        val loaded = RemoteDecoders.loadedSession(
            obj(
                "messages" to JsonArray(listOf(card("outside"), card("unknown"))),
                "meta" to JsonNull,
                "total" to JsonNumber("2"),
                "truncated" to JsonBoolean(false),
            ),
        )

        assertEquals(listOf(null, "ab-1:unknown"), loaded.messages.map { it.fileDiff?.fileEditId })
    }

    @Test
    fun `a malformed changed-file card is dropped, not the whole history`() {
        val loaded = RemoteDecoders.loadedSession(
            obj(
                "messages" to JsonArray(
                    listOf(
                        obj(
                            "id" to JsonString("filediff_ab-1:src/a.ts"),
                            "role" to JsonString("assistant"),
                            "content" to JsonString(""),
                            "timestamp" to JsonNumber("42"),
                            "fileDiff" to obj("fileEditId" to JsonString("ab-1:src/a.ts")),
                        ),
                    ),
                ),
                "meta" to JsonNull,
                "total" to JsonNumber("1"),
                "truncated" to JsonBoolean(false),
            ),
        )

        assertEquals(null, loaded.messages.single().fileDiff)
    }

    private fun obj(vararg fields: Pair<String, app.switchboard.mobile.protocol.JsonValue>) =
        JsonObject(linkedMapOf(*fields))
}
