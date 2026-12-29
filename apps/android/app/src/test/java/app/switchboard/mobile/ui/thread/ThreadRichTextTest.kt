package app.switchboard.mobile.ui.thread

import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

class ThreadRichTextTest {
    @Test
    fun `a picture file is its own block and a web image stays a link`() {
        val blocks = ThreadRichTextParser.parse("Before:\n![Login page](/tmp/login.png)\nafter `![x](/y.png)`")
        assertEquals("Before:", (blocks[0] as RichTextBlock.Paragraph).inlines.plainText())
        assertEquals(RichTextBlock.Image("Login page", "/tmp/login.png"), blocks[1])
        assertEquals("after ![x](/y.png)", (blocks[2] as RichTextBlock.Paragraph).inlines.plainText())
        assertEquals(
            listOf(RichTextBlock.Image("my shot.png", "out/my shot.png")),
            ThreadRichTextParser.parse("![](<out/my shot.png>)"),
        )
        val list = ThreadRichTextParser.parse("- one ![a](a.png)")
        assertTrue(list[0] is RichTextBlock.ListItem && list[1] is RichTextBlock.Image)
        val numbered = ThreadRichTextParser.parse("2. ![b](b(1).png)")
        assertEquals("2.", (numbered[0] as RichTextBlock.ListItem).marker)
        assertEquals(RichTextBlock.Image("b", "b(1).png"), numbered[1])
        val web = ThreadRichTextParser.parse("![logo](https://example.com/a.png)").single() as RichTextBlock.Paragraph
        assertEquals("https://example.com/a.png", (web.inlines.single() as RichInline.Link).href)
    }

    @Test
    fun `parser keeps rich inline meaning and accepts an unfinished streaming fence`() {
        val blocks = ThreadRichTextParser.parse(
            """# Result

Read **carefully**, use `code`, and open [docs](https://example.com).

```kotlin
val answer = 42""",
        )

        assertEquals("Result", (blocks[0] as RichTextBlock.Heading).plainText)
        val paragraph = blocks[1] as RichTextBlock.Paragraph
        assertTrue(paragraph.inlines.any { it is RichInline.Strong })
        assertTrue(paragraph.inlines.any { it is RichInline.Code && it.text == "code" })
        assertTrue(
            paragraph.inlines.any {
                it is RichInline.Link && it.href == "https://example.com" && it.plainText == "docs"
            },
        )
        assertEquals(
            RichTextBlock.Code("kotlin", "val answer = 42"),
            blocks[2],
        )
    }

    @Test
    fun `parser preserves list quote rule and gfm table structure`() {
        val blocks = ThreadRichTextParser.parse(
            """> note

- first
2. second

---

| Name | State |
| :--- | ---: |
| build | green |""",
        )

        assertTrue(blocks[0] is RichTextBlock.Quote)
        assertEquals(false, (blocks[1] as RichTextBlock.ListItem).ordered)
        assertEquals("2.", (blocks[2] as RichTextBlock.ListItem).marker)
        assertTrue(blocks[3] is RichTextBlock.Rule)
        val table = blocks[4] as RichTextBlock.Table
        assertEquals(listOf(RichTextAlignment.LEFT, RichTextAlignment.RIGHT), table.alignments)
        assertEquals("Name", table.header[0].plainText())
        assertEquals("green", table.rows.single()[1].plainText())
    }

    @Test
    fun `long plain streaming text stays a single inline span`() {
        val source = "a".repeat(20_000)

        val paragraph = ThreadRichTextParser.parse(source).single() as RichTextBlock.Paragraph

        assertEquals(listOf(RichInline.Text(source)), paragraph.inlines)
    }
}
